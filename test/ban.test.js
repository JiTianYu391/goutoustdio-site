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

// ---- 申诉：被封禁用户没有登录会话，靠申诉会话提交工单；解封时发中英双语邮件 ----
const { renderUnbanMail } = await import("../server/mail.js");
const { generate: totpGenerate, generateSecret } = await import("otplib");

async function call(method, p, body, cookie) {
  const headers = { origin: base };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})), cookie: cookiesFrom(r) };
}

test("普通工单不能选“封禁申诉”分类", async () => {
  const ok = await register("normaluser", "normal@example.com");
  db.prepare("UPDATE users SET email_verified=1 WHERE id=?").run(ok.id);
  const r = await call("POST", "/api/tickets", { title: "我要申诉", body: "这是一段足够长的说明文字", category: "appeal" }, ok.cookie);
  assert.equal(r.status, 400);
});

let appealCookie, appealId;
test("非最终封禁：登录拿到申诉会话，可以提交并补充申诉", async () => {
  const ban = await api("POST", `/api/admin/users/${user.id}/ban`, { banned: true, reason: "违反使用政策。", final: false }, adminCookie);
  assert.equal(ban.status, 200);

  const login = await call("POST", "/api/login", { identifier: "baduser", password: "password123" });
  assert.equal(login.status, 403);
  assert.equal(login.json.appeal, true);
  assert.match(login.cookie, /gs_appeal=/);
  assert.doesNotMatch(login.cookie, /gs_session=/);
  appealCookie = login.cookie;

  // 申诉会话不是登录会话：普通工单接口仍然要求登录
  const tickets = await call("GET", "/api/tickets", undefined, appealCookie);
  assert.equal(tickets.status, 401);

  const info = await call("GET", "/api/appeal", undefined, appealCookie);
  assert.equal(info.status, 200);
  assert.equal(info.json.canCreate, true);
  assert.equal(info.json.ban.ref, ban.json.ref);
  assert.deepEqual(info.json.appeals, []);

  const short = await call("POST", "/api/appeal", { body: "太短" }, appealCookie);
  assert.equal(short.status, 400);

  const created = await call("POST", "/api/appeal", { body: "我没有违反使用政策，请重新审核我的账户。" }, appealCookie);
  assert.equal(created.status, 201);
  appealId = created.json.id;

  const dup = await call("POST", "/api/appeal", { body: "再提交一次申诉看看会怎么样。" }, appealCookie);
  assert.equal(dup.status, 409);

  const more = await call("POST", `/api/appeal/${appealId}/messages`, { body: "补充：那天我在出差。" }, appealCookie);
  assert.equal(more.status, 201);

  const after = await call("GET", "/api/appeal", undefined, appealCookie);
  assert.equal(after.json.canCreate, false);
  assert.equal(after.json.appeals[0].messages.length, 2);
  assert.equal(after.json.appeals[0].status, "open");

  // 管理员在工单里能看到这是封禁申诉，以及提交者的封禁状态
  const t = await api("GET", `/api/tickets/${appealId}`, undefined, adminCookie);
  assert.equal(t.status, 200);
  assert.equal(t.json.ticket.category, "appeal");
  assert.equal(t.json.ban.banned, true);
  assert.equal(t.json.ban.userId, user.id);
});

test("申诉会话只能操作自己的申诉，且没有会话时 401", async () => {
  assert.equal((await call("GET", "/api/appeal")).status, 401);
  assert.equal((await call("GET", "/api/appeal", undefined, "gs_appeal=forged")).status, 401);
  const other = await call("POST", "/api/appeal/999999/messages", { body: "hi" }, appealCookie);
  assert.equal(other.status, 404);
});

