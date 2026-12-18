import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import * as z from "zod";
import { getAttachment } from "./core/attachments.ts";
import type { Agent } from "./core/auth.ts";
import { estimateLabel, localDate, localDateTime, repeatLabel } from "./core/dates.ts";
import { UserError } from "./core/errors.ts";
import * as sprints from "./core/sprints.ts";
import * as core from "./core/tickets.ts";

// Kept short on purpose: the local model reads all of this on every turn.
const INSTRUCTIONS = `Personal planner. Ticket ids are PROJECT-NUMBER, e.g. HOME-12.
Statuses: ${core.STATUSES.join(", ")}. Types: ${core.TYPES.join(", ")}. Priorities: ${core.PRIORITIES.join(", ")}.
Dates are YYYY-MM-DD. A sub-ticket is a ticket with a parent. Labels starting with @ are for an agent: my_inbox lists yours.
Sprints are weekly time boxes across all projects; refer to one by name, "active" or "next". Tickets without a sprint are the backlog.`;

const id = z.string().describe("Ticket id, e.g. HOME-12");
const opt = (description: string) => z.string().optional().describe(description);

// ---- formatting: compact text, one line per ticket ----

function line(t: core.Ticket): string {
  const meta = [t.type, t.priority !== "medium" ? t.priority : "", t.due_date ? `due ${t.due_date}${t.due_time ? ` ${t.due_time}` : ""}` : "",
    t.repeat ? `repeats ${repeatLabel(t.repeat)}` : "", t.estimate ? `est ${estimateLabel(t.estimate)}` : "", t.parent_key ? `in ${t.parent_key}` : "", t.sprint_name ?? ""]
    .filter(Boolean).join(", ");
  return `${t.key} [${t.status}] ${t.title} (${meta})${t.labels ? ` #${t.labels.split(", ").join(" #")}` : ""}`;
}

function list(r: { tickets: core.Ticket[]; more: boolean }, empty: string): string {
  if (r.tickets.length === 0) return empty;
  return r.tickets.map(line).join("\n") + (r.more ? "\n(more results: narrow the search)" : "");
}

function detail({ ticket: t, children, comments, attachments }: ReturnType<typeof core.getTicket>): string {
  const out = [
    `${t.key}: ${t.title}`,
    `type: ${t.type} | status: ${t.status} | priority: ${t.priority}${t.due_date ? ` | due: ${t.due_date}${t.due_time ? ` ${t.due_time}` : ""}` : ""}`,
  ];
  if (t.parent_key) out.push(`parent: ${t.parent_key} ${t.parent_title}`);
  if (t.labels) out.push(`labels: ${t.labels}`);
  out.push(`created ${t.created_at.slice(0, 10)}, updated ${t.updated_at.slice(0, 10)}`);
  if (t.description) out.push("", t.description);
  if (children.length) out.push("", "Sub-tickets:", ...children.map((c) => `- ${line(c)}`));
  if (attachments.length) out.push("", "Attachments (open with get_attachment):",
    ...attachments.map((a) => `- #${a.id} ${a.name} (${a.type}, ${Math.ceil(a.size / 1024)} KB)`));
  if (comments.length) out.push("", "Comments:", ...comments.map((c) => `- ${localDateTime(c.created_at)} ${c.author}: ${c.body}`));
  return out.join("\n");
}

// ---- server ----

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

// The model reads these directly; other types are listed but not sent.
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const isText = (type: string) => type.startsWith("text/") || ["application/json", "application/xml"].includes(type);
// shortcut: images are sent at full size (no resizing library); the model server scales them down. Add resizing if big photos fail.
const MAX_SEND = 10 * 1024 * 1024;

