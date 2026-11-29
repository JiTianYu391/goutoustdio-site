// 开放平台加固 + SpacePay 回调中继：跨应用刷新、refresh 重放、授权码重放、CSRF、prompt=none、
// 自省、撤销、已授权应用管理；Webhook 验签 / 去重 / 状态单调 / 转发签名 / 重试 / 查单 / 结果页。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(tmpdir(), "gs-oauth2-"));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = "test";
process.env.SITE_URL = "http://127.0.0.1";

const { app } = await import("../server/index.js");
const { db } = await import("../server/db.js");
const { createClient } = await import("../server/oauth.js");
const { signPayload, verifySignature, deliverDueEvents } = await import("../server/payments.js");

const REDIRECT = "http://localhost:9999/cb";
const SP_SECRET = "whsec_test_" + crypto.randomBytes(8).toString("hex");
let server, base, cookie, userId, appA, appB, payApp;
let receiver, received = [], receiverStatus = 200;

const verifier = crypto.randomBytes(48).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
const form = (o) => new URLSearchParams(o);
const basic = (id, secret) => "Basic " + Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64");

function q(client, extra = {}) {
  return new URLSearchParams({
    response_type: "code", client_id: client.id, redirect_uri: REDIRECT, scope: "profile",
    state: "st", code_challenge: challenge, code_challenge_method: "S256", ...extra,
  });
}

async function csrfFor(client) {
  const page = await fetch(`${base}/oauth/authorize?${q(client, { prompt: "consent" })}`, { headers: { cookie }, redirect: "manual" });
  const m = /name="csrf" value="([^"]+)"/.exec(await page.text());
  assert.ok(m);
  return m[1];
}

async function getCode(client) {
  const body = q(client);
  body.set("decision", "allow");
  body.set("csrf", await csrfFor(client));
  const r = await fetch(`${base}/oauth/authorize`, {
    method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body, redirect: "manual",
  });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.searchParams.get("iss"), "http://127.0.0.1", "授权响应应带 iss（RFC 9207）");
  return loc.searchParams.get("code");
}

async function exchange(client, code, secret) {
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  const params = { grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier };
  if (secret) headers.authorization = basic(client.id, secret);
  else params.client_id = client.id;
  const r = await fetch(`${base}/oauth/token`, { method: "POST", headers, body: form(params) });
  return { status: r.status, json: await r.json() };
}

async function refresh(client, token, secret) {
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  const params = { grant_type: "refresh_token", refresh_token: token };
  if (secret) headers.authorization = basic(client.id, secret);
  else params.client_id = client.id;
  const r = await fetch(`${base}/oauth/token`, { method: "POST", headers, body: form(params) });
  return { status: r.status, json: await r.json() };
}

const userinfo = (at) => fetch(`${base}/oauth/userinfo`, { headers: { authorization: `Bearer ${at}` } });

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;

  receiver = http.createServer((req, res) => {
    let buf = [];
    req.on("data", (c) => buf.push(c));
    req.on("end", () => {
      received.push({ headers: req.headers, raw: Buffer.concat(buf) });
      res.statusCode = receiverStatus;
      res.end("ok");
    });
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));

  const reg = await fetch(`${base}/api/register`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ username: "player1", email: "p1@example.com", password: "password123" }),
  });
  cookie = reg.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  userId = db.prepare("SELECT id FROM users WHERE username='player1'").get().id;

  appA = createClient({ name: "游戏A", redirectUris: [REDIRECT], scopes: ["profile", "email"], confidential: true });
  appB = createClient({ name: "游戏B", redirectUris: [REDIRECT], scopes: ["profile"] });
  payApp = createClient({
    name: "付费游戏", redirectUris: [REDIRECT], scopes: ["profile"], confidential: true, homepage: "https://game.example/",
    webhookUrl: `http://127.0.0.1:${receiver.address().port}/hook`, spacepaySecret: SP_SECRET,
  });
});

