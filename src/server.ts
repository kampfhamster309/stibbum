import { serve } from "@hono/node-server";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { scheduleBackups } from "./backup.ts";
import { scheduleReminders } from "./core/reminders.ts";
import { openDb } from "./db.ts";

const port = Number(process.env.PORT ?? 3000);
const dataDir = process.env.DATA_DIR ?? "./data";
mkdirSync(dataDir, { recursive: true });
const db = openDb(join(dataDir, "stibbum.db"));
// Daily snapshots, 14 kept. Point BACKUP_DIR at another disk or share to survive losing the data disk.
scheduleBackups(db, process.env.BACKUP_DIR ?? join(dataDir, "backups"));
scheduleReminders(db);
const server = serve({ fetch: createApp(db, join(dataDir, "files")).fetch, port }, () =>
  console.log(`stibbum listening on :${port}`),
);

// Close the DB cleanly so the WAL is checkpointed on container stop.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => server.close(() => { db.close(); process.exit(0); }));
}
