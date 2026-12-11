// Gnoth 游戏平台供给系统端到端集成测试：
// 覆盖自动发现、RFC 8252 回环与自定义协议 PKCE、RFC 8628 设备码登录、商店/订单/SpacePay Webhook/CD-Key、
// Wharf 分块上传与 Range 断点下载、App Session Ticket 验签、云存档乐观锁冲突、成就/统计/排行榜与 WS 好友在线状态。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";

const tmpDir = mkdtempSync(path.join(tmpdir(), "gs-gnoth-test-"));
process.env.DATA_DIR = tmpDir;
process.env.NODE_ENV = "test";
process.env.SITE_URL = "http://127.0.0.1";
process.env.ADMIN_EMAIL = "gnoth-admin@goutoustdio.top";
process.env.SPACEPAY_WEBHOOK_SECRET = "whsec_gnoth_test_secret";
delete process.env.SPACEPAY_KEY;

const { app } = await import("../server/index.js");
const { db } = await import("../server/db.js");
const { syncAdmin } = await import("../server/util.js");
const { attachGnothPresence, closeGnothPresence } = await import("../server/gnoth/index.js");

let server, base;
let adminCookie, devCookie, playerCookie, friendCookie;
let adminId, devId, playerId, friendId;
let playerToken, friendToken, devToken;
let freeAppId, paidAppId, dlcAppId, paidAppSecret, chunkBuildId, pkgBuildId;

const VALID_PNG_DATA_URL = "data:image/png;base64," + Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]).toString("base64");

const cookiesFrom = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

async function api(method, p, body, { cookie, bearer, appKey, headers: extra = {}, raw = false } = {}) {
  const headers = { ...extra };
  if (cookie) {
    headers.cookie = cookie;
    headers.origin = base;
  }
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (appKey) headers["x-gnoth-app-key"] = appKey;
  if (body !== undefined && !raw && !headers["content-type"]) headers["content-type"] = "application/json";
  const r = await fetch(`${base}${p}`, {
    method,
    headers,
    body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)),
  });
  const buf = Buffer.from(await r.arrayBuffer());
  const text = buf.toString("utf8");
  let json = null;
  try { json = JSON.parse(text); } catch { /* binary/html */ }
  return { status: r.status, headers: r.headers, buf, text, json };
}

async function registerUser(username, email, password) {
  const r = await api("POST", "/api/register", { username, email, password }, { headers: { origin: base } });
  assert.equal(r.status, 201, `register ${username}: ${r.text}`);
  return { cookie: cookiesFrom(r), id: r.json.user.id };
}

async function issueNativeBearer(userCookie, redirectUri) {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const scope = "profile email gnoth.library gnoth.cloud gnoth.stats gnoth.social gnoth.store";
  const state = "st-" + crypto.randomBytes(4).toString("hex");
  const query = new URLSearchParams({
    client_id: "gs_app_gnoth",
    redirect_uri: redirectUri,
    response_type: "code",
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "consent",
  });
  const consentPage = await fetch(`${base}/oauth/authorize?${query}`, {
    headers: { cookie: userCookie },
    redirect: "manual",
  });
  assert.equal(consentPage.status, 200, `consent page ${redirectUri}`);
  const csrfMatch = /name="csrf" value="([^"]+)"/.exec(await consentPage.text());
  assert.ok(csrfMatch, `missing csrf on consent page for ${redirectUri}`);

  const form = new URLSearchParams({
    client_id: "gs_app_gnoth",
    redirect_uri: redirectUri,
    response_type: "code",
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    csrf: csrfMatch[1],
    decision: "allow",
  });
  const authRes = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    headers: { cookie: userCookie, origin: base, "content-type": "application/x-www-form-urlencoded" },
    body: form,
    redirect: "manual",
  });
  assert.equal(authRes.status, 302, `authorize ${redirectUri}`);
  const loc = new URL(authRes.headers.get("location"));
  const code = loc.searchParams.get("code");
  assert.ok(code);

  const tokRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: "gs_app_gnoth",
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokRes.status, 200);
  return tokRes.json();
}

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  attachGnothPresence(server);
  base = `http://127.0.0.1:${server.address().port}`;

  const a = await registerUser("gnadmin", "gnoth-admin@goutoustdio.top", "admin-pass-123");
  adminCookie = a.cookie;
  adminId = a.id;
  db.prepare("UPDATE users SET email_verified=1 WHERE id=?").run(adminId);
  syncAdmin(adminId);

  const d = await registerUser("indiedev", "dev@goutoustdio.top", "dev-pass-123");
  devCookie = d.cookie;
  devId = d.id;

  const p = await registerUser("gamer1", "gamer1@goutoustdio.top", "gamer-pass-123");
  playerCookie = p.cookie;
  playerId = p.id;

  const f = await registerUser("gamer2", "gamer2@goutoustdio.top", "gamer-pass-456");
  friendCookie = f.cookie;
  friendId = f.id;
});

