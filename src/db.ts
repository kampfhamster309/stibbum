import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";

const MIGRATIONS = new URL("./migrations/", import.meta.url);

/** Open (or create) the database and bring its schema up to date. Pass ":memory:" in tests. */
export function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

// Migration N is the N-th .sql file in name order, tracked in PRAGMA user_version:
// only ever append new files, never rename or reorder existing ones.
function migrate(db: DatabaseSync) {
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
  const current = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  for (let i = current; i < files.length; i++) {
    tx(db, () => {
      db.exec(readFileSync(new URL(files[i], MIGRATIONS), "utf8"));
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
}

/** Run fn in a transaction; inside an open transaction it just joins it. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export const now = () => new Date().toISOString();
