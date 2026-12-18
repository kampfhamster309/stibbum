import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { openDb } from "../db.ts";
import { createUser } from "./auth.ts";
import { addDays, localDate, normTime } from "./dates.ts";
import { digest, getNotifySettings, runReminders, setNotifySettings } from "./reminders.ts";
import * as sprints from "./sprints.ts";
import * as core from "./tickets.ts";

test("times parse; a time without a date means today; clearing the date clears the time", () => {
  assert.equal(normTime("9:30"), "09:30");
  assert.equal(normTime("1430"), "14:30");
  assert.equal(normTime("14"), "14:00");
  assert.equal(normTime("none"), null);
  assert.throws(() => normTime("25:00"), /Invalid time/);
  const db = openDb(":memory:");
  createUser(db, "alice", "correct horse");
  const ctx: core.Ctx = { db, userId: 1, actor: "alice" };
  core.createProject(ctx, "HOME", "Home");
  const t = core.createTicket(ctx, { project: "HOME", title: "Dentist", time: "14:00" });
  assert.deepEqual([t.due_date, t.due_time], [localDate(new Date()), "14:00"]);
  assert.equal(core.updateTicket(ctx, t.key, { due: "none" }).ticket.due_time, null);
});

test("digest once a day and one reminder per ticket time, sent to Gotify", async () => {
  const got: { key: string; body: { title: string; message: string; priority: number } }[] = [];
  let fail = false;
  const gotify = createServer((req, res) => {
    let data = "";
    req.on("data", (d) => (data += d));
    req.on("end", () => {
      got.push({ key: String(req.headers["x-gotify-key"]), body: JSON.parse(data) });
      res.writeHead(fail ? 500 : 200).end("{}");
    });
  }).listen(0);
  await new Promise((r) => gotify.once("listening", r));
  const url = `http://127.0.0.1:${(gotify.address() as { port: number }).port}`;
  try {
    const db = openDb(":memory:");
    createUser(db, "alice", "correct horse");
    createUser(db, "other", "battery staple");
    const ctx: core.Ctx = { db, userId: 1, actor: "alice" };
    core.createProject(ctx, "HOME", "Home");
    const now = new Date(2026, 11, 8, 8, 0); // 08:00 local
    const today = localDate(now);
    setNotifySettings(db, 1, { url: url + "/", token: "AsecretToken12", digest_time: "07:30", remind_minutes: "30" });
    setNotifySettings(db, 1, { url, token: "", digest_time: "07:30", remind_minutes: "30" });
    assert.equal(getNotifySettings(db, 1).has_token, true, "empty token keeps the saved one");

    core.createTicket(ctx, { project: "HOME", title: "Dentist", due: today, time: "08:20" });
    core.createTicket(ctx, { project: "HOME", title: "Bills", due: addDays(today, -2) });
    const later = core.createTicket(ctx, { project: "HOME", title: "Call mum", due: today, time: "18:00" });

    fail = true;
    await runReminders(db, now);
    fail = false;
    await runReminders(db, now);
    await runReminders(db, now);
    const sent = got.slice(1); // the failed pass stops at its first error
    assert.equal(sent.length, 2, "failed sends retry, successful ones are not repeated");
    assert.equal(sent[0].key, "AsecretToken12");
    assert.match(sent[0].body.message, /Today \(2\)[\s\S]*08:20 \*\*HOME-1\*\* Dentist[\s\S]*Overdue \(1\)/);
    assert.equal(sent[0].body.priority, 8, "a digest with overdue tickets is high priority");
    assert.match(sent[0].body.title, /overdue/);
    assert.match(sent[1].body.title, /08:20 Dentist/);

    // Moving the ticket's time reminds again when the new time comes.
    core.updateTicket(ctx, later.key, { time: "08:15" });
    await runReminders(db, now);
    assert.match(got.at(-1)!.body.title, /08:15 Call mum/);
    assert.equal(got.length, 4);
  } finally {
    gotify.close();
  }
});

test("the digest is sent also when nothing is due, with the next days and the active sprint", () => {
  const db = openDb(":memory:");
  createUser(db, "alice", "correct horse");
  const ctx: core.Ctx = { db, userId: 1, actor: "alice" };
  core.createProject(ctx, "ROUT", "Routines");
  const today = localDate(new Date());
  core.createTicket(ctx, { project: "ROUT", title: "Water plants", due: addDays(today, 1), time: "13:00" });
  core.createTicket(ctx, { project: "ROUT", title: "Far away", due: addDays(today, 20) });
  const s = sprints.createSprint(ctx, { name: "Week 50", start: today, end: addDays(today, 6) });
  sprints.startSprint(ctx, String(s.id));
  const d = digest(ctx, today);
  assert.equal(d.overdue, false);
  assert.match(d.text, /^Nothing due today\./);
  assert.match(d.text, /Next 7 days \(1\)\*\*\n- 13:00 \*\*ROUT-1\*\* Water plants/);
  assert.doesNotMatch(d.text, /Far away/);
  assert.match(d.text, /\*\*Week 50\*\* until .*: 0 open, 0 done/);
  assert.match(digest(ctx, today, "http://100.64.0.10").text, /- 13:00 \[\*\*ROUT-1\*\*\]\(http:\/\/100\.64\.0\.10\/t\/ROUT-1\) Water plants/);
});