after(() => {
  closeGnothPresence();
  server.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

test("1. 自动发现端点、官方 gs_app_gnoth 客户端、RFC 8252 动态回环/自定义协议与 RFC 8628 设备码登录", async () => {
  const disc = await api("GET", "/.well-known/gnoth-configuration");
  assert.equal(disc.status, 200);
  assert.equal(disc.json.platform, "Gnoth");
  assert.equal(disc.json.oauth.official_client_id, "gs_app_gnoth");
  assert.ok(disc.json.oauth.scopes_supported.includes("gnoth.library"));

  const oauthMeta = await api("GET", "/.well-known/oauth-authorization-server");
  assert.equal(oauthMeta.status, 200);
  assert.ok(oauthMeta.json.device_authorization_endpoint.endsWith("/oauth/device_authorization"));
  assert.ok(oauthMeta.json.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:device_code"));

  // RFC 8252 §7.3：动态回环端口 127.0.0.1:54321
  const tokLoop = await issueNativeBearer(playerCookie, "http://127.0.0.1:54321/oauth/callback");
  playerToken = tokLoop.access_token;
  assert.ok(playerToken.startsWith("gs_at_"));

  // RFC 8252 §7.1：原生自定义协议 gnoth://oauth/callback
  const tokScheme = await issueNativeBearer(devCookie, "gnoth://oauth/callback");
  devToken = tokScheme.access_token;
  assert.ok(devToken.startsWith("gs_at_"));

  // 非法回调仍被拒绝
  const badRedir = await fetch(`${base}/oauth/authorize?response_type=code&client_id=gs_app_gnoth&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=${"a".repeat(43)}&code_challenge_method=S256`, {
    headers: { cookie: playerCookie },
  });
  assert.equal(badRedir.status, 400);

  // RFC 8628 设备码 / 扫码登录全流程（为 gamer2 签发令牌）
  const devAuth = await api("POST", "/oauth/device_authorization", {
    client_id: "gs_app_gnoth",
    scope: "profile gnoth.library gnoth.social gnoth.store gnoth.stats gnoth.cloud",
  });
  assert.equal(devAuth.status, 200);
  assert.match(devAuth.json.user_code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.ok(devAuth.json.device_code.startsWith("gs_dc_"));

  const qrRes = await api("GET", `/oauth/device/qr?user_code=${encodeURIComponent(devAuth.json.user_code)}`);
  assert.equal(qrRes.status, 200);
  assert.match(qrRes.text, /<svg/);

  // 确认前轮询应返回 authorization_pending
  const pollPending = await api("POST", "/oauth/token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    client_id: "gs_app_gnoth",
    device_code: devAuth.json.device_code,
  });
  assert.equal(pollPending.status, 400);
  assert.equal(pollPending.json.error, "authorization_pending");

  // 浏览器打开设备确认页并点击允许
  const pageRes = await fetch(`${base}/oauth/device?user_code=${encodeURIComponent(devAuth.json.user_code)}`, {
    headers: { cookie: friendCookie },
  });
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, new RegExp(devAuth.json.user_code));
  const devCsrf = /name="csrf" value="([^"]+)"/.exec(pageHtml);
  assert.ok(devCsrf, "设备授权页应含 csrf 隐藏字段");

  const approveRes = await fetch(`${base}/oauth/device`, {
    method: "POST",
    headers: { cookie: friendCookie, origin: base, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ user_code: devAuth.json.user_code, csrf: devCsrf[1], decision: "allow" }),
  });
  assert.equal(approveRes.status, 200);

  // 批准后轮询立即拿到 access_token
  const pollOk = await api("POST", "/oauth/token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    client_id: "gs_app_gnoth",
    device_code: devAuth.json.device_code,
  });
  assert.equal(pollOk.status, 200);
  friendToken = pollOk.json.access_token;
  assert.ok(friendToken.startsWith("gs_at_"));

  // 原生客户端 Bearer 调用无需浏览器 Origin 头
  const ping = await api("GET", "/api/gnoth/v1/ping", undefined, { bearer: friendToken });
  assert.equal(ping.status, 200);
  assert.equal(ping.json.authenticated, true);
  assert.equal(ping.json.authVia, "bearer");
  assert.equal(ping.json.user.id, friendId);
});

test("2. 开发者创建游戏/DLC、封面上传、提交审核与管理员上架", async () => {
  // 默认只有管理员能用开发者后台；普通用户被拒
  delete process.env.GNOTH_OPEN_DEVELOPERS;
  const denied = await api("POST", "/api/gnoth/v1/dev/apps", { title: "不该成功", slug: "should-fail" }, { bearer: devToken });
  assert.equal(denied.status, 403);
  assert.equal((await api("GET", "/api/gnoth/v1/dev/apps", undefined, { bearer: devToken })).status, 403);
  // 以下用例模拟对外开放开发者入驻的部署（GNOTH_OPEN_DEVELOPERS=1）
  process.env.GNOTH_OPEN_DEVELOPERS = "1";

  // 开发者创建免费游戏（Bearer 无 Origin 头也可写操作）
  const cFree = await api("POST", "/api/gnoth/v1/dev/apps", {
    title: "星海试炼场",
    slug: "star-arena",
    tagline: "免费科幻竞技场",
    priceCents: 0,
    genres: ["动作", "科幻"],
    platforms: ["windows", "linux"],
  }, { bearer: devToken });
  assert.equal(cFree.status, 201);
  freeAppId = cFree.json.app.id;
  assert.equal(cFree.json.app.status, "draft");
  assert.ok(cFree.json.appSecret.startsWith("gnoth_sk_"));

  // 上传封面图并公开读取
  const med = await api("POST", `/api/gnoth/v1/dev/apps/${freeAppId}/media`, {
    kind: "cover",
    imageData: VALID_PNG_DATA_URL,
  }, { bearer: devToken });
  assert.equal(med.status, 201);
  const imgFetch = await api("GET", med.json.url);
  assert.equal(imgFetch.status, 200);
  assert.equal(imgFetch.headers.get("content-type"), "image/png");

  // 创建付费游戏 + 关联 DLC
  const cPaid = await api("POST", "/api/gnoth/v1/dev/apps", {
    title: "深空纪元",
    slug: "deep-space-era",
    tagline: "太空探索 RPG",
    priceCents: 6000,
    discountPct: 20, // 折后 4800 分 = ¥48.00
    genres: ["RPG", "太空"],
    platforms: ["windows", "linux", "macos"],
  }, { bearer: devToken });
  assert.equal(cPaid.status, 201);
  paidAppId = cPaid.json.app.id;
  paidAppSecret = cPaid.json.appSecret;
  assert.equal(cPaid.json.app.effectivePriceCents, 4800);

  const cDlc = await api("POST", "/api/gnoth/v1/dev/apps", {
    title: "深空纪元：暗物质扩展包",
    slug: "deep-space-dlc-1",
    appType: "dlc",
    parentAppId: paidAppId,
    priceCents: 0,
  }, { bearer: devToken });
  assert.equal(cDlc.status, 201);
  dlcAppId = cDlc.json.app.id;

  // 非管理员禁止访问审核接口
  const forbidAdmin = await api("GET", "/api/gnoth/v1/admin/overview", undefined, { bearer: devToken });
  assert.equal(forbidAdmin.status, 403);

  // 提交审核 -> 管理员批量审核通过上架
  for (const id of [freeAppId, paidAppId, dlcAppId]) {
    const sub = await api("POST", `/api/gnoth/v1/dev/apps/${id}/submit`, {}, { bearer: devToken });
    assert.equal(sub.status, 200);
    assert.equal(sub.json.app.status, "pending_review");

    const rev = await api("POST", `/api/gnoth/v1/admin/apps/${id}/review`, { decision: "approve" }, { cookie: adminCookie });
    assert.equal(rev.status, 200);
    assert.equal(rev.json.app.status, "published");
  }

  // 商店可检索
  const store = await api("GET", "/api/gnoth/v1/store/apps?q=深空");
  assert.equal(store.status, 200);
  assert.ok(store.json.apps.some((a) => a.id === paidAppId));
});