function buildServer(db: DatabaseSync, agent: Agent, filesDir: string): McpServer {
  const ctx: core.Ctx = { db, userId: agent.userId, actor: `@${agent.name}` };
  // Not every agent app tells its model the date (Claude Code does), so the server does: needed for "next friday".
  const d = new Date();
  const today = `today is ${localDate(d)}, ${d.toLocaleDateString("en", { weekday: "long" })}`;
  const server = new McpServer({ name: "stibbum", version: "0.1.0" }, { instructions: `${INSTRUCTIONS}\nYou are @${agent.name}; ${today}.` });

  // Bad input comes back as a readable tool error the model can correct, not as a protocol failure.
  const tool = <S extends z.ZodObject>(name: string, description: string, schema: S, readOnly: boolean, fn: (a: z.infer<S>) => string | Content[]) =>
    server.registerTool(name, { description, inputSchema: schema as z.ZodObject, annotations: { readOnlyHint: readOnly } }, async (args: unknown) => {
      try {
        const out = fn(args as z.infer<S>);
        return { content: typeof out === "string" ? [{ type: "text" as const, text: out }] : out };
      } catch (err) {
        if (err instanceof UserError) return { content: [{ type: "text" as const, text: err.message }], isError: true };
        throw err;
      }
    });

  tool("list_projects", "List projects with their keys and number of open tickets.", z.object({}), true, () => {
    const ps = core.listProjects(ctx);
    return ps.length ? ps.map((p) => `${p.key}: ${p.name} (${p.open} open)`).join("\n") : "No projects yet. Create one with create_project.";
  });

  tool("create_project", "Create a project.", z.object({
    key: z.string().describe("2-10 letters/digits, e.g. HOME"),
    name: z.string(),
  }), false, (a) => {
    const p = core.createProject(ctx, a.key, a.name);
    return `Created project ${p.key}: ${p.name}`;
  });

  tool("search_tickets", "Find tickets. Without status only open tickets are returned; status \"all\" returns every ticket.", z.object({
    query: opt("Words in title, description or comments"),
    project: opt("Project key"),
    status: opt("A status, \"open\" (default) or \"all\""),
    label: opt("Label name"),
    type: opt("Ticket type"),
    parent: opt("Only sub-tickets of this ticket id"),
    sprint: opt("Sprint name, \"active\", \"next\" or \"none\" for the backlog"),
    due: opt("overdue, today, week (next 7 days), any, or YYYY-MM-DD for due by that day"),
  }), true, (a) => list(core.searchTickets(ctx, a), "No matching tickets."));

  tool("get_ticket", "Show one ticket with description, sub-tickets and comments.", z.object({ id }), true,
    (a) => detail(core.getTicket(ctx, a.id)));

  tool("get_attachment", "Open a file attached to a ticket: images are shown to you, text files returned as text. Ids are listed by get_ticket.", z.object({
    attachment: z.union([z.number(), z.string()]).describe("Attachment id, e.g. 3 or #3"),
  }), true, (a) => {
    const id = Number(String(a.attachment).replace(/^#/, ""));
    if (!Number.isInteger(id)) throw new UserError(`"${a.attachment}" is not an attachment id. get_ticket lists them as #N.`);
    const f = getAttachment(ctx, id);
    const head = `${f.name} (${f.type}) on ${f.key}`;
    if (f.size > MAX_SEND) return `${head} is ${Math.round(f.size / 1024 / 1024)} MB, too large to send. Open it in the web UI.`;
    if (!IMAGE_TYPES.includes(f.type) && !isText(f.type)) return `${head}: this file type cannot be shown to you. Open it in the web UI.`;
    const data = readFileSync(join(filesDir, String(f.id)));
    if (isText(f.type)) return `${head}:\n\n${data.toString("utf8")}`;
    return [{ type: "text", text: head }, { type: "image", data: data.toString("base64"), mimeType: f.type }];
  });

  tool("create_ticket", "Create a ticket. Defaults: type task, status backlog, priority medium.", z.object({
    project: z.string().describe("Project key"),
    title: z.string(),
    type: opt("Ticket type"),
    description: opt("Markdown"),
    parent: opt("Parent ticket id, makes this a sub-ticket"),
    priority: opt("low, medium or high"),
    due: opt(`YYYY-MM-DD (${today})`),
    time: opt("HH:MM for appointments; the user gets a push reminder before it"),
    status: opt("Initial status"),
    sprint: opt("Sprint name, \"active\" or \"next\""),
    repeat: opt("daily, every 2 days, weekly, monthly, or weekdays like \"every tuesday\" or \"mon, thu\"; may end in \"at HH:MM\". Done creates the next one"),
    estimate: opt("Time needed, e.g. 30m, 2h, 1h30m"),
    labels: z.array(z.string()).optional(),
  }), false, (a) => `Created ${line(core.createTicket(ctx, a))}`);

  tool("update_ticket", "Change a ticket. Only the given fields change; due or parent \"none\" clears them.", z.object({
    id,
    title: opt("New title"),
    description: opt("New description, replaces the old one"),
    status: opt("New status"),
    type: opt("New type"),
    priority: opt("low, medium or high"),
    due: opt(`YYYY-MM-DD or none (${today})`),
    time: opt("HH:MM or none; the user gets a push reminder before it"),
    parent: opt("Parent ticket id or none"),
    sprint: opt("Sprint name, \"active\", \"next\" or none"),
    repeat: opt("daily, every N days/weeks/months, weekdays like \"every tuesday at 19:00\", or none"),
    estimate: opt("Time needed, e.g. 30m, 2h, or none"),
    add_labels: z.array(z.string()).optional(),
    remove_labels: z.array(z.string()).optional(),
  }), false, ({ id, ...patch }) => {
    const { ticket, changes } = core.updateTicket(ctx, id, patch);
    return changes.length ? `Updated ${ticket.key}: ${changes.join("; ")}` : `Nothing to change on ${ticket.key}.`;
  });

  tool("add_comment", "Add a comment to a ticket.", z.object({ id, body: z.string().describe("Markdown") }), false, (a) => {
    const t = core.addComment(ctx, a.id, a.body);
    return `Commented on ${t.key}.`;
  });

  const sprintLine = (x: sprints.Sprint) =>
    `${x.name} [${x.state}] ${x.start_date} to ${x.end_date}, ${x.open} open, ${x.done} done${x.max_tickets ? ` (limit ${x.max_tickets} tickets)` : ""}${
      x.planned_minutes ? `, ${estimateLabel(x.done_minutes || 0)} of ${estimateLabel(x.planned_minutes)} estimated time done` : ""}${x.goal ? ` · goal: ${x.goal}` : ""}`;

  tool("list_sprints", "List sprints. Without state: active and planned ones.", z.object({
    state: opt("planned, active or closed"),
  }), true, (a) => {
    const list = sprints.listSprints(ctx, a.state).filter((x) => a.state || x.state !== "closed");
    return list.length ? list.map(sprintLine).join("\n") : "No sprints. Create one with create_sprint.";
  });

  tool("create_sprint", "Plan a new sprint. Defaults: next free week, named Sprint N.", z.object({
    name: opt("Sprint name"),
    goal: opt("What the sprint should achieve"),
    start: opt("YYYY-MM-DD"),
    end: opt("YYYY-MM-DD"),
    max_tickets: opt("At most this many tickets in the sprint, to keep it achievable"),
  }), false, (a) => `Created ${sprintLine(sprints.createSprint(ctx, a))}`);

  tool("my_inbox", `Open tickets labeled @${agent.name}, meant for you.`, z.object({}), true,
    () => list(core.searchTickets(ctx, { label: `@${agent.name}` }), "Inbox is empty."));

  return server;
}

/** The /mcp endpoint. The caller must already have authenticated the agent and pass it as authInfo.extra.agent. */
export function createMcp(db: DatabaseSync, filesDir: string) {
  return createMcpHandler(({ authInfo }) => {
    const agent = authInfo?.extra?.agent as Agent | undefined;
    if (!agent) throw new Error("MCP request without an authenticated agent");
    return buildServer(db, agent, filesDir);
  });
}
