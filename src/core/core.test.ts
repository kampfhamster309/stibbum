import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.ts";
import { addAgent, agentForToken, createUser, hashPassword, removeAgent, verifyPassword } from "./auth.ts";
import { UserError } from "./errors.ts";
import * as core from "./tickets.ts";

function setup() {
  const db = openDb(":memory:");
  createUser(db, "alice", "correct horse");
  createUser(db, "other", "battery staple");
  const ctx: core.Ctx = { db, userId: 1, actor: "alice" };
  const otherCtx: core.Ctx = { db, userId: 2, actor: "other" };
  core.createProject(ctx, "home", "Home");
  return { db, ctx, otherCtx };
}

test("passwords hash and verify", () => {
  const h = hashPassword("s3cret-pass");
  assert.ok(verifyPassword("s3cret-pass", h));
  assert.ok(!verifyPassword("wrong-pass", h));
});

test("agent tokens resolve to their user and stop working when removed", () => {
  const { db } = setup();
  const token = addAgent(db, "alice", "@Scout");
  assert.deepEqual(agentForToken(db, token), { userId: 1, name: "scout" });
  assert.equal(agentForToken(db, token + "x"), undefined);
  removeAgent(db, "alice", "scout");
  assert.equal(agentForToken(db, token), undefined);
});

test("tickets get per-project numbers, defaults and sub-tickets", () => {
  const { ctx } = setup();
  const epic = core.createTicket(ctx, { project: "HOME", title: "Move flat", type: "Epic" });
  const sub = core.createTicket(ctx, { project: "home", title: "Book van", parent: "home-1", priority: "urgent", due: "2026-12-24", labels: ["@scout", " errand "] });
  assert.equal(epic.key, "HOME-1");
  assert.equal(sub.key, "HOME-2");
  assert.equal(epic.status, "backlog");
  assert.equal(sub.priority, "high");
  assert.equal(sub.parent_key, "HOME-1");
  assert.equal(sub.labels, "@scout, errand");
  assert.deepEqual(core.getTicket(ctx, "HOME-1").children.map((c) => c.key), ["HOME-2"]);
});

test("status changes are normalized, logged and set closed_at", () => {
  const { ctx, db } = setup();
  core.createTicket(ctx, { project: "HOME", title: "Fix tap" });
  const { ticket, changes } = core.updateTicket(ctx, "HOME-1", { status: "In Progress" });
  assert.equal(ticket.status, "in_progress");
  assert.deepEqual(changes, ["status: backlog → in_progress"]);
  assert.ok(core.updateTicket(ctx, "HOME-1", { status: "completed" }).ticket.closed_at);
  assert.equal(core.updateTicket(ctx, "HOME-1", { status: "todo" }).ticket.closed_at, null);
  assert.equal(core.updateTicket(ctx, "HOME-1", { status: "todo" }).changes.length, 0);
  const n = db.prepare("SELECT count(*) AS n FROM activity WHERE action = 'updated'").get() as { n: number };
  assert.equal(n.n, 3);
});

test("a ticket cannot become its own ancestor", () => {
  const { ctx } = setup();
  core.createTicket(ctx, { project: "HOME", title: "A" });
  core.createTicket(ctx, { project: "HOME", title: "B", parent: "HOME-1" });
  assert.throws(() => core.updateTicket(ctx, "HOME-1", { parent: "HOME-2" }), UserError);
  assert.throws(() => core.updateTicket(ctx, "HOME-1", { parent: "HOME-1" }), UserError);
  assert.equal(core.updateTicket(ctx, "HOME-2", { parent: "none" }).ticket.parent_id, null);
});

test("bad input gives readable errors", () => {
  const { ctx } = setup();
  assert.throws(() => core.createTicket(ctx, { project: "NOPE", title: "x" }), /Existing projects: HOME/);
  assert.throws(() => core.createTicket(ctx, { project: "HOME", title: "x", status: "sleeping" }), /Use one of/);
  assert.throws(() => core.createTicket(ctx, { project: "HOME", title: "x", due: "2026-02-30" }), /YYYY-MM-DD/);
  assert.throws(() => core.findTicket(ctx, "twelve"), /PROJECT-NUMBER/);
});

