import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../app.ts";
import { createUser } from "../core/auth.ts";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db.ts";

const ORIGIN = "http://stibbum.test";

function setup() {
  const db = openDb(":memory:");
  createUser(db, "alice", "correct horse");
  createUser(db, "other", "battery staple");
  const filesDir = join(mkdtempSync(join(tmpdir(), "stibbum-test-")), "files");
  const app = createApp(db, filesDir);

  // A tiny browser: keeps the session cookie and sends same-origin form posts.
  const browser = () => {
    let cookie = "";
    const req = async (path: string, init: RequestInit = {}) => {
      const res = await app.request(ORIGIN + path, { ...init, headers: { cookie, ...(init.headers as Record<string, string>) } });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0];
      return res;
    };
    const post = (path: string, fields: Record<string, string>, origin = ORIGIN) =>
      req(path, { method: "POST", body: new URLSearchParams(fields), headers: { origin, "content-type": "application/x-www-form-urlencoded" } });
    const upload = (path: string, form: FormData) => req(path, { method: "POST", body: form, headers: { origin: ORIGIN } });
    return { get: (p: string) => req(p), post, upload };
  };
  return { db, browser, filesDir };
}

async function loggedIn(b: ReturnType<ReturnType<typeof setup>["browser"]>, user = "alice", pw = "correct horse") {
  const res = await b.post("/login", { username: user, password: pw });
  assert.equal(res.status, 302);
}

test("pages need a login; wrong passwords are refused", async () => {
  const b = setup().browser();
  const res = await b.get("/tickets");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/login");
  assert.equal((await b.post("/login", { username: "alice", password: "nope-nope" })).status, 401);
  assert.equal((await b.post("/login", { username: "ghost", password: "nope-nope" })).status, 401);
  await loggedIn(b);
  assert.equal((await b.get("/")).status, 200);
  // Asset links carry a content version, so a deploy is never hidden behind a cached stylesheet.
  const css = (await (await b.get("/")).text()).match(/href="(\/static\/style\.css\?v=[0-9a-f]{10})"/)![1];
  assert.equal((await b.get(css)).status, 200);

  await b.post("/logout", {});
  assert.equal((await b.get("/")).status, 302);
});

test("create a project and tickets through forms, then edit and comment", async () => {
  const b = setup().browser();
  await loggedIn(b);
  assert.equal((await b.post("/projects", { key: "home", name: "Home" })).headers.get("location"), "/tickets?project=HOME");
  await b.post("/tickets", { project: "HOME", title: "Move flat", type: "epic", next: "/tickets?project=HOME" });
  const sub = await b.post("/tickets", { project: "HOME", title: "Book van", parent: "HOME-1", next: "/t/HOME-1" });
  assert.equal(sub.headers.get("location"), "/t/HOME-1");

  const edit = await b.post("/t/HOME-2", { title: "Book van", status: "todo", priority: "high", due: "2026-12-20", parent: "HOME-1", labels: "@scout, errand", description: "Ask **Sixt**", type: "task" });
  assert.equal(edit.headers.get("location"), "/t/HOME-2");
  await b.post("/t/HOME-2", { labels: "errand" });
  await b.post("/t/HOME-2/comments", { body: "Called them." });

  const page = await (await b.get("/t/HOME-2")).text();
  assert.match(page, /<strong>Sixt<\/strong>/);
  assert.match(page, /Called them\./);
  assert.match(page, /labels removed: @scout/);
  assert.doesNotMatch(page, /class="label"[^>]*>@scout/);

  // Sub-tickets fold under their parent; with the parent filtered out they stand alone with an "in" hint.
  const list = await (await b.get("/tickets?project=HOME")).text();
  assert.match(list, /<li class="group"><details>\s*<summary>[\s\S]*?HOME-1[\s\S]*?1 sub-ticket<\/span><\/summary>\s*<ul class="tickets sub">[\s\S]*?HOME-2/);
  assert.doesNotMatch(list, /in HOME-1/);
  const todo = await (await b.get("/tickets?project=HOME&status=todo")).text();
  assert.doesNotMatch(todo, /class="group"/);
  assert.match(todo, /in HOME-1/);
});

