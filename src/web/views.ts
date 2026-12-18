import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { html, raw } from "hono/html";
import MarkdownIt from "markdown-it";
import type { SessionUser } from "../core/auth.ts";
import { estimateLabel, localDate, localDateTime as when, repeatLabel } from "../core/dates.ts";
import type { NotifySettings } from "../core/reminders.ts";
import type { Sprint } from "../core/sprints.ts";
import * as core from "../core/tickets.ts";

// html`` escapes every interpolated value; raw() is used only for markdown-it output,
// which has raw HTML disabled (html: false is the default) and filters javascript: links.
const md = new MarkdownIt({ linkify: true, breaks: true });
const markdown = (s: string) => raw(md.render(s));

// Asset URLs carry a hash of their content: browsers cache them, and a changed file gets a new URL.
const version = createHash("sha256").update(readFileSync(new URL("./style.css", import.meta.url)))
  .update(readFileSync(new URL("./board.js", import.meta.url))).digest("hex").slice(0, 10);

type Page = { title: string; user?: SessionUser; error?: string; notice?: string; wide?: boolean };

export function layout(p: Page, body: unknown) {
  return html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${p.title} · stibbum</title>
  <link rel="stylesheet" href="/static/style.css?v=${version}">
</head>
<body>
  ${p.user ? html`<header><nav>
    <a href="/" class="brand">stibbum</a>
    <a href="/board">Board</a>
    <a href="/sprints">Sprints</a>
    <a href="/tickets">Tickets</a>
    <a href="/settings">Settings</a>
    <form method="post" action="/logout" class="inline"><button class="link">Log out (${p.user.username})</button></form>
  </nav></header>` : ""}
  <main class="${p.wide ? "wide" : ""}">
    ${p.error ? html`<p class="flash error" role="alert">${p.error}</p>` : ""}
    ${p.notice ? html`<p class="flash notice" role="status">${p.notice}</p>` : ""}
    ${body}
  </main>
</body>
</html>`;
}

const options = (values: string[], selected?: string, labels: Record<string, string> = {}) =>
  values.map((v) => html`<option value="${v}" ${v === selected ? "selected" : ""}>${labels[v] ?? v.replace("_", " ")}</option>`);

/** Due date, red when an open ticket is past it. */
const due = (t: core.Ticket, prefix = "due ") => t.due_date
  ? html`<span class="due ${t.due_date < localDate(new Date()) && !["done", "cancelled"].includes(t.status) ? "overdue" : ""}">${prefix}${t.due_date}${t.due_time ? ` ${t.due_time}` : ""}</span>`
  : "";
const repeats = (t: core.Ticket) => (t.repeat ? html`<span class="muted" title="repeats">↻ ${repeatLabel(t.repeat)}</span>` : "");
const estimate = (t: core.Ticket) => (t.estimate ? html`<span class="muted" title="estimate">⏱ ${estimateLabel(t.estimate)}</span>` : "");
/** "2h of 6h done" for a sprint with estimates. */
const sprintTime = (s: Sprint) => (s.planned_minutes ? html` · ${estimateLabel(s.done_minutes || 0)} of ${estimateLabel(s.planned_minutes)} done` : "");

const size = (n: number) => (n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

const badge = (kind: string, value: string) => html`<span class="badge ${kind}-${value}">${value.replace("_", " ")}</span>`;

// ---- login ----

export const loginPage = (error?: string) => layout({ title: "Log in", error }, html`
  <form method="post" action="/login" class="card narrow">
    <h1>stibbum</h1>
    <label>Username <input name="username" autocomplete="username" required autofocus></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
    <button>Log in</button>
  </form>`);

// ---- home: projects ----

export type Agenda = { overdue: core.Ticket[]; today: core.Ticket[]; week: core.Ticket[] };

const agendaSection = (title: string, tickets: core.Ticket[]) =>
  tickets.length ? html`<h2>${title} <span class="muted">${tickets.length}</span></h2><ul class="tickets">${tickets.map((t) => ticketLine(t))}</ul>` : "";

export const homePage = (p: Page, projects: ReturnType<typeof core.listProjects>, active: Sprint | undefined, agenda: Agenda, archived: { key: string; name: string }[] = []) => layout(p, html`
  ${active ? html`<p class="card">
    <a href="/board"><strong>${active.name}</strong></a> until ${active.end_date}:
    ${active.done} done, ${active.open} open${sprintTime(active)}${active.goal ? html` · ${active.goal}` : ""}
  </p>` : ""}
  ${agendaSection("Overdue", agenda.overdue)}
  ${agendaSection("Today", agenda.today)}
  ${agendaSection("Next 7 days", agenda.week)}
  ${agenda.overdue.length + agenda.today.length + agenda.week.length === 0 ? html`<p class="muted">Nothing due in the next 7 days.</p>` : ""}
  <h1>Projects</h1>
  ${projects.length ? html`<ul class="projects">${projects.map((x) => html`
    <li><a href="/tickets?project=${x.key}"><span class="key">${x.key}</span> ${x.name}</a> <span class="muted">${x.open} open</span></li>`)}
  </ul>` : html`<p class="muted">No projects yet.</p>`}
  <form method="post" action="/projects" class="row">
    <label>Key <input name="key" placeholder="HOME" pattern="[A-Za-z][A-Za-z0-9]{1,9}" size="8" required></label>
    <label class="grow">Name <input name="name" placeholder="Home and household" required></label>
    <button>Create project</button>
  </form>
  ${archived.length ? html`<details>
    <summary>Archived projects (${archived.length})</summary>
    <ul class="projects">${archived.map((x) => html`<li><a href="/tickets?project=${x.key}"><span class="key">${x.key}</span> ${x.name}</a>
      <form method="post" action="/projects/${x.key}/unarchive" class="inline"><button class="link">Unarchive</button></form></li>`)}</ul>
  </details>` : ""}`);

/** Board columns, archive and delete, shown on a project's ticket list. */
const projectActions = ({ key, archived, hidden }: ProjectInfo) => html`<details>
  <summary>Project</summary>
  <div class="card">
    <form method="post" action="/projects/${key}/columns" class="row">
      <span>Board columns to hide:</span>
      ${core.HIDEABLE.map((s) => html`<label class="check"><input type="checkbox" name="hide" value="${s}" ${hidden.split(",").includes(s) ? "checked" : ""}> ${s.replace("_", " ")}</label>`)}
      <button>Save</button>
    </form>
    ${archived
      ? html`<form method="post" action="/projects/${key}/unarchive" class="row"><span class="grow">This project is archived.</span><button>Unarchive</button></form>`
      : html`<form method="post" action="/projects/${key}/archive" class="row">
          <span class="grow muted">Archiving hides the project and its tickets from lists, pickers and boards.</span><button>Archive</button></form>`}
    <form method="post" action="/projects/${key}/delete" class="row">
      <label class="grow">Delete the project and all its tickets: type <strong>${key}</strong> to confirm <input name="confirm" required autocomplete="off"></label>
      <button class="danger">Delete project</button>
    </form>
  </div>
</details>`;

// ---- ticket list ----

export function ticketLine(t: core.Ticket, showParent = true) {
  return html`<li>${ticketBody(t, showParent)}</li>`;
}

/**
 * Tickets with their sub-tickets folded underneath. A sub-ticket whose parent is not in the list
 * (filtered out) stays a plain row with its "in KEY" hint.
 */
function ticketTree(tickets: core.Ticket[]) {
  const ids = new Set(tickets.map((t) => t.id));
  const children = new Map<number, core.Ticket[]>();
  for (const t of tickets) if (t.parent_id && ids.has(t.parent_id)) children.set(t.parent_id, [...(children.get(t.parent_id) ?? []), t]);
  const row = (t: core.Ticket, nested: boolean): unknown => {
    const kids = children.get(t.id);
    if (!kids) return ticketLine(t, !nested);
    return html`<li class="group"><details>
      <summary>${ticketBody(t, !nested)} <span class="toggle small">${kids.length} sub-ticket${kids.length === 1 ? "" : "s"}</span></summary>
      <ul class="tickets sub">${kids.map((k) => row(k, true))}</ul>
    </details></li>`;
  };
  return html`<ul class="tickets">${tickets.filter((t) => !(t.parent_id && ids.has(t.parent_id))).map((t) => row(t, false))}</ul>`;
}

function ticketBody(t: core.Ticket, showParent: boolean) {
  return html`
    <a href="/t/${t.key}" class="key">${t.key}</a>
    ${badge("s", t.status)}
    <a href="/t/${t.key}" class="title">${t.title}</a>
    <span class="meta">
      ${t.type !== "task" ? badge("t", t.type) : ""}
      ${t.priority !== "medium" ? badge("p", t.priority) : ""}
      ${due(t)} ${repeats(t)} ${estimate(t)}
      ${showParent && t.parent_key ? html`<span class="muted">in ${t.parent_key}</span>` : ""}
      ${t.sprint_name ? html`<span class="muted">${t.sprint_name}</span>` : ""}
      ${t.labels ? t.labels.split(", ").map((l) => html`<a class="label" href="/tickets?label=${encodeURIComponent(l)}">${l}</a>`) : ""}
    </span>`;
}

export type ListFilters = { project?: string; status?: string; label?: string; query?: string; type?: string };

type ProjectInfo = { key: string; archived: boolean; hidden: string };

export function listPage(p: Page, f: ListFilters, projects: { key: string }[], result: ReturnType<typeof core.searchTickets>, next: string, project?: ProjectInfo) {
  const keys = projects.map((x) => x.key);
  return layout(p, html`
  <h1>${f.project ? f.project : "All tickets"}${project?.archived ? html` <span class="muted">(archived)</span>` : ""}</h1>
  ${project ? projectActions(project) : ""}
  <details class="filters" ${f.status || f.type || f.label || f.query ? "open" : ""}>
  <summary>Filter</summary>
  <form method="get" action="/tickets" class="row">
    <label>Project <select name="project"><option value="">all</option>${options(keys, f.project)}</select></label>
    <label>Status <select name="status">${options(["open", "all", ...core.STATUSES], f.status || "open")}</select></label>
    <label>Type <select name="type"><option value="">any</option>${options(core.TYPES, f.type)}</select></label>
    <label>Label <input name="label" value="${f.label ?? ""}" size="10"></label>
    <label class="grow">Search <input name="query" value="${f.query ?? ""}" type="search" placeholder="words in title, description or comments"></label>
    <button>Filter</button>
  </form>
  </details>
  ${keys.length ? html`<form method="post" action="/tickets" class="row quick">
    <input type="hidden" name="next" value="${next}">
    <label>Project <select name="project">${options(keys, f.project)}</select></label>
    <label>Type <select name="type">${options(core.TYPES, "task")}</select></label>
    <label class="grow">New ticket <input name="title" placeholder="Title" required></label>
    <button>Add</button>
  </form>` : html`<p><a href="/">Create a project</a> first.</p>`}
  ${result.tickets.length ? ticketTree(result.tickets) : html`<p class="muted">No tickets match.</p>`}
  ${result.more ? html`<p class="muted">More tickets match: narrow the filter.</p>` : ""}`);
}

// ---- ticket detail ----

const sprintOptions = (open: Sprint[], selected: number | null) => [
  html`<option value="">none (backlog)</option>`,
  ...open.map((s) => html`<option value="${s.id}" ${s.id === selected ? "selected" : ""}>${s.name}${s.state === "active" ? " (active)" : ""}</option>`),
];

export function ticketPage(p: Page, d: ReturnType<typeof core.getTicket>, openSprints: Sprint[]) {
  const t = d.ticket;
  const self = `/t/${t.key}`;
  return layout(p, html`
  <p class="crumbs"><a href="/tickets?project=${t.project_key}">${t.project_key}</a>
    ${t.parent_key ? html` › <a href="/t/${t.parent_key}">${t.parent_key} ${t.parent_title}</a>` : ""}</p>
  <h1><span class="key">${t.key}</span> ${t.title}</h1>
  <p class="meta">
    ${badge("s", t.status)} ${badge("t", t.type)} ${badge("p", t.priority)}
    ${due(t)} ${repeats(t)} ${estimate(t)}
    ${t.sprint_name ? html`<a href="/board?sprint=${t.sprint_id}">${t.sprint_name}</a>` : ""}
    ${t.labels ? t.labels.split(", ").map((l) => html`<a class="label" href="/tickets?label=${encodeURIComponent(l)}">${l}</a>`) : ""}
  </p>

  <form method="post" action="${self}" class="row">
    <label>Status <select name="status">${options(core.STATUSES, t.status)}</select></label>
    <button>Set</button>
  </form>

  <div class="md">${t.description ? markdown(t.description) : html`<p class="muted">No description.</p>`}</div>

  <details>
    <summary>Edit</summary>
    <form method="post" action="${self}" class="card">
      <label>Title <input name="title" value="${t.title}" required></label>
      <div class="row">
        <label>Type <select name="type">${options(core.TYPES, t.type)}</select></label>
        <label>Status <select name="status">${options(core.STATUSES, t.status)}</select></label>
        <label>Priority <select name="priority">${options(core.PRIORITIES, t.priority)}</select></label>
        <label>Due <input name="due" type="date" value="${t.due_date ?? ""}"></label>
        <label>Time <input name="time" type="time" value="${t.due_time ?? ""}"></label>
        <label>Parent <input name="parent" value="${t.parent_key ?? ""}" placeholder="HOME-1" size="10"></label>
        <label>Sprint <select name="sprint">${sprintOptions(openSprints, t.sprint_id)}</select></label>
        <label>Repeat <input name="repeat" value="${t.repeat ? repeatLabel(t.repeat) : ""}" placeholder="e.g. every 2 days, every tue at 19:00" size="22"></label>
        <label>Estimate <input name="estimate" value="${t.estimate ? estimateLabel(t.estimate) : ""}" placeholder="e.g. 30m, 2h" size="8"></label>
      </div>
      <label>Labels <input name="labels" value="${t.labels ?? ""}" placeholder="comma separated, e.g. errand, @scout"></label>
      <label>Description (markdown) <textarea name="description" rows="8">${t.description}</textarea></label>
      <button>Save</button>
    </form>
    <form method="post" action="${self}/delete" class="row" onsubmit="return confirm('Delete ${t.key} with its comments and history?')">
      <span class="grow muted">Deleting cannot be undone. To keep the history, set the status to cancelled instead.</span>
      <button class="danger">Delete ticket</button>
    </form>
  </details>

  <section>
    <h2>Sub-tickets</h2>
    ${d.children.length ? html`<ul class="tickets">${d.children.map((c) => ticketLine(c, false))}</ul>` : ""}
    <form method="post" action="/tickets" class="row quick">
      <input type="hidden" name="next" value="${self}">
      <input type="hidden" name="project" value="${t.project_key}">
      <input type="hidden" name="parent" value="${t.key}">
      <label class="grow">New sub-ticket <input name="title" placeholder="Title" required></label>
      <button>Add</button>
    </form>
  </section>

  <section>
    <h2>Attachments</h2>
    ${d.attachments.length ? html`<ul class="files">${d.attachments.map((a) => html`<li>
      ${a.type.startsWith("image/") && !a.type.includes("svg")
        ? html`<a href="/files/${a.id}"><img src="/files/${a.id}" alt="${a.name}" loading="lazy"></a>` : ""}
      <a href="/files/${a.id}">${a.name}</a> <span class="muted small">${size(a.size)}</span>
      <form method="post" action="/files/${a.id}/delete" class="inline" onsubmit="return confirm('Remove this file?')"><button class="link danger small">remove</button></form>
    </li>`)}</ul>` : ""}
    <form method="post" action="${self}/files" enctype="multipart/form-data" class="row">
      <label class="grow">Add photo or file <input type="file" name="file" multiple required></label>
      <button>Upload</button>
    </form>
  </section>

  <section>
    <h2>Comments</h2>
    ${d.comments.map((c) => html`<article class="comment">
      <header><strong>${c.author}</strong> <time class="muted">${when(c.created_at)}</time>
        <form method="post" action="/comments/${c.id}/delete" class="inline" onsubmit="return confirm('Delete this comment?')"><button class="link danger small">delete</button></form></header>
      <div class="md">${markdown(c.body)}</div>
    </article>`)}
    <form method="post" action="${self}/comments" class="card">
      <label>Comment (markdown) <textarea name="body" rows="3" required></textarea></label>
      <button>Comment</button>
    </form>
  </section>

  <section>
    <h2>Activity</h2>
    <ul class="activity">${d.activity.map((a) => html`
      <li><time class="muted">${when(a.at)}</time> <strong>${a.actor}</strong> ${a.action}${a.detail ? html`: ${a.detail}` : ""}</li>`)}
    </ul>
  </section>`);
}

// ---- settings ----

export function settingsPage(p: Page, agents: { name: string; created_at: string }[], notify: NotifySettings, newToken?: { name: string; token: string }, wip: number | null = null) {
  return layout(p, html`
  <h1>Settings</h1>
  <section>
    <h2>Agents</h2>
    <p class="muted">Each AI assistant gets its own token and acts as you over MCP (<code>/mcp</code>). A ticket labeled <code>@name</code> shows up in that agent's inbox.</p>
    ${newToken ? html`<div class="flash notice" role="status">
      <p>Token for <strong>@${newToken.name}</strong>. It is shown only now:</p>
      <pre><code>${newToken.token}</code></pre>
      <p>Claude Code: <code>claude mcp add --scope user --transport http stibbum http://&lt;stibbum-ip&gt;/mcp --header "Authorization: Bearer ${newToken.token}"</code></p>
    </div>` : ""}
    ${agents.length ? html`<ul class="agents">${agents.map((a) => html`
      <li><strong>@${a.name}</strong> <span class="muted">since ${a.created_at.slice(0, 10)}</span>
        <form method="post" action="/settings/agents/${a.name}/delete" class="inline"><button class="link danger">Revoke</button></form></li>`)}
    </ul>` : html`<p class="muted">No agents yet.</p>`}
    <form method="post" action="/settings/agents" class="row">
      <label class="grow">Name <input name="name" placeholder="scout" pattern="@?[A-Za-z0-9_\\-]{1,32}" required></label>
      <button>Create agent</button>
    </form>
  </section>
  <section>
    <h2>Work in progress</h2>
    <form method="post" action="/settings/limits" class="row">
      <label>In progress at most <input name="wip" type="number" min="0" max="1000" size="4" value="${wip ?? ""}"> tickets</label>
      <span class="grow muted small">Starting another one is refused until you finish one or move it to blocked or todo. Empty: no limit.</span>
      <button>Save</button>
    </form>
  </section>
  <section>
    <h2>Reminders</h2>
    <p class="muted">Push notifications through Gotify: a morning digest of today's and overdue tickets, and a reminder before tickets that have a time.
      Create an application in Gotify and paste its token.</p>
    <form method="post" action="/settings/reminders" class="card">
      <div class="row">
        <label class="grow">Gotify URL <input name="url" value="${notify.gotify_url ?? ""}" placeholder="http://gotify.lan:8070"></label>
        <label class="grow">App token <input name="token" autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true" placeholder="${notify.has_token ? "saved; leave empty to keep" : "Gotify → Apps → create; shown only once"}"></label>
      </div>
      <div class="row">
        <label>Morning digest at <input name="digest_time" type="time" value="${notify.digest_time ?? ""}"></label>
        <label>Remind minutes before <input name="remind_minutes" type="number" min="0" max="1440" value="${notify.remind_minutes}" size="5"></label>
        <span class="grow muted small">Empty digest time turns the digest off.
          ${notify.link_base ? html`Ticket links in notifications open ${notify.link_base}.` : "Save once to put ticket links in notifications."}
          They use the address you opened this page with.</span>
        <button>Save</button>
      </div>
    </form>
    ${notify.gotify_url && notify.has_token ? html`<form method="post" action="/settings/reminders/test" class="inline"><button class="link">Send a test notification</button></form>` : ""}
  </section>
  <section>
    <h2>Export</h2>
    <p>All your projects, sprints, tickets, comments and history as one JSON file. <a href="/export" download>Download export</a></p>
    <p class="muted">The server also keeps daily database snapshots (the last 14) in its backup folder.</p>
  </section>
  <section>
    <h2>Password</h2>
    <form method="post" action="/settings/password" class="card narrow">
      <label>Current password <input name="current" type="password" autocomplete="current-password" required></label>
      <label>New password <input name="next" type="password" autocomplete="new-password" minlength="8" required></label>
      <button>Change password</button>
    </form>
  </section>`);
}

export const notFoundPage = (p: Page) => layout(p, html`<h1>Not found</h1><p><a href="/">Back to projects</a></p>`);

// ---- board and sprint planning ----

const scripts = html`<script src="/static/sortable.js?v=${version}"></script><script src="/static/board.js?v=${version}"></script>`;

/** A draggable card: data-key is what the drag-and-drop script sends. */
const card = (t: core.Ticket) => html`<li class="tcard" data-key="${t.key}">
  <a href="/t/${t.key}" class="key">${t.key}</a> <a href="/t/${t.key}" class="title">${t.title}</a>
  <span class="meta">
    ${t.type !== "task" ? badge("t", t.type) : ""}
    ${t.priority !== "medium" ? badge("p", t.priority) : ""}
    ${due(t, "")} ${t.repeat ? html`<span class="muted" title="repeats ${repeatLabel(t.repeat)}">↻</span>` : ""} ${estimate(t)}
    ${t.labels ? t.labels.split(", ").map((l) => html`<span class="label">${l}</span>`) : ""}
  </span>
</li>`;

const sprintDates = (s: Sprint) => html`<span class="muted">${s.start_date} – ${s.end_date}</span>`;
/** " · 7 of 10 tickets" for a sprint with a limit; done tickets count, cancelled ones do not. */
const sprintFill = (s: Sprint) => (s.max_tickets ? html` · <span class="${s.open + s.done > s.max_tickets ? "danger" : ""}">${s.open + s.done} of ${s.max_tickets} tickets</span>` : "");

export function boardPage(p: Page, o: {
  sprints: Sprint[]; sprint?: Sprint; project?: string; projects: string[]; columns: [string, core.Ticket[]][]; wip: number | null;
}) {
  return layout({ ...p, wide: true }, html`
  <h1>${o.sprint ? o.sprint.name : "All open tickets"}${o.project ? html` · ${o.project}` : ""}</h1>
  ${o.sprint ? html`<p>${sprintDates(o.sprint)} ${badge("sp", o.sprint.state)}${sprintFill(o.sprint)}${sprintTime(o.sprint)}${o.sprint.goal ? html` · ${o.sprint.goal}` : ""}</p>` : ""}
  <form method="get" action="/board" class="row">
    <label>Sprint <select name="sprint">
      ${o.sprints.map((s) => html`<option value="${s.id}" ${s.id === o.sprint?.id ? "selected" : ""}>${s.name}${s.state === "active" ? " (active)" : ""}</option>`)}
      <option value="all" ${o.sprint ? "" : "selected"}>all open tickets</option>
    </select></label>
    <label>Project <select name="project"><option value="">all</option>${options(o.projects, o.project)}</select></label>
    <button>Show</button>
  </form>
  ${o.projects.length ? html`<form method="post" action="/tickets" class="row quick">
    <input type="hidden" name="next" value="/board?sprint=${o.sprint?.id ?? "all"}&project=${o.project ?? ""}">
    <input type="hidden" name="status" value="todo">
    ${o.sprint ? html`<input type="hidden" name="sprint" value="${o.sprint.id}">` : ""}
    <label>Project <select name="project">${options(o.projects, o.project)}</select></label>
    <label class="grow">New ticket${o.sprint ? html` in ${o.sprint.name}` : ""} <input name="title" placeholder="Title" required></label>
    <button>Add</button>
  </form>` : ""}
  <div class="board">
    ${o.columns.map(([status, tickets]) => html`<section class="column">
      <h2>${status.replace("_", " ")} <span class="muted"><span data-count-for="col-${status}">${tickets.length}</span>${status === "in_progress" && o.wip ? ` of ${o.wip}` : ""}</span></h2>
      <ul id="col-${status}" data-drop="board" data-status="${status}">${tickets.map(card)}</ul>
    </section>`)}
  </div>
  <p class="muted">Drag cards to change their status and order. Done tickets older than two weeks are hidden unless a sprint is selected.</p>
  ${scripts}`);
}

export function sprintsPage(p: Page, o: { open: Sprint[]; closed: Sprint[]; tickets: Map<number, core.Ticket[]>; backlog: core.Ticket[] }) {
  const next = o.open.find((s) => s.state === "planned");
  const planned = o.open.filter((s) => s.state === "planned");
  return layout(p, html`
  <h1>Sprints</h1>
  <details>
    <summary>New sprint</summary>
    <form method="post" action="/sprints" class="card">
      <p class="muted">Leave fields empty for the defaults: "Sprint N", the week after the last sprint.</p>
      <div class="row">
        <label class="grow">Name <input name="name" placeholder="Sprint N"></label>
        <label>Start <input name="start" type="date"></label>
        <label>End <input name="end" type="date"></label>
        <label>Max tickets <input name="max_tickets" type="number" min="0" max="1000" size="4" placeholder="no limit"></label>
      </div>
      <label>Goal <input name="goal" placeholder="What should this sprint achieve?"></label>
      <button>Create sprint</button>
    </form>
  </details>

  ${o.open.map((s) => html`<section class="card sprint">
    <h2>${s.name} ${badge("sp", s.state)} ${sprintDates(s)}<span class="muted small">${sprintFill(s)}${sprintTime(s)}</span> <a href="/board?sprint=${s.id}" class="small">board</a></h2>
    ${s.goal ? html`<p>${s.goal}</p>` : ""}
    <ul id="sprint-${s.id}" class="tickets plan" data-drop="plan" data-sprint="${s.id}">${(o.tickets.get(s.id) ?? []).map(card)}</ul>
    <div class="row actions">
      ${s.state === "active" ? html`<form method="post" action="/sprints/${s.id}/close" class="row">
          <label>Move unfinished to <select name="carry">
            ${planned.map((x) => html`<option value="${x.id}" ${x === next ? "selected" : ""}>${x.name}</option>`)}
            <option value="none">backlog</option>
          </select></label>
          <button>Close sprint</button>
        </form>` : html`<form method="post" action="/sprints/${s.id}/start" class="inline"><button>Start</button></form>
        <form method="post" action="/sprints/${s.id}/delete" class="inline"><button class="link danger">Delete</button></form>`}
    </div>
    <details>
      <summary>Edit</summary>
      <form method="post" action="/sprints/${s.id}" class="row">
        <label class="grow">Name <input name="name" value="${s.name}" required></label>
        <label>Start <input name="start" type="date" value="${s.start_date}" required></label>
        <label>End <input name="end" type="date" value="${s.end_date}" required></label>
        <label>Max tickets <input name="max_tickets" type="number" min="0" max="1000" size="4" value="${s.max_tickets ?? ""}" placeholder="no limit"></label>
        <label class="grow">Goal <input name="goal" value="${s.goal}"></label>
        <button>Save</button>
      </form>
    </details>
  </section>`)}

  <section class="card">
    <h2>Backlog <span class="muted" data-count-for="sprint-none">${o.backlog.length}</span></h2>
    <p class="muted">Open tickets in no sprint. Drag them into a sprint above${o.open.length ? "" : " once you created one"}.</p>
    <ul id="sprint-none" class="tickets plan" data-drop="plan" data-sprint="none">${o.backlog.map(card)}</ul>
  </section>

  ${o.closed.length ? html`<details>
    <summary>Closed sprints (${o.closed.length})</summary>
    <ul class="projects">${o.closed.map((s) => html`<li><a href="/board?sprint=${s.id}">${s.name}</a> ${sprintDates(s)}
      <span class="muted">${s.done} done${s.open ? `, ${s.open} not finished` : ""}</span></li>`)}</ul>
  </details>` : ""}
  ${scripts}`);
}
