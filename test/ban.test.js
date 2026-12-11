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
const { POLICIES } = await import("../server/policies.js");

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
const { renderUnbanMail, renderBanMail } = await import("../server/mail.js");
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
test("非最终封禁：登录拿到申诉会话，可以提交一次申诉", async () => {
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

  const created = await call("POST", "/api/appeal", {
    reason: "我没有违反使用政策，请重新审核我的账户。", usage: "玩 Gnoth 上的游戏",
    factors: ["travel", "vpn", "travel", "bogus"],
  }, appealCookie);
  assert.equal(created.status, 201);
  appealId = created.json.id;
  const first = db.prepare("SELECT body FROM ticket_messages WHERE ticket_id=? ORDER BY id").get(appealId).body;
  assert.match(first, /【申诉理由】\n我没有违反使用政策/);
  assert.match(first, /【平时用途】\n玩 Gnoth 上的游戏/);
  assert.match(first, /· 最近出差或在国外使用\n· 使用了 VPN、代理或加速器$/);
  assert.doesNotMatch(first, /bogus/);

  const dup = await call("POST", "/api/appeal", { body: "再提交一次申诉看看会怎么样。" }, appealCookie);
  assert.equal(dup.status, 409);

  // 申诉是表单式的，没有对话式的补充回复
  assert.equal((await call("POST", `/api/appeal/${appealId}/messages`, { body: "补充：那天我在出差。" }, appealCookie)).status, 404);

  const after = await call("GET", "/api/appeal", undefined, appealCookie);
  assert.equal(after.json.canCreate, false);
  assert.equal(after.json.appeals[0].messages.length, 1);
  assert.equal(after.json.appeals[0].status, "open");

  // 管理员在工单里能看到这是封禁申诉，以及提交者的封禁状态
  const t = await api("GET", `/api/tickets/${appealId}`, undefined, adminCookie);
  assert.equal(t.status, 200);
  assert.equal(t.json.ticket.category, "appeal");
  assert.equal(t.json.ban.banned, true);
  assert.equal(t.json.ban.userId, user.id);
});

