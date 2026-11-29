// 开放平台：OAuth 2.0 授权码 + PKCE（RFC 6749 / 7636 / 8414），给第三方游戏接入 GoutouStdio 账号用。
// 设计参照 GitHub OAuth Apps、OAuth 2.1 草案与 OAuth 2.0 Security BCP（RFC 9700）：
// - 公共客户端必须 PKCE(S256)；授权码一次性、10 分钟过期；授权码被重放时撤销它签发过的全部令牌
// - access token 2 小时；refresh token 30 天、每次刷新轮换；旧 refresh token 被再次使用 = 泄露，整条令牌家族作废
// - refresh token 绑定签发它的应用，换别的 client_id 来刷新一律拒绝
// - 同意页带 CSRF 令牌（绑定当前会话与应用），不依赖 SameSite 的浏览器差异
// - 授权响应带 iss（RFC 9207），支持 prompt=none / consent，提供令牌自省（RFC 7662）
import crypto from "node:crypto";
import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { db, siteSecret } from "./db.js";
import * as A from "./auth.js";
import { getUser, publicUser, str, base } from "./util.js";

const sha = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
const rid = (n) => crypto.randomBytes(n).toString("base64url");
const now = () => Date.now();

export const ACCESS_TTL = 2 * 3600 * 1000;
export const REFRESH_TTL = 30 * 24 * 3600 * 1000;
const CODE_TTL = 10 * 60 * 1000;
const MAX_STATE = 1024;
export const SCOPES = {
  profile: "读取你的公开资料（用户名、昵称、简介、注册时间）",
  email: "读取你的邮箱与验证状态",
};

const tokenLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false,
  message: { error: "slow_down", error_description: "请求过于频繁，请稍后再试" } });
const authorizeLimit = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false,
  message: "请求过于频繁，请稍后再试" });

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ---------- 客户端 ----------
export function getClient(id) {
  const c = db.prepare("SELECT * FROM oauth_clients WHERE id=?").get(String(id || ""));
  if (!c) return null;
  let redirectUris = [];
  try { redirectUris = JSON.parse(c.redirect_uris); } catch { /* 坏数据按无回调处理 */ }
  return { ...c, redirectUris: Array.isArray(redirectUris) ? redirectUris : [] };
}

