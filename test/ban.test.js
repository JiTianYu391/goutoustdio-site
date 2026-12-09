// 封禁：理由（多段）、最终决定、申诉链接、封禁页数据、解封
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const tmpDir = mkdtempSync(path.join(tmpdir(), "gs-ban-"));
process.env.DATA_DIR = tmpDir;
process.env.NODE_ENV = "test";
process.env.SITE_URL = "http://127.0.0.1";
process.env.ADMIN_EMAIL = "admin@example.com";

const { app } = await import("../server/index.js");
const { db } = await import("../server/db.js");
const { syncAdmin } = await import("../server/util.js");

let server, base, adminCookie, user;
const cookiesFrom = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
async function api(method, p, body, cookie) {
  const headers = { origin: base };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function register(username, email) {
  const r = await fetch(`${base}/api/register`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ username, email, password: "password123" }),
  });
  assert.equal(r.status, 201);
  return { cookie: cookiesFrom(r), id: db.prepare("SELECT id FROM users WHERE username=?").get(username).id };
}

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;

  const admin = await register("admin", "admin@example.com");
  db.prepare("UPDATE users SET email_verified=1 WHERE id=?").run(admin.id);
  syncAdmin(admin.id);
  // 注册时的会话 cookie 即可：getUser 每次请求都从库里读最新角色
  adminCookie = admin.cookie;

  user = await register("baduser", "baduser@example.com");
});

after(() => {
  server.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

const REASON = "针对您账户相关可疑信号的内部调查表明，您违反了我们的使用政策。因此，我们已撤销您对 GoutouStdio Games 的访问权限。\n\n此决定为最终决定，因此您无法再次申请审核。";

test("封禁：多段理由、最终决定、申诉链接", async () => {
  const r = await api("POST", `/api/admin/users/${user.id}/ban`, {
    banned: true, reason: REASON, final: true, appealUrl: "/support", sendEmail: false,
  }, adminCookie);
  assert.equal(r.status, 200);
  assert.match(r.json.ref, /^GS-/);

  const list = await api("GET", "/api/admin/users?q=baduser", undefined, adminCookie);
  assert.equal(list.status, 200);
  const u = list.json.users.find((x) => x.id === user.id);
  assert.equal(u.banned, true);
  assert.equal(u.banFinal, true);
  assert.equal(u.banReason, REASON);
  assert.equal(u.banAppealUrl, "/support");
  assert.equal(u.banRef, r.json.ref);
});

test("被封禁用户登录：返回完整封禁信息，不创建会话", async () => {
  const r = await api("POST", "/api/login", { identifier: "baduser", password: "password123" });
  assert.equal(r.status, 403);
  assert.equal(r.json.banned, true);
  assert.equal(r.json.final, true);
  assert.equal(r.json.reason, REASON);
  assert.equal(r.json.appealUrl, "/support");
  assert.match(r.json.ref, /^GS-/);
});

test("空理由被拒绝；解封后可以登录", async () => {
  const empty = await api("POST", `/api/admin/users/${user.id}/ban`, { banned: true, reason: "   " }, adminCookie);
  assert.equal(empty.status, 400);

  const unban = await api("POST", `/api/admin/users/${user.id}/ban`, { banned: false }, adminCookie);
  assert.equal(unban.status, 200);

  const r = await api("POST", "/api/login", { identifier: "baduser", password: "password123" });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.username, "baduser");
});

test("不能封禁管理员", async () => {
  const admin = db.prepare("SELECT id FROM users WHERE username='admin'").get();
  const r = await api("POST", `/api/admin/users/${admin.id}/ban`, { banned: true, reason: "test" }, adminCookie);
  assert.equal(r.status, 400);
});
