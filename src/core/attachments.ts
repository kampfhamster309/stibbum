import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { now, tx } from "../db.ts";
import { UserError } from "./errors.ts";
import { findTicket, type Ctx, type Ticket } from "./tickets.ts";

export type Attachment = { id: number; ticket_id: number; name: string; type: string; size: number; created_at: string };

export const MAX_BYTES = 25 * 1024 * 1024;

/** Types a browser may show inline. Everything else (SVG and HTML included) is served as a download. */
export const INLINE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif", "application/pdf"];

const log = (ctx: Ctx, ticketId: number, action: string, detail: string) =>
  ctx.db.prepare("INSERT INTO activity (ticket_id, actor, action, detail, at) VALUES (?, ?, ?, ?, ?)").run(ticketId, ctx.actor, action, detail, now());

export function addAttachment(ctx: Ctx, dir: string, ref: string, file: { name: string; type: string; data: Uint8Array }): Ticket {
  const t = findTicket(ctx, ref);
  if (file.data.length === 0) throw new UserError("The file is empty.");
  if (file.data.length > MAX_BYTES) throw new UserError(`Files can be at most ${MAX_BYTES / 1024 / 1024} MB.`);
  // Keep a readable name for display only; the file on disk is named by id.
  const name = file.name.replace(/[\\/\x00-\x1f]/g, "_").slice(-120) || "file";
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type.toLowerCase() : "application/octet-stream";
  mkdirSync(dir, { recursive: true });
  tx(ctx.db, () => {
    const { id } = ctx.db.prepare("INSERT INTO attachments (ticket_id, name, type, size, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id")
      .get(t.id, name, type, file.data.length, now()) as { id: number };
    writeFileSync(join(dir, String(id)), file.data);
    log(ctx, t.id, "attached", name);
  });
  return t;
}

export function listAttachments(ctx: Ctx, ticketId: number): Attachment[] {
  return ctx.db.prepare("SELECT * FROM attachments WHERE ticket_id = ? ORDER BY id").all(ticketId) as Attachment[];
}

/** An attachment of one of this user's tickets, with its ticket key. */
export function getAttachment(ctx: Ctx, id: number): Attachment & { key: string } {
  const row = ctx.db.prepare(`SELECT a.*, p.key || '-' || t.number AS key FROM attachments a
    JOIN tickets t ON t.id = a.ticket_id JOIN projects p ON p.id = t.project_id WHERE a.id = ? AND p.user_id = ?`).get(id, ctx.userId);
  if (!row) throw new UserError("Attachment not found.");
  return row as Attachment & { key: string };
}

export function deleteAttachment(ctx: Ctx, dir: string, id: number): string {
  const a = getAttachment(ctx, id);
  tx(ctx.db, () => {
    ctx.db.prepare("DELETE FROM attachments WHERE id = ?").run(id);
    log(ctx, a.ticket_id, "removed attachment", a.name);
  });
  rmSync(join(dir, String(id)), { force: true });
  return a.key;
}

/** Remove files whose rows are gone: deleting a ticket or project cascades in the database only. */
export function pruneFiles(ctx: Ctx, dir: string) {
  let files: string[];
  try { files = readdirSync(dir); } catch { return; }
  const has = ctx.db.prepare("SELECT 1 FROM attachments WHERE id = ?");
  for (const f of files) if (/^\d+$/.test(f) && !has.get(Number(f))) rmSync(join(dir, f), { force: true });
}
