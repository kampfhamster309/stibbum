# stibbum

A personal, single-user planner in the style of Jira, for my own projects and my life: tickets, sub-tickets, sprints and a kanban board. It runs on my Unraid NAS and is reachable only over Tailscale. An MCP server lets my self-hosted AI assistants (Scout on the phone, others) create and manage tickets. There are no background agents: tickets change only while I am talking to an assistant.

There are no teams or roles: one user (maybe two later), many assistants.

- [docs/PLAN.md](docs/PLAN.md): scope, data model, milestones
- [docs/TECH_STACK.md](docs/TECH_STACK.md): proposed stack and why
- [docs/OPEN_QUESTIONS.md](docs/OPEN_QUESTIONS.md): decisions I still need to make

Status: M0–M5 done and deployed (tested with Scout and Wren): tickets, sub-tickets, kanban, sprints, recurring tickets, due dates with times, time estimates, limits for work in progress and per sprint, photo attachments, Gotify reminders, full-text search, backups, export, MCP for agents.

## Develop

Requires Node ≥ 22.18. Node 24 is used in the container.

```sh
npm install
npm run cli -- user add alice   # first time only
npm run dev        # http://localhost:3000, data in ./data
npm test
npm run typecheck
```

## Deploy on Unraid

1. Copy the repo to the NAS, for example `/mnt/user/appdata/stibbum/src`.
2. `cp .env.example .env` and set `TS_AUTHKEY` (Tailscale admin console → Settings → Keys).
3. `docker compose up -d --build`
4. From any tailnet device: `http://stibbum/health` should return `{"status":"ok"}`.

No ports are published on the NAS. The Tailscale sidecar forwards port 80 on the tailnet to the app.

**Backups:** the app writes a snapshot of its database once a day to `/data/backups` (the 14 newest are kept). Restore by stopping the stack and copying a snapshot over `data/stibbum.db`. Set `BACKUP_DIR` in `compose.yaml` to keep them on another share. Settings → Export downloads your data as JSON. Attachments live in `data/files` and are not in the snapshots: back up that folder with the rest of appdata.

**Reminders:** under Settings → Reminders, enter the Gotify URL (for example `http://<nas-ip>:8070`) and the token of a Gotify application. stibbum then pushes a morning digest of today's and overdue tickets, and a reminder some minutes before every open ticket that has a time.

**Limits:** Settings → Work in progress caps how many tickets can be in progress at once; starting another is refused (also for agents) until one is done, blocked or back in todo. Each sprint can have a max ticket count (sprint form → Max tickets); done tickets count, cancelled ones do not. A repeating ticket whose sprint is full gets its next occurrence in the backlog.

## Users and agents

Run inside the container on the NAS:

```sh
docker compose exec stibbum node src/cli.ts user add alice            # asks for the password
docker compose exec stibbum node src/cli.ts agent add alice scout    # prints the MCP token once
docker compose exec stibbum node src/cli.ts                           # all commands
```

An agent acts as its user, and its changes show up as `@scout` in comments and the activity log. To replace a token, remove the agent and add it again.

## Connect an agent

Each assistant gets its own agent and token (Settings → Agents, or `agent add`). Nothing in stibbum is tied to a name: the agent `wren` sees tickets labeled `@wren` in `my_inbox`, and her changes show up as `@wren`. The MCP server tells every agent its own name and today's date, because not every agent app passes the date to its model.

### Claude Code (Scout)

On the phone, or any tailnet machine with Claude Code:

```sh
claude mcp add --scope user --transport http stibbum http://<stibbum-ip>/mcp \
  --header "Authorization: Bearer stb_..."
```

- Use the stibbum node's Tailscale IP (`100.x.y.z`, shown in the Tailscale admin console). The phone runs Tailscale with `--accept-dns=false`, so the name `stibbum` does not resolve there.
- Start a new Claude Code session afterwards so Claude Code loads the server.
- Tools: `list_projects`, `create_project`, `search_tickets`, `get_ticket`, `create_ticket`, `update_ticket`, `add_comment`, `my_inbox`, `list_sprints`, `create_sprint`. Agents can plan sprints and move tickets into them; starting and closing sprints is left to the web UI. `search_tickets` takes `due` (`overdue`, `today`, `week`…) and `query` (full-text over titles, descriptions and comments); create and update take `repeat` (`weekly`, `every 2 weeks`…).

### OpenMinis on iOS (Wren)

1. The iPhone needs the Tailscale app, connected to the tailnet.
2. In OpenMinis: Settings → MCP Integrations, add an HTTP server with URL `http://<stibbum-ip>/mcp` and the header `Authorization: Bearer stb_...`. A Claude-Desktop-style JSON import also works:
   ```json
   { "mcpServers": { "stibbum": { "type": "http", "url": "http://<stibbum-ip>/mcp", "headers": { "Authorization": "Bearer stb_..." } } } }
   ```
3. If the app refuses plain `http://` (iOS apps often do), switch the sidecar to HTTPS. It stays tailnet-only:
   - In the Tailscale admin console, enable MagicDNS and HTTPS certificates.
   - In `compose.yaml`, mount `./tailscale/serve-https.json` instead of `./tailscale/serve.json`, then `docker compose up -d`.
   - Wren uses `https://stibbum.<your-tailnet>.ts.net/mcp`. Scout keeps using `http://<stibbum-ip>/mcp`, because port 80 stays open on the tailnet.
   - Note: the certificate's hostname (`stibbum.<tailnet>.ts.net`) shows up in public certificate transparency logs. The server is still unreachable from the internet.

## License

MIT, see [LICENSE](LICENSE).
