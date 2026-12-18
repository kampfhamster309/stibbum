# Open questions

Each has a default I'll assume if I don't decide otherwise.

## Settled (2026-12-05)

- Nothing is public. Every client connects over Tailscale, through a **Tailscale sidecar container** (`http://stibbum`).
- Scout is the persona of Claude Code in an agent app on the phone, and Claude Code over MCP is the target. pi support is a later nice-to-have.
- The model is a local Qwen model on a home server, which is ready as is.
- **We build our own** instead of adopting Plane or Vikunja.
- **Username and password login always.** There is minimal user management for a possible second user.
- **Users are entirely separate.** Each user owns their projects, labels, sprints and agents, with no sharing.
- **No agent runner.** Tickets change only while I'm interacting with Scout or another assistant.

## Shape of the tool

1. **Sprints for life:** built with the default: one sprint across all projects, weekly by default (any dates can be set). Change it if this doesn't fit.
2. **Ticket types:** built: `habit`, `appointment`, `errand` and `shopping` were added to the six original types.
3. **Workflow:** built: one global status set; a project can hide board columns it does not use.
4. **Recurring tickets:** built in M4. Completing a repeating ticket creates the next one on a fixed schedule.
5. **Dates and reminders:** built: an optional time on the due date, and Gotify pushes (a morning digest plus a reminder before a ticket's time).
6. **Estimates:** built: time (`30m`, `2h`), summed per sprint.
7. **Attachments:** built: photos and files on tickets, stored in `DATA_DIR/files` (not in the daily snapshots).

## Agents

8. **Trust:** can agents delete tickets or close sprints?
   *Default: no deletes, and no sprint close by agents.*
9. **Vault note:** done: a note in my notes vault.

## Ops

10. **Backups:** built in M4: a daily snapshot kept 14 days, optionally on another share via `BACKUP_DIR`. Is that enough?
11. **Import:** is there existing data to migrate (Jira, Todoist, Trello, Obsidian, Markdown)?
12. **Name:** keep "stibbum"?
