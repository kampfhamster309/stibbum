import { listSprints } from "./sprints.ts";
import { getTicket, searchTickets, type Ctx } from "./tickets.ts";

/** Everything one user owns, as plain JSON (no password hash, no agent tokens). */
export function exportUser(ctx: Ctx, username: string) {
  const projects = ctx.db.prepare("SELECT key, name, archived, created_at FROM projects WHERE user_id = ? ORDER BY key").all(ctx.userId);
  const tickets = searchTickets(ctx, { status: "all", archived: true, order: "rank", limit: Number.MAX_SAFE_INTEGER }).tickets.map((t) => {
    const { comments, activity, attachments } = getTicket(ctx, t.key);
    return {
      key: t.key, project: t.project_key, type: t.type, title: t.title, description: t.description,
      status: t.status, priority: t.priority, due_date: t.due_date, due_time: t.due_time, repeat: t.repeat, estimate_minutes: t.estimate,
      parent: t.parent_key, sprint: t.sprint_name, labels: t.labels?.split(", ") ?? [],
      created_at: t.created_at, updated_at: t.updated_at, closed_at: t.closed_at,
      comments, activity, attachments: attachments.map(({ name, type, size }) => ({ name, type, size })),
    };
  });
  return {
    format: "stibbum-export-1",
    exported_at: new Date().toISOString(),
    username,
    projects,
    sprints: listSprints(ctx).map(({ id: _id, ...s }) => s),
    tickets,
  };
}
