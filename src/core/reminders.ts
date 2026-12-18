import type { DatabaseSync } from "node:sqlite";
import { addDays, localDate, normTime } from "./dates.ts";
import { UserError } from "./errors.ts";
import { listSprints } from "./sprints.ts";
import { searchTickets, type Ctx, type Ticket } from "./tickets.ts";

export type NotifySettings = { gotify_url: string | null; has_token: boolean; digest_time: string | null; remind_minutes: number; link_base: string | null };

export function getNotifySettings(db: DatabaseSync, userId: number): NotifySettings {
  const r = db.prepare("SELECT gotify_url, gotify_token, digest_time, remind_minutes, link_base FROM users WHERE id = ?").get(userId) as
    { gotify_url: string | null; gotify_token: string | null; digest_time: string | null; remind_minutes: number; link_base: string | null };
  return { gotify_url: r.gotify_url, has_token: !!r.gotify_token, digest_time: r.digest_time, remind_minutes: r.remind_minutes, link_base: r.link_base };
}

/** An empty token keeps the saved one; the token is never shown again. linkBase is the origin links in notifications use. */
export function setNotifySettings(db: DatabaseSync, userId: number, s: { url: string; token: string; digest_time: string; remind_minutes: string }, linkBase?: string) {
  const url = s.url.trim().replace(/\/+$/, "");
  if (url && !/^https?:\/\/[^\s/]+/.test(url)) throw new UserError("Gotify URL must start with http:// or https://.");
  const token = s.token.trim();
  const minutes = Number(s.remind_minutes || 30);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) throw new UserError("Remind between 0 and 1440 minutes before.");
  db.prepare(`UPDATE users SET gotify_url = ?, gotify_token = coalesce(?, gotify_token), digest_time = ?, remind_minutes = ?,
    last_digest = CASE WHEN digest_time IS ? THEN last_digest ELSE NULL END, link_base = coalesce(?, link_base) WHERE id = ?`)
    .run(url || null, token || null, normTime(s.digest_time), minutes, normTime(s.digest_time), linkBase ?? null, userId);
}

type Target = { id: number; username: string; gotify_url: string; gotify_token: string; digest_time: string | null; remind_minutes: number; last_digest: string | null; link_base: string | null };

async function push(u: { gotify_url: string; gotify_token: string }, title: string, message: string, priority = 5) {
  const res = await fetch(`${u.gotify_url}/message`, {
    method: "POST",
    // The token goes in a header, not the URL, so it stays out of proxy and access logs.
    headers: { "content-type": "application/json", "x-gotify-key": u.gotify_token },
    body: JSON.stringify({ title, message, priority, extras: { "client::display": { contentType: "text/markdown" } } }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Gotify answered ${res.status} ${res.statusText}`);
}

export async function sendTest(db: DatabaseSync, userId: number) {
  const u = db.prepare("SELECT gotify_url, gotify_token FROM users WHERE id = ?").get(userId) as { gotify_url: string | null; gotify_token: string | null };
  if (!u.gotify_url || !u.gotify_token) throw new UserError("Save a Gotify URL and app token first.");
  try {
    await push(u as { gotify_url: string; gotify_token: string }, "stibbum", "Test notification: reminders work.");
  } catch (err) {
    throw new UserError(`Sending failed: ${(err as Error).message}`);
  }
}

/** The ticket key in bold, as a link when the user's web address is known. */
const keyLink = (t: Ticket, base: string | null) => (base ? `[**${t.key}**](${base}/t/${t.key})` : `**${t.key}**`);

/**
 * The morning digest: today, overdue, the next 7 days and the active sprint. Sent every morning, also when
 * nothing is due, so a missing push always means something is wrong.
 */
export function digest(ctx: Ctx, date: string, base: string | null = null): { text: string; overdue: boolean } {
  const item = (t: Ticket) => `- ${t.due_time ? `${t.due_time} ` : ""}${keyLink(t, base)} ${t.title}`;
  const due = searchTickets(ctx, { due: addDays(date, 7), limit: 200 }).tickets;
  const overdue = due.filter((t) => t.due_date! < date);
  const today = due.filter((t) => t.due_date === date);
  const soon = due.filter((t) => t.due_date! > date);
  const sprint = listSprints(ctx, "active")[0];
  const section = (title: string, lines: string[]) => (lines.length ? [`**${title}**`, ...lines, ""] : []);
  const text = [
    ...(today.length ? section(`Today (${today.length})`, today.map(item)) : ["Nothing due today.", ""]),
    ...section(`Overdue (${overdue.length})`, overdue.map((t) => `${item(t)} (due ${t.due_date})`)),
    ...section(`Next 7 days (${soon.length})`, soon.map((t) => `${item(t)} (${t.due_date})`)),
    ...(sprint ? [`**${sprint.name}** until ${sprint.end_date}: ${sprint.open} open, ${sprint.done} done`] : []),
  ].join("\n").trim();
  return { text, overdue: overdue.length > 0 };
}

/** Open tickets whose reminder time has come, up to an hour after their time (a late server still reminds). */
export function dueReminders(ctx: Ctx, minutes: number, now: Date): Ticket[] {
  const today = localDate(now);
  return searchTickets(ctx, { due: addDays(today, 2), limit: 500 }).tickets.filter((t) => {
    if (!t.due_date || !t.due_time || t.reminded === `${t.due_date} ${t.due_time}`) return false;
    const at = new Date(`${t.due_date}T${t.due_time}:00`).getTime(); // local time (TZ)
    return now.getTime() >= at - minutes * 60_000 && now.getTime() < at + 3_600_000;
  });
}

/** One pass over all users with Gotify set up. Marks only what was actually sent, so failures retry next pass. */
export async function runReminders(db: DatabaseSync, now = new Date()) {
  const users = db.prepare(`SELECT id, username, gotify_url, gotify_token, digest_time, remind_minutes, last_digest, link_base FROM users
    WHERE gotify_url IS NOT NULL AND gotify_token IS NOT NULL`).all() as Target[];
  const today = localDate(now);
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  for (const u of users) {
    const ctx: Ctx = { db, userId: u.id, actor: "stibbum" };
    try {
      if (u.digest_time && hhmm >= u.digest_time && u.last_digest !== today) {
        const d = digest(ctx, today, u.link_base);
        // Gotify: 4-7 is a normal notification, 8+ high priority (heads-up on Android).
        await push(u, `stibbum: ${today}${d.overdue ? " · overdue" : ""}`, d.text, d.overdue ? 8 : 5);
        db.prepare("UPDATE users SET last_digest = ? WHERE id = ?").run(today, u.id);
      }
      for (const t of dueReminders(ctx, u.remind_minutes, now)) {
        await push(u, `${t.due_time} ${t.title}`, `${keyLink(t, u.link_base)} is due at ${t.due_time}${t.due_date !== today ? ` on ${t.due_date}` : ""}.`, 7);
        db.prepare("UPDATE tickets SET reminded = ? WHERE id = ?").run(`${t.due_date} ${t.due_time}`, t.id);
      }
    } catch (err) {
      console.error(`reminders for ${u.username} failed:`, (err as Error).message);
    }
  }
}

export function scheduleReminders(db: DatabaseSync) {
  return setInterval(() => void runReminders(db), 60_000).unref();
}
