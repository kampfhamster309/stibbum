import type { DatabaseSync } from "node:sqlite";
import { now, tx } from "../db.ts";
import { addDays, estimateLabel, firstDue, isClear, localDate, nextDue, normDue, normEstimate, normRepeat, normTime, repeatAndTime, repeatLabel } from "./dates.ts";
import { UserError } from "./errors.ts";
import { findSprint } from "./sprints.ts";

export { normDue };

/** Who is acting: every query is scoped to userId; actor is recorded in the activity log ("alice" or "@scout"). */
export type Ctx = { db: DatabaseSync; userId: number; actor: string };

export const STATUSES = ["backlog", "todo", "in_progress", "blocked", "done", "cancelled"];
export const TYPES = ["epic", "story", "task", "bug", "chore", "idea", "habit", "appointment", "errand", "shopping"];
export const PRIORITIES = ["low", "medium", "high"];
const CLOSED = ["done", "cancelled"];

// Local models paraphrase: accept the common synonyms instead of failing the call.
const STATUS_ALIASES: Record<string, string> = {
  open: "todo", to_do: "todo", doing: "in_progress", started: "in_progress", wip: "in_progress", progress: "in_progress",
  complete: "done", completed: "done", closed: "done", finished: "done", resolved: "done", canceled: "cancelled",
};
const TYPE_ALIASES: Record<string, string> = {
  subtask: "task", sub_task: "task", todo: "task", feature: "story", issue: "bug",
  meeting: "appointment", event: "appointment", routine: "habit", groceries: "shopping", purchase: "shopping", buy: "shopping",
};
const PRIORITY_ALIASES: Record<string, string> = { normal: "medium", med: "medium", urgent: "high", critical: "high", highest: "high", lowest: "low" };

function pick(value: string, allowed: string[], aliases: Record<string, string>, what: string): string {
  const v = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const result = aliases[v] ?? v;
  if (!allowed.includes(result)) throw new UserError(`Unknown ${what} "${value}". Use one of: ${allowed.join(", ")}.`);
  return result;
}
export const normStatus = (s: string) => pick(s, STATUSES, STATUS_ALIASES, "status");
export const normType = (s: string) => pick(s, TYPES, TYPE_ALIASES, "type");
export const normPriority = (s: string) => pick(s, PRIORITIES, PRIORITY_ALIASES, "priority");

export type Ticket = {
  id: number; key: string; project_key: string; type: string; title: string; description: string;
  status: string; priority: string; due_date: string | null; due_time: string | null; reminded: string | null; parent_id: number | null;
  parent_key: string | null; parent_title: string | null; labels: string | null;
  sprint_id: number | null; sprint_name: string | null; rank: number; repeat: string | null; estimate: number | null;
  created_at: string; updated_at: string; closed_at: string | null;
};

const SELECT = `
  SELECT t.id, p.key || '-' || t.number AS key, p.key AS project_key, t.type, t.title, t.description,
         t.status, t.priority, t.due_date, t.due_time, t.reminded, t.parent_id, t.created_at, t.updated_at, t.closed_at,
         t.sprint_id, s.name AS sprint_name, t.rank, t.repeat, t.estimate,
         pp.key || '-' || par.number AS parent_key, par.title AS parent_title,
         (SELECT group_concat(name, ', ') FROM (SELECT l.name FROM ticket_labels tl JOIN labels l ON l.id = tl.label_id
           WHERE tl.ticket_id = t.id ORDER BY l.name)) AS labels
  FROM tickets t
  JOIN projects p ON p.id = t.project_id
  LEFT JOIN tickets par ON par.id = t.parent_id
  LEFT JOIN projects pp ON pp.id = par.project_id
  LEFT JOIN sprints s ON s.id = t.sprint_id`;

const ORDER = `
  ORDER BY CASE t.status WHEN 'in_progress' THEN 0 WHEN 'blocked' THEN 1 WHEN 'todo' THEN 2 WHEN 'backlog' THEN 3 ELSE 4 END,
           t.due_date IS NULL, t.due_date,
           CASE t.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
           p.key, t.number`;

const RANK_ORDER = "ORDER BY t.rank, t.id";
const DUE_ORDER = "ORDER BY t.due_date, t.due_time IS NULL, t.due_time, CASE t.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, p.key, t.number";

// ---- projects ----