test("没有申诉会话时 401", async () => {
  assert.equal((await call("GET", "/api/appeal")).status, 401);
  assert.equal((await call("GET", "/api/appeal", undefined, "gs_appeal=forged")).status, 401);
  assert.equal((await call("POST", "/api/appeal", { reason: "没有申诉会话时提交" })).status, 401);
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
  assert.match(last.body, /已恢复你的账户/);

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

test("解封邮件：按语言只发一种，照截图写法", () => {
  const now = Date.UTC(2026, 11, 11);
  const zh = renderUnbanMail({ lang: "zh", ref: "GS-ABC-1", bannedAt: now - 2 * 86400000, appealed: true, now, policyUrl: "" });
  assert.equal(zh.subject, "您的账户已恢复");
  assert.match(zh.text, /^您好，\n\n本周早些时候，您的账户因违反我们的使用政策而被停用。收到您的申诉后/);
  assert.match(zh.text, /GoutouStdio 安全团队\n\n参考编号：GS-ABC-1$/);
  assert.doesNotMatch(zh.text + zh.html, /Hello|Reference|Safeguards Team/);
  assert.match(zh.html, /<img src="cid:gs-logo@goutoustdio"/);
  assert.doesNotMatch(zh.html, /<a /);

  const en = renderUnbanMail({ lang: "en", ref: "GS-ABC-1", bannedAt: now - 2 * 86400000, appealed: true, now, policyUrl: "" });
  assert.equal(en.subject, "Your account has been reinstated");
  assert.match(en.text, /^Hello,\n\nEarlier this week, your account was disabled for being in violation of our Usage Policy\. Upon receiving your appeal, we investigated this decision and reinstated your account\. We apologize for any inconvenience\./);
  assert.match(en.text, /GoutouStdio Safeguards Team\n\nReference: GS-ABC-1$/);
  assert.doesNotMatch(en.text + en.html, /您好|参考编号/);

  const old = renderUnbanMail({ lang: "en", ref: "", bannedAt: Date.UTC(2026, 10, 3, 4), appealed: false, now, policyUrl: "https://example.com/policy?a=1&b=2" });
  assert.match(old.text, /On November 3, 2026, your account/);
  assert.match(old.text, /Upon further review/);
  assert.doesNotMatch(old.text, /Reference/);
  assert.match(old.html, /href="https:\/\/example\.com\/policy\?a=1&amp;b=2"/);
  assert.match(renderUnbanMail({ lang: "zh", bannedAt: Date.UTC(2026, 10, 3, 4), now }).text, /2026年11月3日，您的账户/);

  // 没记录语言时默认中文
  assert.equal(renderUnbanMail({ lang: "" }).subject, "您的账户已恢复");
  // 地区封禁的解封邮件写《支持的国家和地区政策》
  assert.match(renderUnbanMail({ lang: "zh", kind: "geo", now, bannedAt: now }).text, /违反我们的支持的国家和地区政策而被停用/);
});

test("封禁邮件：按语言只发一种，非最终决定带申诉按钮，最终决定不带", () => {
  const m = renderBanMail({ lang: "zh", reason: "第一段。\n\n第二段。", reasonEn: "", final: false, ref: "GS-X-1", appealLink: "http://127.0.0.1/login", policyUrl: "" });
  assert.equal(m.subject, "您的账户已被封禁");
  assert.match(m.text, /^您好，\n\n第一段。\n\n第二段。\n\n登录并提交申诉：http:\/\/127\.0\.0\.1\/login/);
  assert.match(m.text, /参考编号：GS-X-1$/);
  assert.doesNotMatch(m.text, /Hello/);
  assert.equal((m.html.match(/href="http:\/\/127\.0\.0\.1\/login"/g) || []).length, 1);

  // 英文用户：没填英文理由时用通用英文说明，不会把中文理由发过去
  const e = renderBanMail({ lang: "en", reason: "第一段。", reasonEn: "", final: false, ref: "GS-X-1", appealLink: "http://127.0.0.1/login", policyUrl: "" });
  assert.equal(e.subject, "Your account has been suspended");
  assert.match(e.text, /^Hello,\n\nYour account has been disabled for being in violation of our Usage Policy\./);
  assert.match(e.text, /Sign in to appeal: http:\/\/127\.0\.0\.1\/login/);
  assert.doesNotMatch(e.text, /第一段/);
  assert.match(renderBanMail({ lang: "en", reason: "中文", reasonEn: "Custom English." }).text, /Custom English\./);

  const f = renderBanMail({ lang: "en", reason: "最终决定。", reasonEn: "This decision is final.", final: true, ref: "GS-X-1", appealLink: "http://127.0.0.1/login" });
  assert.equal(f.subject, "Final decision on your appeal");
  assert.match(f.text, /This decision is final\./);
  assert.doesNotMatch(f.html, /<a /);
});

test("地区封禁邮件：只写违反《支持的国家和地区政策》，链接到政策页，不写具体原因", () => {
  for (const lang of ["zh", "en"]) {
    const m = renderBanMail({ lang, kind: "geo", ref: "GS-G-1", appealLink: "http://127.0.0.1/login", policyUrl: "http://127.0.0.1/policy/regions" });
    assert.match(m.text, lang === "zh" ? /可能违反了我们的支持的国家和地区政策/ : /Supported Countries and Regions Policy/);
    assert.match(m.html, /href="http:\/\/127\.0\.0\.1\/policy\/regions"/);
    // 不放按钮：登录入口和申诉说明是正文里的文字链接
    assert.match(m.html, /href="http:\/\/127\.0\.0\.1\/login"/);
    assert.match(m.html, /href="http:\/\/127\.0\.0\.1\/policy\/enforcement#appeals"/);
    assert.doesNotMatch(m.html, /display:inline-block;padding/);
    assert.match(m.text, /GS-G-1/);
    assert.doesNotMatch(m.text, /中国|China|IP/);
  }
});

test("封禁时保存英文理由，解封时清空", async () => {
  const r = await api("POST", `/api/admin/users/${user.id}/ban`, { banned: true, reason: "中文理由", reasonEn: "English reason", sendEmail: true }, adminCookie);
  assert.equal(r.status, 200);
  assert.equal(db.prepare("SELECT ban_reason_en FROM users WHERE id=?").get(user.id).ban_reason_en, "English reason");
  await api("POST", `/api/admin/users/${user.id}/ban`, { banned: false }, adminCookie);
  assert.equal(db.prepare("SELECT ban_reason_en FROM users WHERE id=?").get(user.id).ban_reason_en, "");
});

// ---- 浏览器语言 + 地区自动封禁 ----
const geo = await import("../server/geo.js");
const CN_IP = "36.110.1.2", US_IP = "8.8.8.8";
geo.setGeoData({ month: "2026-12", countries: ["CN"], ranges: [["36.96.0.0", "36.127.255.255", "CN"], ["2408:8000::", "2408:8fff:ffff:ffff:ffff:ffff:ffff:ffff", "CN"]] });

async function req(method, p, body, { cookie, ip, lang, accept } = {}) {
  const headers = { origin: base };
  if (cookie) headers.cookie = cookie;
  if (ip) headers["x-forwarded-for"] = ip; // 测试里模拟 FadeHost 反代传来的真实 IP（trust proxy 1）
  if (lang) headers["x-client-lang"] = lang;
  if (accept) headers["accept-language"] = accept;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})), cookie: cookiesFrom(r) };
}
const row = (id) => db.prepare("SELECT * FROM users WHERE id=?").get(id);

