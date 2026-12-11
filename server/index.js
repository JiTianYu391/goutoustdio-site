import express from "express";
import serveIndex from "serve-index";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { db } from "./db.js";
import * as A from "./auth.js";
import { syncAdmin, base, noteLang, geoAutoBan } from "./util.js";
import { startGeo } from "./geo.js";
import authRoutes from "./routes/auth.js";
import mfaRoutes from "./routes/mfa.js";
import accountRoutes from "./routes/account.js";
import commentRoutes from "./routes/comments.js";
import ticketRoutes from "./routes/tickets.js";
import appealRoutes from "./routes/appeal.js";
import adminRoutes from "./routes/admin.js";
import examRoutes from "./routes/exam.js";
import gameRoutes from "./routes/game.js";
import oauthRoutes, { oauthCleanup, SCOPES } from "./oauth.js";
import paymentRoutes, { deliverDueEvents, paymentsCleanup } from "./payments.js";
import gnothRoutes, { gnothDiscoveryHandler, attachGnothPresence, ensureOfficialGnothClient } from "./gnoth/index.js";
import { attachGameServer } from "./game/index.js";
import { readFile } from "node:fs/promises";
import { POLICIES } from "./policies.js";

const app = express();
const PORT = Number(process.env.PORT) || 8080;
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const webauthnBundle = path.join(pub, "..", "node_modules", "@simplewebauthn", "browser", "dist", "bundle", "index.umd.min.js");
const repoDir = process.env.SPK_REPO_DIR || "/data/spaceos/repo";

app.set("trust proxy", 1); // FadeHost 反代
app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      // Cloudflare 会自动注入 Web Analytics 脚本（含一段内联初始化），这里放行它和截图所在的 raw.githubusercontent.com
      "script-src": ["'self'", "https://static.cloudflareinsights.com", "'sha256-f3hdOU1QscqxHyyMkQCCyaLeNK4GEvqsgMC25eSfQ+k='"],
      "connect-src": ["'self'", "https://cloudflareinsights.com", "ws:", "wss:"],
      "img-src": ["'self'", "data:", "blob:", "https://raw.githubusercontent.com"],
      "upgrade-insecure-requests": null,
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use("/api", (_req, res, next) => { res.set("Cache-Control", "no-store"); res.set("Vary", "Cookie"); next(); });
app.use(cookieParser());
app.use((req, _res, next) => {
  req.user = A.sessionUser(req.cookies[A.COOKIE]);
  if (req.user) {
    noteLang(req, req.user);
    // 已登录用户从中国大陆访问：自动封禁（管理员除外），本次请求按未登录处理，重新登录时会看到封禁页和申诉入口
    if (geoAutoBan(req, req.user).banned) req.user = null;
  }
  next();
});
const jsonSmall = express.json({ limit: "64kb" });
const jsonMedium = express.json({ limit: "512kb" });
const jsonUpload = express.json({ limit: "35mb" });
app.use("/api", (req, res, next) => {
  if (req.path === "/gnoth/v1/webhooks/spacepay") return next();
  if (req.path.startsWith("/gnoth/v1/") && req.is("application/octet-stream")) return next();
  if (req.path.startsWith("/gnoth/v1/")) {
    if (["POST", "PUT"].includes(req.method) && (
      /^\/gnoth\/v1\/dev\/apps\/[^/]+\/(?:media|builds\/upload)$/.test(req.path)
      || /^\/gnoth\/v1\/apps\/[^/]+\/cloud\//.test(req.path)
    )) {
      return jsonUpload(req, res, next);
    }
    if (["POST", "PATCH", "PUT"].includes(req.method)) {
      return jsonMedium(req, res, next);
    }
    return jsonSmall(req, res, next);
  }
  const examUser = req.cookies?.[A.EXAM_COOKIE]
    ? A.sessionUser(req.cookies[A.EXAM_COOKIE])
    : (req.cookies?.[A.EXAM_DETACHED_COOKIE] === "1" ? null : req.user);
  if (examUser?.role === "admin") {
    if (["/exam/admin/papers", "/exam/admin/parse-doc", "/exam/admin/parse-photos", "/exam/admin/smart-scan-grade", "/exam/admin/ai-grade"].includes(req.path) && req.method === "POST") {
      return jsonUpload(req, res, next);
    }
    if (/^\/exam\/admin\//.test(req.path) && ["POST", "PATCH", "PUT"].includes(req.method)) {
      return jsonMedium(req, res, next);
    }
  }
  return jsonSmall(req, res, next);
});

