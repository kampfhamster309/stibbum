# Tech stack proposal

## First: build or adopt?

Before writing code, I checked existing self-hosted tools (as of Dec 2026):

| Tool | Sprints | Sub-tasks | MCP | Weight |
|---|---|---|---|---|
| Plane | yes (cycles) | yes | official | heavy: Postgres, Redis, MinIO, RabbitMQ… |
| Vikunja | no | via relations | several community servers | very light (single Go binary) |
| OpenProject / Huly / Taiga / Leantime | yes | yes | not verified | medium to heavy |
| Kanboard / WeKan / Focalboard | no | partly | not verified | light, but Focalboard is effectively dead |

**Plane plus its official MCP server is the realistic "don't build it" option.** It covers sprints, kanban and sub-tickets today. Its downsides:

- It is team-shaped (workspaces, members, roles) and heavy for a NAS.
- Its MCP tool set was written for frontier models. It is large and verbose, which hurts on a local Qwen.

**Vikunja** is lightweight but has no sprints. Building is reasonable because the parts that make this tool different (single-user simplicity, cross-project life sprints, a small tool set tuned for a local model, agents as first-class actors) are what these tools lack, and the core CRUD is small.

## Recommended stack (if building)

**One TypeScript codebase, one process, one container, one SQLite file.**

| Layer | Choice | Why |
|---|---|---|
| Runtime | Node 24 LTS, running `.ts` files directly (type stripping) | One language for UI, API and MCP, and no build step for the server. `tsc` is used for type checking only. |
| HTTP server | Hono | Small, and serves the API, the SPA and `/mcp` from one app. |
| MCP | `@modelcontextprotocol/server` (TS SDK v2), Streamable HTTP, bearer token per agent | No OAuth needed: nothing is public, and Claude Code accepts static headers. |
| DB | SQLite (WAL) via Node's built-in `node:sqlite`, plain SQL migration files | No database container and no native addon. Backup is one file. Add an ORM only if raw SQL starts to hurt. |
| Search | SQLite FTS5 over title, description and comments, kept current by triggers; accent-insensitive prefix matching | Built in. |
| Frontend | Server-rendered HTML (Hono's `html` template, auto-escaping), plain forms, one hand-written CSS file with dark mode. `markdown-it` for descriptions and comments (raw HTML off). M3 kanban: SortableJS for drag and drop (touch support). | Changed in M2 from the planned React SPA: no build step, no JSON API or client state to maintain, works without JavaScript. Enough for one or two users. |
| Validation | Zod, shared by API and MCP tool schemas | Define each input once and use it in both places. |
| Auth | `users` table with scrypt password hashes (`node:crypto`), session cookie for the web UI (M2), per-agent bearer tokens (SHA-256 stored) for MCP. Users are managed by a CLI inside the container. | No crypto dependency. Minimal, but ready for a second user. |
| pi (later) | `stib` CLI, a single-file Python stdlib script (`urllib`) | Nice-to-have. The phone has `python3` but no curl. |
| Packaging | Multi-stage Dockerfile, a local image (or a private registry), compose on Unraid | No public registry needed. |
| Network | Tailscale sidecar (`tailscale/tailscale`), app on `network_mode: service:tailscale` | Gets its own tailnet name, `stibbum`, and publishes no ports on the NAS. |
| Tests | `node:test` (built in), plus a scripted smoke test against the local model to check tool-use quality | No test framework dependency. |

### Alternatives considered

- **Go single binary** (Go MCP SDK v1.x, templ/htmx UI): the smallest footprint. But drag-and-drop kanban in htmx is more work, and there would be two languages if the UI ends up React anyway.
- **Python (FastAPI + MCP Python SDK v2)**: fine, but it still needs a separate JS frontend.
- **Postgres**: unnecessary for one user.

## Repo layout (planned)

```
src/
  db/          schema.ts, migrations/
  core/        ticket, sprint and label services (the only place with business logic)
  web/         server-rendered pages and form actions → core
  mcp/         MCP tool definitions → core
cli/stib       Python stdlib CLI for pi (later)
Dockerfile
```

The web and MCP layers stay thin and both call `core`, so the interfaces cannot drift apart.
