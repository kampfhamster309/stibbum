import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.ts";
import { openDb } from "./db.ts";

test("health reports ok with a working database, 503 without", async () => {
  const db = openDb(":memory:");
  const res = await createApp(db).request("/health");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });

  db.close();
  assert.equal((await createApp(db).request("/health")).status, 503);
});