test("3. Depot 分发：Wharf 分块去重上传、单包直传、非拥有者 403 保护与 HTTP Range 206 断点续传", async () => {
  const chunk1 = Buffer.from("GNOTH-CHUNK-ONE-HEADER-0123456789");
  const chunk2 = Buffer.from("GNOTH-CHUNK-TWO-PAYLOAD-ABCDEFGH");
  const h1 = sha256(chunk1);
  const h2 = sha256(chunk2);
  const fullFileSha = sha256(Buffer.concat([chunk1, chunk2]));

  // 查重：两个块都缺失
  const chk1 = await api("POST", `/api/gnoth/v1/dev/apps/${paidAppId}/chunks/check`, { hashes: [h1, h2] }, { bearer: devToken });
  assert.equal(chk1.status, 200);
  assert.deepEqual(chk1.json.missing, [h1, h2]);

  // 校验篡改块被拒绝
  const badChunk = await api("PUT", `/api/gnoth/v1/dev/apps/${paidAppId}/chunks/${h1}`, Buffer.from("corrupted"), {
    bearer: devToken,
    headers: { "content-type": "application/octet-stream" },
    raw: true,
  });
  assert.equal(badChunk.status, 400);

  // 上传两个正确分块
  for (const [h, buf] of [[h1, chunk1], [h2, chunk2]]) {
    const up = await api("PUT", `/api/gnoth/v1/dev/apps/${paidAppId}/chunks/${h}`, buf, {
      bearer: devToken,
      headers: { "content-type": "application/octet-stream" },
      raw: true,
    });
    assert.equal(up.status, 201);
  }

  // 再次查重：0 缺失
  const chk2 = await api("POST", `/api/gnoth/v1/dev/apps/${paidAppId}/chunks/check`, { hashes: [h1, h2] }, { bearer: devToken });
  assert.equal(chk2.json.missing.length, 0);
  assert.equal(chk2.json.presentCount, 2);

  // 注册 Wharf 分块构建并发布至 stable 通道
  const bRes = await api("POST", `/api/gnoth/v1/dev/apps/${paidAppId}/builds`, {
    platform: "windows",
    version: "1.0.0",
    launchExec: "bin/deepspace.exe",
    channel: "stable",
    manifest: {
      chunkSize: 1024 * 1024,
      files: [{ path: "bin/deepspace.exe", sha256: fullFileSha, executable: true, chunks: [h1, h2] }],
    },
  }, { bearer: devToken });
  assert.equal(bRes.status, 201);
  chunkBuildId = bRes.json.build.id;
  assert.equal(bRes.json.build.totalSize, chunk1.length + chunk2.length);

  // 单包直传到 beta 分支（带分支密码）
  const pkgPayload = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz");
  const pkgUp = await api("POST", `/api/gnoth/v1/dev/apps/${paidAppId}/builds/upload`, pkgPayload, {
    bearer: devToken,
    headers: {
      "content-type": "application/octet-stream",
      "x-gnoth-platform": "linux",
      "x-gnoth-version": "1.1.0-beta.1",
      "x-gnoth-channel": "beta",
      "x-gnoth-filename": "deepspace-linux.tar.gz",
      "x-gnoth-launch-exec": "deepspace.sh",
    },
    raw: true,
  });
  assert.equal(pkgUp.status, 201);
  pkgBuildId = pkgUp.json.build.id;

  // 未购买玩家访问通道/清单/分块/下载全部返回 403
  assert.equal((await api("GET", `/api/gnoth/v1/apps/${paidAppId}/channels`, undefined, { bearer: playerToken })).status, 403);
  assert.equal((await api("GET", `/api/gnoth/v1/apps/${paidAppId}/builds/${pkgBuildId}/download`, undefined, { bearer: playerToken })).status, 403);
});