test("bad input comes back as a message, not an error page", async () => {
  const b = setup().browser();
  await loggedIn(b);
  const res = await b.post("/tickets", { project: "NOPE", title: "x", next: "/tickets" });
  assert.match(res.headers.get("location")!, /^\/tickets\?error=No%20project/);
  // Redirect targets are limited to this site.
  const evil = await b.post("/tickets", { project: "NOPE", title: "x", next: "//evil.example" });
  assert.match(evil.headers.get("location")!, /^\/\?error=/);
});

test("user content is escaped and raw HTML in markdown is not rendered", async () => {
  const b = setup().browser();
  await loggedIn(b);
  await b.post("/projects", { key: "HOME", name: "Home" });
  await b.post("/tickets", { project: "HOME", title: "<script>alert(1)</script>", next: "/" });
  await b.post("/t/HOME-1", { description: "<img src=x onerror=alert(1)> [x](javascript:alert(1))" });
  const page = await (await b.get("/t/HOME-1")).text();
  assert.doesNotMatch(page, /<script>alert/);
  assert.doesNotMatch(page, /<img/);
  assert.doesNotMatch(page, /href="javascript:/);
  assert.match(page, /&lt;script&gt;/);
});

test("users only see their own tickets", async () => {
  const { browser } = setup();
  const a = browser();
  await loggedIn(a);
  await a.post("/projects", { key: "HOME", name: "Home" });
  await a.post("/tickets", { project: "HOME", title: "Private", next: "/" });

  const b = browser();
  await loggedIn(b, "other", "battery staple");
  assert.equal((await b.get("/t/HOME-1")).status, 404);
  assert.doesNotMatch(await (await b.get("/tickets?status=all")).text(), /Private/);
});

test("cross-site form posts are rejected", async () => {
  const b = setup().browser();
  await loggedIn(b);
  const res = await b.post("/projects", { key: "EVIL", name: "x" }, "http://evil.example");
  assert.equal(res.status, 403);
});

test("agents: token shown once on creation, then usable and revocable", async () => {
  const { db, browser } = setup();
  const b = browser();
  await loggedIn(b);
  const page = await (await b.post("/settings/agents", { name: "@Scout" })).text();
  const token = page.match(/stb_[\w-]+/)![0];
  assert.match(await (await b.get("/settings")).text(), /@scout/);
  assert.doesNotMatch(await (await b.get("/settings")).text(), /stb_/);

  const mcp = () => createApp(db).request("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
  assert.notEqual((await mcp()).status, 401);
  await b.post("/settings/agents/scout/delete", {});
  assert.equal((await mcp()).status, 401);
});

test("password change checks the current password and logs out other sessions", async () => {
  const { browser } = setup();
  const a = browser();
  const other = browser();
  await loggedIn(a);
  await loggedIn(other);
  assert.match((await a.post("/settings/password", { current: "wrong-one", next: "new password" })).headers.get("location")!, /error=/);
  assert.match((await a.post("/settings/password", { current: "correct horse", next: "new password" })).headers.get("location")!, /notice=/);
  assert.equal((await a.get("/")).status, 200);
  assert.equal((await other.get("/")).status, 302);
  await loggedIn(browser(), "alice", "new password");
});

test("board, sprint planning and drag-and-drop moves", async () => {
  const b = setup().browser();
  await loggedIn(b);
  await b.post("/projects", { key: "HOME", name: "Home" });
  assert.match(await (await b.get("/board")).text(), /All open tickets/);
  assert.equal((await b.get("/static/sortable.js")).status, 200);

  await b.post("/sprints", { name: "", goal: "Settle in" });
  assert.match((await b.post("/sprints/1/start", {})).headers.get("location")!, /^\/board\?sprint=1$/);
  await b.post("/sprints", {});
  await b.post("/tickets", { project: "HOME", title: "Unpack", sprint: "1", status: "todo", next: "/board" });
  await b.post("/tickets", { project: "HOME", title: "Hang lamps", next: "/board" });

  const board = await (await b.get("/board")).text();
  assert.match(board, /Sprint 1/);
  assert.match(board, /data-status="todo">\s*<li class="tcard" data-key="HOME-1"/);
  assert.doesNotMatch(board, /Hang lamps/); // not in the sprint

  // Drag HOME-2 from the backlog into the sprint, then on the board to "done" above HOME-1.
  const move = (key: string, fields: Record<string, string>) => b.post(`/t/${key}/move`, fields);
  assert.equal((await move("HOME-2", { sprint: "1", next: "HOME-1" })).status, 204);
  assert.equal((await move("HOME-2", { status: "done" })).status, 204);
  const bad = await move("HOME-2", { status: "sleeping" });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /Unknown status/);

  const planning = await (await b.get("/sprints")).text();
  assert.match(planning, /Settle in/);
  assert.match(planning, /<option value="2" selected>Sprint 2<\/option>/);

  const closed = await b.post("/sprints/1/close", { carry: "2" });
  assert.match(decodeURIComponent(closed.headers.get("location")!), /Closed Sprint 1\. 1 unfinished ticket moved on\./);
  assert.match(await (await b.get("/t/HOME-1")).text(), /Sprint 2/);
  // Closed sprints can still be viewed.
  assert.match(await (await b.get("/board?sprint=1")).text(), /Hang lamps/);
});

test("home agenda, repeating tickets through the form, and export", async () => {
  const b = setup().browser();
  await loggedIn(b);
  await b.post("/projects", { key: "HOME", name: "Home" });
  await b.post("/tickets", { project: "HOME", title: "Take out bins", next: "/" });
  await b.post("/t/HOME-1", { repeat: "weekly" }); // sets the due date to today
  await b.post("/tickets", { project: "HOME", title: "Pay rent", next: "/" });
  await b.post("/t/HOME-2", { due: "2020-01-01" });

  const home = await (await b.get("/")).text();
  assert.match(home, /Overdue[\s\S]*Pay rent[\s\S]*Today[\s\S]*Take out bins/);
  assert.match(home, /class="due overdue"/);
  assert.match(home, /↻ weekly/);

  await b.post("/t/HOME-1", { status: "done" });
  assert.match(await (await b.get("/t/HOME-1")).text(), /repeated: next occurrence HOME-3/);

  const res = await b.get("/export");
  assert.match(res.headers.get("content-disposition")!, /attachment; filename="stibbum-alice-\d{4}-\d{2}-\d{2}\.json"/);
  const data = await res.json();
  assert.equal(data.tickets.length, 3);
  assert.equal(data.tickets.find((t: { key: string }) => t.key === "HOME-3").repeat, "1w");
});

test("delete a ticket and a comment, archive and delete a project", async () => {
  const b = setup().browser();
  await loggedIn(b);
  await b.post("/projects", { key: "HOME", name: "Home" });
  await b.post("/tickets", { project: "HOME", title: "Typo ticket", next: "/" });
  await b.post("/t/HOME-1/comments", { body: "oops" });
  const page = await (await b.get("/t/HOME-1")).text();
  const id = page.match(/action="\/comments\/(\d+)\/delete"/)![1];
  assert.equal((await b.post(`/comments/${id}/delete`, {})).headers.get("location"), "/t/HOME-1");
  assert.doesNotMatch(await (await b.get("/t/HOME-1")).text(), /<p>oops/);

  assert.match((await b.post("/t/HOME-1/delete", {})).headers.get("location")!, /^\/tickets\?project=HOME&notice=Deleted/);
  assert.equal((await b.get("/t/HOME-1")).status, 404);

  await b.post("/projects/HOME/archive", {});
  assert.match(await (await b.get("/")).text(), /Archived projects \(1\)/);
  assert.match((await b.post("/projects/HOME/delete", { confirm: "x" })).headers.get("location")!, /error=Type%20HOME/);
  await b.post("/projects/HOME/delete", { confirm: "HOME" });
  assert.doesNotMatch(await (await b.get("/")).text(), /Archived projects/);
});

test("a project's board can hide columns, unless tickets sit in them", async () => {
  const b = setup().browser();
  await loggedIn(b);
  await b.post("/projects", { key: "FIT", name: "Fitness" });
  const save = await b.post("/projects/FIT/columns", { hide: "blocked" });
  assert.match(save.headers.get("location")!, /^\/board\?sprint=all&project=FIT&notice=/);
  let board = await (await b.get("/board?sprint=all&project=FIT")).text();
  assert.doesNotMatch(board, /data-status="blocked"/);
  assert.match(board, /data-status="todo"/);
  await b.post("/tickets", { project: "FIT", title: "Knee", status: "blocked", next: "/" });
  board = await (await b.get("/board?sprint=all&project=FIT")).text();
  assert.match(board, /data-status="blocked"/);
  // The project-less board shows every column.
  assert.match(await (await b.get("/board?sprint=all")).text(), /data-status="backlog"/);
  assert.match((await b.post("/projects/FIT/columns", { hide: "done" })).headers.get("location")!, /error=The%20done%20column/);
});

test("attach photos to a ticket; only the owner can see them; SVG is never shown inline", async () => {
  const { browser, filesDir } = setup();
  const b = browser();
  await loggedIn(b);
  await b.post("/projects", { key: "HOME", name: "Home" });
  await b.post("/tickets", { project: "HOME", title: "Broken tap", next: "/" });
  const form = new FormData();
  form.append("file", new File([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], "tap.jpg", { type: "image/jpeg" }));
  form.append("file", new File(["<svg onload=alert(1)/>"], "x.svg", { type: "image/svg+xml" }));
  assert.equal((await b.upload("/t/HOME-1/files", form)).headers.get("location"), "/t/HOME-1");

  const page = await (await b.get("/t/HOME-1")).text();
  const [jpg, svg] = [...page.matchAll(/href="\/files\/(\d+)">([^<]+)</g)].map((m) => m[1]);
  const photo = await b.get(`/files/${jpg}`);
  assert.equal(photo.headers.get("content-type"), "image/jpeg");
  assert.equal((await photo.arrayBuffer()).byteLength, 6);
  const evil = await b.get(`/files/${svg}`);
  assert.equal(evil.headers.get("content-type"), "application/octet-stream");
  assert.match(evil.headers.get("content-disposition")!, /^attachment/);

  const other = browser();
  await loggedIn(other, "other", "battery staple");
  assert.equal((await other.get(`/files/${jpg}`)).status, 404);
  assert.match((await other.post(`/files/${jpg}/delete`, {})).headers.get("location")!, /error=Attachment%20not%20found/);

  assert.equal((await b.post(`/files/${svg}/delete`, {})).headers.get("location"), "/t/HOME-1");
  assert.deepEqual(readdirSync(filesDir), [jpg]);
  await b.post("/t/HOME-1/delete", {});
  assert.deepEqual(readdirSync(filesDir), []);
});

test("saving reminder settings remembers the address for ticket links", async () => {
  const b = setup().browser();
  await loggedIn(b);
  await b.post("/settings/reminders", { url: "http://gotify.test", token: "tok", digest_time: "07:30", remind_minutes: "30" });
  assert.match(await (await b.get("/settings")).text(), /Ticket links in notifications open http:\/\/stibbum\.test\./);
});

test("limits: in-progress limit in settings and on the board, sprint limit on the sprints page, drag refused", async () => {
  const b = setup().browser();
  await loggedIn(b);
  await b.post("/projects", { key: "HOME", name: "Home" });
  await b.post("/settings/limits", { wip: "1" });
  assert.match(await (await b.get("/settings")).text(), /name="wip" type="number" min="0" max="1000" size="4" value="1"/);
  await b.post("/sprints", { name: "S1", max_tickets: "1" });
  for (const title of ["A", "B"]) await b.post("/tickets", { project: "HOME", title, status: "todo" });
  await b.post("/t/HOME-1/move", { status: "in_progress" });
  const refused = await b.post("/t/HOME-2/move", { status: "in_progress" });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /At most 1 ticket can be in progress/);
  assert.match(await (await b.get("/board?sprint=all")).text(), /data-count-for="col-in_progress">1<\/span> of 1/);
  assert.equal((await b.post("/t/HOME-1/move", { sprint: "1" })).status, 204);
  assert.equal((await b.post("/t/HOME-2/move", { sprint: "1" })).status, 400);
  assert.match(await (await b.get("/sprints")).text(), /1 of 1 tickets/);
});
