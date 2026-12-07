// Gnoth 商店目录、库与所有权、Session Ticket、SpacePay 购游订单、CD-Key、开发者发布与管理员审核路由
import crypto from "node:crypto";
import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { db } from "../db.js";
import { GNOTH_OFFICIAL_CLIENT_ID, getClient } from "../oauth.js";
import { getUser, str } from "../util.js";
import {
  ALLOWED_APP_TYPES, ALLOWED_PLATFORMS, appSummaryDto, canAccessAppContent,
  decodeImageDataUrl, effectivePriceCents, generateAppSecret, getActiveEntitlement,
  getOwnedDlcIds, grantEntitlement, requireAppManager, requireGnothAdmin,
  requireGnothUser, resolveApp, safeJson, saveMediaFile, sha256,
  signSessionTicket, verifyAppSecret, verifySessionTicket,
} from "./auth.js";
import { getOnlineStats } from "./presence.js";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const keyRedeemLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "激活码尝试过于频繁，请稍后再试" },
});

function formatCdKey() {
  const seg = () => {
    let s = "";
    for (let i = 0; i < 4; i++) s += KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)];
    return s;
  };
  return `GNOTH-${seg()}-${seg()}-${seg()}`;
}
const normalizeCdKey = (raw) => str(raw).toUpperCase().replace(/[^A-Z0-9]/g, "");

function verifySpacePayWebhook(rawBody, header, secret, tolerance = 300) {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(String(header).split(",").map((p) => p.trim().split("=")));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > tolerance) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${parts.t}.`).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(parts.v1 || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function fulfillOrder(orderNo) {
  const order = db.prepare("SELECT * FROM gnoth_orders WHERE order_no=?").get(orderNo);
  if (!order) return null;
  if (order.status === "paid") return order;
  const now = Date.now();
  db.exec("BEGIN");
  try {
    const upd = db.prepare("UPDATE gnoth_orders SET status='paid', paid_at=? WHERE order_no=? AND status='pending'")
      .run(now, orderNo);
    if (upd.changes) {
      grantEntitlement({ userId: order.user_id, appId: order.app_id, source: "purchase", orderNo });
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return db.prepare("SELECT * FROM gnoth_orders WHERE order_no=?").get(orderNo);
}

async function createSpacePayCheckout(order, app, user, baseUrl) {
  const spKey = str(process.env.SPACEPAY_KEY).trim();
  const spBase = (str(process.env.SPACEPAY_BASE).trim() || "https://pay.goutoustdio.top").replace(/\/+$/, "");
  if (!spKey) return null;
  const r = await fetch(`${spBase}/api/v1/payments`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${spKey}`,
      "content-type": "application/json",
      "idempotency-key": order.order_no,
    },
    body: JSON.stringify({
      amount: (order.amount_cents / 100).toFixed(2),
      currency: order.currency === "CNY" ? "USD" : order.currency,
      reference: order.order_no,
      description: `Gnoth 游戏：${app.title}`,
      success_url: `${baseUrl}/gnoth#library`,
      metadata: { gs_user_id: String(user.id), gs_username: user.username, gnoth_app_id: String(app.id) },
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.ok || !data.payment) {
    throw new Error(data.error || `SpacePay 下单失败（HTTP ${r.status}）`);
  }
  const p = data.payment;
  return {
    providerPaymentId: String(p.id || ""),
    checkoutUrl: String(p.checkout_url || ""),
    qrUrl: p.qr?.svg_url ? `${spBase}${p.qr.svg_url}?size=256` : "",
    expiresAt: p.expires_at || (Date.now() + 30 * 60 * 1000),
  };
}

async function reconcileOrder(order) {
  if (!order || order.status !== "pending" || order.payment_provider !== "spacepay" || !order.provider_payment_id) {
    return order;
  }
  const spKey = str(process.env.SPACEPAY_KEY).trim();
  const spBase = (str(process.env.SPACEPAY_BASE).trim() || "https://pay.goutoustdio.top").replace(/\/+$/, "");
  if (!spKey) return order;
  try {
    const r = await fetch(`${spBase}/api/v1/payments/${encodeURIComponent(order.provider_payment_id)}`, {
      headers: { authorization: `Bearer ${spKey}` },
    });
    const data = await r.json().catch(() => ({}));
    if (data.ok && data.payment?.status === "SUCCEEDED") {
      return fulfillOrder(order.order_no);
    }
  } catch { /* 对账失败下次再试 */ }
  return order;
}