test("4. 购游订单（SpacePay HMAC 验签发货）、免费入库、CD-Key 兑换与 Range 断点下载", async () => {
  // gamer1 免费领取星海试炼场
  const claim = await api("POST", `/api/gnoth/v1/apps/${freeAppId}/claim`, {}, { bearer: playerToken });
  assert.equal(claim.status, 201);

  // gamer1 下单购买《深空纪元》（幂等键验证）
  const ord1 = await api("POST", "/api/gnoth/v1/orders", { appId: paidAppId }, {
    bearer: playerToken,
    headers: { "idempotency-key": "idem-order-1" },
  });
  assert.equal(ord1.status, 201);
  const orderNo = ord1.json.order.orderNo;
  assert.equal(ord1.json.order.amountCents, 4800);

  const ordReplay = await api("POST", "/api/gnoth/v1/orders", { appId: paidAppId }, {
    bearer: playerToken,
    headers: { "idempotency-key": "idem-order-1" },
  });
  assert.equal(ordReplay.status, 200);
  assert.equal(ordReplay.json.order.orderNo, orderNo);

  // SpacePay Webhook 验签并发货（伪造签名 400，合法签名 200 且入库）
  const evtBody = JSON.stringify({
    id: "evt_gnoth_001",
    type: "payment.succeeded",
    data: { reference: orderNo, amount_cents: 4800 },
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", process.env.SPACEPAY_WEBHOOK_SECRET).update(`${ts}.${evtBody}`).digest("hex");

  const badWh = await api("POST", "/api/gnoth/v1/webhooks/spacepay", evtBody, {
    raw: true,
    headers: { "content-type": "application/json", "x-spacepay-signature": `t=${ts},v1=deadbeef` },
  });
  assert.equal(badWh.status, 400);

  const okWh = await api("POST", "/api/gnoth/v1/webhooks/spacepay", evtBody, {
    raw: true,
    headers: { "content-type": "application/json", "x-spacepay-signature": `t=${ts},v1=${sig}` },
  });
  assert.equal(okWh.status, 200);

  // 拥有主体后免费领取 DLC
  const dlcClaim = await api("POST", `/api/gnoth/v1/apps/${dlcAppId}/claim`, {}, { bearer: playerToken });
  assert.equal(dlcClaim.status, 201);

  // 已购玩家现在可以拉取 Manifest、分块与 HTTP Range 206 断点下载
  const man = await api("GET", `/api/gnoth/v1/apps/${paidAppId}/builds/${chunkBuildId}/manifest`, undefined, { bearer: playerToken });
  assert.equal(man.status, 200);
  assert.equal(man.json.manifest.format, "gnoth-wharf-v1");
  const firstHash = man.json.manifest.files[0].chunks[0].sha256;
  const dlChunk = await api("GET", `/api/gnoth/v1/apps/${paidAppId}/chunks/${firstHash}`, undefined, { bearer: playerToken });
  assert.equal(dlChunk.status, 200);
  assert.equal(dlChunk.headers.get("x-gnoth-sha256"), firstHash);

  const rangeRes = await api("GET", `/api/gnoth/v1/apps/${paidAppId}/builds/${pkgBuildId}/download`, undefined, {
    bearer: playerToken,
    headers: { range: "bytes=10-19" },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.text, "ABCDEFGHIJ");
  assert.match(rangeRes.headers.get("content-range"), /^bytes 10-19\//);

  // 开发者生成 4×4 CD-Key -> gamer2 预览并兑换激活码入库（重复兑换 409）
  const genKeys = await api("POST", `/api/gnoth/v1/dev/apps/${paidAppId}/keys`, { count: 2, batchNote: "媒体测试" }, { bearer: devToken });
  assert.equal(genKeys.status, 201);
  const key1 = genKeys.json.keys[0];
  assert.match(key1, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.ok(genKeys.json.csv.includes(key1));

  // 步骤 1：预览不消耗激活码，支持从整段粘贴文本提取
  const prev = await api("POST", "/api/gnoth/v1/keys/preview", { code: `请尽快兑换：${key1.toLowerCase()} 祝游玩愉快` }, { bearer: friendToken });
  assert.equal(prev.status, 200);
  assert.equal(prev.json.canRedeem, true);
  assert.equal(prev.json.app.id, paidAppId);
  assert.equal(prev.json.account.username, "gamer2");

  const red = await api("POST", "/api/gnoth/v1/keys/redeem", { code: key1 }, { bearer: friendToken });
  assert.equal(red.status, 200);
  assert.equal(red.json.app.id, paidAppId);
  const redAgain = await api("POST", "/api/gnoth/v1/keys/redeem", { code: key1 }, { bearer: friendToken });
  assert.equal(redAgain.status, 409);
});

test("5. Steamworks 玩家服务：App Session Ticket 验签、云存档乐观锁 409、成就/统计/排行榜与游玩时长", async () => {
  // 客户端申请票据 -> 游戏服务端验签（含 DLC 列表）
  const tRes = await api("POST", "/api/gnoth/v1/tickets", { appId: paidAppId }, { bearer: playerToken });
  assert.equal(tRes.status, 200);
  assert.equal(tRes.json.owned, true);
  assert.deepEqual(tRes.json.dlcs, [dlcAppId]);

  const vOk = await api("POST", "/api/gnoth/v1/tickets/verify", {
    appId: paidAppId,
    ticket: tRes.json.ticket,
  }, { appKey: paidAppSecret });
  assert.equal(vOk.status, 200);
  assert.equal(vOk.json.valid, true);
  assert.equal(vOk.json.user.username, "gamer1");
  assert.deepEqual(vOk.json.dlcs, [dlcAppId]);

  const vTampered = await api("POST", "/api/gnoth/v1/tickets/verify", {
    appId: paidAppId,
    ticket: tRes.json.ticket + "tamper",
  }, { appKey: paidAppSecret });
  assert.equal(vTampered.json.valid, false);

  // 云存档：写入 rev1 -> 写入 rev2 -> 用过期 baseRevision=1 触发 409 冲突 -> force=1 强制覆盖 -> 下载校验
  const save1 = await api("PUT", `/api/gnoth/v1/apps/${paidAppId}/cloud/slots/auto1.sav`, Buffer.from("SAVE-V1"), {
    bearer: playerToken,
    headers: { "content-type": "application/octet-stream" },
    raw: true,
  });
  assert.equal(save1.status, 200);
  assert.equal(save1.json.revision, 1);

  const save2 = await api("PUT", `/api/gnoth/v1/apps/${paidAppId}/cloud/slots/auto1.sav`, Buffer.from("SAVE-V2-UPDATED"), {
    bearer: playerToken,
    headers: { "content-type": "application/octet-stream", "x-gnoth-base-revision": "1" },
    raw: true,
  });
  assert.equal(save2.status, 200);
  assert.equal(save2.json.revision, 2);

  const conflict = await api("PUT", `/api/gnoth/v1/apps/${paidAppId}/cloud/slots/auto1.sav`, Buffer.from("STALE"), {
    bearer: playerToken,
    headers: { "content-type": "application/octet-stream", "x-gnoth-base-revision": "1" },
    raw: true,
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.conflict, true);
  assert.equal(conflict.json.remote.revision, 2);

  const dlSave = await api("GET", `/api/gnoth/v1/apps/${paidAppId}/cloud/slots/auto1.sav`, undefined, { bearer: playerToken });
  assert.equal(dlSave.status, 200);
  assert.equal(dlSave.text, "SAVE-V2-UPDATED");
  assert.equal(dlSave.headers.get("x-gnoth-revision"), "2");

  // 成就定义、服务端解锁与全服解锁率
  const defAch = await api("PUT", `/api/gnoth/v1/dev/apps/${paidAppId}/achievements`, {
    achievements: [
      { key: "first_warp", name: "首次跃迁", description: "完成第一次星际跃迁", points: 25 },
      { key: "secret_boss", name: "隐藏强敌", description: "击败虚空利维坦", hidden: true, points: 50 },
    ],
  }, { bearer: devToken });
  assert.equal(defAch.status, 200);

  const unl = await api("POST", `/api/gnoth/v1/apps/${paidAppId}/achievements/first_warp/unlock`, {
    userId: playerId,
  }, { appKey: paidAppSecret });
  assert.equal(unl.status, 200);
  assert.equal(unl.json.newlyUnlocked, true);

  const achList = await api("GET", `/api/gnoth/v1/apps/${paidAppId}/achievements`, undefined, { bearer: playerToken });
  assert.equal(achList.json.unlockedCount, 1);
  assert.equal(achList.json.achievements[1].description, "隐藏成就，解锁后可见");

  // 统计与排行榜 + 游玩时长心跳
  await api("PUT", `/api/gnoth/v1/apps/${paidAppId}/stats`, {
    updates: [{ key: "high_score", value: 1500, op: "max" }, { key: "kills", value: 12, op: "inc" }],
  }, { bearer: playerToken });
  await api("PUT", `/api/gnoth/v1/apps/${paidAppId}/stats`, {
    updates: [{ key: "high_score", value: 2400, op: "max" }],
  }, { bearer: friendToken });

  const board = await api("GET", `/api/gnoth/v1/apps/${paidAppId}/leaderboard/high_score`);
  assert.equal(board.status, 200);
  assert.equal(board.json.entries[0].username, "gamer2");
  assert.equal(board.json.entries[0].value, 2400);

  const hb = await api("POST", `/api/gnoth/v1/apps/${paidAppId}/playtime/heartbeat`, {
    deltaSeconds: 180,
    richPresence: { state: "星际探索中" },
  }, { bearer: playerToken });
  assert.equal(hb.status, 200);
  assert.equal(hb.json.playtimeSeconds, 180);
});

test("6. 好友、WebSocket /ws/gnoth 实时在线状态推送、愿望单、实名评测与页面 CSP 校验", async () => {
  // gamer1 向 gamer2 发起好友申请 -> gamer2 同意
  const reqF = await api("POST", "/api/gnoth/v1/friends/request", { username: "gamer2" }, { bearer: playerToken });
  assert.equal(reqF.status, 201);
  const accF = await api("POST", `/api/gnoth/v1/friends/${playerId}/accept`, {}, { bearer: friendToken });
  assert.equal(accF.status, 200);

  // 两人分别连上 /ws/gnoth，gamer1 上报正在游玩 -> gamer2 实时收到 friend_presence 推送
  const wsUrl = base.replace(/^http/, "ws") + "/ws/gnoth";
  const wsFriend = new WebSocket(`${wsUrl}?token=${encodeURIComponent(friendToken)}`);
  const friendMsgs = [];
  await new Promise((resolve, reject) => {
    wsFriend.once("error", reject);
    wsFriend.on("message", (d) => {
      const m = JSON.parse(String(d));
      friendMsgs.push(m);
      if (m.type === "hello") resolve();
    });
  });

  const wsPlayer = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${playerToken}` } });
  await new Promise((resolve, reject) => {
    wsPlayer.once("error", reject);
    wsPlayer.on("message", (d) => { if (JSON.parse(String(d)).type === "hello") resolve(); });
  });

  const presencePromise = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting for friend_presence")), 3000);
    wsFriend.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.type === "friend_presence" && m.userId === playerId && m.presence?.richPresence?.state === "排位赛 3v3") {
        clearTimeout(t);
        resolve(m);
      }
    });
  });

  wsPlayer.send(JSON.stringify({
    type: "presence",
    status: "ingame",
    appId: paidAppId,
    richPresence: { state: "排位赛 3v3", partySize: 2, partyMax: 3 },
  }));
  const push = await presencePromise;
  assert.equal(push.presence.appId, paidAppId);
  assert.equal(push.presence.richPresence.state, "排位赛 3v3");

  wsPlayer.close();
  wsFriend.close();

  // 愿望单 & 仅拥有者可发表评测
  const wAdd = await api("PUT", `/api/gnoth/v1/wishlist/${freeAppId}`, {}, { bearer: friendToken });
  assert.equal(wAdd.status, 200);
  const nonOwnerRev = await api("PUT", `/api/gnoth/v1/store/apps/${freeAppId}/reviews`, {
    recommended: true,
    body: "未拥有尝试评论",
  }, { bearer: friendToken });
  assert.equal(nonOwnerRev.status, 403);

  const ownerRev = await api("PUT", `/api/gnoth/v1/store/apps/${paidAppId}/reviews`, {
    recommended: true,
    body: "太空画面和手感都很棒！",
  }, { bearer: playerToken });
  assert.equal(ownerRev.status, 200);
  assert.equal(ownerRev.json.playtimeSeconds, 180);

  // 网页版已下线：下载页与文档 200 且零内联 script；/gnoth 只给管理员，其他人跳到下载页
  const noInline = (route, html) => {
    const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/gi)];
    assert.equal(inlineScripts.length, 0, `${route} 不应包含内联 script`);
  };
  for (const route of ["/gnoth/download", "/docs/gnoth"]) {
    const r = await fetch(`${base}${route}`);
    assert.equal(r.status, 200, route);
    noInline(route, await r.text());
  }
  const go = (route, cookie) => fetch(`${base}${route}`, { redirect: "manual", headers: cookie ? { cookie } : {} });
  for (const route of ["/gnoth", "/gnoth/store", "/gnoth/library", "/gnoth.html"]) {
    for (const cookie of [null, playerCookie]) {
      const r = await go(route, cookie);
      assert.equal(r.status, 302, route);
      assert.equal(r.headers.get("location"), "/gnoth/download", route);
    }
  }
  // 旧的兑换分享链接把激活码带到下载页
  const redeem = await go("/gnoth/redeem?code=abcd-efgh-jkmn-pqr2");
  assert.equal(redeem.headers.get("location"), "/gnoth/download?code=ABCD-EFGH-JKMN-PQR2");
  // 管理页：未登录去登录，玩家去下载页，管理员 200
  const anonDev = await go("/gnoth/dev");
  assert.equal(anonDev.status, 302);
  assert.equal(anonDev.headers.get("location"), "/login?next=%2Fgnoth%2Fdev");
  assert.equal((await go("/gnoth/admin", playerCookie)).headers.get("location"), "/gnoth/download");
  for (const route of ["/gnoth", "/gnoth/dev", "/gnoth/admin", "/gnoth/connect"]) {
    const r = await go(route, adminCookie);
    assert.equal(r.status, 200, route);
    noInline(route, await r.text());
  }
});

test("7. 成熟 CD-Key 全生命周期：4×4 校验位、孤儿 DLC 拦截、捆绑码、测试覆盖码、活动公码、管理员签发/查询/追溯作废与防爆破锁定", async () => {
  const { generateStandardCdKey, verifyStandardKeyBody } = await import("../server/gnoth/keys.js");

  // 额外注册两个干净玩家用于测孤儿 DLC、活动多人码与防爆破锁定
  const u3 = await registerUser("gamer3", "gamer3@goutoustdio.top", "gamer-pass-789");
  const u4 = await registerUser("gamer4", "gamer4@goutoustdio.top", "gamer-pass-012");

  // A. 校验位与防混淆字符快速拦截（不入库直接 400）
  const sampleKey = generateStandardCdKey();
  assert.match(sampleKey, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(verifyStandardKeyBody(sampleKey.replace(/-/g, "")), true);
  // 篡改最后一位校验位 -> 400 INVALID_CHECK_DIGIT
  const badCheck = sampleKey.slice(0, -1) + (sampleKey.endsWith("A") ? "B" : "A");
  const rBadCheck = await api("POST", "/api/gnoth/v1/keys/preview", { code: badCheck }, { cookie: u3.cookie });
  assert.equal(rBadCheck.status, 400);
  assert.equal(rBadCheck.json.errorCode, "INVALID_CHECK_DIGIT");
  // 含 0/O/1/I -> 400 AMBIGUOUS_CHAR
  const rAmbig = await api("POST", "/api/gnoth/v1/keys/preview", { code: "ABCD-EFGH-0O1I-2345" }, { cookie: u3.cookie });
  assert.equal(rAmbig.status, 400);
  assert.equal(rAmbig.json.errorCode, "AMBIGUOUS_CHAR");

  // B. 管理员全站签发 CD-Key（非管理员 403；管理员可为任意开发者的游戏与 DLC 签发）
  const nonAdminGen = await api("POST", "/api/gnoth/v1/admin/keys", { appId: dlcAppId, count: 1 }, { cookie: u3.cookie });
  assert.equal(nonAdminGen.status, 403);

  const adminDlcBatch = await api("POST", "/api/gnoth/v1/admin/keys", {
    appId: dlcAppId,
    batchName: "管理员签发 DLC 单码",
    keyType: "standard",
    count: 1,
  }, { cookie: adminCookie });
  assert.equal(adminDlcBatch.status, 201);
  const dlcKey = adminDlcBatch.json.keys[0];
  assert.match(dlcKey, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  // C. 孤儿 DLC 前置拦截：gamer3 未拥有本体 paidAppId -> 预览与兑换均被拦截且不消耗激活码
  const dlcPrev = await api("POST", "/api/gnoth/v1/keys/preview", { code: dlcKey }, { cookie: u3.cookie });
  assert.equal(dlcPrev.status, 200);
  assert.equal(dlcPrev.json.canRedeem, false);
  assert.equal(dlcPrev.json.blockingCode, "DLC_MISSING_BASE_GAME");
  assert.equal(dlcPrev.json.missingBaseApp.id, paidAppId);

  const dlcRedFail = await api("POST", "/api/gnoth/v1/keys/redeem", { code: dlcKey }, { cookie: u3.cookie });
  assert.equal(dlcRedFail.status, 409);
  assert.equal(dlcRedFail.json.errorCode, "DLC_MISSING_BASE_GAME");

  // 管理员签发「本体 + DLC 捆绑码」-> gamer3 一次兑换同时获得本体和 DLC！
  const bundleBatch = await api("POST", "/api/gnoth/v1/admin/keys", {
    appId: paidAppId,
    extraAppIds: [dlcAppId],
    batchName: "豪华捆绑典藏批",
    keyType: "standard",
    count: 2,
  }, { cookie: adminCookie });
  assert.equal(bundleBatch.status, 201);
  const bundleKey1 = bundleBatch.json.keys[0];
  const bundleKey2 = bundleBatch.json.keys[1];

  const bRed = await api("POST", "/api/gnoth/v1/keys/redeem", { code: bundleKey1 }, { cookie: u3.cookie });
  assert.equal(bRed.status, 200);
  assert.equal(bRed.json.grantedApps.length, 2);
  // 再次兑换未消耗的 dlcKey -> 因为已拥有 DLC 返回 ALREADY_OWNED 且仍不消耗
  const dlcRedAlready = await api("POST", "/api/gnoth/v1/keys/redeem", { code: dlcKey }, { cookie: u3.cookie });
  assert.equal(dlcRedAlready.status, 409);
  assert.equal(dlcRedAlready.json.errorCode, "ALREADY_OWNED");
  // gamer2 拥有本体 paidAppId 但没 DLC -> 现在可以成功兑换 dlcKey！
  const dlcRedOk = await api("POST", "/api/gnoth/v1/keys/redeem", { code: dlcKey }, { bearer: friendToken });
  assert.equal(dlcRedOk.status, 200);

  // 玩家兑换记录查询
  const hist = await api("GET", "/api/gnoth/v1/keys/history", undefined, { cookie: u3.cookie });
  assert.equal(hist.status, 200);
  assert.equal(hist.json.history.length, 1);
  assert.match(hist.json.history[0].hint, /^[A-Z2-9]{4}-\*{4}-\*{4}-[A-Z2-9]{4}$/);

  // D. Steamworks 密钥类型：未上架草稿游戏 -> standard 码被拦截，beta_override 码可提前激活
  const draftApp = await api("POST", "/api/gnoth/v1/dev/apps", {
    title: "未发布内测新作",
    slug: "unreleased-beta-game",
    priceCents: 6800,
  }, { bearer: devToken });
  assert.equal(draftApp.status, 201);
  const draftId = draftApp.json.app.id;

  const stdDraftKey = (await api("POST", `/api/gnoth/v1/dev/apps/${draftId}/keys`, {
    count: 1, keyType: "standard", batchName: "正式零售预印",
  }, { bearer: devToken })).json.keys[0];
  const betaDraftKey = (await api("POST", `/api/gnoth/v1/dev/apps/${draftId}/keys`, {
    count: 1, keyType: "beta_override", batchName: "媒体提前内测",
  }, { bearer: devToken })).json.keys[0];

  const rUnpub = await api("POST", "/api/gnoth/v1/keys/redeem", { code: stdDraftKey }, { cookie: u3.cookie });
  assert.equal(rUnpub.status, 409);
  assert.equal(rUnpub.json.errorCode, "APP_UNPUBLISHED");

  const rBetaOk = await api("POST", "/api/gnoth/v1/keys/redeem", { code: betaDraftKey }, { cookie: u3.cookie });
  assert.equal(rBetaOk.status, 200);
  assert.equal(rBetaOk.json.app.id, draftId);

  // E. 活动多人公码（customCode + maxUses=2）：每人限领 1 次，领满 2 次后第 3 人被拒
  const promoRes = await api("POST", "/api/gnoth/v1/admin/keys", {
    appId: freeAppId,
    keyType: "promo",
    customCode: "GNOTH-STAR-2026",
    maxUses: 2,
    batchName: "周年活动口令",
  }, { cookie: adminCookie });
  assert.equal(promoRes.status, 201);

  assert.equal((await api("POST", "/api/gnoth/v1/keys/redeem", { code: "gnoth-star-2026" }, { cookie: u3.cookie })).status, 200);
  const promoDup = await api("POST", "/api/gnoth/v1/keys/redeem", { code: "GNOTH-STAR-2026" }, { cookie: u3.cookie });
  assert.equal(promoDup.status, 409);
  assert.equal(promoDup.json.errorCode, "ALREADY_REDEEMED_BY_YOU");
  assert.equal((await api("POST", "/api/gnoth/v1/keys/redeem", { code: "GNOTH-STAR-2026" }, { cookie: u4.cookie })).status, 200);
  const promoEmpty = await api("POST", "/api/gnoth/v1/keys/redeem", { code: "GNOTH-STAR-2026" }, { bearer: friendToken });
  assert.equal(promoEmpty.status, 409);
  assert.equal(promoEmpty.json.errorCode, "KEY_DEPLETED");

  // F. 管理员全站单码查询 + 仅禁新用作废 + 追溯收回权限作废（不误伤付费购买者）
  const admLook = await api("POST", "/api/gnoth/v1/admin/keys/lookup", { code: bundleKey1 }, { cookie: adminCookie });
  assert.equal(admLook.status, 200);
  assert.equal(admLook.json.found, true);
  assert.equal(admLook.json.app.id, paidAppId);
  assert.equal(admLook.json.redemptions[0].username, "gamer3");

  // 仅禁新用作废 bundleKey2
  const revFuture = await api("POST", "/api/gnoth/v1/admin/keys/revoke", {
    codes: [bundleKey2],
    revokeEntitlements: false,
    reason: "渠道泄露未用码",
  }, { cookie: adminCookie });
  assert.equal(revFuture.status, 200);
  assert.equal(revFuture.json.revokedKeysCount, 1);
  assert.equal(revFuture.json.revokedEntitlementsCount, 0);
  const tryRevoked = await api("POST", "/api/gnoth/v1/keys/redeem", { code: bundleKey2 }, { cookie: u4.cookie });
  assert.equal(tryRevoked.status, 410);
  assert.equal(tryRevoked.json.errorCode, "KEY_REVOKED");

  // 追溯作废 bundleKey1：收回 gamer3 通过该激活码获得的本体与 DLC，但不影响 gamer1 付费购买的本体！
  const revRetro = await api("POST", "/api/gnoth/v1/admin/keys/revoke", {
    codes: bundleKey1,
    revokeEntitlements: true,
    reason: "欺诈退单追溯收回",
  }, { cookie: adminCookie });
  assert.equal(revRetro.status, 200);
  assert.equal(revRetro.json.revokedKeysCount, 1);
  assert.equal(revRetro.json.revokedEntitlementsCount, 2);

  const lib3After = await api("GET", "/api/gnoth/v1/library", undefined, { cookie: u3.cookie });
  assert.equal(lib3After.json.library.some((x) => x.id === paidAppId), false, "gamer3 通过作废码获得的本体应被收回");
  assert.equal(lib3After.json.library.some((x) => x.id === dlcAppId), false, "gamer3 通过作废码获得的 DLC 应被收回");
  const lib1After = await api("GET", "/api/gnoth/v1/library", undefined, { bearer: playerToken });
  assert.equal(lib1After.json.library.some((x) => x.id === paidAppId), true, "gamer1 付费购买的正版不受影响");

  // 管理员总览接口包含批次列表与统计
  const admKeys = await api("GET", "/api/gnoth/v1/admin/keys", undefined, { cookie: adminCookie });
  assert.equal(admKeys.status, 200);
  assert.ok(admKeys.json.stats.cdkeysTotal >= 5);
  assert.ok(admKeys.json.batches.length >= 3);

  // G. 持久化防爆破锁定：连续输入 10 次合法校验位但不存在的激活码 -> 第 11 次触发 429 RATE_LOCKED
  for (let i = 0; i < 10; i++) {
    const fake = generateStandardCdKey();
    const miss = await api("POST", "/api/gnoth/v1/keys/preview", { code: fake }, { cookie: u4.cookie });
    assert.equal(miss.status, 404);
  }
  const locked = await api("POST", "/api/gnoth/v1/keys/preview", { code: generateStandardCdKey() }, { cookie: u4.cookie });
  assert.equal(locked.status, 429);
  assert.equal(locked.json.errorCode, "RATE_LOCKED");
  assert.ok(locked.json.retryAfterSeconds > 0);
});

test("8. 管理后台仅限管理员、App Secret 与 CD-Key 可随时再次查看", async () => {
  delete process.env.GNOTH_OPEN_DEVELOPERS;

  // 普通用户：开发者后台、他自己名下应用的管理接口、平台管理接口全部 403
  assert.equal((await api("GET", "/api/gnoth/v1/dev/apps", undefined, { cookie: devCookie })).status, 403);
  assert.equal((await api("GET", `/api/gnoth/v1/dev/apps/${freeAppId}/builds`, undefined, { cookie: devCookie })).status, 403);
  assert.equal((await api("GET", `/api/gnoth/v1/dev/apps/${freeAppId}/secret`, undefined, { cookie: devCookie })).status, 403);
  assert.equal((await api("POST", `/api/gnoth/v1/dev/apps/${freeAppId}/keys`, { count: 1 }, { cookie: devCookie })).status, 403);
  assert.equal((await api("GET", "/api/gnoth/v1/admin/overview", undefined, { cookie: playerCookie })).status, 403);
  assert.equal((await api("GET", "/api/gnoth/v1/admin/keys", undefined, { bearer: playerToken })).status, 403);
  assert.equal((await api("GET", "/api/admin/stats", undefined, { cookie: playerCookie })).status, 403);

  // /admin 页面本身：未登录去登录页，普通用户回首页，管理员正常打开
  const anon = await fetch(`${base}/admin`, { redirect: "manual" });
  assert.equal(anon.status, 302);
  assert.match(anon.headers.get("location"), /^\/login\?next=/);
  const anonHtml = await fetch(`${base}/admin.html`, { redirect: "manual" });
  assert.equal(anonHtml.status, 302);
  const asPlayer = await fetch(`${base}/admin`, { redirect: "manual", headers: { cookie: playerCookie } });
  assert.equal(asPlayer.status, 302);
  assert.equal(asPlayer.headers.get("location"), "/");
  const asAdmin = await fetch(`${base}/admin`, { headers: { cookie: adminCookie } });
  assert.equal(asAdmin.status, 200);
  assert.match(await asAdmin.text(), /管理后台/);

  // 管理员新建应用：App Secret 可以反复查看，且与验签一致
  const created = await api("POST", "/api/gnoth/v1/dev/apps", {
    title: "密钥回看测试", slug: "secret-reveal-test", priceCents: 0, platforms: ["windows"],
  }, { cookie: adminCookie });
  assert.equal(created.status, 201);
  const appId = created.json.app.id;
  assert.equal(created.json.app.appSecretRevealable, true);
  const r1 = await api("GET", `/api/gnoth/v1/dev/apps/${appId}/secret`, undefined, { cookie: adminCookie });
  const r2 = await api("GET", `/api/gnoth/v1/dev/apps/${appId}/secret`, undefined, { cookie: adminCookie });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.appSecret, created.json.appSecret);
  assert.equal(r2.json.appSecret, created.json.appSecret);
  assert.equal(r1.headers.get("cache-control"), "no-store");

  // 轮换后查看到的是新密钥
  const rot = await api("POST", `/api/gnoth/v1/dev/apps/${appId}/secret/rotate`, {}, { cookie: adminCookie });
  const r3 = await api("GET", `/api/gnoth/v1/dev/apps/${appId}/secret`, undefined, { cookie: adminCookie });
  assert.equal(r3.json.appSecret, rot.json.appSecret);
  assert.notEqual(r3.json.appSecret, created.json.appSecret);

  // 数据库里没有明文
  const row = db.prepare("SELECT app_secret_enc FROM gnoth_apps WHERE id=?").get(appId);
  assert.ok(row.app_secret_enc.startsWith("v1."));
  assert.ok(!row.app_secret_enc.includes(rot.json.appSecret));

  // 旧数据（只有哈希）给出明确提示
  db.prepare("UPDATE gnoth_apps SET app_secret_enc=NULL WHERE id=?").run(appId);
  const legacy = await api("GET", `/api/gnoth/v1/dev/apps/${appId}/secret`, undefined, { cookie: adminCookie });
  assert.equal(legacy.status, 404);
  assert.equal(legacy.json.errorCode, "SECRET_NOT_STORED");

  // CD-Key：签发后可以单枚查看、整批重新导出
  const issued = await api("POST", `/api/gnoth/v1/dev/apps/${appId}/keys`, { count: 3, batchName: "回看批次" }, { cookie: adminCookie });
  assert.equal(issued.status, 201);
  const list = await api("GET", `/api/gnoth/v1/dev/apps/${appId}/keys`, undefined, { cookie: adminCookie });
  const k0 = list.json.keys[0];
  assert.equal(k0.revealable, true);
  const one = await api("GET", `/api/gnoth/v1/dev/apps/${appId}/keys/${k0.id}/code`, undefined, { cookie: adminCookie });
  assert.equal(one.status, 200);
  assert.ok(issued.json.keys.includes(one.json.code));
  const exp = await api("GET", `/api/gnoth/v1/dev/apps/${appId}/keys/batches/${issued.json.batch.id}/export`, undefined, { cookie: adminCookie });
  assert.equal(exp.status, 200);
  assert.deepEqual(exp.json.keys.map((k) => k.code).sort(), [...issued.json.keys].sort());
  assert.equal(exp.json.missingPlaintext, 0);
  assert.match(exp.json.csv, /^code,hint,/);
  const adminExp = await api("GET", `/api/gnoth/v1/admin/keys/batches/${issued.json.batch.id}/export`, undefined, { cookie: adminCookie });
  assert.equal(adminExp.status, 200);
  assert.equal(adminExp.json.keys.length, 3);
  // 普通用户不能导出
  assert.equal((await api("GET", `/api/gnoth/v1/admin/keys/batches/${issued.json.batch.id}/export`, undefined, { cookie: playerCookie })).status, 403);

  // 查看到的明文与兑换校验用的哈希一致
  const hashRow = db.prepare("SELECT code_hash, code_enc FROM gnoth_cdkeys WHERE id=?").get(k0.id);
  assert.equal(hashRow.code_hash, sha256(one.json.code.replace(/[^A-Z0-9]/g, "")));
  assert.ok(!hashRow.code_enc.includes(one.json.code));
});