test("解封：申诉标记为已解决、申诉会话失效、可以正常登录", async () => {
  const r = await api("POST", `/api/admin/users/${user.id}/ban`, { banned: false, sendEmail: true }, adminCookie);
  assert.equal(r.status, 200);
  assert.equal(r.json.emailed, true);
  assert.equal(r.json.appealed, true);
  assert.match(r.json.ref, /^GS-/);

  const t = db.prepare("SELECT status FROM tickets WHERE id=?").get(appealId);
  assert.equal(t.status, "resolved");
  const last = db.prepare("SELECT staff, body FROM ticket_messages WHERE ticket_id=? ORDER BY id DESC").get(appealId);
  assert.equal(last.staff, 1);
  assert.match(last.body, /reinstated/);

  assert.equal((await call("GET", "/api/appeal", undefined, appealCookie)).status, 401);
  const login = await call("POST", "/api/login", { identifier: "baduser", password: "password123" });
  assert.equal(login.status, 200);
});

test("最终决定：不发申诉会话", async () => {
  await api("POST", `/api/admin/users/${user.id}/ban`, { banned: true, reason: REASON, final: true }, adminCookie);
  const login = await call("POST", "/api/login", { identifier: "baduser", password: "password123" });
  assert.equal(login.status, 403);
  assert.equal(login.json.appeal, false);
  assert.doesNotMatch(login.cookie, /gs_appeal=/);
  await api("POST", `/api/admin/users/${user.id}/ban`, { banned: false }, adminCookie);
});

test("开了两步验证的封禁账号：先过验证码，再看到封禁页和申诉入口", async () => {
  const secret = generateSecret();
  db.prepare("UPDATE users SET totp_secret=?, totp_last_step=0 WHERE id=?").run(secret, user.id);
  await api("POST", `/api/admin/users/${user.id}/ban`, { banned: true, reason: "违反使用政策。" }, adminCookie);

  const step1 = await call("POST", "/api/login", { identifier: "baduser", password: "password123" });
  assert.equal(step1.status, 200);
  assert.equal(step1.json.mfa, "totp");
  assert.equal(step1.json.banned, undefined); // 只有密码时不泄露封禁信息

  const code = await totpGenerate({ secret });
  const step2 = await call("POST", "/api/login/2fa", { code }, step1.cookie);
  assert.equal(step2.status, 403);
  assert.equal(step2.json.banned, true);
  assert.equal(step2.json.appeal, true);
  assert.match(step2.cookie, /gs_appeal=/);
  assert.equal((await call("GET", "/api/appeal", undefined, step2.cookie)).status, 200);

  db.prepare("UPDATE users SET totp_secret=NULL WHERE id=?").run(user.id);
  await api("POST", `/api/admin/users/${user.id}/ban`, { banned: false }, adminCookie);
});

test("解封邮件：中英双语，照截图写法", () => {
  const now = Date.UTC(2026, 11, 11);
  const recent = renderUnbanMail({ ref: "GS-ABC-1", bannedAt: now - 2 * 86400000, appealed: true, now, policyUrl: "" });
  assert.match(recent.subject, /您的账户已恢复/);
  assert.match(recent.subject, /Your account has been reinstated/);
  assert.match(recent.text, /您好，/);
  assert.match(recent.text, /本周早些时候，您的账户因违反我们的使用政策而被停用。收到您的申诉后/);
  assert.match(recent.text, /Earlier this week, your account was disabled for being in violation of our Usage Policy\. Upon receiving your appeal, we investigated this decision and reinstated your account\. We apologize for any inconvenience\./);
  assert.match(recent.text, /GoutouStdio Safeguards Team/);
  assert.match(recent.text, /参考编号：GS-ABC-1/);
  assert.match(recent.text, /Reference: GS-ABC-1/);
  assert.doesNotMatch(recent.html, /<a /);

  const old = renderUnbanMail({ ref: "", bannedAt: Date.UTC(2026, 10, 3, 4), appealed: false, now, policyUrl: "https://example.com/policy?a=1&b=2" });
  assert.match(old.text, /2026年11月3日，您的账户/);
  assert.match(old.text, /On November 3, 2026, your account/);
  assert.match(old.text, /经过进一步审查/);
  assert.match(old.text, /Upon further review/);
  assert.doesNotMatch(old.text, /Reference/);
  assert.match(old.html, /href="https:\/\/example\.com\/policy\?a=1&amp;b=2"/);
});