export function listProjects(ctx: Ctx, archived = false) {
  return ctx.db.prepare(`
    SELECT p.key, p.name, p.hidden_statuses AS hidden,
      (SELECT count(*) FROM tickets t WHERE t.project_id = p.id AND t.status NOT IN ('done','cancelled')) AS open
    FROM projects p WHERE p.user_id = ? AND p.archived = ? ORDER BY p.key`,
  ).all(ctx.userId, archived ? 1 : 0) as { key: string; name: string; hidden: string; open: number }[];
}

/** Columns a project's board can hide; done stays so finished work is always visible. */
export const HIDEABLE = ["backlog", "todo", "in_progress", "blocked"];

export function setHiddenStatuses(ctx: Ctx, key: string, statuses: string[]) {
  const hidden = [...new Set(statuses.map(normStatus))];
  const bad = hidden.find((s) => !HIDEABLE.includes(s));
  if (bad) throw new UserError(`The ${bad} column cannot be hidden.`);
  ctx.db.prepare("UPDATE projects SET hidden_statuses = ? WHERE id = ?").run(hidden.join(","), projectId(ctx, key));
}

/** Archived projects leave the lists, pickers and boards; their tickets stay and are found by key. */
export function archiveProject(ctx: Ctx, key: string, archived: boolean) {
  ctx.db.prepare("UPDATE projects SET archived = ? WHERE id = ?").run(archived ? 1 : 0, projectId(ctx, key));
}

/** Deletes the project with all its tickets; `confirm` must repeat the key. */
export function deleteProject(ctx: Ctx, key: string, confirm: string) {
  const id = projectId(ctx, key);
  if (confirm.trim().toUpperCase() !== key.trim().toUpperCase()) throw new UserError(`Type ${key.toUpperCase()} to confirm deleting the project.`);
  tx(ctx.db, () => {
    // Sub-tickets in other projects would otherwise point at a deleted parent.
    ctx.db.prepare("UPDATE tickets SET parent_id = NULL WHERE parent_id IN (SELECT id FROM tickets WHERE project_id = ?)").run(id);
    ctx.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  });
}

export function createProject(ctx: Ctx, key: string, name: string) {
  key = key.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(key)) throw new UserError("Project key: 2-10 letters or digits, starting with a letter (e.g. HOME).");
  if (!name.trim()) throw new UserError("Project name must not be empty.");
  if (ctx.db.prepare("SELECT 1 FROM projects WHERE user_id = ? AND key = ?").get(ctx.userId, key)) {
    throw new UserError(`Project ${key} already exists.`);
  }
  ctx.db.prepare("INSERT INTO projects (user_id, key, name, created_at) VALUES (?, ?, ?, ?)").run(ctx.userId, key, name.trim(), now());
  return { key, name: name.trim() };
}

function projectId(ctx: Ctx, key: string): number {
  const row = ctx.db.prepare("SELECT id FROM projects WHERE user_id = ? AND key = ?").get(ctx.userId, key.trim()) as { id: number } | undefined;
  if (row) return row.id;
  const keys = listProjects(ctx).map((p) => p.key);
  throw new UserError(`No project "${key}". Existing projects: ${keys.join(", ") || "none, create one first"}.`);
}

// ---- tickets ----

export function findTicket(ctx: Ctx, ref: string): Ticket {
  const m = ref.trim().match(/^([A-Za-z][A-Za-z0-9]*)-(\d+)$/);
  if (!m) throw new UserError(`"${ref}" is not a ticket id. Use PROJECT-NUMBER, e.g. HOME-12.`);
  const row = ctx.db.prepare(`${SELECT} WHERE p.user_id = ? AND p.key = ? AND t.number = ?`).get(ctx.userId, m[1], Number(m[2]));
  if (!row) throw new UserError(`Ticket ${ref.toUpperCase()} not found.`);
  return row as Ticket;
}

function ticketById(ctx: Ctx, id: number): Ticket {
  return ctx.db.prepare(`${SELECT} WHERE t.id = ?`).get(id) as Ticket;
}

function log(ctx: Ctx, ticketId: number, action: string, detail: string | null = null) {
  ctx.db.prepare("INSERT INTO activity (ticket_id, actor, action, detail, at) VALUES (?, ?, ?, ?, ?)").run(ticketId, ctx.actor, action, detail, now());
}