test("IP 国家库：IPv4、IPv6、IPv4 映射地址和查不到的地址", () => {
  assert.equal(geo.countryOf(CN_IP), "CN");
  assert.equal(geo.countryOf("::ffff:" + CN_IP), "CN");
  assert.equal(geo.countryOf("2408:8456::1"), "CN");
  assert.equal(geo.countryOf(US_IP), "");
  assert.equal(geo.countryOf("127.0.0.1"), "");
  assert.equal(geo.countryOf("not-an-ip"), "");
});

test("浏览器语言记到账号上：X-Client-Lang 优先，其次 Accept-Language", async () => {
  const u = await register("languser", "lang@example.com");
  await req("GET", "/api/me", undefined, { cookie: u.cookie, lang: "en-US", accept: "zh-CN,zh;q=0.9" });
  assert.equal(row(u.id).lang, "en");
  await req("GET", "/api/me", undefined, { cookie: u.cookie, accept: "zh-TW,zh;q=0.9" });
  assert.equal(row(u.id).lang, "zh");
  await req("GET", "/api/me", undefined, { cookie: u.cookie, accept: "ja-JP" });
  assert.equal(row(u.id).lang, "en");
});

test("中国大陆 IP 不能注册", async () => {
  const r = await req("POST", "/api/register", { username: "cnreg", email: "cnreg@example.com", password: "password123" }, { ip: CN_IP });
  assert.equal(r.status, 403);
  assert.equal(db.prepare("SELECT 1 FROM users WHERE username='cnreg'").get(), undefined);
});

test("已登录用户从中国大陆访问：自动封禁，理由只写政策，可以申诉；解封后不再自动封禁", async () => {
  const u = await register("cnuser", "cn@example.com");
  assert.equal((await req("GET", "/api/me", undefined, { cookie: u.cookie, ip: US_IP })).json.user.username, "cnuser");

  const hit = await req("GET", "/api/me", undefined, { cookie: u.cookie, ip: CN_IP, lang: "en" });
  assert.equal(hit.json.user, null);
  const r1 = row(u.id);
  assert.equal(r1.banned, 1);
  assert.equal(r1.ban_kind, "geo");
  assert.equal(r1.ban_final, 0);
  assert.equal(r1.lang, "en");
  assert.doesNotMatch(r1.ban_reason + r1.ban_reason_en, /中国|China|IP/);
  assert.match(db.prepare("SELECT reason FROM ban_events WHERE user_id=? ORDER BY id DESC").get(u.id).reason, /^auto:geo:CN/);
  // 会话已失效，换回美国 IP 也一样
  assert.equal((await req("GET", "/api/me", undefined, { cookie: u.cookie, ip: US_IP })).json.user, null);

  // 登录看到封禁页：带政策链接，可以申诉（在中国大陆也可以）
  const login = await req("POST", "/api/login", { identifier: "cnuser", password: "password123" }, { ip: CN_IP });
  assert.equal(login.status, 403);
  assert.equal(login.json.appeal, true);
  assert.equal(login.json.policyUrl, "/policy/regions");
  const ap = await req("POST", "/api/appeal", { reason: "我在美国，只是网络线路经过国内。" }, { cookie: login.cookie, ip: CN_IP });
  assert.equal(ap.status, 201);

  // 管理员解封后标记豁免：再从中国大陆 IP 访问也不会被自动封禁
  await api("POST", `/api/admin/users/${u.id}/ban`, { banned: false, sendEmail: true }, adminCookie);
  assert.equal(row(u.id).geo_exempt, 1);
  assert.equal(row(u.id).ban_kind, "");
  const again = await req("POST", "/api/login", { identifier: "cnuser", password: "password123" }, { ip: CN_IP });
  assert.equal(again.status, 200);
  assert.equal(row(u.id).banned, 0);
});

