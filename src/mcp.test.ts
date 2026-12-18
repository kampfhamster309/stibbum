import { test } from "node:test";
import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { AddressInfo } from "node:net";
import { createApp } from "./app.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAttachment } from "./core/attachments.ts";
import { addAgent, createUser } from "./core/auth.ts";
import { openDb } from "./db.ts";

test("an agent uses the MCP tools over HTTP; bad tokens are rejected", async (t) => {
  const db = openDb(":memory:");
  createUser(db, "alice", "correct horse");
  const token = addAgent(db, "alice", "scout");
  const filesDir = join(mkdtempSync(join(tmpdir(), "stibbum-mcp-")), "files");
  const server = serve({ fetch: createApp(db, filesDir).fetch, port: 0 });
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  t.after(() => server.close());

  const denied = await fetch(url, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" });
  assert.equal(denied.status, 401);

  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  t.after(() => client.close());

  const listed = (await client.listTools()).tools;
  const dueHelp = (listed.find((x) => x.name === "create_ticket")!.inputSchema.properties as Record<string, { description: string }>).due.description;
  assert.match(dueHelp, /today is \d{4}-\d{2}-\d{2}, [A-Z][a-z]+day/);
  const tools = listed.map((x) => x.name).sort();
  assert.deepEqual(tools, ["add_comment", "create_project", "create_sprint", "create_ticket", "get_attachment", "get_ticket", "list_projects", "list_sprints", "my_inbox", "search_tickets", "update_ticket"]);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return { error: !!res.isError, text: (res.content as { text: string }[])[0].text };
  };

  assert.equal((await call("create_project", { key: "home", name: "Home" })).text, "Created project HOME: Home");
  assert.match((await call("create_ticket", { project: "HOME", title: "Renew passport", due: "2027-01-15", labels: ["@scout"] })).text,
    /^Created HOME-1 \[backlog\] Renew passport \(task, due 2027-01-15\) #@scout$/);
  assert.match((await call("my_inbox")).text, /HOME-1/);
  assert.equal((await call("update_ticket", { id: "HOME-1", status: "doing" })).text, "Updated HOME-1: status: backlog → in_progress");
  await call("add_comment", { id: "HOME-1", body: "Booked an appointment." });
  assert.match((await call("get_ticket", { id: "HOME-1" })).text, /@scout: Booked an appointment\./);

  assert.match((await call("create_sprint", { goal: "Move" })).text, /^Created Sprint 1 \[planned\]/);
  assert.equal((await call("update_ticket", { id: "HOME-1", sprint: "next" })).text, "Updated HOME-1: sprint: none → Sprint 1");
  assert.match((await call("search_tickets", { sprint: "Sprint 1" })).text, /HOME-1 .*Sprint 1/);
  assert.equal((await call("search_tickets", { sprint: "none" })).text, "No matching tickets.");

  assert.match((await call("create_ticket", { project: "HOME", title: "Water plants", repeat: "weekly" })).text, /repeats weekly/);
  assert.match((await call("search_tickets", { due: "today" })).text, /^HOME-2 .*Water plants/);
  assert.match((await call("update_ticket", { id: "HOME-2", status: "done" })).text, /next occurrence: HOME-3 due/);

  // Attachments: images come back as image content the model can see; other users' files stay hidden.
  const ctx = { db, userId: 1, actor: "alice" };
  addAttachment(ctx, filesDir, "HOME-1", { name: "passport.png", type: "image/png", data: new Uint8Array([137, 80, 78, 71]) });
  addAttachment(ctx, filesDir, "HOME-1", { name: "notes.txt", type: "text/plain", data: new TextEncoder().encode("photo booth at the mall") });
  addAttachment(ctx, filesDir, "HOME-1", { name: "form.pdf", type: "application/pdf", data: new Uint8Array([1]) });
  assert.match((await call("get_ticket", { id: "HOME-1" })).text, /#1 passport\.png \(image\/png, 1 KB\)/);
  const img = await client.callTool({ name: "get_attachment", arguments: { attachment: "#1" } });
  assert.deepEqual((img.content as { type: string }[]).map((c) => c.type), ["text", "image"]);
  assert.equal((img.content as { data?: string }[])[1].data, Buffer.from([137, 80, 78, 71]).toString("base64"));
  assert.match((await call("get_attachment", { attachment: 2 })).text, /photo booth at the mall/);
  assert.match((await call("get_attachment", { attachment: 3 })).text, /cannot be shown/);
  assert.deepEqual(await call("get_attachment", { attachment: 99 }), { error: true, text: "Attachment not found." });

  const bad = await call("create_ticket", { project: "WORK", title: "x" });
  assert.deepEqual(bad, { error: true, text: "No project \"WORK\". Existing projects: HOME." });
});