const cleanLabels = (names: string[] = []) => [...new Set(names.map((n) => n.trim()).filter(Boolean))];

function addLabels(ctx: Ctx, ticketId: number, names: string[]) {
  for (const name of names) {
    ctx.db.prepare("INSERT OR IGNORE INTO labels (user_id, name) VALUES (?, ?)").run(ctx.userId, name);
    ctx.db.prepare(`INSERT OR IGNORE INTO ticket_labels (ticket_id, label_id)
      SELECT ?, id FROM labels WHERE user_id = ? AND name = ?`).run(ticketId, ctx.userId, name);
  }
}

function removeLabels(ctx: Ctx, ticketId: number, names: string[]) {
  for (const name of names) {
    ctx.db.prepare(`DELETE FROM ticket_labels WHERE ticket_id = ?
      AND label_id IN (SELECT id FROM labels WHERE user_id = ? AND name = ?)`).run(ticketId, ctx.userId, name);
  }
}

function sprintId(ctx: Ctx, ref: string): number | null {
  if (isClear(ref)) return null;
  const s = findSprint(ctx, ref);
  if (s.state === "closed") throw new UserError(`${s.name} is closed. Use an active or planned sprint.`);
  return s.id;
}

/** New tickets go to the bottom of the manual order. */
function nextRank(ctx: Ctx): number {
  const row = ctx.db.prepare("SELECT max(t.rank) AS r FROM tickets t JOIN projects p ON p.id = t.project_id WHERE p.user_id = ?")
    .get(ctx.userId) as { r: number | null };
  return (row.r ?? 0) + 1;
}

export type NewTicket = {
  project: string; title: string; type?: string; description?: string; parent?: string;
  priority?: string; due?: string; time?: string; status?: string; labels?: string[]; sprint?: string; repeat?: string; estimate?: string;
};