// CSRF：SameSite=Lax + 写请求校验 Origin 与 Host 一致。
// 原生客户端 Bearer Token、游戏服务端 App Key、SpacePay 签名 Webhook 与邮件退订不依赖浏览器 Cookie，予以放行
app.use("/api", (req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method) || req.path === "/unsubscribe") return next();
  if (req.path.startsWith("/gnoth/")) {
    if (req.path === "/gnoth/v1/webhooks/spacepay") return next();
    if (/^Bearer\s+\S+/i.test(req.get("authorization") || "")) return next();
    if (req.get("x-gnoth-app-key") || (req.path === "/gnoth/v1/tickets/verify" && req.method === "POST")) return next();
  }
  const o = req.get("origin");
  try { if (o && new URL(o).host === req.get("host")) return next(); } catch { /* 非法 Origin */ }
  res.status(403).json({ error: "forbidden origin" });
});

db.prepare("SELECT id FROM users").all().forEach((r) => syncAdmin(r.id)); // 启动时按 ADMIN_EMAIL 全量同步
ensureOfficialGnothClient();

app.use("/api", authRoutes, mfaRoutes, accountRoutes, commentRoutes, ticketRoutes, appealRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/exam", examRoutes);
app.use("/api/game", gameRoutes);
app.use("/api/gnoth", gnothRoutes);
app.use("/api", (_req, res) => res.status(404).json({ error: "not found" }));

// ---------- 开放平台：OAuth 2.0 与 Gnoth 平台发现端点 ----------
app.use("/oauth", (_req, res, next) => { res.set("Cache-Control", "no-store"); res.set("X-Frame-Options", "DENY"); next(); });
app.use("/oauth", oauthRoutes, paymentRoutes);
app.get("/.well-known/oauth-authorization-server", (req, res) => {
  const origin = base(req);
  res.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    device_authorization_endpoint: `${origin}/oauth/device_authorization`,
    token_endpoint: `${origin}/oauth/token`,
    userinfo_endpoint: `${origin}/oauth/userinfo`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    introspection_endpoint: `${origin}/oauth/introspect`,
    scopes_supported: Object.keys(SCOPES),
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    revocation_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    introspection_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    prompt_values_supported: ["none", "consent", "login"],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${origin}/docs/oauth`,
  });
});
app.get("/.well-known/gnoth-configuration", gnothDiscoveryHandler);

// 浏览器端 WebAuthn 库直接取自 node_modules，版本与服务端一致
app.get("/vendor/webauthn.js", (_req, res) =>
  res.type("js").sendFile(webauthnBundle));

// 开放平台文档 /docs（无构建步骤，页面在 public/docs/）
const DOC_PAGES = new Set(["index", "oauth", "tokens", "recharge", "webhooks", "errors", "example", "gnoth"]);
app.get("/docs", (_req, res) => res.sendFile(path.join(pub, "docs", "index.html")));
app.get("/docs/:page", (req, res, next) => {
  const page = req.params.page.replace(/\.html$/, "");
  if (!DOC_PAGES.has(page)) return next();
  res.sendFile(path.join(pub, "docs", `${page}.html`));
});

const page = (file) => (_req, res) => res.sendFile(path.join(pub, file));
for (const p of ["login", "register", "account", "verify", "forgot", "reset"]) app.get(`/${p}`, page(`${p}.html`));
// 管理后台页面本身也只给管理员：未登录去登录页，普通用户回首页（API 另有 needAdmin）
app.get(["/admin", "/admin.html"], (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!req.user) return res.redirect(302, "/login?next=%2Fadmin");
  if (req.user.role !== "admin") return res.redirect(302, "/");
  res.sendFile(path.join(pub, "admin.html"));
});
app.get("/gnoth/download", page("gnoth-download.html"));
app.get(["/game", "/game/"], page("game/index.html"));
// Gnoth 网页版已下线：玩家一律用桌面客户端。/gnoth 只留给管理员管理游戏（发布台、审核、对接信息），
// 其他人跳到客户端下载页；旧的兑换链接 /gnoth/redeem?code=… 会把激活码带过去，下载页提示用客户端打开。
const GNOTH_ADMIN_TABS = new Set(["dev", "admin", "connect"]);
app.get(["/gnoth", "/gnoth.html", "/gnoth/:tab"], (req, res, next) => {
  const tab = req.params.tab;
  if (tab && !/^[a-z]+$/.test(tab)) return next();
  res.set("Cache-Control", "no-store");
  if (req.user?.role === "admin") return res.sendFile(path.join(pub, "gnoth.html"));
  if (!req.user && GNOTH_ADMIN_TABS.has(tab)) return res.redirect(302, `/login?next=${encodeURIComponent(`/gnoth/${tab}`)}`);
  const code = typeof req.query.code === "string" ? req.query.code.trim().toUpperCase() : "";
  const keep = tab === "redeem" && /^[A-Z0-9-]{4,40}$/.test(code) ? `?code=${encodeURIComponent(code)}` : "";
  res.redirect(302, `/gnoth/download${keep}`);
});
app.get(["/exam", "/exam/:tab"], page("exam.html"));
app.get(["/support", "/support/:id"], page("support.html"));
app.get("/u/:username", page("user.html"));
// 政策：/policy 是总览，/policy/<slug> 是单份政策，都用同一个 policy.html。
// 服务端在 <html> 上标出当前是哪份（CSS 据此只显示这一份，不靠脚本），并设好中文标题
const policyPage = async (req, res, next) => {
  const slug = req.params.slug || "index";
  if (slug !== "index" && !Object.hasOwn(POLICIES, slug)) return next();
  try {
    let html = await readFile(path.join(pub, "policy.html"), "utf8");
    html = html.replace('<html lang="zh-CN">', `<html lang="zh-CN" data-policy="${slug}">`);
    if (slug !== "index") html = html.replace("<title>政策 | GoutouStdio</title>", `<title>${POLICIES[slug].zh} | GoutouStdio</title>`);
    res.type("html").send(html);
  } catch (err) { next(err); }
};
app.get(["/policy", "/policy.html", "/policy/:slug"], policyPage);
// ---------- SpaceOS 包仓库：持久盘上的静态文件 ----------
// /data 是 FadeHost 的持久盘，redeploy 不会清空；包文件不提交进 Git。
app.use("/spaceos/repo", express.static(repoDir, {
  index: false,
  dotfiles: "deny",
  redirect: false,
  etag: true,
  lastModified: true,
  setHeaders(res, filePath) {
    const name = path.basename(filePath);
    const relative = path.relative(repoDir, filePath).split(path.sep).join("/");
    // <arch>/pkg/... and <arch>/previews/... live below the repository root.
    const segments = relative.split("/");
    // Only .spk files are truly immutable: the version is part of the file
    // name and a published package is never rewritten. Everything else in the
    // repository is regenerated in place on every publish, so caching it --
    // especially as `immutable` -- leaves clients on a manifest that no longer
    // matches the index they just fetched.
    const rewritten =
      name === "index.json" ||
      name === "repo.json" ||
      name === "store.json" ||
      name === "store.in.json" ||
      name.endsWith(".sig") ||
      segments.includes("pkg") ||
      segments.includes("previews");
    if (rewritten) {
      res.set("Cache-Control", "no-cache");
    } else {
      res.set("Cache-Control", "public, max-age=31536000, immutable");
    }
  },
}));
app.use("/spaceos/repo", serveIndex(repoDir, {
  icons: false,
  view: "details",
  hidden: false,
}));
app.use("/spaceos/repo", (_req, res) => res.status(404).type("text/plain").send("not found"));

app.use(express.static(pub, { extensions: ["html"] }));
app.use((_req, res) => res.status(404).sendFile(path.join(pub, "index.html")));
app.use((err, _req, res, _next) => {
  if (err?.type === "entity.too.large" || err?.status === 413) {
    return res.status(413).json({ error: "请求内容过大" });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "JSON 格式不正确" });
  }
  console.error(err);
  res.status(500).json({ error: "服务器错误" });
});

setInterval(A.cleanupExpired, 3600 * 1000).unref();
setInterval(oauthCleanup, 3600 * 1000).unref();
setInterval(paymentsCleanup, 6 * 3600 * 1000).unref();
// SpacePay 转发 outbox：到期的事件每 20 秒投递一轮（失败按 1m/5m/30m/2h/6h 退避）
setInterval(() => { deliverDueEvents().catch((e) => console.error("[payments]", e)); }, 20 * 1000).unref();

export { app };

// 只有直接 `node server/index.js` 时才监听；测试里 import 本文件拿到 app 自己起端口
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startGeo(); // 下载 / 更新 IP 国家库（地区封禁用）
  const server = app.listen(PORT, "0.0.0.0", () => console.log(`listening on :${PORT}`));
  attachGameServer(server);
  attachGnothPresence(server);
}
