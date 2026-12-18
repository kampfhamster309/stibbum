import { Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { agentForToken } from "./core/auth.ts";
import { createMcp } from "./mcp.ts";
import { createWeb } from "./web/web.ts";

/** filesDir holds ticket attachments. */
export function createApp(db: DatabaseSync, filesDir = "./data/files") {
  const app = new Hono();
  const mcp = createMcp(db, filesDir);

  app.get("/health", (c) => {
    try {
      db.prepare("SELECT 1").get();
      return c.json({ status: "ok" });
    } catch (err) {
      return c.json({ status: "error", error: String(err) }, 503);
    }
  });

  app.all("/mcp", async (c) => {
    const token = c.req.header("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const agent = token ? agentForToken(db, token) : undefined;
    if (!token || !agent) return c.json({ error: "missing or invalid bearer token" }, 401);
    return mcp.fetch(c.req.raw, { authInfo: { token, clientId: agent.name, scopes: [], extra: { agent } } });
  });

  app.route("/", createWeb(db, filesDir));
  return app;
}