export function createTicket(ctx: Ctx, input: NewTicket): Ticket {
  const title = input.title.trim();
  if (!title) throw new UserError("Title must not be empty.");
  const pid = projectId(ctx, input.project);
  const parent = input.parent && !isClear(input.parent) ? findTicket(ctx, input.parent) : null;
  const status = input.status ? normStatus(input.status) : "backlog";
  const sprint = input.sprint ? sprintId(ctx, input.sprint) : null;
  const rt = input.repeat ? repeatAndTime(input.repeat) : null;
  const repeat = rt?.repeat ?? null;
  const time = input.time ? normTime(input.time) : rt?.time ?? null;
  // A repeating ticket or one with a time needs a date: default to today (or the next listed weekday).
  const today = localDate(new Date());
  const due = input.due ? normDue(input.due) : repeat ? firstDue(repeat, today) : time ? today : null;
  const estimate = input.estimate ? normEstimate(input.estimate) : null;
  const at = now();
  checkLimits(ctx, null, status, sprint);
  return tx(ctx.db, () => {
    const { number } = ctx.db.prepare("UPDATE projects SET next_number = next_number + 1 WHERE id = ? RETURNING next_number - 1 AS number")
      .get(pid) as { number: number };
    const { id } = ctx.db.prepare(`
      INSERT INTO tickets (project_id, number, parent_id, type, title, description, status, priority, due_date,
                           created_at, updated_at, closed_at, sprint_id, rank, repeat, estimate, due_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(
      pid, number, parent?.id ?? null,
      input.type ? normType(input.type) : "task",
      title, input.description?.trim() ?? "", status,
      input.priority ? normPriority(input.priority) : "medium",
      due,
      at, at, CLOSED.includes(status) ? at : null, sprint, nextRank(ctx), repeat, estimate, due ? time : null,
    ) as { id: number };
    addLabels(ctx, id, cleanLabels(input.labels));
    log(ctx, id, "created");
    return ticketById(ctx, id);
  });
}

export type TicketPatch = {
  title?: string; description?: string; status?: string; type?: string; priority?: string;
  due?: string; time?: string; parent?: string; sprint?: string; repeat?: string; estimate?: string; add_labels?: string[]; remove_labels?: string[];
};

/** Apply the given fields; returns the updated ticket and a human-readable list of changes. */
export function updateTicket(ctx: Ctx, ref: string, patch: TicketPatch): { ticket: Ticket; changes: string[] } {
  const t = findTicket(ctx, ref);
  if (patch.repeat !== undefined) {
    // "every tuesday at 19:00" sets the time as well.
    const rt = repeatAndTime(patch.repeat);
    patch = { ...patch, repeat: rt.repeat ?? "none", time: patch.time ?? rt.time ?? undefined };
  }
  const set: Record<string, string | number | null> = {};
  const changes: string[] = [];
  const change = (field: string, from: string | null, to: string | null, label = field) => {
    if (from === to) return;
    set[field] = to;
    changes.push(`${label}: ${from ?? "none"} → ${to ?? "none"}`);
  };

  if (patch.title !== undefined) {
    if (!patch.title.trim()) throw new UserError("Title must not be empty.");
    if (patch.title.trim() !== t.title) { set.title = patch.title.trim(); changes.push("title changed"); }
  }
  if (patch.description !== undefined && patch.description.trim() !== t.description) {
    set.description = patch.description.trim();
    changes.push("description changed");
  }
  if (patch.status !== undefined) {
    const status = normStatus(patch.status);
    change("status", t.status, status);
    if (status !== t.status) set.closed_at = CLOSED.includes(status) ? now() : null;
  }
  if (patch.type !== undefined) change("type", t.type, normType(patch.type));
  if (patch.priority !== undefined) change("priority", t.priority, normPriority(patch.priority));
  if (patch.due !== undefined) change("due_date", t.due_date, normDue(patch.due), "due");
  if (patch.time !== undefined) {
    const time = normTime(patch.time);
    if (time && set.due_date === undefined && !t.due_date) {
      // With a repeat in the same change, start on its first day (e.g. the next saturday), not today.
      const r = patch.repeat ? normRepeat(patch.repeat) : t.repeat;
      change("due_date", null, firstDue(r ?? "1d", localDate(new Date())), "due");
    }
    change("due_time", t.due_time, time, "time");
  }
  // No date, no time.
  if (set.due_date === null && t.due_time && set.due_time === undefined) change("due_time", t.due_time, null, "time");
  if (patch.parent !== undefined) {
    const parent = isClear(patch.parent) ? null : findTicket(ctx, patch.parent);
    // Walk up from the new parent: reaching this ticket would create a loop.
    for (let p = parent; p; p = p.parent_id ? ticketById(ctx, p.parent_id) : null) {
      if (p.id === t.id) throw new UserError(`${parent!.key} is ${t.key} itself or one of its sub-tickets; it cannot be the parent.`);
    }
    if ((parent?.id ?? null) !== t.parent_id) {
      set.parent_id = parent?.id ?? null;
      changes.push(`parent: ${t.parent_key ?? "none"} → ${parent?.key ?? "none"}`);
    }
  }
  if (patch.sprint !== undefined) {
    const id = sprintId(ctx, patch.sprint);
    if (id !== t.sprint_id) {
      set.sprint_id = id;
      changes.push(`sprint: ${t.sprint_name ?? "none"} → ${id === null ? "none" : findSprint(ctx, String(id)).name}`);
    }
  }
  if (patch.repeat !== undefined) {
    const r = normRepeat(patch.repeat);
    if (r !== t.repeat) {
      set.repeat = r;
      changes.push(`repeat: ${t.repeat ? repeatLabel(t.repeat) : "none"} → ${r ? repeatLabel(r) : "none"}`);
      if (r && !t.due_date && set.due_date === undefined) change("due_date", null, firstDue(r, localDate(new Date())), "due");
    }
  }
  if (patch.estimate !== undefined) {
    const e = normEstimate(patch.estimate);
    if (e !== t.estimate) {
      set.estimate = e;
      changes.push(`estimate: ${t.estimate ? estimateLabel(t.estimate) : "none"} → ${e ? estimateLabel(e) : "none"}`);
    }
  }
  const add = cleanLabels(patch.add_labels);
  const remove = cleanLabels(patch.remove_labels);
  if (add.length) changes.push(`labels added: ${add.join(", ")}`);
  if (remove.length) changes.push(`labels removed: ${remove.join(", ")}`);

  if (changes.length === 0) return { ticket: t, changes };
  checkLimits(ctx, t, (set.status as string | undefined) ?? t.status, set.sprint_id !== undefined ? set.sprint_id as number | null : t.sprint_id);
  return tx(ctx.db, () => {
    const cols = Object.keys(set);
    ctx.db.prepare(`UPDATE tickets SET ${[...cols, "updated_at"].map((c) => `${c} = ?`).join(", ")} WHERE id = ?`)
      .run(...cols.map((c) => set[c]), now(), t.id);
    addLabels(ctx, t.id, add);
    removeLabels(ctx, t.id, remove);
    log(ctx, t.id, "updated", changes.join("; "));
    let ticket = ticketById(ctx, t.id);
    if (ticket.status === "done" && t.status !== "done" && ticket.repeat) {
      const next = spawnNext(ctx, ticket);
      changes.push(`next occurrence: ${next.key} due ${next.due_date}`);
      ticket = ticketById(ctx, t.id);
    }
    return { ticket, changes };
  });
}

/**
 * The sprint for the next occurrence of a ticket that was in a sprint: the same one while the due date is
 * within it, else the open sprint whose dates contain the due date, else none (backlog). Full sprints are skipped.
 */
function nextSprint(ctx: Ctx, sprintId: number | null, due: string): string | undefined {
  if (sprintId === null) return undefined;
  const row = ctx.db.prepare(`SELECT id FROM sprints WHERE user_id = ? AND state != 'closed'
      AND ((id = ? AND end_date >= ?) OR (start_date <= ? AND end_date >= ?))
      AND (max_tickets IS NULL OR (SELECT count(*) FROM tickets WHERE sprint_id = sprints.id AND status != 'cancelled') < max_tickets)
    ORDER BY id = ? DESC, state = 'active' DESC, start_date LIMIT 1`).get(ctx.userId, sprintId, due, due, due, sprintId) as { id: number } | undefined;
  return row ? String(row.id) : undefined;
}

/** A limit from a form or a tool: empty, "none" or 0 is no limit. */
export function normLimit(v: string | undefined): number | null {
  const x = v?.trim() ?? "";
  if (!x || isClear(x) || x === "0") return null;
  if (!/^\d+$/.test(x) || Number(x) > 1000) throw new UserError(`"${v}" is not a limit. Use a whole number like 3, or nothing for no limit.`);
  return Number(x);
}

export function wipLimit(ctx: Ctx): number | null {
  return (ctx.db.prepare("SELECT wip_limit FROM users WHERE id = ?").get(ctx.userId) as { wip_limit: number | null }).wip_limit;
}

export function setWipLimit(ctx: Ctx, limit: string) {
  ctx.db.prepare("UPDATE users SET wip_limit = ? WHERE id = ?").run(normLimit(limit), ctx.userId);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Refuse to go past the user's in-progress limit or a sprint's ticket limit. `t` is the ticket before the change, null when new. */
function checkLimits(ctx: Ctx, t: Ticket | null, status: string, sprint: number | null) {
  if (status === "in_progress" && t?.status !== "in_progress") {
    const wip_limit = wipLimit(ctx);
    const busy = wip_limit === null ? [] : ctx.db.prepare(`SELECT p.key || '-' || t.number AS key FROM tickets t JOIN projects p ON p.id = t.project_id
      WHERE p.user_id = ? AND t.status = 'in_progress'`).all(ctx.userId) as { key: string }[];
    if (wip_limit !== null && busy.length >= wip_limit) {
      throw new UserError(`At most ${plural(wip_limit, "ticket")} can be in progress at once (now: ${busy.map((b) => b.key).join(", ")}). Finish one, or move it to blocked or todo, first.`);
    }
  }
  if (sprint !== null && status !== "cancelled" && (sprint !== t?.sprint_id || t.status === "cancelled")) {
    const s = ctx.db.prepare(`SELECT name, max_tickets, (SELECT count(*) FROM tickets WHERE sprint_id = sprints.id AND status != 'cancelled') AS n
      FROM sprints WHERE id = ?`).get(sprint) as { name: string; max_tickets: number | null; n: number };
    if (s.max_tickets !== null && s.n >= s.max_tickets) {
      throw new UserError(`${s.name} is full: it allows ${plural(s.max_tickets, "ticket")} and has ${s.n}. Take one out or raise its limit first.`);
    }
  }
}

/** Completing a repeating ticket: create the next occurrence, which takes over the recurrence. */
function spawnNext(ctx: Ctx, done: Ticket): Ticket {
  const labels = done.labels?.split(", ") ?? [];
  const due = nextDue(done.due_date, done.repeat!, localDate(new Date()));
  const next = createTicket(ctx, {
    project: done.project_key, title: done.title, type: done.type, description: done.description,
    parent: done.parent_key ?? undefined, priority: done.priority, status: "todo", labels,
    due, repeat: done.repeat!, sprint: nextSprint(ctx, done.sprint_id, due),
    estimate: done.estimate ? String(done.estimate) : undefined, time: done.due_time ?? undefined,
  });
  ctx.db.prepare("UPDATE tickets SET repeat = NULL WHERE id = ?").run(done.id);
  log(ctx, done.id, "repeated", `next occurrence ${next.key}`);
  return next;
}

export type Filters = {
  query?: string; project?: string; status?: string; label?: string; type?: string; parent?: string;
  /** A sprint ref, or "none" for tickets in no sprint (the backlog). */
  sprint?: string;
  /** "overdue", "today", "week" (today and the next 6 days), "any" (has a due date) or a date (due by then). */
  due?: string;
  /** "rank" for the manual board order; default sorts by status, due date and priority. */
  order?: "rank";
  /** Include tickets of archived projects (always included when a project is given). */
  archived?: boolean;
  limit?: number;
};

/** Without status, only open tickets are returned; status "all" returns everything. */
export function searchTickets(ctx: Ctx, f: Filters = {}): { tickets: Ticket[]; more: boolean } {
  const where = ["p.user_id = ?"];
  const args: (string | number)[] = [ctx.userId];
  const status = f.status?.trim().toLowerCase() || "open";
  if (status === "open") where.push("t.status NOT IN ('done','cancelled')");
  else if (status !== "all") { where.push("t.status = ?"); args.push(normStatus(status)); }
  if (f.project) { where.push("t.project_id = ?"); args.push(projectId(ctx, f.project)); }
  else if (!f.archived) where.push("p.archived = 0");
  if (f.type) { where.push("t.type = ?"); args.push(normType(f.type)); }
  if (f.parent) { where.push("t.parent_id = ?"); args.push(findTicket(ctx, f.parent).id); }
  if (f.sprint) {
    if (isClear(f.sprint)) where.push("t.sprint_id IS NULL");
    else { where.push("t.sprint_id = ?"); args.push(findSprint(ctx, f.sprint).id); }
  }
  if (f.label) {
    where.push(`EXISTS (SELECT 1 FROM ticket_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.ticket_id = t.id AND l.name = ?)`);
    args.push(f.label.trim());
  }
  if (f.due?.trim()) {
    const today = localDate(new Date());
    const d = f.due.trim().toLowerCase();
    if (d === "overdue") { where.push("t.due_date < ?"); args.push(today); }
    else if (d === "today") { where.push("t.due_date = ?"); args.push(today); }
    else if (d === "week") { where.push("t.due_date BETWEEN ? AND ?"); args.push(today, addDays(today, 6)); }
    else if (d === "any") where.push("t.due_date IS NOT NULL");
    else {
      const by = normDue(d);
      if (!by) throw new UserError(`Invalid due filter "${f.due}". Use overdue, today, week, any or YYYY-MM-DD.`);
      where.push("t.due_date <= ?");
      args.push(by);
    }
  }
  if (f.query?.trim()) {
    // Every word must match (as a prefix) in title, description or comments; an exact ticket id also matches.
    const words = f.query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    const match = words.map((w) => `"${w}"*`).join(" ");
    where.push(`(${match ? "t.id IN (SELECT rowid FROM ticket_search WHERE ticket_search MATCH ?) OR " : ""}(p.key || '-' || t.number) = ? COLLATE NOCASE)`);
    if (match) args.push(match);
    args.push(f.query.trim());
  }
  const limit = f.limit ?? 50;
  const rows = ctx.db.prepare(`${SELECT} WHERE ${where.join(" AND ")} ${f.order === "rank" ? RANK_ORDER : f.due ? DUE_ORDER : ORDER} LIMIT ?`).all(...args, limit + 1) as Ticket[];
  return { tickets: rows.slice(0, limit), more: rows.length > limit };
}

export type Comment = { id: number; author: string; body: string; created_at: string };

export type Activity = { actor: string; action: string; detail: string | null; at: string };

export function getTicket(ctx: Ctx, ref: string) {
  const ticket = findTicket(ctx, ref);
  const children = ctx.db.prepare(`${SELECT} WHERE t.parent_id = ? ORDER BY t.id`).all(ticket.id) as Ticket[];
  const comments = ctx.db.prepare("SELECT id, author, body, created_at FROM comments WHERE ticket_id = ? ORDER BY id").all(ticket.id) as Comment[];
  const activity = ctx.db.prepare("SELECT actor, action, detail, at FROM activity WHERE ticket_id = ? ORDER BY id DESC").all(ticket.id) as Activity[];
  const attachments = ctx.db.prepare("SELECT id, name, type, size FROM attachments WHERE ticket_id = ? ORDER BY id").all(ticket.id) as
    { id: number; name: string; type: string; size: number }[];
  return { ticket, children, comments, activity, attachments };
}

export function addComment(ctx: Ctx, ref: string, body: string): Ticket {
  const t = findTicket(ctx, ref);
  if (!body.trim()) throw new UserError("Comment must not be empty.");
  tx(ctx.db, () => {
    ctx.db.prepare("INSERT INTO comments (ticket_id, author, body, created_at) VALUES (?, ?, ?, ?)").run(t.id, ctx.actor, body.trim(), now());
    ctx.db.prepare("UPDATE tickets SET updated_at = ? WHERE id = ?").run(now(), t.id);
    log(ctx, t.id, "commented");
  });
  return t;
}

/** Deleting is web-only: agents cancel instead. A ticket with sub-tickets is refused so none get orphaned by accident. */
export function deleteTicket(ctx: Ctx, ref: string): Ticket {
  const t = findTicket(ctx, ref);
  const n = (ctx.db.prepare("SELECT count(*) AS n FROM tickets WHERE parent_id = ?").get(t.id) as { n: number }).n;
  if (n) throw new UserError(`${t.key} has ${n} sub-ticket${n === 1 ? "" : "s"}. Delete or move them first.`);
  ctx.db.prepare("DELETE FROM tickets WHERE id = ?").run(t.id);
  return t;
}

/** Returns the ticket the comment belonged to. */
export function deleteComment(ctx: Ctx, commentId: number): Ticket {
  const row = ctx.db.prepare(`SELECT c.ticket_id FROM comments c JOIN tickets t ON t.id = c.ticket_id JOIN projects p ON p.id = t.project_id
    WHERE c.id = ? AND p.user_id = ?`).get(commentId, ctx.userId) as { ticket_id: number } | undefined;
  if (!row) throw new UserError("Comment not found.");
  return tx(ctx.db, () => {
    ctx.db.prepare("DELETE FROM comments WHERE id = ?").run(commentId);
    log(ctx, row.ticket_id, "deleted a comment");
    return ticketById(ctx, row.ticket_id);
  });
}

/**
 * Drag and drop: optionally change status and sprint, and place the ticket between two neighbours
 * (ticket ids; either may be missing at the ends of a list).
 */
export function moveTicket(ctx: Ctx, ref: string, m: { status?: string; sprint?: string; prev?: string; next?: string }): Ticket {
  return tx(ctx.db, () => {
    const t = findTicket(ctx, ref);
    if (m.status !== undefined || m.sprint !== undefined) updateTicket(ctx, t.key, { status: m.status, sprint: m.sprint });
    const prev = m.prev ? findTicket(ctx, m.prev) : null;
    const next = m.next ? findTicket(ctx, m.next) : null;
    if (prev || next) {
      let rank = prev && next ? (prev.rank + next.rank) / 2 : prev ? prev.rank + 1 : next!.rank - 1;
      if (prev && next && (rank <= prev.rank || rank >= next.rank)) {
        // Floating point ran out of room between the neighbours: renumber this user's tickets and retry.
        const ids = ctx.db.prepare(`SELECT t.id FROM tickets t JOIN projects p ON p.id = t.project_id WHERE p.user_id = ? ${RANK_ORDER}`)
          .all(ctx.userId) as { id: number }[];
        ids.forEach(({ id }, i) => ctx.db.prepare("UPDATE tickets SET rank = ? WHERE id = ?").run(i + 1, id));
        return moveTicket(ctx, ref, { prev: m.prev, next: m.next });
      }
      ctx.db.prepare("UPDATE tickets SET rank = ? WHERE id = ?").run(rank, t.id);
    }
    return ticketById(ctx, t.id);
  });
}
