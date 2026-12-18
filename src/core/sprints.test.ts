import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.ts";
import { createUser } from "./auth.ts";
import { localDate, addDays } from "./dates.ts";
import { UserError } from "./errors.ts";
import * as sprints from "./sprints.ts";
import * as core from "./tickets.ts";

function setup() {
  const db = openDb(":memory:");
  createUser(db, "alice", "correct horse");
  createUser(db, "other", "battery staple");
  const ctx: core.Ctx = { db, userId: 1, actor: "alice" };
  core.createProject(ctx, "HOME", "Home");
  return { db, ctx, other: { db, userId: 2, actor: "other" } as core.Ctx };
}

test("new sprints default to consecutive weeks named Sprint N", () => {
  const { ctx } = setup();
  const today = localDate(new Date());
  const s1 = sprints.createSprint(ctx);
  const s2 = sprints.createSprint(ctx, { goal: "Second" });
  assert.deepEqual([s1.name, s1.start_date, s1.end_date], ["Sprint 1", today, addDays(today, 6)]);
  assert.deepEqual([s2.name, s2.start_date, s2.end_date, s2.goal], ["Sprint 2", addDays(today, 7), addDays(today, 13), "Second"]);
  assert.throws(() => sprints.createSprint(ctx, { name: "sprint 1" }), /already exists/);
  assert.throws(() => sprints.createSprint(ctx, { start: "2027-01-10", end: "2027-01-01" }), /before its start/);
});

test("only one sprint is active; refs resolve by name, active and next", () => {
  const { ctx } = setup();
  sprints.createSprint(ctx);
  sprints.createSprint(ctx);
  assert.throws(() => sprints.findSprint(ctx, "active"), /no active sprint/);
  assert.equal(sprints.findSprint(ctx, "next").name, "Sprint 1");
  sprints.startSprint(ctx, "Sprint 1");
  assert.equal(sprints.findSprint(ctx, "current").name, "Sprint 1");
  assert.equal(sprints.findSprint(ctx, "next").name, "Sprint 2");
  assert.throws(() => sprints.startSprint(ctx, "Sprint 2"), /still active/);
  assert.throws(() => sprints.findSprint(ctx, "Sprint 9"), /Open sprints: Sprint 1, Sprint 2/);
});

test("closing a sprint carries unfinished tickets over and keeps done ones", () => {
  const { ctx, db } = setup();
  sprints.createSprint(ctx);
  sprints.createSprint(ctx);
  sprints.startSprint(ctx, "Sprint 1");
  core.createTicket(ctx, { project: "HOME", title: "Done", sprint: "active", status: "done" });
  core.createTicket(ctx, { project: "HOME", title: "Open", sprint: "active" });
  core.createTicket(ctx, { project: "HOME", title: "Dropped", sprint: "active", status: "cancelled" });

  assert.throws(() => sprints.closeSprint(ctx, "Sprint 2", "none"), /only the active sprint/);
  const { sprint, moved } = sprints.closeSprint(ctx, "active", "next");
  assert.equal(moved, 1);
  assert.equal(sprint.state, "closed");
  assert.equal(core.findTicket(ctx, "HOME-1").sprint_name, "Sprint 1");
  assert.equal(core.findTicket(ctx, "HOME-2").sprint_name, "Sprint 2");
  assert.equal(core.findTicket(ctx, "HOME-3").sprint_name, "Sprint 1");
  const log = db.prepare("SELECT detail FROM activity WHERE detail LIKE 'sprint:%'").all() as { detail: string }[];
  assert.deepEqual(log.map((l) => l.detail), ["sprint: Sprint 1 → Sprint 2"]);
  assert.throws(() => core.updateTicket(ctx, "HOME-2", { sprint: "Sprint 1" }), /closed/);

  sprints.startSprint(ctx, "Sprint 2");
  sprints.closeSprint(ctx, "Sprint 2", "none");
  assert.equal(core.findTicket(ctx, "HOME-2").sprint_id, null);
});

test("deleting a planned sprint returns its tickets to the backlog", () => {
  const { ctx } = setup();
  sprints.createSprint(ctx);
  core.createTicket(ctx, { project: "HOME", title: "x", sprint: "Sprint 1" });
  sprints.deleteSprint(ctx, "Sprint 1");
  assert.equal(core.findTicket(ctx, "HOME-1").sprint_id, null);
  assert.deepEqual(core.searchTickets(ctx, { sprint: "none" }).tickets.map((t) => t.key), ["HOME-1"]);
});

test("moving places a ticket between its neighbours and can change status and sprint", () => {
  const { ctx } = setup();
  sprints.createSprint(ctx);
  for (const title of ["a", "b", "c"]) core.createTicket(ctx, { project: "HOME", title });
  const order = () => core.searchTickets(ctx, { order: "rank", status: "all" }).tickets.map((t) => t.title).join("");
  assert.equal(order(), "abc");
  core.moveTicket(ctx, "HOME-3", { prev: "HOME-1", next: "HOME-2" });
  assert.equal(order(), "acb");
  core.moveTicket(ctx, "HOME-1", { prev: "HOME-2" });
  assert.equal(order(), "cba");
  const t = core.moveTicket(ctx, "HOME-2", { status: "in_progress", sprint: "Sprint 1", next: "HOME-3" });
  assert.equal(order(), "bca");
  assert.equal(t.status, "in_progress");
  assert.equal(t.sprint_name, "Sprint 1");
});

test("ranks are renumbered when floating point runs out of room", () => {
  const { ctx } = setup();
  for (const title of ["a", "b", "c"]) core.createTicket(ctx, { project: "HOME", title });
  // Keep dropping c between a and b and then b between a and c: the gap halves every time.
  for (let i = 0; i < 80; i++) {
    core.moveTicket(ctx, "HOME-3", { prev: "HOME-1", next: "HOME-2" });
    core.moveTicket(ctx, "HOME-2", { prev: "HOME-1", next: "HOME-3" });
  }
  assert.equal(core.searchTickets(ctx, { order: "rank" }).tickets.map((t) => t.title).join(""), "abc");
});

test("sprints are per user", () => {
  const { ctx, other } = setup();
  sprints.createSprint(ctx);
  assert.deepEqual(sprints.listSprints(other), []);
  assert.throws(() => sprints.findSprint(other, "Sprint 1"), UserError);
  assert.equal(sprints.createSprint(other).name, "Sprint 1");
});
