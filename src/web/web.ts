import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { bodyLimit } from "hono/body-limit";
import { csrf } from "hono/csrf";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as files from "../core/attachments.ts";
import * as auth from "../core/auth.ts";
import { addDays, localDate } from "../core/dates.ts";
import { exportUser } from "../core/export.ts";
import { UserError } from "../core/errors.ts";
import * as reminders from "../core/reminders.ts";
import * as sprints from "../core/sprints.ts";
import * as core from "../core/tickets.ts";
import * as v from "./views.ts";

const COOKIE = "stibbum_session";
const css = readFileSync(new URL("./style.css", import.meta.url), "utf8");
const boardJs = readFileSync(new URL("./board.js", import.meta.url), "utf8");
const sortableJs = readFileSync(new URL(import.meta.resolve("sortablejs/Sortable.min.js")), "utf8");
const DONE_DAYS = 14;

type Env = { Variables: { user: auth.SessionUser; session: string } };

/** Only same-site paths: "//host" and "/\host" would redirect to another site. */
const safePath = (p: unknown) => (typeof p === "string" && /^\/(?![\\/])/.test(p) ? p : "/");

function withMessage(path: string, key: "error" | "notice", msg: string) {
  return `${path}${path.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(msg)}`;
}

async function form(c: Context): Promise<Record<string, string>> {
  const body = await c.req.parseBody();
  return Object.fromEntries(Object.entries(body).filter((e): e is [string, string] => typeof e[1] === "string"));
}

