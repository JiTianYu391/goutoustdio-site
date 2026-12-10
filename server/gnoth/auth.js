// Gnoth 平台公共鉴权、App Session Ticket 签名/验签、权限中间件与数据辅助函数
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { db, GNOTH_STORAGE_DIR, siteSecret } from "../db.js";
import { verifyAccessToken, SCOPES } from "../oauth.js";
import { getUser, str } from "../util.js";
import { openSecret, sealSecret } from "./vault.js";

const ALL_SCOPES = new Set(Object.keys(SCOPES));
export const TICKET_TTL_MS = 15 * 60 * 1000;
export const MAX_MEDIA_BYTES = 6 * 1024 * 1024;
export const ALLOWED_PLATFORMS = new Set(["windows", "linux", "macos", "android", "universal"]);
export const ALLOWED_APP_TYPES = new Set(["game", "dlc", "tool"]);

export const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
export const safeJson = (text, fallback) => {
  try { return JSON.parse(text); } catch { return fallback; }
};

export function effectivePriceCents(app) {
  const price = Math.max(0, Number(app?.price_cents) || 0);
  const disc = Math.max(0, Math.min(100, Number(app?.discount_pct) || 0));
  return Math.max(0, Math.round((price * (100 - disc)) / 100));
}

export function resolveApp(idOrSlug) {
  const raw = str(String(idOrSlug ?? "")).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const byId = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(Number(raw));
    if (byId) return byId;
  }
  return db.prepare("SELECT * FROM gnoth_apps WHERE slug=?").get(raw) || null;
}

export function getActiveEntitlement(userId, appId) {
  if (!userId || !appId) return null;
  return db.prepare(
    "SELECT * FROM gnoth_entitlements WHERE user_id=? AND app_id=? AND revoked_at IS NULL",
  ).get(userId, appId) || null;
}

export function getOwnedDlcIds(userId, parentAppId) {
  if (!userId || !parentAppId) return [];
  return db.prepare(`
    SELECT a.id FROM gnoth_apps a
    JOIN gnoth_entitlements e ON e.app_id = a.id
    WHERE a.parent_app_id = ? AND e.user_id = ? AND e.revoked_at IS NULL
    ORDER BY a.id ASC
  `).all(parentAppId, userId).map((r) => r.id);
}

export function canAccessAppContent(user, app) {
  if (!user || !app) return false;
  if (user.role === "admin" || app.developer_user_id === user.id) return true;
  return Boolean(getActiveEntitlement(user.id, app.id));
}

export function grantEntitlement({ userId, appId, source = "free", orderNo = "" }) {
  const ts = Date.now();
  db.prepare(`
    INSERT INTO gnoth_entitlements (user_id, app_id, source, order_no, acquired_at, revoked_at)
    VALUES (?,?,?,?,?,NULL)
    ON CONFLICT(user_id, app_id) DO UPDATE SET
      revoked_at = NULL,
      source = CASE WHEN gnoth_entitlements.revoked_at IS NOT NULL THEN excluded.source ELSE gnoth_entitlements.source END,
      order_no = CASE WHEN excluded.order_no <> '' THEN excluded.order_no ELSE gnoth_entitlements.order_no END
  `).run(userId, appId, source, orderNo, ts);
  return getActiveEntitlement(userId, appId);
}