/** 回调地址：必须 https；本机联调允许 http://localhost / 127.0.0.1；不能带 fragment */
export function validRedirectUri(u) {
  try {
    const url = new URL(u);
    return !url.hash && (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  } catch { return false; }
}

/** 应用接收平台事件的地址：生产环境必须 https；开发/测试允许本机 http */
export function validWebhookUrl(u) {
  if (!u) return true;
  try {
    const url = new URL(u);
    if (url.hash || url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    return process.env.NODE_ENV !== "production" && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  } catch { return false; }
}

export function createClient({ name, redirectUris, scopes, homepage, confidential = false, ownerUserId = null, webhookUrl = "", spacepaySecret = "" }) {
  if (!Array.isArray(redirectUris) || !redirectUris.length || !redirectUris.every(validRedirectUri)) {
    throw new Error("redirect_uris 不合法：必须是 https，或本机 http://localhost");
  }
  if (!validWebhookUrl(webhookUrl)) throw new Error("webhook_url 不合法：必须是 https 地址");
  const id = "gs_app_" + crypto.randomBytes(8).toString("hex");
  const secret = confidential ? "gs_sk_" + rid(32) : null;
  const webhookSecret = webhookUrl ? "gs_whsec_" + rid(24) : null;
  db.prepare(`INSERT INTO oauth_clients (id, secret_hash, name, homepage, redirect_uris, scopes, created_at, owner_user_id, webhook_url, webhook_secret, spacepay_secret)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, secret ? sha(secret) : null, name, homepage || "", JSON.stringify(redirectUris),
      normalizeScope((scopes || []).join(" ")), now(), ownerUserId, webhookUrl || "", webhookSecret, spacepaySecret || null);
  return { id, secret, name, redirectUris, webhookSecret };
}

/** 改应用的回调转发设置；webhookUrl 首次设置时生成签名密钥，rotate=true 时重置 */
export function updateClientWebhook(id, { webhookUrl, spacepaySecret, rotate = false }) {
  const c = getClient(id);
  if (!c) throw new Error("应用不存在");
  if (webhookUrl !== undefined && !validWebhookUrl(webhookUrl)) throw new Error("webhook_url 不合法：必须是 https 地址");
  const url = webhookUrl !== undefined ? webhookUrl : c.webhook_url;
  let secret = c.webhook_secret;
  if (url && (!secret || rotate)) secret = "gs_whsec_" + rid(24);
  const sp = spacepaySecret !== undefined ? (spacepaySecret || null) : c.spacepay_secret;
  db.prepare("UPDATE oauth_clients SET webhook_url=?, webhook_secret=?, spacepay_secret=? WHERE id=?").run(url || "", secret, sp, id);
  return { webhookUrl: url, webhookSecret: secret, hasSpacepaySecret: !!sp };
}

export function normalizeScope(input) {
  const asked = String(input || "").split(/\s+/).filter(Boolean);
  const out = [...new Set(asked.filter((s) => Object.hasOwn(SCOPES, s)))];
  return (out.length ? out : ["profile"]).join(" ");
}
const unknownScopes = (input) => String(input || "").split(/\s+/).filter((s) => s && !Object.hasOwn(SCOPES, s));
const scopeCovers = (granted, wanted) => {
  const g = new Set(String(granted).split(/\s+/).filter(Boolean));
  return String(wanted).split(/\s+/).filter(Boolean).every((s) => g.has(s));
};

function verifySecret(client, secret) {
  if (!client.secret_hash || !secret) return false;
  return safeEqual(sha(secret), client.secret_hash);
}

/**
 * 客户端认证（RFC 6749 §2.3）：client_secret_basic / client_secret_post / none(公共客户端)。
 * Basic 里的 id 和 secret 先做过 application/x-www-form-urlencoded 编码，要解码；密码里可能有冒号，只按第一个切。
 */
export function authenticateClient(req) {
  const body = req.body || {};
  let clientId = str(body.client_id), secret = str(body.client_secret);
  const basic = /^Basic\s+(\S+)$/i.exec(req.get("authorization") || "");
  if (basic) {
    const raw = Buffer.from(basic[1], "base64").toString("utf8");
    const i = raw.indexOf(":");
    if (i < 0) return { error: "invalid_client" };
    const dec = (s) => { try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return s; } };
    const bid = dec(raw.slice(0, i)), bsecret = dec(raw.slice(i + 1));
    if (clientId && clientId !== bid) return { error: "invalid_request" };
    clientId = bid; secret = bsecret;
  }
  const client = getClient(clientId);
  if (!client || client.disabled) return { error: "invalid_client" };
  if (client.secret_hash && !verifySecret(client, secret)) return { error: "invalid_client" };
  return { client, confidential: !!client.secret_hash };
}

// ---------- 令牌 ----------
function issueTokens(client, userId, scope, { familyId, codeId } = {}) {
  const access = "gs_at_" + rid(32);
  const refresh = "gs_rt_" + rid(32);
  const fam = familyId || "fam_" + rid(12);
  db.prepare(`INSERT INTO oauth_tokens (id, client_id, user_id, scope, refresh_hash, expires_at, refresh_expires_at, created_at, family_id, code_id)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(sha(access), client.id, userId, scope, sha(refresh), now() + ACCESS_TTL, now() + REFRESH_TTL, now(), fam, codeId || null);
  return {
    access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000,
    refresh_token: refresh, scope,
  };
}
const tokenRow = (token) => db.prepare("SELECT * FROM oauth_tokens WHERE id=?").get(sha(token));
const revokeFamily = (familyId) => familyId && db.prepare("DELETE FROM oauth_tokens WHERE family_id=?").run(familyId);

/** 有效的 access token：未过期、所属应用未停用、用户未封禁 */
export function resolveAccessToken(token) {
  if (!token) return null;
  const row = tokenRow(token);
  if (!row || row.expires_at < now()) return null;
  const client = getClient(row.client_id);
  if (!client || client.disabled) return null;
  const u = getUser(row.user_id);
  if (!u || u.banned) return null;
  return { row, client, user: u };
}

function bearer(req) {
  const h = req.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : "";
}

function issueCode(a, client, userId, scope) {
  const code = rid(32);
  db.prepare("INSERT INTO oauth_codes (id, client_id, user_id, redirect_uri, scope, code_challenge, expires_at) VALUES (?,?,?,?,?,?,?)")
    .run(sha(code), client.id, userId, a.redirectUri, scope, a.challenge, now() + CODE_TTL);
  return code;
}

function redirectWith(req, res, uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries({ ...params, iss: base(req) })) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, v);
  res.redirect(302, u.toString());
}

/** 同意页 CSRF：HMAC(站点密钥, 会话令牌 + 应用)，换会话或换应用都失效 */
function consentToken(req, clientId) {
  const sess = req.cookies?.[A.COOKIE] || "";
  return crypto.createHmac("sha256", siteSecret()).update(`oauth-consent|${sha(sess)}|${clientId}`).digest("base64url");
}

// ---------- 授权页 ----------
function pageShell(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;
  font:15px/1.7 Inter,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  background:radial-gradient(900px 500px at 15% 0%,#1d1a45 0%,#0a0c13 55%,#05060a 100%);color:#e8eaf2}
.card{width:100%;max-width:420px;background:rgba(16,18,28,.86);border:1px solid rgba(255,255,255,.09);
  border-radius:18px;padding:28px 24px;box-shadow:0 24px 60px rgba(0,0,0,.45)}
h1{margin:0 0 6px;font-size:19px;letter-spacing:-.01em}
p{margin:10px 0;color:#a9b0c3}
b{color:#e8eaf2}
.scopes{margin:16px 0 4px;padding:0;list-style:none}
.scopes li{display:flex;gap:10px;padding:9px 0;border-top:1px solid rgba(255,255,255,.07);font-size:14px;color:#c9cede}
.scopes li:first-child{border-top:0}
.check{color:#34d399;flex:none}
.who{display:flex;align-items:center;gap:10px;margin:16px 0;padding:10px 12px;border-radius:12px;background:rgba(124,108,255,.1);
  border:1px solid rgba(124,108,255,.25);font-size:14px}
.avatar{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-size:12px;font-weight:600;
  background:linear-gradient(135deg,#7c6cff,#22d3ee);color:#05060a;flex:none}
.actions{display:flex;gap:10px;margin-top:20px}
button,.btn{flex:1;padding:11px 14px;border-radius:11px;border:1px solid transparent;font:inherit;font-weight:600;cursor:pointer;text-align:center;text-decoration:none}
.ok{background:linear-gradient(135deg,#7c6cff,#5b7bff);color:#fff}
.no{background:transparent;border-color:rgba(255,255,255,.16);color:#c9cede}
.foot{margin-top:16px;font-size:12px;color:#7f879b;text-align:center}
a{color:#8f83ff}
.err{color:#ffb4b4}
.host{font-size:12px;color:#7f879b;word-break:break-all}
.amount{font-size:34px;font-weight:700;letter-spacing:-.02em;color:#fff;margin:6px 0}
.state{display:inline-block;padding:2px 10px;border-radius:999px;font-size:13px;font-weight:600}
.state.ok2{background:rgba(52,211,153,.14);color:#6ee7b7}.state.wait{background:rgba(250,204,21,.12);color:#fde68a}.state.bad{background:rgba(248,113,113,.14);color:#fca5a5}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:14px 0;font-size:14px}dt{color:#7f879b}dd{margin:0;color:#c9cede;word-break:break-all}
</style></head><body><div class="card">${body}</div></body></html>`;
}

function errorPage(res, status, title, detail) {
  res.status(status).type("html").send(pageShell(title, `<h1>${esc(title)}</h1><p class="err">${esc(detail)}</p>`));
}

// 组装本次授权请求
function readAuthorize(req) {
  const src = (req.method === "POST" ? req.body : req.query) || {};
  return {
    clientId: str(src.client_id),
    redirectUri: str(src.redirect_uri),
    responseType: str(src.response_type) || (req.method === "POST" ? "code" : ""),
    rawScope: str(src.scope) || "profile",
    scope: normalizeScope(str(src.scope) || "profile"),
    state: str(src.state),
    challenge: str(src.code_challenge),
    method: str(src.code_challenge_method) || "S256",
    prompt: str(src.prompt),
  };
}

const validChallenge = (c) => /^[A-Za-z0-9_-]{43,128}$/.test(c);

/** 校验到“可以安全重定向回应用”为止；返回 null 表示已经输出了错误页 */
function checkAuthorize(req, res, a) {
  const client = getClient(a.clientId);
  if (!client || client.disabled) { errorPage(res, 400, "无效的应用", "client_id 不存在或应用已被停用。"); return null; }
  // redirect_uri 不匹配时绝不能重定向（否则就是开放重定向），只能显示错误页
  if (!a.redirectUri || !client.redirectUris.includes(a.redirectUri)) {
    errorPage(res, 400, "回调地址不匹配", "redirect_uri 必须与应用登记的回调地址完全一致。");
    return null;
  }
  const back = (error, desc) => { redirectWith(req, res, a.redirectUri, { error, error_description: desc, state: a.state.slice(0, MAX_STATE) }); return null; };
  if (a.state.length > MAX_STATE) return back("invalid_request", "state 过长");
  if (a.responseType !== "code") return back("unsupported_response_type", "仅支持 response_type=code");
  if (unknownScopes(a.rawScope).length) return back("invalid_scope", `不支持的 scope：${unknownScopes(a.rawScope).join(" ")}`);
  if (!scopeCovers(client.scopes, a.scope)) return back("invalid_scope", "请求的 scope 超出了应用登记的范围");
  if (!a.challenge || !validChallenge(a.challenge) || a.method !== "S256") return back("invalid_request", "必须使用 PKCE（code_challenge_method=S256）");
  return client;
}

const authorizeUrl = (a) => "/oauth/authorize?" + new URLSearchParams({
  response_type: "code", client_id: a.clientId, redirect_uri: a.redirectUri, scope: a.scope,
  ...(a.state ? { state: a.state } : {}), code_challenge: a.challenge, code_challenge_method: a.method,
}).toString();

const r = Router();

r.get("/authorize", authorizeLimit, (req, res) => {
  const a = readAuthorize(req);
  const client = checkAuthorize(req, res, a);
  if (!client) return;

  if (!req.user) {
    if (a.prompt === "none") return redirectWith(req, res, a.redirectUri, { error: "login_required", state: a.state });
    // 登录后回到这里继续授权；比在授权页里塞登录表单更安全，也不用把密码交给第三方页面
    return res.redirect(302, "/login?next=" + encodeURIComponent(req.originalUrl));
  }
  if (req.user.banned) return errorPage(res, 403, "账号不可用", "该账号已被封禁，无法授权第三方应用。");

  const consent = db.prepare("SELECT * FROM oauth_consents WHERE user_id=? AND client_id=?").get(req.user.id, client.id);
  const force = a.prompt === "consent" || a.prompt === "login";
  if (consent && scopeCovers(consent.scope, a.scope) && !force) {
    const code = issueCode(a, client, req.user.id, a.scope);
    return redirectWith(req, res, a.redirectUri, { code, state: a.state });
  }
  if (a.prompt === "none") return redirectWith(req, res, a.redirectUri, { error: "consent_required", state: a.state });

  const u = getUser(req.user.id);
  const scopeItems = a.scope.split(" ").map((s) => `<li><span class="check">✓</span><span>${esc(SCOPES[s])}</span></li>`).join("");
  const fields = { client_id: a.clientId, redirect_uri: a.redirectUri, scope: a.scope, state: a.state,
    code_challenge: a.challenge, code_challenge_method: a.method, csrf: consentToken(req, client.id) };
  const hidden = Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("");
  let host = "";
  try { host = new URL(a.redirectUri).host; } catch { /* 已校验过 */ }
  const body = `
    <h1>使用 GoutouStdio 账号继续</h1>
    <p><b>${esc(client.name)}</b> 请求访问你的账号。</p>
    <div class="who"><span class="avatar">${esc((u.username || "?")[0].toUpperCase())}</span><span>当前登录：<b>@${esc(u.username)}</b></span></div>
    <p style="margin-bottom:4px">它将获得：</p>
    <ul class="scopes">${scopeItems}</ul>
    <p class="host">授权后将跳转到 ${esc(host)}</p>
    <form method="post" action="/oauth/authorize">${hidden}
      <div class="actions">
        <button class="no" name="decision" value="deny" formnovalidate>取消</button>
        <button class="ok" name="decision" value="allow">允许</button>
      </div>
    </form>
    <p class="foot">不是你认识的应用？<a href="/account#apps">管理已授权应用</a></p>`;
  res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.status(200).type("html").send(pageShell("授权 " + client.name, body));
});

r.post("/authorize", authorizeLimit, express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
  const a = readAuthorize(req);
  const client = checkAuthorize(req, res, a);
  if (!client) return;
  // 未登录时带着完整参数回到 GET 授权页（旧版这里丢了参数，登录后只剩一个空的 /oauth/authorize）
  if (!req.user) return res.redirect(302, "/login?next=" + encodeURIComponent(authorizeUrl(a)));

  // CSRF：表单必须来自本站刚渲染的同意页
  const origin = req.get("origin");
  if (origin && origin !== "null") {
    let sameHost = false;
    try { sameHost = new URL(origin).host === req.get("host"); } catch { /* 非法 Origin */ }
    if (!sameHost) return errorPage(res, 403, "请求来源不合法", "请回到应用重新发起授权。");
  }
  if (!safeEqual(str(req.body.csrf), consentToken(req, client.id))) {
    return errorPage(res, 403, "授权页已过期", "请回到应用重新发起授权。");
  }

  if (str(req.body.decision) !== "allow") return redirectWith(req, res, a.redirectUri, { error: "access_denied", state: a.state });

  db.prepare(`INSERT INTO oauth_consents (user_id, client_id, scope, updated_at) VALUES (?,?,?,?)
    ON CONFLICT(user_id, client_id) DO UPDATE SET scope=excluded.scope, updated_at=excluded.updated_at`)
    .run(req.user.id, client.id, a.scope, now());
  const code = issueCode(a, client, req.user.id, a.scope);
  redirectWith(req, res, a.redirectUri, { code, state: a.state });
});

// ---------- 令牌端点 ----------
const sha256b64url = (s) => crypto.createHash("sha256").update(s).digest("base64url");
function oauthFail(res, status, error, desc) {
  if (status === 401) res.set("WWW-Authenticate", 'Basic realm="oauth"');
  res.status(status).json({ error, error_description: desc });
}

r.post("/token", tokenLimit, express.urlencoded({ extended: false, limit: "16kb" }), express.json({ limit: "16kb" }), (req, res) => {
  res.set("Pragma", "no-cache");
  const body = req.body || {};
  const auth = authenticateClient(req);
  if (auth.error === "invalid_request") return oauthFail(res, 400, "invalid_request", "client_id 与 Basic 认证不一致");
  if (auth.error) return oauthFail(res, 401, "invalid_client", "应用不存在、已停用或 client_secret 不正确");
  const { client } = auth;

  const grant = str(body.grant_type);
  if (grant === "authorization_code") {
    const code = str(body.code);
    const codeId = sha(code);
    const row = db.prepare("SELECT * FROM oauth_codes WHERE id=?").get(codeId);
    if (!row || row.expires_at < now()) return oauthFail(res, 400, "invalid_grant", "授权码无效或已过期");
    if (row.client_id !== client.id) return oauthFail(res, 400, "invalid_grant", "授权码不属于该应用");
    if (row.used) {
      // RFC 6749 §4.1.2：授权码被重复使用，说明可能泄露，撤销用它签发过的全部令牌
      const fams = db.prepare("SELECT DISTINCT family_id FROM oauth_tokens WHERE code_id=?").all(codeId);
      for (const f of fams) revokeFamily(f.family_id);
      return oauthFail(res, 400, "invalid_grant", "授权码已被使用，相关令牌已全部撤销");
    }
    if (str(body.redirect_uri) !== row.redirect_uri) return oauthFail(res, 400, "invalid_grant", "redirect_uri 与授权时不一致");
    const verifier = str(body.code_verifier);
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(sha256b64url(verifier), row.code_challenge))
      return oauthFail(res, 400, "invalid_grant", "code_verifier 校验失败");
    const used = db.prepare("UPDATE oauth_codes SET used=1 WHERE id=? AND used=0").run(codeId);
    if (!used.changes) return oauthFail(res, 400, "invalid_grant", "授权码已被使用");
    const u = getUser(row.user_id);
    if (!u || u.banned) return oauthFail(res, 400, "invalid_grant", "账号不可用");
    return res.json(issueTokens(client, row.user_id, row.scope, { codeId }));
  }
  if (grant === "refresh_token") {
    const token = str(body.refresh_token);
    const row = token && db.prepare("SELECT * FROM oauth_tokens WHERE refresh_hash=?").get(sha(token));
    if (!row || row.refresh_expires_at < now()) return oauthFail(res, 400, "invalid_grant", "refresh_token 无效或已过期");
    // 令牌绑定应用：拿别家的 refresh token 来换，按无效处理（不透露它属于谁）
    if (row.client_id !== client.id) return oauthFail(res, 400, "invalid_grant", "refresh_token 无效或已过期");
    // 轮换：原子地把旧的一对标记为已用；标记失败（并发或重放）= 泄露，整条家族作废
    const mark = db.prepare("UPDATE oauth_tokens SET refresh_used=1, expires_at=0 WHERE id=? AND refresh_used=0").run(row.id);
    if (!mark.changes) {
      revokeFamily(row.family_id || "");
      if (!row.family_id) db.prepare("DELETE FROM oauth_tokens WHERE id=?").run(row.id);
      return oauthFail(res, 400, "invalid_grant", "refresh_token 已被使用，出于安全考虑已撤销该授权的全部令牌，请重新登录");
    }
    const u = getUser(row.user_id);
    if (!u || u.banned) return oauthFail(res, 400, "invalid_grant", "账号不可用");
    // 缩小 scope 可以，扩大不行
    let scope = row.scope;
    if (str(body.scope)) {
      if (!scopeCovers(row.scope, normalizeScope(body.scope))) return oauthFail(res, 400, "invalid_scope", "刷新时不能扩大 scope");
      scope = normalizeScope(body.scope);
    }
    return res.json(issueTokens(client, row.user_id, scope, { familyId: row.family_id || undefined }));
  }
  return oauthFail(res, 400, "unsupported_grant_type", "仅支持 authorization_code 与 refresh_token");
});

// ---------- 用户信息 / 自省 / 撤销 ----------
function cors(res) {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Max-Age", "600");
}
r.options(["/token", "/userinfo", "/revoke", "/introspect"], (_req, res) => { cors(res); res.status(204).end(); });

r.get("/userinfo", (req, res) => {
  cors(res);
  res.set("Cache-Control", "no-store");
  const hit = resolveAccessToken(bearer(req));
  if (!hit) {
    res.set("WWW-Authenticate", 'Bearer error="invalid_token"');
    return res.status(401).json({ error: "invalid_token", error_description: "access_token 无效、已过期或账号不可用" });
  }
  const u = hit.user;
  const pub = publicUser(u);
  const claims = {
    sub: String(u.id), username: pub.username, display_name: pub.displayName, bio: pub.bio,
    profile_url: `/u/${encodeURIComponent(u.username)}`, admin: pub.admin, created_at: u.created_at,
  };
  if (hit.row.scope.split(" ").includes("email")) { claims.email = u.email; claims.email_verified = !!u.email_verified; }
  res.json(claims);
});

/** RFC 7662：应用服务端校验玩家带来的 access token；只能查自己应用签发的令牌 */
r.post("/introspect", tokenLimit, express.urlencoded({ extended: false, limit: "16kb" }), express.json({ limit: "16kb" }), (req, res) => {
  cors(res);
  res.set("Cache-Control", "no-store");
  const auth = authenticateClient(req);
  if (auth.error) return oauthFail(res, 401, "invalid_client", "应用认证失败");
  const t = str(req.body?.token);
  const hit = resolveAccessToken(t);
  if (!hit || hit.row.client_id !== auth.client.id) return res.json({ active: false });
  res.json({
    active: true,
    client_id: hit.row.client_id,
    scope: hit.row.scope,
    sub: String(hit.user.id),
    username: hit.user.username,
    token_type: "Bearer",
    exp: Math.floor(hit.row.expires_at / 1000),
    iat: Math.floor(hit.row.created_at / 1000),
    iss: base(req),
  });
});

r.post("/revoke", tokenLimit, express.urlencoded({ extended: false, limit: "16kb" }), express.json({ limit: "16kb" }), (req, res) => {
  cors(res);
  const auth = authenticateClient(req);
  // RFC 7009：无论令牌是否存在都返回 200，避免探测；但客户端认证失败要报 401
  if (auth.error) return oauthFail(res, 401, "invalid_client", "应用认证失败");
  const t = str(req.body?.token);
  if (t) {
    const asAccess = db.prepare("SELECT family_id FROM oauth_tokens WHERE id=? AND client_id=?").get(sha(t), auth.client.id);
    const asRefresh = db.prepare("SELECT family_id, id FROM oauth_tokens WHERE refresh_hash=? AND client_id=?").get(sha(t), auth.client.id);
    if (asRefresh) {
      // 撤销 refresh token = 整个授权会话下线
      if (asRefresh.family_id) revokeFamily(asRefresh.family_id);
      else db.prepare("DELETE FROM oauth_tokens WHERE id=?").run(asRefresh.id);
    } else if (asAccess) {
      db.prepare("UPDATE oauth_tokens SET expires_at=0 WHERE id=?").run(sha(t));
    }
  }
  res.status(200).json({ ok: true });
});

// ---------- 账号设置：已授权的应用 ----------
export function listAuthorizedApps(userId) {
  const rows = db.prepare(`
    SELECT c.client_id, c.scope, c.updated_at, a.name, a.homepage, a.disabled,
      (SELECT MAX(created_at) FROM oauth_tokens t WHERE t.client_id=c.client_id AND t.user_id=c.user_id) AS last_used
    FROM oauth_consents c JOIN oauth_clients a ON a.id = c.client_id
    WHERE c.user_id=? ORDER BY c.updated_at DESC
  `).all(userId);
  const payStmt = db.prepare(`
    SELECT payment_id, reference, description, amount_cents, currency, status, refunded_cents, paid_at, updated_at
    FROM pay_orders WHERE client_id=? AND user_id=? ORDER BY updated_at DESC LIMIT 5
  `);
  return rows.map((r) => ({
    clientId: r.client_id,
    name: r.name,
    homepage: r.homepage,
    disabled: !!r.disabled,
    scopes: r.scope.split(" ").map((s) => ({ key: s, text: SCOPES[s] || s })),
    authorizedAt: r.updated_at,
    lastUsedAt: r.last_used || null,
    payments: payStmt.all(r.client_id, userId).map((p) => ({
      id: p.payment_id, reference: p.reference, description: p.description,
      amount: (p.amount_cents / 100).toFixed(2), currency: p.currency, status: p.status,
      refunded: (p.refunded_cents / 100).toFixed(2), paidAt: p.paid_at, updatedAt: p.updated_at,
    })),
  }));
}

/** 用户撤销授权：删同意记录 + 该应用持有的全部令牌与未用授权码 */
export function revokeAuthorizedApp(userId, clientId) {
  const c = db.prepare("DELETE FROM oauth_consents WHERE user_id=? AND client_id=?").run(userId, clientId);
  const t = db.prepare("DELETE FROM oauth_tokens WHERE user_id=? AND client_id=?").run(userId, clientId);
  db.prepare("UPDATE oauth_codes SET used=1 WHERE user_id=? AND client_id=?").run(userId, clientId);
  return c.changes + t.changes > 0;
}

export function oauthCleanup() {
  db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(now() - 24 * 3600 * 1000);
  db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ? AND refresh_expires_at < ?").run(now(), now());
}

export { pageShell, esc };
export default r;