export function createStoreRouter() {
  const r = Router();

  // ================= 商店目录（公开只读） =================
  r.get("/store/apps", (req, res) => {
    const q = str(req.query.q).trim().toLowerCase();
    const genre = str(req.query.genre).trim().toLowerCase();
    const platform = str(req.query.platform).trim().toLowerCase();
    const appType = str(req.query.type).trim().toLowerCase();
    const freeOnly = req.query.freeOnly === "1" || req.query.freeOnly === "true";
    const onSale = req.query.onSale === "1" || req.query.onSale === "true";
    const sort = str(req.query.sort).trim() || "featured";
    const limit = Math.max(1, Math.min(60, Number(req.query.limit) || 24));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const viewerId = req.gnothAuth?.user?.id || 0;

    const rows = db.prepare("SELECT * FROM gnoth_apps WHERE status='published' ORDER BY updated_at DESC, id DESC").all();
    let list = rows.map((a) => appSummaryDto(a, { viewerId }));

    if (q) {
      list = list.filter((a) =>
        a.title.toLowerCase().includes(q)
        || a.slug.toLowerCase().includes(q)
        || a.tagline.toLowerCase().includes(q)
        || a.publisher.toLowerCase().includes(q)
        || a.genres.some((g) => String(g).toLowerCase().includes(q)));
    }
    if (genre) list = list.filter((a) => a.genres.some((g) => String(g).toLowerCase() === genre));
    if (platform) list = list.filter((a) => a.platforms.includes(platform));
    if (appType && ALLOWED_APP_TYPES.has(appType)) list = list.filter((a) => a.appType === appType);
    if (freeOnly) list = list.filter((a) => a.isFree);
    if (onSale) list = list.filter((a) => a.discountPct > 0 && a.priceCents > 0);

    if (sort === "newest") list.sort((a, b) => b.createdAt - a.createdAt);
    else if (sort === "price_asc") list.sort((a, b) => a.effectivePriceCents - b.effectivePriceCents);
    else if (sort === "price_desc") list.sort((a, b) => b.effectivePriceCents - a.effectivePriceCents);
    else if (sort === "popular") list.sort((a, b) => b.stats.owners - a.stats.owners);
    else if (sort === "rating") list.sort((a, b) => (b.stats.positivePct ?? -1) - (a.stats.positivePct ?? -1));
    else list.sort((a, b) => (b.stats.owners * 2 + (b.stats.positivePct || 0)) - (a.stats.owners * 2 + (a.stats.positivePct || 0)));

    res.json({
      total: list.length,
      apps: list.slice(offset, offset + limit),
    });
  });

  r.get("/store/apps/:appId", (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const viewer = req.gnothAuth?.user || null;
    if (app.status !== "published" && (!viewer || (viewer.role !== "admin" && app.developer_user_id !== viewer.id))) {
      return res.status(404).json({ error: "应用未上架或不存在" });
    }
    const dto = appSummaryDto(app, { viewerId: viewer?.id || 0 });
    const dlcs = db.prepare("SELECT * FROM gnoth_apps WHERE parent_app_id=? AND status='published' ORDER BY id ASC")
      .all(app.id)
      .map((d) => appSummaryDto(d, { viewerId: viewer?.id || 0 }));
    const achievements = db.prepare("SELECT * FROM gnoth_achievements WHERE app_id=? ORDER BY sort_order ASC, ach_key ASC")
      .all(app.id)
      .map((a) => ({ key: a.ach_key, name: a.name, description: a.hidden ? "隐藏成就" : a.description, hidden: !!a.hidden, points: a.points, iconUrl: a.icon_url }));
    res.json({ app: dto, dlcs, achievements });
  });

  // ================= 玩家库、所有权校验与免费领取 =================
  r.get("/library", requireGnothUser("gnoth.library"), (req, res) => {
    const uid = req.gnothAuth.user.id;
    const rows = db.prepare(`
      SELECT a.*, e.source, e.playtime_seconds, e.last_played_at, e.acquired_at
      FROM gnoth_entitlements e
      JOIN gnoth_apps a ON a.id = e.app_id
      WHERE e.user_id = ? AND e.revoked_at IS NULL
      ORDER BY e.last_played_at DESC, e.acquired_at DESC
    `).all(uid);

    const items = rows.map((row) => {
      const dto = appSummaryDto(row, { viewerId: uid });
      const achTotal = db.prepare("SELECT COUNT(*) c FROM gnoth_achievements WHERE app_id=?").get(row.id).c;
      const achUnlocked = db.prepare("SELECT COUNT(*) c FROM gnoth_user_achievements WHERE user_id=? AND app_id=?").get(uid, row.id).c;
      const saveCount = db.prepare("SELECT COUNT(*) c FROM gnoth_cloud_saves WHERE user_id=? AND app_id=?").get(uid, row.id).c;
      return {
        ...dto,
        entitlement: {
          source: row.source,
          playtimeSeconds: row.playtime_seconds,
          lastPlayedAt: row.last_played_at,
          acquiredAt: row.acquired_at,
        },
        achievementsSummary: { unlocked: achUnlocked, total: achTotal },
        cloudSaveCount: saveCount,
      };
    });
    res.json({ library: items });
  });

  r.get("/apps/:appId/ownership", (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });

    // 支持两种调用：1) 游戏服务端带 X-Gnoth-App-Key + ?userId=；2) 客户端带 Bearer Token / Cookie
    const appKey = req.get("x-gnoth-app-key");
    let targetUserId = 0;
    if (appKey) {
      if (!verifyAppSecret(app, appKey)) return res.status(401).json({ error: "X-Gnoth-App-Key 无效" });
      targetUserId = Number(req.query.userId || req.query.sub);
      if (!targetUserId) return res.status(400).json({ error: "缺少 userId 参数" });
    } else if (req.gnothAuth?.user) {
      if (req.gnothAuth.via === "bearer" && !req.gnothAuth.scopes.has("gnoth.library")) {
        return res.status(403).json({ error: "令牌缺少 gnoth.library 权限" });
      }
      targetUserId = req.gnothAuth.user.id;
    } else {
      return res.status(401).json({ error: "需要用户令牌或游戏服务端 X-Gnoth-App-Key" });
    }

    const user = getUser(targetUserId);
    if (!user || user.banned) return res.status(404).json({ error: "用户不存在或已封禁" });
    const ent = getActiveEntitlement(user.id, app.id);
    const owned = Boolean(ent || canAccessAppContent(user, app));
    res.json({
      appId: app.id,
      slug: app.slug,
      userId: user.id,
      owned,
      source: ent?.source || (app.developer_user_id === user.id ? "developer" : user.role === "admin" ? "admin" : null),
      playtimeSeconds: ent?.playtime_seconds || 0,
      ownedDlcs: getOwnedDlcIds(user.id, app.id),
    });
  });

  r.post("/apps/:appId/claim", requireGnothUser("gnoth.library"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app || app.status !== "published") return res.status(404).json({ error: "应用未上架或不存在" });
    if (effectivePriceCents(app) > 0) return res.status(400).json({ error: "付费应用请通过订单购买或使用激活码" });
    if (app.parent_app_id && !getActiveEntitlement(req.gnothAuth.user.id, app.parent_app_id)) {
      return res.status(400).json({ error: "领取该 DLC 前需先拥有主体游戏" });
    }
    const ent = grantEntitlement({ userId: req.gnothAuth.user.id, appId: app.id, source: "free" });
    res.status(201).json({ ok: true, appId: app.id, entitlement: ent });
  });

  // ================= Steamworks 式 App Session Ticket =================
  r.post("/tickets", requireGnothUser("gnoth.library"), (req, res) => {
    const app = resolveApp(req.body?.appId || req.body?.slug);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const user = req.gnothAuth.user;
    const owns = canAccessAppContent(user, app);
    if (!owns && app.status !== "published") {
      return res.status(403).json({ error: "无权获取未发布应用的会话票据" });
    }
    const dlcs = getOwnedDlcIds(user.id, app.id);
    const signed = signSessionTicket({ user, app, owns, dlcs });
    res.json({
      ticket: signed.ticket,
      expiresAt: signed.expiresAt,
      appId: app.id,
      owned: owns,
      dlcs,
    });
  });

  r.post("/tickets/verify", (req, res) => {
    const app = resolveApp(req.body?.appId || req.body?.slug);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const appKey = req.get("x-gnoth-app-key") || req.body?.app_secret;
    if (!verifyAppSecret(app, appKey)) {
      return res.status(401).json({ error: "应用密钥（X-Gnoth-App-Key）校验失败" });
    }
    const v = verifySessionTicket(req.body?.ticket);
    if (!v.valid) return res.status(200).json({ valid: false, error: v.error });
    if (Number(v.payload.appId) !== app.id) {
      return res.status(200).json({ valid: false, error: "app_mismatch" });
    }
    const liveOwned = canAccessAppContent(v.user, app);
    const liveDlcs = getOwnedDlcIds(v.user.id, app.id);
    res.json({
      valid: true,
      user: {
        sub: String(v.user.id),
        username: v.user.username,
        displayName: v.user.display_name || v.user.username,
      },
      appId: app.id,
      owned: liveOwned,
      dlcs: liveDlcs,
      issuedAt: v.payload.iat,
      expiresAt: v.payload.exp,
    });
  });

  // ================= 购买订单 & SpacePay 支付闭环 =================
  r.post("/orders", requireGnothUser("gnoth.store"), async (req, res) => {
    const app = resolveApp(req.body?.appId || req.body?.slug);
    if (!app || app.status !== "published") return res.status(404).json({ error: "应用未上架或不存在" });
    const uid = req.gnothAuth.user.id;
    if (getActiveEntitlement(uid, app.id)) {
      return res.status(409).json({ error: "你的游戏库中已拥有该应用" });
    }
    if (app.parent_app_id && !getActiveEntitlement(uid, app.parent_app_id)) {
      return res.status(400).json({ error: "购买该 DLC 前需先拥有主体游戏" });
    }
    const amountCents = effectivePriceCents(app);
    if (amountCents === 0) {
      const ent = grantEntitlement({ userId: uid, appId: app.id, source: "free" });
      return res.status(201).json({ freeClaimed: true, owned: true, entitlement: ent });
    }

    const idemKey = str(req.get("idempotency-key") || req.body?.idempotencyKey).trim().slice(0, 80);
    if (idemKey) {
      const existing = db.prepare("SELECT * FROM gnoth_orders WHERE user_id=? AND idempotency_key=?").get(uid, idemKey);
      if (existing) {
        return res.status(200).json({ order: orderDto(existing), idempotentReplay: true });
      }
    }

    const orderNo = `GN${Date.now()}${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const now = Date.now();
    const order = {
      order_no: orderNo,
      user_id: uid,
      app_id: app.id,
      amount_cents: amountCents,
      currency: app.currency || "CNY",
      status: "pending",
      payment_provider: process.env.SPACEPAY_KEY ? "spacepay" : "virtual",
      provider_payment_id: "",
      checkout_url: "",
      qr_url: "",
      idempotency_key: idemKey || null,
      created_at: now,
      paid_at: 0,
      expires_at: now + 30 * 60 * 1000,
    };

    if (order.payment_provider === "spacepay") {
      try {
        const origin = process.env.SITE_URL?.replace(/\/$/, "") || `${req.protocol}://${req.get("host")}`;
        const sp = await createSpacePayCheckout(order, app, req.gnothAuth.user, origin);
        if (sp) {
          order.provider_payment_id = sp.providerPaymentId;
          order.checkout_url = sp.checkoutUrl;
          order.qr_url = sp.qrUrl;
          order.expires_at = sp.expiresAt;
        }
      } catch (err) {
        return res.status(502).json({ error: err.message || "创建支付单失败" });
      }
    }

    db.prepare(`
      INSERT INTO gnoth_orders (order_no, user_id, app_id, amount_cents, currency, status, payment_provider, provider_payment_id, checkout_url, qr_url, idempotency_key, created_at, paid_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      order.order_no, order.user_id, order.app_id, order.amount_cents, order.currency,
      order.status, order.payment_provider, order.provider_payment_id, order.checkout_url,
      order.qr_url, order.idempotency_key, order.created_at, order.paid_at, order.expires_at,
    );
    res.status(201).json({ order: orderDto(order) });
  });

  r.get("/orders", requireGnothUser("gnoth.store"), (req, res) => {
    const rows = db.prepare(`
      SELECT o.*, a.title AS app_title, a.slug AS app_slug
      FROM gnoth_orders o JOIN gnoth_apps a ON a.id = o.app_id
      WHERE o.user_id=? ORDER BY o.created_at DESC LIMIT 50
    `).all(req.gnothAuth.user.id);
    res.json({ orders: rows.map((row) => ({ ...orderDto(row), appTitle: row.app_title, appSlug: row.app_slug })) });
  });

  r.get("/orders/:orderNo", requireGnothUser("gnoth.store"), async (req, res) => {
    let order = db.prepare("SELECT * FROM gnoth_orders WHERE order_no=?").get(str(req.params.orderNo));
    if (!order) return res.status(404).json({ error: "订单不存在" });
    if (order.user_id !== req.gnothAuth.user.id && req.gnothAuth.user.role !== "admin") {
      return res.status(403).json({ error: "无权查看他人订单" });
    }
    order = await reconcileOrder(order);
    res.json({ order: orderDto(order) });
  });

  // 虚拟沙盒支付确认（当未配置真实 SPACEPAY_KEY 时的演示闭环；生产配置 SPACEPAY_KEY 后仅走 Webhook/对账）
  r.post("/orders/:orderNo/dev-pay", requireGnothUser("gnoth.store"), (req, res) => {
    const order = db.prepare("SELECT * FROM gnoth_orders WHERE order_no=?").get(str(req.params.orderNo));
    if (!order) return res.status(404).json({ error: "订单不存在" });
    if (order.user_id !== req.gnothAuth.user.id && req.gnothAuth.user.role !== "admin") {
      return res.status(403).json({ error: "无权操作他人订单" });
    }
    if (order.payment_provider !== "virtual" && req.gnothAuth.user.role !== "admin") {
      return res.status(400).json({ error: "该订单需通过 SpacePay 完成支付" });
    }
    if (order.status !== "pending" && order.status !== "paid") {
      return res.status(400).json({ error: `订单状态不可支付：${order.status}` });
    }
    const done = fulfillOrder(order.order_no);
    res.json({ ok: true, order: orderDto(done), owned: true });
  });

  r.post("/webhooks/spacepay", express.raw({ type: "*/*", limit: "256kb" }), (req, res) => {
    const secret = str(process.env.SPACEPAY_WEBHOOK_SECRET).trim();
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}));
    if (!verifySpacePayWebhook(raw, req.get("x-spacepay-signature"), secret)) {
      return res.status(400).json({ error: "bad signature" });
    }
    let evt;
    try { evt = JSON.parse(raw.toString("utf8")); } catch { return res.status(400).json({ error: "invalid json" }); }
    if (evt?.type === "payment.succeeded") {
      const ref = str(evt.data?.reference);
      const order = db.prepare("SELECT * FROM gnoth_orders WHERE order_no=?").get(ref);
      if (!order) return res.status(404).json({ error: "unknown order" });
      if (Number(evt.data?.amount_cents) !== order.amount_cents) {
        return res.status(400).json({ error: "amount mismatch" });
      }
      fulfillOrder(order.order_no);
    }
    res.json({ ok: true });
  });

  // ================= CD-Key 激活码兑换 =================
  r.post("/keys/redeem", keyRedeemLimit, requireGnothUser("gnoth.library"), (req, res) => {
    const norm = normalizeCdKey(req.body?.code || req.body?.key);
    if (norm.length < 12) return res.status(400).json({ error: "激活码格式不正确" });
    const row = db.prepare("SELECT * FROM gnoth_cdkeys WHERE code_hash=?").get(sha256(norm));
    if (!row) return res.status(404).json({ error: "激活码无效，请检查拼写" });
    if (row.redeemed_at) return res.status(409).json({ error: "该激活码已被使用" });

    const app = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(row.app_id);
    if (!app) return res.status(404).json({ error: "关联应用已不存在" });
    const uid = req.gnothAuth.user.id;
    if (getActiveEntitlement(uid, app.id)) {
      return res.status(409).json({ error: `你的游戏库中已拥有《${app.title}》，激活码未被消耗` });
    }

    const now = Date.now();
    db.exec("BEGIN");
    try {
      const upd = db.prepare("UPDATE gnoth_cdkeys SET redeemed_by=?, redeemed_at=? WHERE id=? AND redeemed_at IS NULL")
        .run(uid, now, row.id);
      if (!upd.changes) {
        db.exec("ROLLBACK");
        return res.status(409).json({ error: "该激活码已被使用" });
      }
      grantEntitlement({ userId: uid, appId: app.id, source: "cdkey" });
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    res.json({ ok: true, app: appSummaryDto(app, { viewerId: uid }) });
  });

  // ================= 开发者后台（Gnothworks Partner） =================
  r.get("/dev/apps", requireGnothUser(), (req, res) => {
    const u = req.gnothAuth.user;
    const rows = u.role === "admin" && req.query.all === "1"
      ? db.prepare("SELECT * FROM gnoth_apps ORDER BY updated_at DESC, id DESC").all()
      : db.prepare("SELECT * FROM gnoth_apps WHERE developer_user_id=? ORDER BY updated_at DESC, id DESC").all(u.id);
    res.json({ apps: rows.map((a) => appSummaryDto(a, { viewerId: u.id, includeSecretMeta: true })) });
  });

  r.post("/dev/apps", requireGnothUser(), (req, res) => {
    const u = req.gnothAuth.user;
    const title = str(req.body?.title).trim().slice(0, 80);
    const slug = str(req.body?.slug).trim().toLowerCase();
    const tagline = str(req.body?.tagline).trim().slice(0, 160);
    const description = str(req.body?.description).trim().slice(0, 8000);
    const publisher = str(req.body?.publisher).trim().slice(0, 80) || (u.display_name || u.username);
    const appType = ALLOWED_APP_TYPES.has(str(req.body?.appType)) ? str(req.body?.appType) : "game";
    const parentAppId = req.body?.parentAppId ? Number(req.body.parentAppId) : null;
    const priceCents = Math.max(0, Math.min(999900, Math.round(Number(req.body?.priceCents) || 0)));
    const discountPct = Math.max(0, Math.min(100, Math.round(Number(req.body?.discountPct) || 0)));
    const currency = ["CNY", "USD"].includes(str(req.body?.currency).toUpperCase()) ? str(req.body?.currency).toUpperCase() : "CNY";
    const genres = (Array.isArray(req.body?.genres) ? req.body.genres : []).map((g) => str(g).trim().slice(0, 24)).filter(Boolean).slice(0, 8);
    const platformsRaw = Array.isArray(req.body?.platforms) ? req.body.platforms : ["windows", "linux"];
    const platforms = [...new Set(platformsRaw.map((p) => str(p).trim().toLowerCase()).filter((p) => ALLOWED_PLATFORMS.has(p)))];

    if (!title || title.length < 2) return res.status(400).json({ error: "应用名称需为 2–80 字" });
    if (!SLUG_RE.test(slug)) return res.status(400).json({ error: "Slug 需为 3–48 位小写字母、数字或连字符" });
    if (db.prepare("SELECT 1 FROM gnoth_apps WHERE slug=?").get(slug)) {
      return res.status(409).json({ error: `Slug「${slug}」已被占用` });
    }
    if (appType === "dlc") {
      if (!parentAppId) return res.status(400).json({ error: "DLC 必须指定所属主体游戏 parentAppId" });
      const parent = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(parentAppId);
      if (!parent || (parent.developer_user_id !== u.id && u.role !== "admin")) {
        return res.status(400).json({ error: "所属主体游戏不存在或无权限" });
      }
    }

    const sec = generateAppSecret();
    const ts = Date.now();
    const autoPublish = u.role === "admin" && req.body?.status === "published";
    const status = autoPublish ? "published" : "draft";
    const id = Number(db.prepare(`
      INSERT INTO gnoth_apps (slug, title, tagline, description, developer_user_id, publisher, app_type, parent_app_id, price_cents, currency, discount_pct, genres_json, platforms_json, status, app_secret_hash, app_secret_prefix, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      slug, title, tagline, description, u.id, publisher, appType, appType === "dlc" ? parentAppId : null,
      priceCents, currency, discountPct, JSON.stringify(genres), JSON.stringify(platforms.length ? platforms : ["windows"]),
      status, sec.hash, sec.prefix, ts, ts,
    ).lastInsertRowid);

    grantEntitlement({ userId: u.id, appId: id, source: "developer" });
    const app = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(id);
    res.status(201).json({
      app: appSummaryDto(app, { viewerId: u.id, includeSecretMeta: true }),
      appSecret: sec.raw,
    });
  });

  r.patch("/dev/apps/:appId", requireGnothUser(), requireAppManager, (req, res) => {
    const app = req.gnothApp;
    const title = req.body?.title !== undefined ? str(req.body.title).trim().slice(0, 80) : app.title;
    const tagline = req.body?.tagline !== undefined ? str(req.body.tagline).trim().slice(0, 160) : app.tagline;
    const description = req.body?.description !== undefined ? str(req.body.description).trim().slice(0, 8000) : app.description;
    const publisher = req.body?.publisher !== undefined ? str(req.body.publisher).trim().slice(0, 80) : app.publisher;
    const priceCents = req.body?.priceCents !== undefined ? Math.max(0, Math.min(999900, Math.round(Number(req.body.priceCents) || 0))) : app.price_cents;
    const discountPct = req.body?.discountPct !== undefined ? Math.max(0, Math.min(100, Math.round(Number(req.body.discountPct) || 0))) : app.discount_pct;
    const genres = req.body?.genres !== undefined
      ? (Array.isArray(req.body.genres) ? req.body.genres.map((g) => str(g).trim().slice(0, 24)).filter(Boolean).slice(0, 8) : [])
      : safeJson(app.genres_json, []);
    const platforms = req.body?.platforms !== undefined
      ? [...new Set((Array.isArray(req.body.platforms) ? req.body.platforms : []).map((p) => str(p).trim().toLowerCase()).filter((p) => ALLOWED_PLATFORMS.has(p)))]
      : safeJson(app.platforms_json, ["windows"]);

    if (!title || title.length < 2) return res.status(400).json({ error: "应用名称需为 2–80 字" });
    db.prepare(`
      UPDATE gnoth_apps
      SET title=?, tagline=?, description=?, publisher=?, price_cents=?, discount_pct=?, genres_json=?, platforms_json=?, updated_at=?
      WHERE id=?
    `).run(title, tagline, description, publisher, priceCents, discountPct, JSON.stringify(genres), JSON.stringify(platforms.length ? platforms : ["windows"]), Date.now(), app.id);
    const fresh = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(app.id);
    res.json({ app: appSummaryDto(fresh, { viewerId: req.gnothAuth.user.id, includeSecretMeta: true }) });
  });

  r.delete("/dev/apps/:appId", requireGnothUser(), requireAppManager, (req, res) => {
    const app = req.gnothApp;
    if (app.status === "published" && req.gnothAuth.user.role !== "admin") {
      return res.status(400).json({ error: "已上架应用需联系管理员下架后再删除" });
    }
    db.prepare("DELETE FROM gnoth_apps WHERE id=?").run(app.id);
    res.json({ ok: true });
  });

  r.post("/dev/apps/:appId/submit", requireGnothUser(), requireAppManager, (req, res) => {
    const app = req.gnothApp;
    if (app.status === "suspended") return res.status(400).json({ error: "应用已被封禁下架，无法提交审核" });
    const nextStatus = req.gnothAuth.user.role === "admin" ? "published" : "pending_review";
    db.prepare("UPDATE gnoth_apps SET status=?, review_note='', updated_at=? WHERE id=?").run(nextStatus, Date.now(), app.id);
    const fresh = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(app.id);
    res.json({ ok: true, app: appSummaryDto(fresh, { viewerId: req.gnothAuth.user.id, includeSecretMeta: true }) });
  });

  r.post("/dev/apps/:appId/secret/rotate", requireGnothUser(), requireAppManager, (req, res) => {
    const sec = generateAppSecret();
    db.prepare("UPDATE gnoth_apps SET app_secret_hash=?, app_secret_prefix=?, updated_at=? WHERE id=?")
      .run(sec.hash, sec.prefix, Date.now(), req.gnothApp.id);
    res.json({ ok: true, appSecret: sec.raw, appSecretPrefix: sec.prefix });
  });

  r.post("/dev/apps/:appId/media", requireGnothUser(), requireAppManager, (req, res) => {
    const kind = str(req.body?.kind || "cover").trim();
    if (!["icon", "cover", "screenshot"].includes(kind)) {
      return res.status(400).json({ error: "kind 仅支持 icon / cover / screenshot" });
    }
    const decoded = decodeImageDataUrl(req.body?.imageData);
    if (!decoded) return res.status(400).json({ error: "仅支持 6MB 以内的 JPEG / PNG / WebP 图片" });
    const saved = saveMediaFile(req.gnothApp.id, decoded);
    if (kind === "icon") {
      db.prepare("UPDATE gnoth_apps SET icon_url=?, updated_at=? WHERE id=?").run(saved.url, Date.now(), req.gnothApp.id);
    } else if (kind === "cover") {
      db.prepare("UPDATE gnoth_apps SET cover_url=?, updated_at=? WHERE id=?").run(saved.url, Date.now(), req.gnothApp.id);
    } else {
      const cur = safeJson(req.gnothApp.screenshots_json, []);
      cur.push(saved.url);
      db.prepare("UPDATE gnoth_apps SET screenshots_json=?, updated_at=? WHERE id=?")
        .run(JSON.stringify(cur.slice(-10)), Date.now(), req.gnothApp.id);
    }
    res.status(201).json({ ok: true, kind, url: saved.url });
  });

  r.get("/dev/apps/:appId/keys", requireGnothUser(), requireAppManager, (req, res) => {
    const rows = db.prepare(`
      SELECT k.*, u.username AS redeemed_username
      FROM gnoth_cdkeys k LEFT JOIN users u ON u.id = k.redeemed_by
      WHERE k.app_id=? ORDER BY k.id DESC LIMIT 200
    `).all(req.gnothApp.id);
    res.json({
      keys: rows.map((k) => ({
        id: k.id,
        hint: k.code_hint,
        batchNote: k.batch_note,
        redeemed: !!k.redeemed_at,
        redeemedBy: k.redeemed_username || null,
        redeemedAt: k.redeemed_at || null,
        createdAt: k.created_at,
      })),
    });
  });

  r.post("/dev/apps/:appId/keys", requireGnothUser(), requireAppManager, (req, res) => {
    const count = Math.max(1, Math.min(50, Math.trunc(Number(req.body?.count) || 5)));
    const batchNote = str(req.body?.batchNote).trim().slice(0, 80);
    const created = [];
    const ts = Date.now();
    const ins = db.prepare(`
      INSERT INTO gnoth_cdkeys (app_id, code_hash, code_hint, batch_note, created_by, created_at)
      VALUES (?,?,?,?,?,?)
    `);
    db.exec("BEGIN");
    try {
      for (let i = 0; i < count; i++) {
        const plain = formatCdKey();
        const hint = `${plain.slice(0, 10)}-****-${plain.slice(-4)}`;
        ins.run(req.gnothApp.id, sha256(normalizeCdKey(plain)), hint, batchNote, req.gnothAuth.user.id, ts);
        created.push(plain);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    res.status(201).json({ ok: true, keys: created });
  });

  // ================= 平台管理员运营与审核 =================
  r.get("/admin/overview", requireGnothUser(), requireGnothAdmin, (_req, res) => {
    const count = (sql, ...args) => db.prepare(sql).get(...args).c;
    const online = getOnlineStats();
    res.json({
      stats: {
        appsTotal: count("SELECT COUNT(*) c FROM gnoth_apps"),
        appsPublished: count("SELECT COUNT(*) c FROM gnoth_apps WHERE status='published'"),
        appsPending: count("SELECT COUNT(*) c FROM gnoth_apps WHERE status='pending_review'"),
        buildsTotal: count("SELECT COUNT(*) c FROM gnoth_builds"),
        chunksTotal: count("SELECT COUNT(*) c FROM gnoth_chunks"),
        entitlementsTotal: count("SELECT COUNT(*) c FROM gnoth_entitlements WHERE revoked_at IS NULL"),
        ordersPaid: count("SELECT COUNT(*) c FROM gnoth_orders WHERE status='paid'"),
        cloudSavesTotal: count("SELECT COUNT(*) c FROM gnoth_cloud_saves"),
        ...online,
      },
      officialClient: getClient(GNOTH_OFFICIAL_CLIENT_ID),
    });
  });

  r.get("/admin/apps", requireGnothUser(), requireGnothAdmin, (req, res) => {
    const status = str(req.query.status).trim();
    const rows = status
      ? db.prepare("SELECT * FROM gnoth_apps WHERE status=? ORDER BY updated_at DESC, id DESC").all(status)
      : db.prepare("SELECT * FROM gnoth_apps ORDER BY CASE status WHEN 'pending_review' THEN 0 WHEN 'published' THEN 1 ELSE 2 END, updated_at DESC").all();
    res.json({ apps: rows.map((a) => appSummaryDto(a, { viewerId: req.gnothAuth.user.id, includeSecretMeta: true })) });
  });

  r.post("/admin/apps/:appId/review", requireGnothUser(), requireGnothAdmin, (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const decision = str(req.body?.decision).trim();
    const note = str(req.body?.note).trim().slice(0, 500);
    if (!["approve", "reject", "suspend"].includes(decision)) {
      return res.status(400).json({ error: "decision 必须为 approve / reject / suspend" });
    }
    const nextStatus = decision === "approve" ? "published" : decision === "reject" ? "draft" : "suspended";
    db.prepare("UPDATE gnoth_apps SET status=?, review_note=?, updated_at=? WHERE id=?")
      .run(nextStatus, note, Date.now(), app.id);
    const fresh = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(app.id);
    res.json({ ok: true, app: appSummaryDto(fresh, { viewerId: req.gnothAuth.user.id, includeSecretMeta: true }) });
  });

  r.post("/admin/grant", requireGnothUser(), requireGnothAdmin, (req, res) => {
    const app = resolveApp(req.body?.appId || req.body?.slug);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const who = str(req.body?.username || req.body?.userId).trim();
    const user = /^\d+$/.test(who)
      ? getUser(Number(who))
      : db.prepare("SELECT * FROM users WHERE username=? OR email=?").get(who, who);
    if (!user) return res.status(404).json({ error: "目标用户不存在" });
    const ent = grantEntitlement({ userId: user.id, appId: app.id, source: "grant" });
    res.json({ ok: true, userId: user.id, username: user.username, appId: app.id, entitlement: ent });
  });

  r.get("/admin/oauth-clients", requireGnothUser(), requireGnothAdmin, (_req, res) => {
    const rows = db.prepare("SELECT * FROM oauth_clients ORDER BY created_at DESC").all();
    res.json({
      clients: rows.map((c) => ({
        id: c.id,
        name: c.name,
        homepage: c.homepage,
        redirectUris: safeJson(c.redirect_uris, []),
        scopes: c.scopes,
        confidential: Boolean(c.secret_hash),
        disabled: Boolean(c.disabled),
        createdAt: c.created_at,
      })),
    });
  });

  return r;
}

function orderDto(o) {
  return {
    orderNo: o.order_no,
    userId: o.user_id,
    appId: o.app_id,
    amountCents: o.amount_cents,
    currency: o.currency,
    status: o.status,
    paymentProvider: o.payment_provider,
    checkoutUrl: o.checkout_url || "",
    qrUrl: o.qr_url || "",
    createdAt: o.created_at,
    paidAt: o.paid_at || 0,
    expiresAt: o.expires_at || 0,
  };
}