export function verifyAppSecret(app, rawKey) {
  const key = str(rawKey).trim();
  if (!app?.app_secret_hash || !key) return false;
  const a = Buffer.from(sha256(key));
  const b = Buffer.from(app.app_secret_hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function generateAppSecret() {
  const raw = "gnoth_sk_" + crypto.randomBytes(24).toString("base64url");
  return { raw, hash: sha256(raw), prefix: raw.slice(0, 14) + "…", sealed: sealSecret(raw, "app-secret") };
}

/** 取回应用的 App Secret 明文（旧版本创建、只存了哈希的返回 null） */
export function revealAppSecret(app) {
  return app?.app_secret_enc ? openSecret(app.app_secret_enc, "app-secret") : null;
}

export function signSessionTicket({ user, app, owns, dlcs = [] }) {
  const iat = Date.now();
  const exp = iat + TICKET_TTL_MS;
  const payload = {
    v: 1,
    sub: String(user.id),
    username: user.username,
    displayName: user.display_name || user.username,
    appId: app.id,
    slug: app.slug,
    owner: Boolean(owns),
    dlcs,
    iat,
    exp,
    jti: crypto.randomBytes(12).toString("base64url"),
  };
  const bodyB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", siteSecret()).update(`gnoth-ticket:${bodyB64}`).digest("base64url");
  return { ticket: `gs_tkt_${bodyB64}.${sig}`, payload, expiresAt: exp };
}

export function verifySessionTicket(rawTicket) {
  const t = str(rawTicket).trim();
  if (!t.startsWith("gs_tkt_")) return { valid: false, error: "invalid_format" };
  const rest = t.slice(7);
  const dot = rest.indexOf(".");
  if (dot <= 0) return { valid: false, error: "invalid_format" };
  const bodyB64 = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  const expected = crypto.createHmac("sha256", siteSecret()).update(`gnoth-ticket:${bodyB64}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, error: "bad_signature" };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(bodyB64, "base64url").toString("utf8"));
  } catch {
    return { valid: false, error: "bad_payload" };
  }
  if (!payload || typeof payload.exp !== "number" || payload.exp < Date.now()) {
    return { valid: false, error: "ticket_expired" };
  }
  const user = getUser(Number(payload.sub));
  if (!user || user.banned) return { valid: false, error: "user_unavailable" };
  return { valid: true, payload, user };
}

export function gnothCors(req, res, next) {
  const origin = req.get("origin");
  if (origin) {
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Access-Control-Allow-Credentials", "true");
    res.set("Vary", "Origin, Cookie, Authorization");
  } else {
    res.set("Access-Control-Allow-Origin", "*");
  }
  res.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Idempotency-Key, Range, X-Gnoth-App-Key, X-Gnoth-Base-Revision, X-Gnoth-Version, X-Gnoth-Platform, X-Gnoth-Filename, X-Gnoth-Channel, X-Gnoth-Launch-Exec, X-Gnoth-Launch-Args, X-Gnoth-Changelog",
  );
  res.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.set("Access-Control-Expose-Headers", "X-Gnoth-Revision, X-Gnoth-SHA256, Content-Range, Accept-Ranges, ETag");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
}

export function gnothAuthMiddleware(req, _res, next) {
  const authHeader = req.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader);
  if (m) {
    const info = verifyAccessToken(m[1]);
    if (!info) {
      req.gnothAuth = null;
      req.gnothAuthError = "invalid_token";
      return next();
    }
    req.gnothAuth = {
      user: info.user,
      scopes: new Set(info.scopes),
      clientId: info.clientId,
      via: "bearer",
    };
    req.user = info.user;
    return next();
  }
  if (req.user) {
    const full = getUser(req.user.id);
    if (full && !full.banned) {
      req.gnothAuth = {
        user: full,
        scopes: ALL_SCOPES,
        clientId: "web",
        via: "cookie",
      };
      return next();
    }
  }
  req.gnothAuth = null;
  next();
}

export function requireGnothUser(requiredScope = "") {
  return (req, res, next) => {
    if (req.gnothAuthError) {
      res.set("WWW-Authenticate", 'Bearer error="invalid_token"');
      return res.status(401).json({ error: "access_token 无效或已过期" });
    }
    if (!req.gnothAuth?.user) {
      return res.status(401).json({ error: "请先通过 GoutouStdio OAuth 或网站登录" });
    }
    if (requiredScope && req.gnothAuth.via === "bearer" && !req.gnothAuth.scopes.has(requiredScope)) {
      res.set("WWW-Authenticate", `Bearer error="insufficient_scope", scope="${requiredScope}"`);
      return res.status(403).json({ error: `令牌缺少所需权限 scope：${requiredScope}` });
    }
    next();
  };
}

export function requireGnothAdmin(req, res, next) {
  if (!req.gnothAuth?.user) return res.status(401).json({ error: "未登录" });
  if (req.gnothAuth.user.role !== "admin") return res.status(403).json({ error: "仅管理员可执行该操作" });
  next();
}

/** 开发者后台默认只给平台管理员；设 GNOTH_OPEN_DEVELOPERS=1 可重新对普通用户开放 */
export function developersOpen() {
  return process.env.GNOTH_OPEN_DEVELOPERS === "1";
}

export function canUseDevConsole(user) {
  return Boolean(user) && (user.role === "admin" || developersOpen());
}

export function requireGnothDeveloper(req, res, next) {
  if (!req.gnothAuth?.user) return res.status(401).json({ error: "未登录" });
  if (!canUseDevConsole(req.gnothAuth.user)) {
    return res.status(403).json({ error: "开发者后台仅限平台管理员使用" });
  }
  next();
}

export function requireAppManager(req, res, next) {
  if (!req.gnothAuth?.user) return res.status(401).json({ error: "未登录" });
  if (!canUseDevConsole(req.gnothAuth.user)) {
    return res.status(403).json({ error: "开发者后台仅限平台管理员使用" });
  }
  const app = resolveApp(req.params.appId);
  if (!app) return res.status(404).json({ error: "应用不存在" });
  if (app.developer_user_id !== req.gnothAuth.user.id && req.gnothAuth.user.role !== "admin") {
    return res.status(403).json({ error: "无权管理他人应用" });
  }
  req.gnothApp = app;
  next();
}

export function decodeImageDataUrl(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(str(dataUrl));
  if (!m) return null;
  const mime = m[1].toLowerCase();
  const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
  if (buf.length < 16 || buf.length > MAX_MEDIA_BYTES) return null;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isWebp = buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
  if ((mime === "image/jpeg" && !isJpeg) || (mime === "image/png" && !isPng) || (mime === "image/webp" && !isWebp)) {
    return null;
  }
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  return { mime, ext, buf };
}

export function saveMediaFile(appId, decoded) {
  const dir = path.join(GNOTH_STORAGE_DIR, "media", `app_${appId}`);
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${crypto.randomUUID()}.${decoded.ext}`;
  fs.writeFileSync(path.join(dir, fileName), decoded.buf);
  return { fileName, url: `/api/gnoth/v1/media/${appId}/${fileName}` };
}

export function appSummaryDto(app, { viewerId = 0, includeSecretMeta = false } = {}) {
  const dev = getUser(app.developer_user_id);
  const revRow = db.prepare(`
    SELECT COUNT(*) total, COALESCE(SUM(CASE WHEN recommended=1 THEN 1 ELSE 0 END), 0) positive
    FROM gnoth_reviews WHERE app_id=?
  `).get(app.id);
  const totalReviews = revRow?.total || 0;
  const positiveReviews = revRow?.positive || 0;
  const positivePct = totalReviews > 0 ? Math.round((positiveReviews / totalReviews) * 100) : null;
  const owners = db.prepare("SELECT COUNT(*) c FROM gnoth_entitlements WHERE app_id=? AND revoked_at IS NULL").get(app.id).c;
  const channels = db.prepare(`
    SELECT c.platform, c.name, c.build_id, (c.branch_password_hash IS NOT NULL) AS locked,
           b.version, b.total_size, b.delivery_mode, b.launch_exec, b.created_at
    FROM gnoth_channels c JOIN gnoth_builds b ON b.id = c.build_id
    WHERE c.app_id=? ORDER BY c.platform ASC, c.name ASC
  `).all(app.id).map((ch) => ({
    platform: ch.platform,
    name: ch.name,
    buildId: ch.build_id,
    version: ch.version,
    totalSize: ch.total_size,
    deliveryMode: ch.delivery_mode,
    launchExec: ch.launch_exec,
    locked: !!ch.locked,
    updatedAt: ch.created_at,
  }));

  const ent = viewerId ? getActiveEntitlement(viewerId, app.id) : null;
  const wishlisted = viewerId
    ? !!db.prepare("SELECT 1 FROM gnoth_wishlists WHERE user_id=? AND app_id=?").get(viewerId, app.id)
    : false;

  const dto = {
    id: app.id,
    slug: app.slug,
    title: app.title,
    tagline: app.tagline,
    description: app.description,
    appType: app.app_type,
    parentAppId: app.parent_app_id || null,
    developer: dev ? { id: dev.id, username: dev.username, displayName: dev.display_name || dev.username } : null,
    publisher: app.publisher || (dev ? (dev.display_name || dev.username) : ""),
    priceCents: app.price_cents,
    effectivePriceCents: effectivePriceCents(app),
    currency: app.currency,
    discountPct: app.discount_pct,
    isFree: effectivePriceCents(app) === 0,
    genres: safeJson(app.genres_json, []),
    platforms: safeJson(app.platforms_json, ["windows", "linux"]),
    iconUrl: app.icon_url,
    coverUrl: app.cover_url,
    screenshots: safeJson(app.screenshots_json, []),
    status: app.status,
    reviewNote: app.review_note || "",
    stats: { owners, totalReviews, positiveReviews, positivePct },
    channels,
    owned: !!ent,
    wishlisted,
    playtimeSeconds: ent ? ent.playtime_seconds : 0,
    deepLinks: {
      view: `gnoth://store/${app.id}`,
      install: `gnoth://install/${app.id}`,
      run: `gnoth://run/${app.id}`,
    },
    createdAt: app.created_at,
    updatedAt: app.updated_at,
  };
  if (includeSecretMeta) {
    dto.hasAppSecret = Boolean(app.app_secret_hash);
    dto.appSecretPrefix = app.app_secret_prefix || "";
    dto.appSecretRevealable = Boolean(app.app_secret_enc);
  }
  return dto;
}
