import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backup, type DatabaseSync } from "node:sqlite";
import { localDate } from "./core/dates.ts";

const NAME = /^stibbum-\d{4}-\d{2}-\d{2}\.db$/;

/** Write today's snapshot if it does not exist yet, then keep only the newest `keep` snapshots. */
export async function runBackup(db: DatabaseSync, dir: string, keep = 14, today = localDate(new Date())): Promise<string | null> {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `stibbum-${today}.db`);
  const existing = readdirSync(dir).filter((f) => NAME.test(f)).sort();
  let written: string | null = null;
  if (!existing.includes(`stibbum-${today}.db`)) {
    // Write under a temporary name first, so a crash never leaves a half-written file that looks complete.
    await backup(db, file + ".tmp");
    renameSync(file + ".tmp", file);
    existing.push(`stibbum-${today}.db`);
    written = file;
  }
  for (const old of existing.sort().slice(0, -keep)) rmSync(join(dir, old));
  return written;
}

/** Check once at startup and then hourly, so a restart or a sleeping NAS never skips a day. */
export function scheduleBackups(db: DatabaseSync, dir: string) {
  const run = () => runBackup(db, dir).then(
    (file) => file && console.log(`backup written: ${file}`),
    (err) => console.error("backup failed:", err),
  );
  run();
  return setInterval(run, 60 * 60 * 1000).unref();
}
