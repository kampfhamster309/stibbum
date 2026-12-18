import { now, tx } from "../db.ts";
import { addDays, isClear, localDate, normDue } from "./dates.ts";
import { UserError } from "./errors.ts";
import type { Ctx } from "./tickets.ts";
import { normLimit, updateTicket } from "./tickets.ts";

export type Sprint = {
  id: number; name: string; goal: string; start_date: string; end_date: string;
  state: "planned" | "active" | "closed"; closed_at: string | null; open: number; done: number;
  /** At most this many (not cancelled) tickets, or null. */
  max_tickets: number | null;
  /** Estimated minutes of all (not cancelled) and of done tickets. */
  planned_minutes: number; done_minutes: number;
};

const SELECT = `
  SELECT s.id, s.name, s.goal, s.start_date, s.end_date, s.state, s.closed_at, s.max_tickets,
    (SELECT count(*) FROM tickets t WHERE t.sprint_id = s.id AND t.status NOT IN ('done','cancelled')) AS open,
    (SELECT count(*) FROM tickets t WHERE t.sprint_id = s.id AND t.status = 'done') AS done,
    (SELECT coalesce(sum(estimate), 0) FROM tickets t WHERE t.sprint_id = s.id AND t.status != 'cancelled') AS planned_minutes,
    (SELECT coalesce(sum(estimate), 0) FROM tickets t WHERE t.sprint_id = s.id AND t.status = 'done') AS done_minutes
  FROM sprints s`;

const ORDER = `ORDER BY CASE s.state WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END,
  CASE WHEN s.state = 'closed' THEN '' ELSE s.start_date END, s.end_date DESC`;

/** Active first, then planned by start date, then closed (newest first). */
export function listSprints(ctx: Ctx, state?: string): Sprint[] {
  const s = state?.trim().toLowerCase();
  if (s && !["planned", "active", "closed"].includes(s)) throw new UserError(`Unknown sprint state "${state}". Use planned, active or closed.`);
  return ctx.db.prepare(`${SELECT} WHERE s.user_id = ? ${s ? "AND s.state = ?" : ""} ${ORDER}`)
    .all(...(s ? [ctx.userId, s] : [ctx.userId])) as Sprint[];
}

/** A sprint by name or id, or "active" (also "current") or "next" (the earliest planned sprint). */
export function findSprint(ctx: Ctx, ref: string): Sprint {
  const r = ref.trim();
  const lower = r.toLowerCase();
  let row: unknown;
  if (lower === "active" || lower === "current") {
    row = ctx.db.prepare(`${SELECT} WHERE s.user_id = ? AND s.state = 'active'`).get(ctx.userId);
    if (!row) throw new UserError("There is no active sprint.");
  } else if (lower === "next") {
    row = ctx.db.prepare(`${SELECT} WHERE s.user_id = ? AND s.state = 'planned' ORDER BY s.start_date, s.id LIMIT 1`).get(ctx.userId);
    if (!row) throw new UserError("There is no planned sprint. Create one first.");
  } else {
    row = ctx.db.prepare(`${SELECT} WHERE s.user_id = ? AND (s.name = ? OR s.id = ?)`).get(ctx.userId, r, /^\d+$/.test(r) ? Number(r) : -1);
    if (!row) {
      const names = listSprints(ctx).filter((s) => s.state !== "closed").map((s) => s.name);
      throw new UserError(`No sprint "${ref}". Open sprints: ${names.join(", ") || "none"}. You can also use "active" or "next".`);
    }
  }
  return row as Sprint;
}

function checkDates(start: string, end: string) {
  if (end < start) throw new UserError(`Sprint end ${end} is before its start ${start}.`);
}

export type SprintInput = { name?: string; goal?: string; start?: string; end?: string; max_tickets?: string };

