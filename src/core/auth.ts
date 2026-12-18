import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { now } from "../db.ts";
import { UserError } from "./errors.ts";

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [alg, N, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt") return false;
  const expected = Buffer.from(hash, "base64");
  const actual = scryptSync(password, Buffer.from(salt, "base64"), expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return timingSafeEqual(actual, expected);
}

// Tokens are 256 random bits, so a plain SHA-256 is enough to store them (no slow hash needed).
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function checkPassword(password: string) {
  if (password.length < 8) throw new UserError("Password must be at least 8 characters.");
}

function userId(db: DatabaseSync, username: string): number {
  const row = db.prepare("SELECT id FROM users WHERE username = ?").get(username) as { id: number } | undefined;
  if (!row) throw new UserError(`No user "${username}".`);
  return row.id;
}

export function createUser(db: DatabaseSync, username: string, password: string) {
  if (!/^[a-z0-9_.-]{2,32}$/i.test(username)) throw new UserError("Username: 2-32 letters, digits, _ . -");
  checkPassword(password);
  if (db.prepare("SELECT 1 FROM users WHERE username = ?").get(username)) throw new UserError(`User "${username}" exists.`);
  db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)").run(username, hashPassword(password), now());
}

export function setPassword(db: DatabaseSync, username: string, password: string) {
  checkPassword(password);
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(password), userId(db, username));
}

export function listUsers(db: DatabaseSync) {
  return db.prepare("SELECT username, created_at FROM users ORDER BY username").all() as { username: string; created_at: string }[];
}

/** Create an agent for a user and return its token. The token is not stored and cannot be shown again. */
export function addAgent(db: DatabaseSync, username: string, name: string): string {
  name = name.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new UserError("Agent name: 1-32 letters, digits, _ -");
  const uid = userId(db, username);
  if (db.prepare("SELECT 1 FROM agents WHERE user_id = ? AND name = ?").get(uid, name)) {
    throw new UserError(`Agent "${name}" exists for ${username}. Remove it first to issue a new token.`);
  }
  const token = "stb_" + randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO agents (user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)").run(uid, name, hashToken(token), now());
  return token;
}

export function listAgents(db: DatabaseSync) {
  return db.prepare(
    "SELECT u.username, a.name, a.created_at FROM agents a JOIN users u ON u.id = a.user_id ORDER BY u.username, a.name",
  ).all() as { username: string; name: string; created_at: string }[];
}

export function removeAgent(db: DatabaseSync, username: string, name: string) {
  const res = db.prepare("DELETE FROM agents WHERE user_id = ? AND name = ?").run(userId(db, username), name.replace(/^@/, ""));
  if (res.changes === 0) throw new UserError(`No agent "${name}" for ${username}.`);
}

// ---- web sessions ----

const SESSION_DAYS = 90;
let dummyHash: string | undefined;

export type SessionUser = { id: number; username: string };

/** Check the password and return a new session token, or undefined. */
export function login(db: DatabaseSync, username: string, password: string): string | undefined {
  const row = db.prepare("SELECT id, password_hash FROM users WHERE username = ?").get(username) as
    | { id: number; password_hash: string }
    | undefined;
  // Hash even for unknown users, so the response time does not reveal which usernames exist.
  const ok = verifyPassword(password, row?.password_hash ?? (dummyHash ??= hashPassword("dummy-password")));
  if (!row || !ok) return undefined;
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now());
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(hashToken(token), row.id, expires);
  return token;
}

export function userForSession(db: DatabaseSync, token: string): SessionUser | undefined {
  return db.prepare(`SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?`).get(hashToken(token), now()) as SessionUser | undefined;
}

export function logout(db: DatabaseSync, token: string) {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
}

/** Change the password after checking the current one; ends all other sessions of the user. */
export function changePassword(db: DatabaseSync, user: SessionUser, current: string, next: string, keepSession: string) {
  const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(user.id) as { password_hash: string };
  if (!verifyPassword(current, row.password_hash)) throw new UserError("Current password is wrong.");
  setPassword(db, user.username, next);
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(user.id, hashToken(keepSession));
}

// ---- agents ----

export type Agent = { userId: number; name: string };

export function agentForToken(db: DatabaseSync, token: string): Agent | undefined {
  const row = db.prepare("SELECT user_id, name FROM agents WHERE token_hash = ?").get(hashToken(token)) as
    | { user_id: number; name: string }
    | undefined;
  return row && { userId: row.user_id, name: row.name };
}
