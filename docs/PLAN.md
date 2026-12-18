# Plan

## Goal

One place to plan both projects and life. It should be quick to use from a browser and usable through my own AI assistants, mainly **Scout** on the phone ("create a ticket to renew the passport, due next month"). Assistants work on tickets only while I'm talking to them: there is no background automation.

## Constraints

- **Nothing is reachable from the public internet.** Every client connects over Tailscale. There are no tunnels, no public DNS and no OAuth.
- **All AI is self-hosted:** a local Qwen model on a home server. The app itself never calls an LLM.
- Hosted on the Unraid NAS as Docker containers (the app plus a Tailscale sidecar).

## The assistants

| Client | Where | How it talks to stibbum |
|---|---|---|
| Scout via **Claude Code** (an agent app on the phone) | phone, tailnet | MCP over HTTP: an `mcpServers` entry with `type: "http"` and a bearer header |
| Claude Code on the PC | tailnet | the same |
| Scout via **pi** | phone, tailnet | later, nice-to-have: pi has no MCP support (unverified), so it would get a small Python stdlib CLI. The phone has no `curl`. |

## Users

Minimal and deliberately so. There is one user now and possibly a second later, with the same needs.

- `users(id, username, password_hash)`. Passwords are hashed with argon2id. Login creates a session cookie.
- There is no sign-up, no roles and no password reset UI. Users are managed with a CLI inside the container: `stibbum user add <name>` and `stibbum user passwd <name>`.
- Each user owns their own projects, labels, sprints and agent tokens. Nothing is shared between users.
- *Very much later, optional:* moving a single ticket to another user, or sharing one ticket with several users. Nothing gets built for this now.
- Agent tokens belong to a user. An MCP call acts as that user, and the activity log records it as `agent-name`.

## Non-goals

- Teams, roles, permissions, sharing and workflow schemes
- Background agents and automation: tickets change only when I or an assistant I'm talking to change them
- Public access of any kind
- Time tracking, reports and burndown charts (maybe later)
- A native mobile app: the web UI is responsive, and Scout covers the rest

## Concepts

| Concept | Meaning |
|---|---|
| **Project** | A container with a short key (`HOME`, `STIB`, `FIT`). Ticket IDs are `KEY-123`. |
| **Ticket** | One table for everything. It has a `type`: `epic`, `story`, `task`, `bug`, `chore`, `idea`, … The type list is editable. |
| **Sub-ticket** | Any ticket with a `parent_id`. Nesting is arbitrary (epic → story → sub-task), and the UI shows about 3 levels. |
| **Status** | One global workflow: `backlog → todo → in_progress → blocked → done` (plus `cancelled`). Kanban columns are these statuses. |
| **Sprint** | A time box (start and end date, a goal) that tickets are assigned to. It can span projects. Each user has one active sprint at a time. |
| **Label** | Free-form tags. `@scout` marks tickets meant for Scout, and `my_inbox()` lists them. |
| **Comment** | A timeline of notes on a ticket, written by the user or by an agent. |
| **Activity log** | An append-only record of who changed what (user or agent name). |

### Data model (first cut)

```
users(id, username, password_hash, created_at)
sessions(id, user_id, expires_at)
agents(id, user_id, name, token_hash)
projects(id, user_id, key, name, archived)
tickets(id, project_id, number, parent_id, type, title, description_md,
        status, priority, sprint_id, due_date, estimate, rank,
        created_at, updated_at, closed_at)
labels(id, user_id, name, color)   ticket_labels(ticket_id, label_id)
sprints(id, user_id, name, goal, start_date, end_date, state)  -- planned|active|closed
comments(id, ticket_id, author, body_md, created_at)
links(from_id, to_id, kind)        -- blocks, relates, duplicates
activity(id, ticket_id, actor, action, diff_json, at)
```

- `rank` is a fractional/lexorank string for drag-and-drop ordering within a column.
- Every query is scoped by `user_id` in the core service layer. That single check is what keeps two users apart.

## MCP server

The MCP server runs in the same process as the web app, at `/mcp`, over Streamable HTTP. Each agent authenticates with its own bearer token.

**Designed for a local model.** local Qwen is slower and weaker at tool use than frontier models, and every tool description costs context on every turn. So:

- **Few tools,** each with a one-sentence description and flat parameters.
- **Compact results:** short markdown or one line per ticket, not big JSON dumps.
- **Forgiving input:** accept `STIB-12` or `12`, status names in any case, and dates like `2026-12-24` or "next friday" (parsed server-side).
- **No reliance on `response_format` / JSON schema,** because the local inference server doesn't implement it.

Tools (M1, built):

- `list_projects()`, `create_project(key, name)`
- `search_tickets(query?, project?, status?, label?, type?, parent?)`: open tickets only unless `status` is given (or `all`)
- `get_ticket(id)`: includes sub-tickets and comments
- `create_ticket(project, title, type?, description?, parent?, priority?, due?, status?, labels?)`
- `update_ticket(id, title?, description?, status?, type?, priority?, due?, parent?, add_labels?, remove_labels?)`
- `add_comment(id, body)`
- `my_inbox()`: open tickets labeled with the calling agent's name, so I can tell Scout "check your stibbum inbox"

Since M3: `sprint` on search, create and update (a name, `active`, `next`, or `none` for the backlog), plus `list_sprints()` and `create_sprint(name?, goal?, start?, end?)`. Starting and closing sprints is web-only. Due dates accept `YYYY-MM-DD`, `today` and `tomorrow`. The agent knows the date and resolves "next friday" itself.

**Tested 2026-12-05:** Claude Code 2.1.337 → phone model bridge → local Qwen → stibbum. Qwen created a project, an epic with three sub-tickets, labels and due dates (1m41s), then found tickets by description, updated two, commented and summarized (1m28s). There were no tool errors.

The web UI is server-rendered and calls the same core services directly.

## Milestones

Each milestone is usable on its own.

| # | Milestone | Done when |
|---|---|---|
| M0 ✅ | Skeleton | Repo, Docker image, compose file with the Tailscale sidecar, SQLite file in `/data`, health check. Reachable as `http://stibbum` on the tailnet. |
| M1 ✅ | Core + MCP | Schema and migrations, the users CLI, agent tokens, ticket service, MCP tools. **Scout (Claude Code on the phone) can plan through stibbum on the phone**, tested over mobile data. |
| M2 ✅ | Web UI: tickets | Login, project list, backlog, ticket detail with sub-tickets, comments and markdown, quick-create, agent token management. |
| M3 ✅ | Kanban and sprints | Board per sprint or project with drag and drop, sprint planning view, closing a sprint moves unfinished tickets on. |
| M4 ✅ | Life features | Recurring tickets (chores, habits), due-date views ("today / this week"), search, backups and export. |
| M5 ✅ | Gaps and wishes | Delete tickets, comments and projects (web only); archive projects; life ticket types; time estimates; hidden board columns per project; photo attachments; Gotify reminders. |
| later | pi access | Nice-to-have: a `stib` CLI for pi, plus a short note in the vault. |

M1 comes before the UI on purpose. Tool use by the local model is the riskiest part, so it should be proven first.

## Hosting on Unraid

- A compose stack with two services:
  - `tailscale`: the official `tailscale/tailscale` image, hostname `stibbum`, state in `/mnt/user/appdata/stibbum/tailscale`, auth key from an env file.
  - `stibbum`: `network_mode: service:tailscale`, with data in `/mnt/user/appdata/stibbum/data`.
- No ports are published on the NAS, so stibbum is reachable **only** through the tailnet.
- Backups: nightly `sqlite3 .backup` into a share that is already backed up.