export function createWeb(db: DatabaseSync, filesDir: string) {
  const web = new Hono<Env>();
  const ctx = (c: Context<Env>): core.Ctx => ({ db, userId: c.get("user").id, actor: c.get("user").username });
  const page = (c: Context<Env>, title: string) => ({
    title, user: c.get("user"), error: c.req.query("error"), notice: c.req.query("notice"),
  });

  // Form posts must come from this site (Origin check); the SameSite cookie covers the rest.
  web.use(csrf());

  const asset = (body: string, type: string) => (c: Context) => c.body(body, 200, { "content-type": `${type}; charset=utf-8`, "cache-control": "max-age=31536000, immutable" });
  web.get("/static/style.css", asset(css, "text/css"));
  web.get("/static/board.js", asset(boardJs, "text/javascript"));
  web.get("/static/sortable.js", asset(sortableJs, "text/javascript"));

  web.get("/login", (c) => c.html(v.loginPage(c.req.query("error"))));

  // shortcut: no login rate limit; stibbum is reachable only over the tailnet. Add one if that changes.
  web.post("/login", async (c) => {
    const f = await form(c);
    const token = auth.login(db, f.username ?? "", f.password ?? "");
    if (!token) return c.html(v.loginPage("Wrong username or password."), 401);
    setCookie(c, COOKIE, token, { httpOnly: true, sameSite: "Lax", path: "/", maxAge: 90 * 86_400 });
    return c.redirect("/");
  });

  // Everything below needs a logged-in user.
  web.use(async (c, next) => {
    const token = getCookie(c, COOKIE);
    const user = token ? auth.userForSession(db, token) : undefined;
    if (!token || !user) return c.req.method === "GET" ? c.redirect("/login") : c.text("Not logged in", 401);
    c.set("user", user);
    c.set("session", token);
    await next();
  });

  // Runs a form action; bad input sends the user back to `back` with the message shown.
  const action = (fn: (c: Context<Env>, f: Record<string, string>) => string | Promise<string>, back: (c: Context<Env>, f: Record<string, string>) => string) =>
    async (c: Context<Env>) => {
      const f = await form(c);
      try {
        return c.redirect(safePath(await fn(c, f)));
      } catch (err) {
        if (err instanceof UserError) return c.redirect(withMessage(safePath(back(c, f)), "error", err.message));
        throw err;
      }
    };

  web.post("/logout", (c) => {
    auth.logout(db, c.get("session"));
    deleteCookie(c, COOKIE, { path: "/" });
    return c.redirect("/login");
  });

  web.get("/", (c) => {
    const x = ctx(c);
    const tomorrow = addDays(localDate(new Date()), 1);
    const agenda: v.Agenda = {
      overdue: core.searchTickets(x, { due: "overdue", limit: 100 }).tickets,
      today: core.searchTickets(x, { due: "today", limit: 100 }).tickets,
      week: core.searchTickets(x, { due: "week", limit: 100 }).tickets.filter((t) => t.due_date! >= tomorrow),
    };
    return c.html(v.homePage(page(c, "Home"), core.listProjects(x), sprints.listSprints(x, "active")[0], agenda, core.listProjects(x, true)));
  });

  web.get("/export", (c) => {
    const name = `stibbum-${c.get("user").username}-${localDate(new Date())}.json`;
    return c.body(JSON.stringify(exportUser(ctx(c), c.get("user").username), null, 2), 200, {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
    });
  });

  web.post("/projects", action((c, f) => {
    const p = core.createProject(ctx(c), f.key ?? "", f.name ?? "");
    return `/tickets?project=${p.key}`;
  }, () => "/"));

  web.post("/projects/:key/archive", action((c) => {
    core.archiveProject(ctx(c), c.req.param("key")!, true);
    return withMessage("/", "notice", `Archived ${c.req.param("key")}.`);
  }, (c) => `/tickets?project=${c.req.param("key")}`));

  web.post("/projects/:key/unarchive", action((c) => {
    core.archiveProject(ctx(c), c.req.param("key")!, false);
    return `/tickets?project=${c.req.param("key")}`;
  }, () => "/"));

  web.post("/projects/:key/columns", async (c) => {
    const body = await c.req.parseBody({ all: true });
    const hidden = ([] as unknown[]).concat(body.hide ?? []).filter((x): x is string => typeof x === "string");
    const key = c.req.param("key");
    try {
      core.setHiddenStatuses(ctx(c), key, hidden);
      return c.redirect(withMessage(`/board?sprint=all&project=${encodeURIComponent(key)}`, "notice", "Board columns saved."));
    } catch (err) {
      if (err instanceof UserError) return c.redirect(withMessage(`/tickets?project=${encodeURIComponent(key)}`, "error", err.message));
      throw err;
    }
  });

  web.post("/projects/:key/delete", action((c, f) => {
    core.deleteProject(ctx(c), c.req.param("key")!, f.confirm ?? "");
    files.pruneFiles(ctx(c), filesDir);
    return withMessage("/", "notice", `Deleted project ${c.req.param("key")} and its tickets.`);
  }, (c) => `/tickets?project=${c.req.param("key")}`));

  web.get("/tickets", (c) => {
    const q = c.req.query();
    const filters: v.ListFilters = { project: q.project, status: q.status, label: q.label, query: q.query, type: q.type };
    const projects = core.listProjects(ctx(c));
    let result: ReturnType<typeof core.searchTickets>;
    let error = c.req.query("error");
    try {
      result = core.searchTickets(ctx(c), { ...filters, limit: 200 });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      result = { tickets: [], more: false };
      error = err.message;
    }
    const self = c.req.url.slice(new URL(c.req.url).origin.length);
    const key = q.project?.toUpperCase();
    const archivedProject = core.listProjects(ctx(c), true).find((p) => p.key === key);
    const project = archivedProject ?? projects.find((p) => p.key === key);
    return c.html(v.listPage({ ...page(c, filters.project || "Tickets"), error }, filters, projects, result, self,
      project && { key: project.key, archived: !!archivedProject, hidden: project.hidden }));
  });

  web.post("/tickets", action((c, f) => {
    core.createTicket(ctx(c), {
      project: f.project ?? "", title: f.title ?? "", type: f.type,
      parent: f.parent || undefined, sprint: f.sprint || undefined, status: f.status || undefined,
    });
    return f.next ?? "/tickets";
  }, (_c, f) => f.next ?? "/tickets"));

  web.get("/t/:key", (c) => {
    try {
      const d = core.getTicket(ctx(c), c.req.param("key"));
      const open = sprints.listSprints(ctx(c)).filter((s) => s.state !== "closed");
      return c.html(v.ticketPage(page(c, `${d.ticket.key} ${d.ticket.title}`), d, open));
    } catch (err) {
      if (err instanceof UserError) return c.html(v.notFoundPage({ ...page(c, "Not found"), error: err.message }), 404);
      throw err;
    }
  });

  web.post("/t/:key", action((c, f) => {
    const key = c.req.param("key")!;
    const patch: core.TicketPatch = {};
    for (const field of ["title", "description", "status", "type", "priority"] as const) {
      if (f[field] !== undefined) patch[field] = f[field];
    }
    if (f.due !== undefined) patch.due = f.due || "none";
    if (f.time !== undefined) patch.time = f.time || "none";
    if (f.parent !== undefined) patch.parent = f.parent || "none";
    if (f.sprint !== undefined) patch.sprint = f.sprint || "none";
    if (f.repeat !== undefined) patch.repeat = f.repeat || "none";
    if (f.estimate !== undefined) patch.estimate = f.estimate || "none";
    if (f.labels !== undefined) {
      // The form holds the full label list; turn it into additions and removals.
      const want = f.labels.split(",").map((l) => l.trim()).filter(Boolean);
      const have = core.findTicket(ctx(c), key).labels?.split(", ") ?? [];
      const lower = (xs: string[]) => xs.map((x) => x.toLowerCase());
      patch.add_labels = want.filter((l) => !lower(have).includes(l.toLowerCase()));
      patch.remove_labels = have.filter((l) => !lower(want).includes(l.toLowerCase()));
    }
    return `/t/${core.updateTicket(ctx(c), key, patch).ticket.key}`;
  }, (c) => `/t/${c.req.param("key")}`));

  web.post("/t/:key/delete", action((c) => {
    const t = core.deleteTicket(ctx(c), c.req.param("key")!);
    files.pruneFiles(ctx(c), filesDir);
    return withMessage(t.parent_key ? `/t/${t.parent_key}` : `/tickets?project=${t.project_key}`, "notice", `Deleted ${t.key} ${t.title}.`);
  }, (c) => `/t/${c.req.param("key")}`));

  web.post("/comments/:id/delete", action((c) => `/t/${core.deleteComment(ctx(c), Number(c.req.param("id"))).key}`, () => "/"));

  // Uploads: multipart with one or more "file" fields.
  web.post("/t/:key/files", bodyLimit({ maxSize: files.MAX_BYTES + 1024 * 1024, onError: (c) =>
    c.redirect(withMessage(`/t/${c.req.param("key")}`, "error", `Files can be at most ${files.MAX_BYTES / 1024 / 1024} MB.`)) }), async (c) => {
    const key = c.req.param("key");
    const body = await c.req.parseBody({ all: true });
    const uploads = ([] as unknown[]).concat(body.file ?? []).filter((x): x is File => x instanceof File && x.size > 0);
    try {
      if (!uploads.length) throw new UserError("Choose a file first.");
      for (const u of uploads) files.addAttachment(ctx(c), filesDir, key, { name: u.name, type: u.type, data: new Uint8Array(await u.arrayBuffer()) });
      return c.redirect(`/t/${key}`);
    } catch (err) {
      if (err instanceof UserError) return c.redirect(withMessage(`/t/${key}`, "error", err.message));
      throw err;
    }
  });

  web.get("/files/:id", async (c) => {
    let a: files.Attachment;
    try { a = files.getAttachment(ctx(c), Number(c.req.param("id"))); } catch { return c.notFound(); }
    const inline = files.INLINE_TYPES.includes(a.type);
    const name = encodeURIComponent(a.name);
    return c.body(await readFile(join(filesDir, String(a.id))), 200, {
      "content-type": inline ? a.type : "application/octet-stream",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "cache-control": "private, max-age=86400",
    });
  });

  web.post("/files/:id/delete", action((c) => `/t/${files.deleteAttachment(ctx(c), filesDir, Number(c.req.param("id")))}`, () => "/"));

  web.post("/t/:key/comments", action((c, f) => {
    const t = core.addComment(ctx(c), c.req.param("key")!, f.body ?? "");
    return `/t/${t.key}`;
  }, (c) => `/t/${c.req.param("key")}`));

  // Drag and drop (board.js): answers 204, or 400 with a message the script shows.
  web.post("/t/:key/move", async (c) => {
    const f = await form(c);
    try {
      core.moveTicket(ctx(c), c.req.param("key"), {
        status: f.status || undefined, sprint: f.sprint || undefined, prev: f.prev || undefined, next: f.next || undefined,
      });
      return c.body(null, 204);
    } catch (err) {
      if (err instanceof UserError) return c.text(err.message, 400);
      throw err;
    }
  });

  web.get("/board", (c) => {
    const x = ctx(c);
    const open = sprints.listSprints(x).filter((s) => s.state !== "closed");
    const q = c.req.query();
    const project = q.project || undefined;
    let sprint: sprints.Sprint | undefined;
    let error = q.error;
    try {
      // Default: the active sprint; "all" (or no active sprint) shows every open ticket.
      if (q.sprint && q.sprint !== "all") sprint = sprints.findSprint(x, q.sprint);
      else if (!q.sprint) sprint = open.find((s) => s.state === "active");
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      error = err.message;
    }
    const since = new Date(Date.now() - DONE_DAYS * 86_400_000).toISOString();
    let tickets: core.Ticket[] = [];
    try {
      tickets = core.searchTickets(x, { status: "all", sprint: sprint ? String(sprint.id) : undefined, project, order: "rank", limit: 2000 }).tickets
        .filter((t) => t.status !== "cancelled" && (sprint || t.status !== "done" || (t.closed_at ?? "") >= since));
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      error = err.message;
    }
    const projects = core.listProjects(x);
    const hidden = projects.find((p) => p.key === project?.toUpperCase())?.hidden.split(",") ?? [];
    const columns = core.STATUSES.filter((s) => s !== "cancelled").map((s) => [s, tickets.filter((t) => t.status === s)] as [string, core.Ticket[]])
      // In a sprint the backlog column is usually empty: drop it then, so the board starts with "todo" on a phone.
      // A project's hidden columns go too, unless tickets sit in them.
      .filter(([s, ts]) => ts.length > 0 || !((sprint && s === "backlog") || hidden.includes(s)));
    // Closed sprints are not in the picker but can still be viewed through a link.
    const listed = sprint && !open.some((s) => s.id === sprint!.id) ? [...open, sprint] : open;
    return c.html(v.boardPage({ ...page(c, "Board"), error }, {
      sprints: listed, sprint, project, projects: projects.map((p) => p.key), columns, wip: core.wipLimit(x),
    }));
  });

  web.get("/sprints", (c) => {
    const x = ctx(c);
    const all = sprints.listSprints(x);
    const open = all.filter((s) => s.state !== "closed");
    const tickets = new Map(open.map((s) => [s.id, core.searchTickets(x, { status: "all", sprint: String(s.id), order: "rank", limit: 2000 }).tickets
      .filter((t) => t.status !== "cancelled")]));
    const backlog = core.searchTickets(x, { sprint: "none", order: "rank", limit: 2000 }).tickets;
    return c.html(v.sprintsPage(page(c, "Sprints"), { open, closed: all.filter((s) => s.state === "closed"), tickets, backlog }));
  });

  web.post("/sprints", action((c, f) => {
    const s = sprints.createSprint(ctx(c), { name: f.name, goal: f.goal, start: f.start || undefined, end: f.end || undefined, max_tickets: f.max_tickets });
    return withMessage("/sprints", "notice", `Created ${s.name}.`);
  }, () => "/sprints"));

  web.post("/sprints/:id", action((c, f) => {
    sprints.updateSprint(ctx(c), c.req.param("id")!, { name: f.name, goal: f.goal, start: f.start || undefined, end: f.end || undefined, max_tickets: f.max_tickets });
    return "/sprints";
  }, () => "/sprints"));

  web.post("/sprints/:id/start", action((c) => {
    const s = sprints.startSprint(ctx(c), c.req.param("id")!);
    return `/board?sprint=${s.id}`;
  }, () => "/sprints"));

  web.post("/sprints/:id/close", action((c, f) => {
    const { sprint, moved } = sprints.closeSprint(ctx(c), c.req.param("id")!, f.carry ?? "none");
    return withMessage("/sprints", "notice", `Closed ${sprint.name}. ${moved} unfinished ticket${moved === 1 ? "" : "s"} moved on.`);
  }, () => "/sprints"));

  web.post("/sprints/:id/delete", action((c) => {
    sprints.deleteSprint(ctx(c), c.req.param("id")!);
    return withMessage("/sprints", "notice", "Sprint deleted; its tickets are back in the backlog.");
  }, () => "/sprints"));

  const agentsOf = (c: Context<Env>) => auth.listAgents(db).filter((a) => a.username === c.get("user").username);

  const notify = (c: Context<Env>) => reminders.getNotifySettings(db, c.get("user").id);
  web.get("/settings", (c) => c.html(v.settingsPage(page(c, "Settings"), agentsOf(c), notify(c), undefined, core.wipLimit(ctx(c)))));

  web.post("/settings/limits", action((c, f) => {
    core.setWipLimit(ctx(c), f.wip ?? "");
    return withMessage("/settings", "notice", "Limit saved.");
  }, () => "/settings"));

  web.post("/settings/reminders", action((c, f) => {
    reminders.setNotifySettings(db, c.get("user").id, { url: f.url ?? "", token: f.token ?? "", digest_time: f.digest_time ?? "", remind_minutes: f.remind_minutes ?? "" },
      new URL(c.req.url).origin);
    return withMessage("/settings", "notice", "Reminder settings saved.");
  }, () => "/settings"));

  web.post("/settings/reminders/test", action(async (c) => {
    await reminders.sendTest(db, c.get("user").id);
    return withMessage("/settings", "notice", "Test notification sent.");
  }, () => "/settings"));

  web.post("/settings/agents", async (c) => {
    const f = await form(c);
    try {
      const token = auth.addAgent(db, c.get("user").username, f.name ?? "");
      const name = (f.name ?? "").replace(/^@/, "").toLowerCase();
      // Rendered directly instead of redirecting, so the token never appears in a URL or the history.
      return c.html(v.settingsPage(page(c, "Settings"), agentsOf(c), notify(c), { name, token }, core.wipLimit(ctx(c))));
    } catch (err) {
      if (err instanceof UserError) return c.redirect(withMessage("/settings", "error", err.message));
      throw err;
    }
  });

  web.post("/settings/agents/:name/delete", action((c) => {
    auth.removeAgent(db, c.get("user").username, c.req.param("name")!);
    return withMessage("/settings", "notice", `Revoked @${c.req.param("name")}.`);
  }, () => "/settings"));

  web.post("/settings/password", action((c, f) => {
    auth.changePassword(db, c.get("user"), f.current ?? "", f.next ?? "", c.get("session"));
    return withMessage("/settings", "notice", "Password changed. Other sessions were logged out.");
  }, () => "/settings"));

  web.notFound((c) => c.html(v.notFoundPage({ title: "Not found" }), 404));

  return web;
}