/** Defaults: named "Sprint N", starting after the latest sprint (or today), one week long. */
export function createSprint(ctx: Ctx, input: SprintInput = {}): Sprint {
  const latest = ctx.db.prepare("SELECT max(end_date) AS end FROM sprints WHERE user_id = ?").get(ctx.userId) as { end: string | null };
  const today = localDate(new Date());
  const afterLatest = latest.end ? addDays(latest.end, 1) : today;
  const start = (input.start && normDue(input.start)) || (afterLatest > today ? afterLatest : today);
  const end = (input.end && normDue(input.end)) || addDays(start, 6);
  checkDates(start, end);

  let name = input.name?.trim();
  if (!name) {
    const { n } = ctx.db.prepare("SELECT count(*) AS n FROM sprints WHERE user_id = ?").get(ctx.userId) as { n: number };
    for (let i = n + 1; ; i++) {
      name = `Sprint ${i}`;
      if (!ctx.db.prepare("SELECT 1 FROM sprints WHERE user_id = ? AND name = ?").get(ctx.userId, name)) break;
    }
  } else if (ctx.db.prepare("SELECT 1 FROM sprints WHERE user_id = ? AND name = ?").get(ctx.userId, name)) {
    throw new UserError(`A sprint named "${name}" already exists.`);
  }
  const { id } = ctx.db.prepare("INSERT INTO sprints (user_id, name, goal, start_date, end_date, max_tickets) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
    .get(ctx.userId, name, input.goal?.trim() ?? "", start, end, normLimit(input.max_tickets)) as { id: number };
  return findSprint(ctx, String(id));
}

export function updateSprint(ctx: Ctx, ref: string, input: SprintInput): Sprint {
  const s = findSprint(ctx, ref);
  const name = input.name?.trim() || s.name;
  if (name.toLowerCase() !== s.name.toLowerCase() && ctx.db.prepare("SELECT 1 FROM sprints WHERE user_id = ? AND name = ?").get(ctx.userId, name)) {
    throw new UserError(`A sprint named "${name}" already exists.`);
  }
  const start = (input.start && normDue(input.start)) || s.start_date;
  const end = (input.end && normDue(input.end)) || s.end_date;
  checkDates(start, end);
  // A lower limit than the sprint already holds is allowed: it only stops new tickets.
  ctx.db.prepare("UPDATE sprints SET name = ?, goal = ?, start_date = ?, end_date = ?, max_tickets = ? WHERE id = ?")
    .run(name, input.goal !== undefined ? input.goal.trim() : s.goal, start, end,
      input.max_tickets !== undefined ? normLimit(input.max_tickets) : s.max_tickets, s.id);
  return findSprint(ctx, String(s.id));
}

export function startSprint(ctx: Ctx, ref: string): Sprint {
  const s = findSprint(ctx, ref);
  if (s.state !== "planned") throw new UserError(`${s.name} is ${s.state}; only a planned sprint can be started.`);
  const active = listSprints(ctx, "active")[0];
  if (active) throw new UserError(`${active.name} is still active. Close it first.`);
  ctx.db.prepare("UPDATE sprints SET state = 'active' WHERE id = ?").run(s.id);
  return findSprint(ctx, String(s.id));
}

/** Close the active sprint; unfinished tickets move to `carryTo` (a planned sprint) or, with "none", to the backlog. */
export function closeSprint(ctx: Ctx, ref: string, carryTo: string): { sprint: Sprint; moved: number } {
  const s = findSprint(ctx, ref);
  if (s.state !== "active") throw new UserError(`${s.name} is ${s.state}; only the active sprint can be closed.`);
  const target = isClear(carryTo) ? null : findSprint(ctx, carryTo);
  if (target && target.state !== "planned") throw new UserError(`Unfinished tickets can only move to a planned sprint, not ${target.name}.`);
  return tx(ctx.db, () => {
    const open = ctx.db.prepare(`SELECT p.key || '-' || t.number AS key FROM tickets t JOIN projects p ON p.id = t.project_id
      WHERE t.sprint_id = ? AND t.status NOT IN ('done','cancelled')`).all(s.id) as { key: string }[];
    for (const t of open) updateTicket(ctx, t.key, { sprint: target ? String(target.id) : "none" });
    ctx.db.prepare("UPDATE sprints SET state = 'closed', closed_at = ? WHERE id = ?").run(now(), s.id);
    return { sprint: findSprint(ctx, String(s.id)), moved: open.length };
  });
}

/** Delete a planned sprint; its tickets go back to the backlog. Active and closed sprints are kept as history. */
export function deleteSprint(ctx: Ctx, ref: string) {
  const s = findSprint(ctx, ref);
  if (s.state !== "planned") throw new UserError(`${s.name} is ${s.state}; only planned sprints can be deleted.`);
  ctx.db.prepare("DELETE FROM sprints WHERE id = ?").run(s.id);
}