test("密码正确时才自动封禁；管理员从中国大陆登录不受影响", async () => {
  const u = await register("cnlogin", "cnlogin@example.com");
  const bad = await req("POST", "/api/login", { identifier: "cnlogin", password: "wrongpass1" }, { ip: CN_IP });
  assert.equal(bad.status, 401);
  assert.equal(row(u.id).banned, 0);
  const ok = await req("POST", "/api/login", { identifier: "cnlogin", password: "password123" }, { ip: CN_IP });
  assert.equal(ok.status, 403);
  assert.equal(row(u.id).ban_kind, "geo");

  const admin = await req("GET", "/api/me", undefined, { cookie: adminCookie, ip: CN_IP });
  assert.equal(admin.json.user.role, "admin");
  assert.equal(db.prepare("SELECT banned FROM users WHERE email='admin@example.com'").get().banned, 0);
});

test("开了两步验证的账号：过了验证码才会被地区封禁", async () => {
  const u = await register("cn2fa", "cn2fa@example.com");
  const secret = generateSecret();
  db.prepare("UPDATE users SET totp_secret=? WHERE id=?").run(secret, u.id);
  const step1 = await req("POST", "/api/login", { identifier: "cn2fa", password: "password123" }, { ip: CN_IP });
  assert.equal(step1.json.mfa, "totp");
  assert.equal(row(u.id).banned, 0);
  const step2 = await req("POST", "/api/login/2fa", { code: await totpGenerate({ secret }) }, { cookie: step1.cookie, ip: CN_IP });
  assert.equal(step2.status, 403);
  assert.equal(row(u.id).ban_kind, "geo");
});

test("GEO_BAN_COUNTRIES 为空时关闭地区封禁；管理员可以自检拿到的 IP 和国家", async () => {
  const u = await register("cnoff", "cnoff@example.com");
  process.env.GEO_BAN_COUNTRIES = "";
  try {
    const r = await req("GET", "/api/me", undefined, { cookie: u.cookie, ip: CN_IP });
    assert.equal(r.json.user.username, "cnoff");
  } finally { delete process.env.GEO_BAN_COUNTRIES; }
  const g = await req("GET", "/api/admin/geo", undefined, { cookie: adminCookie, ip: CN_IP });
  assert.equal(g.json.ip, CN_IP);
  assert.equal(g.json.country, "CN");
  assert.equal(g.json.db.ready, true);
});

test("政策页：总览和每份政策都能打开，未知的返回 404", async () => {
  const r = await fetch(`${base}/policy`);
  assert.equal(r.status, 200);
  const idx = await r.text();
  assert.match(idx, /<html lang="zh-CN" data-policy="index">/);
  for (const slug of Object.keys(POLICIES)) {
    assert.match(idx, new RegExp(`href="/policy/${slug}"`));
    const p = await fetch(`${base}/policy/${slug}`);
    assert.equal(p.status, 200, slug);
    const html = await p.text();
    assert.match(html, new RegExp(`data-policy="${slug}">`));
    assert.match(html, new RegExp(`<title>${POLICIES[slug].zh} \\| GoutouStdio</title>`));
    // 每份都有中英文两篇正文
    assert.match(html, new RegExp(`class="policy-doc" data-policy="${slug}">\\s*<article class="prose" data-lang="zh">[\\s\\S]*?data-lang="en"`));
  }
  // /policy/<slug> 下不能有相对地址（会解析到 /policy/ 下面）
  assert.doesNotMatch(idx, /(?:href|src)="(?!\/|#|https?:|mailto:)/);
  assert.match(idx, /data-anchor="appeals"/);
  assert.equal((await fetch(`${base}/policy/nope`)).status, 404);
});
