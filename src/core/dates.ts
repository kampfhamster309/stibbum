import { UserError } from "./errors.ts";

/** YYYY-MM-DD in the server's timezone (TZ). */
export function localDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "YYYY-MM-DD HH:MM" in the server's timezone, for stored UTC timestamps. */
export function localDateTime(iso: string): string {
  const d = new Date(iso);
  return `${localDate(d)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function addDays(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const isClear = (s: string) => ["", "none", "null", "-"].includes(s.trim().toLowerCase());

// shortcut: only ISO dates plus today/tomorrow; the agent knows the date and resolves "next friday" itself.
// Add a natural-language parser if agents get this wrong in practice.
/** Parse a date argument; "none" or "" means no date. */
export function normDue(s: string, today = new Date()): string | null {
  const v = s.trim().toLowerCase();
  if (isClear(v)) return null;
  if (v === "today") return localDate(today);
  if (v === "tomorrow") return addDays(localDate(today), 1);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v + "T00:00:00Z").toISOString().startsWith(v)) return v;
  throw new UserError(`Invalid date "${s}". Use YYYY-MM-DD.`);
}

// ---- recurrence: stored as "<n><unit>", e.g. "1d", "2w", "1m", "1y" ----

const UNIT_NAMES: Record<string, string> = { d: "day", w: "week", m: "month", y: "year" };
const REPEAT_WORDS: Record<string, string> = {
  daily: "1d", "every other day": "2d", "every other week": "2w", weekly: "1w", biweekly: "2w", fortnightly: "2w", monthly: "1m", quarterly: "3m", yearly: "1y", annually: "1y",
};

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WEEK_ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const isDays = (r: string) => /^[a-z]{3}(,[a-z]{3})*$/.test(r);
const weekday = (date: string) => DAYS[new Date(date + "T00:00:00Z").getUTCDay()];

/** "every tuesday", "tue and thu", "mon, wed, fri", "weekdays" → "tue" / "tue,thu" / …; null if it names no days. */
function parseDays(v: string): string | null {
  const s = v.replace(/^(every|on)\s+/, "");
  if (s === "weekdays" || s === "workdays") return "mon,tue,wed,thu,fri";
  if (s === "weekends" || s === "weekend") return "sat,sun";
  const days = new Set<string>();
  for (const tok of s.split(/\s*(?:,|\band\b|&|\/|\s)\s*/).filter(Boolean)) {
    const w = tok.length > 3 ? tok.replace(/s$/, "") : tok;
    const i = DAY_NAMES.findIndex((d) => w.length >= 2 && d.startsWith(w));
    if (i < 0) return null;
    days.add(DAYS[i]);
  }
  return days.size ? WEEK_ORDER.filter((d) => days.has(d)).join(",") : null;
}

/** Parse "weekly", "every 2 weeks", "3 days", "2w", "every tuesday", "mon, thu"…; "none" or "" means no recurrence. */
export function normRepeat(s: string): string | null {
  const v = s.trim().toLowerCase();
  if (isClear(v) || v === "never") return null;
  if (REPEAT_WORDS[v]) return REPEAT_WORDS[v];
  const m = v.match(/^(?:every\s+)?(\d+)?(?:st|nd|rd|th)?\s*(d|w|m|y|days?|weeks?|months?|years?)$/);
  const n = Number(m?.[1] ?? 1);
  if (m && n >= 1 && n <= 365) return `${n}${m[2][0]}`;
  const days = parseDays(v);
  if (days) return days.split(",").length === 7 ? "1d" : days;
  throw new UserError(`Invalid repeat "${s}". Use daily, weekly, monthly, yearly, "every 2 days" or weekdays like "every tuesday" or "mon, thu".`);
}

/** A repeat that may end in a time: "every tuesday at 19:00" → repeat "tue", time "19:00". */
export function repeatAndTime(s: string): { repeat: string | null; time: string | null } {
  const m = s.trim().match(/^(.*?)\s+(?:at|@)\s+(\S+)$/i);
  return m ? { repeat: normRepeat(m[1]), time: normTime(m[2]) } : { repeat: normRepeat(s), time: null };
}

export function repeatLabel(r: string): string {
  if (isDays(r)) {
    if (r === "mon,tue,wed,thu,fri") return "weekdays";
    if (r === "sat,sun") return "weekends";
    return `every ${r.split(",").map((d) => d[0].toUpperCase() + d.slice(1)).join(", ")}`;
  }
  const n = Number(r.slice(0, -1));
  const unit = UNIT_NAMES[r.slice(-1)];
  if (n === 1) return { day: "daily", week: "weekly", month: "monthly", year: "yearly" }[unit]!;
  return `every ${n} ${unit}s`;
}

/** The first due date of a new repeating ticket: today, or for weekdays the next listed day from today on. */
export function firstDue(r: string, today: string): string {
  return isDays(r) && !r.split(",").includes(weekday(today)) ? advance(today, r) : today;
}

// shortcut: months clamp to the month's last day, so a ticket due on the 31st drifts to the 28th after
// February. Keep the original day as an anchor if that ever matters.
function advance(date: string, r: string): string {
  if (isDays(r)) {
    let d = addDays(date, 1);
    while (!r.split(",").includes(weekday(d))) d = addDays(d, 1);
    return d;
  }
  const n = Number(r.slice(0, -1));
  const unit = r.slice(-1);
  if (unit === "d" || unit === "w") return addDays(date, unit === "w" ? 7 * n : n);
  const [y, m, d] = date.split("-").map(Number);
  const months = unit === "y" ? 12 * n : n;
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/**
 * The due date of the next occurrence: one step after the current due date, and further steps until it is
 * after today. A fixed schedule (bills on the 1st), and a late chore does not leave a pile of overdue copies.
 */
export function nextDue(due: string | null, r: string, today: string): string {
  let d = advance(due ?? today, r);
  while (d <= today) d = advance(d, r);
  return d;
}

// ---- estimates: stored as minutes ----

/** Parse "30m", "2h", "1h30m", "1.5h" or plain minutes ("90"); "none" or "" clears. */
export function normEstimate(s: string): number | null {
  const v = s.trim().toLowerCase().replace(/\s+/g, "").replace(",", ".");
  if (isClear(v)) return null;
  const m = v.match(/^(?:(\d+(?:\.\d+)?)h(?:ours?|rs?)?)?(?:(\d+)m(?:in(?:utes?|s)?)?)?$/) ;
  const minutes = /^\d+$/.test(v) ? Number(v) : m && (m[1] || m[2]) ? Math.round(Number(m[1] ?? 0) * 60) + Number(m[2] ?? 0) : NaN;
  if (!(minutes > 0 && minutes <= 1000 * 60)) throw new UserError(`Invalid estimate "${s}". Use e.g. 30m, 2h, 1h30m or 1.5h.`);
  return minutes;
}

export function estimateLabel(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h}h${m ? `${m}m` : ""}` : `${m}m`;
}

/** Parse a time of day: "14:00", "9:30", "1430"; "none" or "" clears. */
export function normTime(s: string): string | null {
  const v = s.trim().toLowerCase();
  if (isClear(v)) return null;
  const m = v.match(/^(\d{1,2})(?::|\.|h)?(\d{2})?$/);
  const h = Number(m?.[1]);
  const min = Number(m?.[2] ?? 0);
  if (!m || h > 23 || min > 59) throw new UserError(`Invalid time "${s}". Use HH:MM, e.g. 14:00.`);
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}