test("due dates accept today and tomorrow", () => {
  const today = new Date(2026, 11, 31);
  assert.equal(core.normDue("today", today), "2026-12-31");
  assert.equal(core.normDue("tomorrow", today), "2027-01-01");
  assert.equal(core.normDue("none"), null);
});

test("search filters by open status, label, text and parent", () => {
  const { ctx } = setup();
  core.createTicket(ctx, { project: "HOME", title: "Buy milk", labels: ["@scout"] });
  core.createTicket(ctx, { project: "HOME", title: "Pay rent", status: "done" });
  core.createTicket(ctx, { project: "HOME", title: "Paint wall", description: "the milk-white one", parent: "HOME-1" });
  const keys = (f: core.Filters) => core.searchTickets(ctx, f).tickets.map((t) => t.key).sort();
  assert.deepEqual(keys({}), ["HOME-1", "HOME-3"]);
  assert.deepEqual(keys({ status: "all" }), ["HOME-1", "HOME-2", "HOME-3"]);
  assert.deepEqual(keys({ label: "@SCOUT" }), ["HOME-1"]);
  assert.deepEqual(keys({ query: "milk" }), ["HOME-1", "HOME-3"]);
  assert.deepEqual(keys({ query: "home-2", status: "all" }), ["HOME-2"]);
  assert.deepEqual(keys({ parent: "HOME-1" }), ["HOME-3"]);
  assert.equal(core.searchTickets(ctx, { limit: 1 }).more, true);
});

test("users cannot see each other's data", () => {
  const { ctx, otherCtx } = setup();
  core.createTicket(ctx, { project: "HOME", title: "Private" });
  assert.deepEqual(core.listProjects(otherCtx), []);
  assert.throws(() => core.findTicket(otherCtx, "HOME-1"), /not found/);
  assert.equal(core.searchTickets(otherCtx, { status: "all" }).tickets.length, 0);
  // Same key in another user's space is a separate project with its own numbering.
  core.createProject(otherCtx, "HOME", "Their home");
  assert.equal(core.createTicket(otherCtx, { project: "HOME", title: "Theirs" }).key, "HOME-1");
  assert.equal(core.getTicket(ctx, "HOME-1").ticket.title, "Private");
});

test("delete tickets, comments and projects; archive hides a project", () => {
  const db = openDb(":memory:");
  createUser(db, "alice", "correct horse");
  createUser(db, "other", "battery staple");
  const ctx: core.Ctx = { db, userId: 1, actor: "alice" };
  const other: core.Ctx = { db, userId: 2, actor: "other" };
  core.createProject(ctx, "HOME", "Home");
  core.createProject(ctx, "OLD", "Old stuff");
  const parent = core.createTicket(ctx, { project: "HOME", title: "Move", type: "errand" });
  const child = core.createTicket(ctx, { project: "OLD", title: "Pack boxes", parent: parent.key });
  assert.throws(() => core.deleteTicket(ctx, parent.key), /1 sub-ticket/);

  core.addComment(ctx, child.key, "zebra note");
  const commentId = core.getTicket(ctx, child.key).comments[0].id;
  assert.throws(() => core.deleteComment(other, commentId), /not found/);
  core.deleteComment(ctx, commentId);
  assert.equal(core.searchTickets(ctx, { query: "zebra" }).tickets.length, 0);

  core.archiveProject(ctx, "OLD", true);
  assert.deepEqual(core.listProjects(ctx).map((p) => p.key), ["HOME"]);
  assert.equal(core.searchTickets(ctx, {}).tickets.length, 1);
  assert.equal(core.searchTickets(ctx, { project: "OLD" }).tickets.length, 1);

  assert.throws(() => core.deleteProject(ctx, "OLD", "nope"), /Type OLD/);
  assert.throws(() => core.deleteProject(other, "OLD", "OLD"), /No project/);
  core.deleteProject(ctx, "OLD", "old");
  core.deleteTicket(ctx, parent.key);
  assert.equal(core.searchTickets(ctx, { status: "all", archived: true }).tickets.length, 0);
});
