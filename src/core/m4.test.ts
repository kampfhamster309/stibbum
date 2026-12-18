import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runBackup } from "../backup.ts";
import { openDb } from "../db.ts";
import { createUser } from "./auth.ts";
import { addDays, estimateLabel, firstDue, localDate, nextDue, normEstimate, normRepeat, repeatAndTime, repeatLabel } from "./dates.ts";
import * as sprints from "./sprints.ts";
import { exportUser } from "./export.ts";
import * as core from "./tickets.ts";

function setup() {
  const db = openDb(":memory:");
  createUser(db, "alice", "correct horse");
  createUser(db, "other", "battery staple");
  const ctx: core.Ctx = { db, userId: 1, actor: "alice" };
  core.createProject(ctx, "HOME", "Home");
  return { db, ctx };
}
const today = localDate(new Date());

test("repeat accepts common wordings", () => {
  for (const [input, want] of [["daily", "1d"], ["Weekly", "1w"], ["every 2 weeks", "2w"], ["3 days", "3d"], ["every month", "1m"],
    ["quarterly", "3m"], ["2w", "2w"], ["yearly", "1y"], ["none", null]] as const) {
    assert.equal(normRepeat(input), want, input);
  }
  assert.throws(() => normRepeat("sometimes"), /Invalid repeat/);
  assert.throws(() => normRepeat("every 0 days"), /Invalid repeat/);
  assert.deepEqual(["1d", "1w", "2w", "1m", "3y"].map(repeatLabel), ["daily", "weekly", "every 2 weeks", "monthly", "every 3 years"]);
});

test("next due keeps the schedule and lands after today", () => {
  assert.equal(nextDue("2026-12-01", "1m", "2026-12-05"), "2027-01-01");
  assert.equal(nextDue("2026-11-02", "1w", "2026-12-05"), "2026-12-07"); // done late: skips missed weeks
  assert.equal(nextDue("2026-12-05", "1d", "2026-12-05"), "2026-12-06");
  assert.equal(nextDue("2027-01-31", "1m", "2027-01-15"), "2027-02-28"); // clamped to month end
  assert.equal(nextDue("2028-02-29", "1y", "2028-03-01"), "2029-02-28");
  assert.equal(nextDue(null, "2w", "2026-12-05"), "2026-12-19");
});

test("completing a repeating ticket creates the next occurrence", () => {
  const { ctx } = setup();
  const t = core.createTicket(ctx, { project: "HOME", title: "Water plants", repeat: "every 3 days", labels: ["chores"], priority: "high" });
  assert.equal(t.due_date, today);
  assert.equal(t.repeat, "3d");
  const { changes } = core.updateTicket(ctx, "HOME-1", { status: "done" });
  assert.deepEqual(changes, ["status: backlog → done", `next occurrence: HOME-2 due ${addDays(today, 3)}`]);
  const next = core.findTicket(ctx, "HOME-2");
  assert.deepEqual([next.title, next.status, next.repeat, next.labels, next.priority], ["Water plants", "todo", "3d", "chores", "high"]);
  assert.equal(core.findTicket(ctx, "HOME-1").repeat, null);
  // Reopening and closing the old one again does not spawn a duplicate.
  core.updateTicket(ctx, "HOME-1", { status: "todo" });
  core.updateTicket(ctx, "HOME-1", { status: "done" });
  assert.throws(() => core.findTicket(ctx, "HOME-3"), /not found/);
  // Moving on the board counts too.
  core.moveTicket(ctx, "HOME-2", { status: "done" });
  assert.equal(core.findTicket(ctx, "HOME-3").due_date, addDays(today, 6));
});

test("due filters", () => {
  const { ctx } = setup();
  core.createTicket(ctx, { project: "HOME", title: "late", due: addDays(today, -2) });
  core.createTicket(ctx, { project: "HOME", title: "now", due: "today" });
  core.createTicket(ctx, { project: "HOME", title: "soon", due: addDays(today, 6) });
  core.createTicket(ctx, { project: "HOME", title: "later", due: addDays(today, 7) });
  core.createTicket(ctx, { project: "HOME", title: "whenever" });
  const titles = (due: string) => core.searchTickets(ctx, { due }).tickets.map((t) => t.title).join(",");
  assert.equal(titles("overdue"), "late");
  assert.equal(titles("today"), "now");
  assert.equal(titles("week"), "now,soon");
  assert.equal(titles("any"), "late,now,soon,later");
  assert.equal(titles(addDays(today, 6)), "late,now,soon");
  assert.throws(() => titles("someday"), /Invalid/);
});

test("full-text search covers comments, word prefixes and umlauts", () => {
  const { ctx } = setup();
  core.createTicket(ctx, { project: "HOME", title: "Küche putzen" });
  core.createTicket(ctx, { project: "HOME", title: "Book a van", description: "for the move" });
  core.addComment(ctx, "HOME-2", "Booked at Sixt");
  core.updateTicket(ctx, "HOME-1", { title: "Kitchen deep clean" });
  const keys = (query: string) => core.searchTickets(ctx, { query }).tickets.map((t) => t.key).join(",");
  assert.equal(keys("sixt"), "HOME-2");
  assert.equal(keys("boo van"), "HOME-2");
  assert.equal(keys("kitch"), "HOME-1");
  assert.equal(keys("küche"), ""); // the old title is gone from the index
  assert.equal(keys("home-1"), "HOME-1");
  assert.equal(keys("\"*("), "");
  core.updateTicket(ctx, "HOME-1", { title: "Küche putzen" });
  assert.equal(keys("kuche"), "HOME-1");
});