after(() => {
  server.close();
  receiver.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("Basic 认证 + 授权码换令牌；别的应用拿 refresh token 来刷新被拒", async () => {
  const code = await getCode(appA);
  const t = await exchange(appA, code, appA.secret);
  assert.equal(t.status, 200);
  const stolen = await refresh(appB, t.json.refresh_token);
  assert.equal(stolen.status, 400);
  assert.equal(stolen.json.error, "invalid_grant");
  // 原应用仍可正常刷新
  const ok = await refresh(appA, t.json.refresh_token, appA.secret);
  assert.equal(ok.status, 200);
  const wrongSecret = await refresh(appA, ok.json.refresh_token, "nope");
  assert.equal(wrongSecret.status, 401);
});

test("refresh token 重放：整条令牌家族作废（包括刚换出来的新令牌）", async () => {
  const t = await exchange(appA, await getCode(appA), appA.secret);
  const r1 = await refresh(appA, t.json.refresh_token, appA.secret);
  assert.equal(r1.status, 200);
  assert.equal((await userinfo(r1.json.access_token)).status, 200);
  assert.equal((await userinfo(t.json.access_token)).status, 401, "旧 access token 应随轮换失效");

  const replay = await refresh(appA, t.json.refresh_token, appA.secret);
  assert.equal(replay.status, 400);
  assert.equal((await userinfo(r1.json.access_token)).status, 401, "重放后新 access token 也应失效");
  assert.equal((await refresh(appA, r1.json.refresh_token, appA.secret)).status, 400);
});

test("授权码重放：撤销用它签发过的令牌", async () => {
  const code = await getCode(appA);
  const t = await exchange(appA, code, appA.secret);
  assert.equal(t.status, 200);
  const again = await exchange(appA, code, appA.secret);
  assert.equal(again.status, 400);
  assert.equal((await userinfo(t.json.access_token)).status, 401);
});

test("同意页 CSRF：缺令牌或跨站 Origin 都拒绝；未登录提交会带参数回到授权页", async () => {
  const body = q(appA);
  body.set("decision", "allow");
  const noCsrf = await fetch(`${base}/oauth/authorize`, {
    method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body, redirect: "manual",
  });
  assert.equal(noCsrf.status, 403);

  body.set("csrf", await csrfFor(appA));
  const evil = await fetch(`${base}/oauth/authorize`, {
    method: "POST", headers: { cookie, origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, body, redirect: "manual",
  });
  assert.equal(evil.status, 403);

  const anon = await fetch(`${base}/oauth/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, redirect: "manual",
  });
  assert.equal(anon.status, 302);
  const next = decodeURIComponent(anon.headers.get("location").replace(/^\/login\?next=/, ""));
  assert.match(next, /client_id=gs_app_/);
  assert.match(next, /code_challenge=/);
});

test("prompt=none、未知 scope、过长 state", async () => {
  const anon = await fetch(`${base}/oauth/authorize?${q(appB, { prompt: "none" })}`, { redirect: "manual" });
  assert.equal(new URL(anon.headers.get("location")).searchParams.get("error"), "login_required");
  const noConsent = await fetch(`${base}/oauth/authorize?${q(appB, { prompt: "none" })}`, { headers: { cookie }, redirect: "manual" });
  assert.equal(new URL(noConsent.headers.get("location")).searchParams.get("error"), "consent_required");
  const unknown = await fetch(`${base}/oauth/authorize?${q(appA, { scope: "profile admin" })}`, { headers: { cookie }, redirect: "manual" });
  assert.equal(new URL(unknown.headers.get("location")).searchParams.get("error"), "invalid_scope");
  const longState = await fetch(`${base}/oauth/authorize?${q(appA, { state: "x".repeat(2000) })}`, { headers: { cookie }, redirect: "manual" });
  assert.equal(new URL(longState.headers.get("location")).searchParams.get("error"), "invalid_request");
  // 已同意过的应用 prompt=none 直接拿到 code
  const silent = await fetch(`${base}/oauth/authorize?${q(appA, { prompt: "none" })}`, { headers: { cookie }, redirect: "manual" });
  assert.ok(new URL(silent.headers.get("location")).searchParams.get("code"));
});

test("令牌自省只对签发它的应用可见；撤销 refresh token 会下线整个授权", async () => {
  const t = await exchange(appA, await getCode(appA), appA.secret);
  const intro = await (await fetch(`${base}/oauth/introspect`, {
    method: "POST", headers: { authorization: basic(appA.id, appA.secret), "content-type": "application/x-www-form-urlencoded" },
    body: form({ token: t.json.access_token }),
  })).json();
  assert.equal(intro.active, true);
  assert.equal(intro.sub, String(userId));
  assert.equal(intro.client_id, appA.id);
  const other = await (await fetch(`${base}/oauth/introspect`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ token: t.json.access_token, client_id: appB.id }),
  })).json();
  assert.equal(other.active, false);

  const rv = await fetch(`${base}/oauth/revoke`, {
    method: "POST", headers: { authorization: basic(appA.id, appA.secret), "content-type": "application/x-www-form-urlencoded" },
    body: form({ token: t.json.refresh_token }),
  });
  assert.equal(rv.status, 200);
  assert.equal((await userinfo(t.json.access_token)).status, 401);
  const badClient = await fetch(`${base}/oauth/revoke`, {
    method: "POST", headers: { authorization: basic(appA.id, "wrong"), "content-type": "application/x-www-form-urlencoded" },
    body: form({ token: "x" }),
  });
  assert.equal(badClient.status, 401);
});

test("账号设置里能看到并撤销已授权应用，撤销后令牌立即失效", async () => {
  const t = await exchange(appA, await getCode(appA), appA.secret);
  const list = await (await fetch(`${base}/api/apps`, { headers: { cookie } })).json();
  const a = list.apps.find((x) => x.clientId === appA.id);
  assert.ok(a);
  assert.equal(a.name, "游戏A");
  const del = await fetch(`${base}/api/apps/${appA.id}`, { method: "DELETE", headers: { cookie, origin: base } });
  assert.equal(del.status, 200);
  assert.equal((await userinfo(t.json.access_token)).status, 401);
  const again = await fetch(`${base}/api/apps/${appA.id}`, { method: "DELETE", headers: { cookie, origin: base } });
  assert.equal(again.status, 404);
});

// ---------- SpacePay ----------
function spEvent(type, data, id = "evt_" + crypto.randomBytes(6).toString("hex")) {
  return { id, type, created: Math.floor(Date.now() / 1000), data };
}
async function postHook(clientId, evt, { secret = SP_SECRET, t, delivery } = {}) {
  const raw = Buffer.from(JSON.stringify(evt));
  const headers = {
    "content-type": "application/json",
    "x-spacepay-event": evt.type,
    "x-spacepay-delivery": delivery || evt.id,
    "x-spacepay-signature": signPayload(secret, raw, t),
  };
  const r = await fetch(`${base}/oauth/spacepay/webhook/${clientId}`, { method: "POST", headers, body: raw });
  return { status: r.status, json: await r.json() };
}
const payData = (over = {}) => ({
  id: "pay_101", numeric_id: 101, reference: "order-1", amount_cents: 500, amount: "5.00", currency: "USD",
  status: "SUCCEEDED", refunded_cents: 0, description: "月卡",
  metadata: { gs_user_id: String(userId), sku: "monthly_pass" }, created_at: Date.now(), paid_at: Date.now(), ...over,
});
const waitFor = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 25)); }
  return false;
};

test("签名工具：时间窗与多个 v1", () => {
  const raw = Buffer.from("{}");
  assert.equal(verifySignature(raw, signPayload("s", raw), "s"), true);
  assert.equal(verifySignature(raw, signPayload("s", raw, Math.floor(Date.now() / 1000) - 600), "s"), false);
  const hdr = signPayload("old", raw) + ",v1=" + signPayload("s", raw).split("v1=")[1];
  assert.equal(verifySignature(raw, hdr, "s"), true, "密钥轮换期间任一 v1 匹配即可");
});

test("Webhook：未知应用 404、签名错 400、过期时间戳 400", async () => {
  assert.equal((await postHook("gs_app_nope", spEvent("payment.succeeded", payData()))).status, 404);
  assert.equal((await postHook(appB.id, spEvent("payment.succeeded", payData()))).status, 404, "没配 SpacePay 密钥的应用");
  assert.equal((await postHook(payApp.id, spEvent("payment.succeeded", payData()), { secret: "whsec_wrong" })).status, 400);
  const stale = await postHook(payApp.id, spEvent("payment.succeeded", payData()), { t: Math.floor(Date.now() / 1000) - 3600 });
  assert.equal(stale.status, 400);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM pay_orders").get().c, 0);
});

test("Webhook：付款成功 → 落库、关联玩家、签名转发给应用；重复投递只处理一次", async () => {
  const evt = spEvent("payment.succeeded", payData());
  const r1 = await postHook(payApp.id, evt);
  assert.equal(r1.status, 200);
  assert.equal(r1.json.forwarded, true);
  assert.ok(await waitFor(() => received.length === 1), "应转发给应用");

  const got = received[0];
  const wh = db.prepare("SELECT webhook_secret FROM oauth_clients WHERE id=?").get(payApp.id).webhook_secret;
  assert.equal(verifySignature(got.raw, got.headers["x-gs-signature"], wh), true, "转发带平台签名");
  const body = JSON.parse(got.raw);
  assert.equal(body.type, "payment.succeeded");
  assert.equal(body.client_id, payApp.id);
  assert.equal(body.data.status, "SUCCEEDED");
  assert.equal(body.data.gs_user.username, "player1");
  assert.equal(body.source.delivery_id, evt.id);

  const dup = await postHook(payApp.id, evt);
  assert.equal(dup.json.duplicate, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(received.length, 1, "重复投递不再转发");
  const row = db.prepare("SELECT * FROM pay_orders WHERE payment_id='pay_101'").get();
  assert.equal(row.user_id, userId);
  assert.equal(row.status, "SUCCEEDED");
});

test("Webhook：迟到的旧状态不回退；金额被篡改 409；部分退款累计", async () => {
  await postHook(payApp.id, spEvent("payment.succeeded", payData({ status: "CREATED", paid_at: null })));
  assert.equal(db.prepare("SELECT status FROM pay_orders WHERE payment_id='pay_101'").get().status, "SUCCEEDED");

  const tampered = await postHook(payApp.id, spEvent("payment.succeeded", payData({ amount_cents: 1 })));
  assert.equal(tampered.status, 409);

  const ref = await postHook(payApp.id, spEvent("payment.refunded", payData({ status: "PARTIALLY_REFUNDED", refunded_cents: 200 })));
  assert.equal(ref.status, 200);
  const row = db.prepare("SELECT status, refunded_cents FROM pay_orders WHERE payment_id='pay_101'").get();
  assert.equal(row.status, "PARTIALLY_REFUNDED");
  assert.equal(row.refunded_cents, 200);

  const mismatch = await postHook(payApp.id, spEvent("payment.succeeded", payData({ id: "pay_x", metadata: { gs_client_id: appA.id } })));
  assert.equal(mismatch.status, 400);
});

test("应用查单需要机密凭据；结果页对本人显示金额，未到账时自动刷新", async () => {
  const anon = await fetch(`${base}/oauth/payments/order-1`);
  assert.equal(anon.status, 401);
  const pub = await fetch(`${base}/oauth/payments/order-1`, { headers: { authorization: basic(appB.id, "") } });
  assert.equal(pub.status, 403);
  const ok = await (await fetch(`${base}/oauth/payments/order-1`, { headers: { authorization: basic(payApp.id, payApp.secret) } })).json();
  assert.equal(ok.payments[0].payment_id, "pay_101");
  assert.equal(ok.payments[0].amount, "5.00");

  const page = await fetch(`${base}/oauth/pay/return?client_id=${payApp.id}&reference=order-1`, { headers: { cookie } });
  const html = await page.text();
  assert.match(html, /\$5\.00/);
  assert.equal(page.headers.get("refresh"), null);
  const stranger = await (await fetch(`${base}/oauth/pay/return?client_id=${payApp.id}&reference=order-1`)).text();
  assert.doesNotMatch(stranger, /\$5\.00/, "非本人看不到金额");
  const pending = await fetch(`${base}/oauth/pay/return?client_id=${payApp.id}&reference=not-yet`);
  assert.equal(pending.headers.get("refresh"), "3");

  const apps = await (await fetch(`${base}/api/apps`, { headers: { cookie } })).json();
  assert.equal(apps.apps.length, 0, "付费游戏尚未 OAuth 授权，不在已授权列表里");
});

test("转发失败会退避重试，成功后标记已投递", async () => {
  receiverStatus = 500;
  received = [];
  await postHook(payApp.id, spEvent("payment.succeeded", payData({ id: "pay_202", reference: "order-2" })));
  assert.ok(await waitFor(() => received.length === 1));
  await new Promise((r) => setTimeout(r, 50));
  const ev = db.prepare("SELECT * FROM pay_outbox WHERE body LIKE '%pay_202%'").get();
  assert.equal(ev.status, "pending");
  assert.equal(ev.attempts, 1);
  assert.ok(ev.next_attempt_at > Date.now() + 50 * 1000, "第一次重试在 1 分钟后");

  receiverStatus = 200;
  db.prepare("UPDATE pay_outbox SET next_attempt_at=0 WHERE id=?").run(ev.id);
  await deliverDueEvents();
  const done = db.prepare("SELECT status, attempts FROM pay_outbox WHERE id=?").get(ev.id);
  assert.equal(done.status, "delivered");
  assert.equal(done.attempts, 2);
});