test("backups: one snapshot per day, oldest pruned, readable", async () => {
  const { db, ctx } = setup();
  core.createTicket(ctx, { project: "HOME", title: "Backed up" });
  const dir = mkdtempSync(join(tmpdir(), "stibbum-backup-"));
  try {
    for (let i = 1; i <= 5; i++) await runBackup(db, dir, 3, `2026-12-0${i}`);
    assert.equal(await runBackup(db, dir, 3, "2026-12-05"), null);
    assert.deepEqual(readdirSync(dir).sort(), ["stibbum-2026-12-03.db", "stibbum-2026-12-04.db", "stibbum-2026-12-05.db"]);
    const copy = new DatabaseSync(join(dir, "stibbum-2026-12-05.db"), { readOnly: true });
    assert.deepEqual({ ...copy.prepare("SELECT title FROM tickets").get() }, { title: "Backed up" });
    copy.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("export contains the user's data and nothing secret", () => {
  const { db, ctx } = setup();
  core.createTicket(ctx, { project: "HOME", title: "Mine", labels: ["x"] });
  core.addComment(ctx, "HOME-1", "note");
  core.createProject({ db, userId: 2, actor: "other" }, "THEIRS", "Theirs");
  const e = exportUser(ctx, "alice");
  assert.equal(e.tickets.length, 1);
  assert.deepEqual(e.tickets[0].labels, ["x"]);
  assert.equal(e.tickets[0].comments[0].body, "note");
  assert.equal(e.projects.length, 1);
  const text = JSON.stringify(e);
  assert.doesNotMatch(text, /scrypt|THEIRS/);
});

test("estimates parse common wordings and add up per sprint", () => {
  for (const [input, want] of [["30m", 30], ["2h", 120], ["1h30m", 90], ["1h 30min", 90], ["1.5h", 90], ["1,5 h", 90], ["90", 90], ["3 hours", 180], ["none", null]] as const) {
    assert.equal(normEstimate(input), want, input);
  }
  for (const bad of ["soon", "0", "-1h", "h"]) assert.throws(() => normEstimate(bad), /Invalid estimate/, bad);
  assert.equal(estimateLabel(90), "1h30m");
  assert.equal(estimateLabel(45), "45m");

  const { ctx } = setup();
  sprints.createSprint(ctx, {});
  const a = core.createTicket(ctx, { project: "HOME", title: "Paint", sprint: "next", estimate: "2h", repeat: "weekly" });
  core.createTicket(ctx, { project: "HOME", title: "Shop", sprint: "next", estimate: "30m" });
  assert.match(core.updateTicket(ctx, a.key, { status: "done" }).changes.join(), /next occurrence/);
  const s = sprints.findSprint(ctx, "next");
  assert.deepEqual([s.planned_minutes, s.done_minutes], [150, 120]);
  assert.equal(core.searchTickets(ctx, { query: "Paint" }).tickets[0].estimate, 120);
});

test("habits: every n-th day, or on weekdays, optionally at a time", () => {
  for (const [input, want] of [["every tuesday", "tue"], ["Tuesdays", "tue"], ["tue and thu", "tue,thu"], ["mon, wed, fri", "mon,wed,fri"],
    ["thurs/mon", "mon,thu"], ["weekdays", "mon,tue,wed,thu,fri"], ["weekends", "sat,sun"], ["every 2nd day", "2d"], ["every other day", "2d"],
    ["every 3 days", "3d"], ["tue,thu", "tue,thu"]] as const) {
    assert.equal(normRepeat(input), want, input);
  }
  assert.throws(() => normRepeat("every blursday"), /Invalid repeat/);
  assert.deepEqual(repeatAndTime("every tuesday at 19:00"), { repeat: "tue", time: "19:00" });
  assert.deepEqual(repeatAndTime("daily @ 7"), { repeat: "1d", time: "07:00" });
  assert.equal(repeatLabel("tue,thu"), "every Tue, Thu");
  assert.equal(repeatLabel("mon,tue,wed,thu,fri"), "weekdays");

  // 2026-12-06 is a Sunday.
  assert.equal(firstDue("tue", "2026-12-06"), "2026-12-08");
  assert.equal(firstDue("sun", "2026-12-06"), "2026-12-06");
  assert.equal(nextDue("2026-12-08", "tue,thu", "2026-12-08"), "2026-12-10");
  assert.equal(nextDue("2026-12-10", "tue,thu", "2026-12-10"), "2026-12-15");
  assert.equal(nextDue("2026-12-01", "tue", "2026-12-09"), "2026-12-15", "a missed habit skips to the next day ahead");

  const { ctx } = setup();
  const h = core.createTicket(ctx, { project: "HOME", title: "Run", type: "habit", repeat: "every tuesday at 19:00" });
  assert.equal(h.repeat, "tue");
  assert.equal(h.due_time, "19:00");
  assert.equal(weekdayOf(h.due_date!), 2);
  const done = core.updateTicket(ctx, h.key, { status: "done" }).changes.join();
  const next = core.findTicket(ctx, done.match(/next occurrence: (HOME-\d+)/)![1]);
  assert.deepEqual([next.repeat, next.due_time, weekdayOf(next.due_date!)], ["tue", "19:00", 2]);
  // Found in the Qwen test: repeat with a time on a ticket without a date starts on the listed day.
  const shop = core.createTicket(ctx, { project: "HOME", title: "Shop" });
  const sat = core.updateTicket(ctx, shop.key, { repeat: "every saturday at 10:00" }).ticket;
  assert.deepEqual([weekdayOf(sat.due_date!), sat.due_time, sat.repeat], [6, "10:00", "sat"]);
  assert.match(core.updateTicket(ctx, next.key, { repeat: "every 2 days" }).changes.join(), /repeat: every Tue → every 2 days/);
});

const weekdayOf = (d: string) => new Date(d + "T00:00:00Z").getUTCDay();

test("the next occurrence stays in its sprint, moves to the sprint covering its date, or goes to the backlog", () => {
  const { ctx } = setup();
  const a = sprints.createSprint(ctx, { name: "A", start: today, end: addDays(today, 3) });
  sprints.startSprint(ctx, String(a.id));
  sprints.createSprint(ctx, { name: "B", start: addDays(today, 4), end: addDays(today, 10) });
  const nextOf = (repeat: string, sprint?: string) => {
    const t = core.createTicket(ctx, { project: "HOME", title: repeat, repeat, due: today, sprint });
    const key = core.updateTicket(ctx, t.key, { status: "done" }).changes.join().match(/next occurrence: (HOME-\d+)/)![1];
    return core.findTicket(ctx, key).sprint_name;
  };
  assert.equal(nextOf("every 2 days", "A"), "A");
  assert.equal(nextOf("every 5 days", "A"), "B");
  assert.equal(nextOf("monthly", "A"), null);
  assert.equal(nextOf("every 2 days"), null);
});

test("in-progress limit: starting one more is refused until one is finished or blocked", () => {
  const { db, ctx } = setup();
  const [a, b, c] = ["A", "B", "C"].map((title) => core.createTicket(ctx, { project: "HOME", title }));
  core.setWipLimit(ctx, "2");
  core.updateTicket(ctx, a.key, { status: "in_progress" });
  core.updateTicket(ctx, b.key, { status: "doing" });
  assert.throws(() => core.updateTicket(ctx, c.key, { status: "in_progress" }), /At most 2 tickets.*HOME-1, HOME-2.*blocked/);
  assert.throws(() => core.createTicket(ctx, { project: "HOME", title: "D", status: "in_progress" }), /At most 2/);
  core.updateTicket(ctx, a.key, { title: "A renamed" }); // other edits of an in-progress ticket still work
  core.updateTicket(ctx, a.key, { status: "blocked" });
  core.updateTicket(ctx, c.key, { status: "in_progress" });
  // Another user's limit and tickets are separate.
  const other: core.Ctx = { db, userId: 2, actor: "other" };
  core.createProject(other, "OTH", "Other");
  core.updateTicket(other, core.createTicket(other, { project: "OTH", title: "X" }).key, { status: "in_progress" });
  core.setWipLimit(ctx, "");
  assert.equal(core.wipLimit(ctx), null);
  assert.throws(() => core.setWipLimit(ctx, "three"), /not a limit/);
});

test("sprint ticket limit: full sprints refuse tickets, and a repeat's next occurrence falls back to the backlog", () => {
  const { ctx } = setup();
  const s = sprints.createSprint(ctx, { name: "S", start: today, end: addDays(today, 6), max_tickets: "2" });
  assert.equal(s.max_tickets, 2);
  const a = core.createTicket(ctx, { project: "HOME", title: "A", sprint: "S", repeat: "daily" });
  const b = core.createTicket(ctx, { project: "HOME", title: "B" });
  core.updateTicket(ctx, b.key, { sprint: "S" });
  assert.throws(() => core.createTicket(ctx, { project: "HOME", title: "C", sprint: "S" }), /S is full: it allows 2 tickets and has 2/);
  // Done tickets keep their place; the next occurrence of A does not fit and goes to the backlog.
  const { changes } = core.updateTicket(ctx, a.key, { status: "done" });
  const next = core.findTicket(ctx, changes.at(-1)!.split(" ")[2]);
  assert.equal(next.sprint_id, null);
  // A cancelled ticket frees its place.
  core.updateTicket(ctx, b.key, { status: "cancelled" });
  core.createTicket(ctx, { project: "HOME", title: "C", sprint: "S" });
  sprints.updateSprint(ctx, "S", { max_tickets: "" });
  assert.equal(sprints.findSprint(ctx, "S").max_tickets, null);
});
