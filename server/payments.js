// 开放平台 × SpacePay：平台作为“支付完成之后的回调”中继。
//
//   玩家付款 ──► SpacePay ──(Webhook, whsec 签名)──► /oauth/spacepay/webhook/:client_id
//                                                     │ 1. 用该应用登记的 SpacePay 密钥验签 + 5 分钟时间窗（防重放）
//                                                     │ 2. 按 X-SpacePay-Delivery 去重（重复投递直接 200）
//                                                     │ 3. 支付单落库，状态只进不退（CREATED → SUCCEEDED → 部分退款 → 全额退款）
//                                                     │ 4. 解析 metadata.gs_user_id 成平台用户，玩家可在「账号 → 已授权应用」看到记录
//                                                     ▼ 5. 写 outbox，异步转发给应用（平台签名，失败按 1m/5m/30m/2h/6h 重试）
//                                              应用 webhook_url（X-GS-Signature）
//
// 另外给应用两个兜底：GET /oauth/payments/:reference（应用凭据查单，Webhook 没到也能对账）
// 和 GET /oauth/pay/return（SpacePay success_url 可指向这里，给玩家看支付结果再回到应用）。
import crypto from "node:crypto";
import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { db } from "./db.js";
import { getClient, authenticateClient, pageShell, esc } from "./oauth.js";
import { getUser, str } from "./util.js";

const now = () => Date.now();
export const SIGNATURE_TOLERANCE_SEC = 300;
const RETRY_DELAYS = [60e3, 5 * 60e3, 30 * 60e3, 2 * 3600e3, 6 * 3600e3]; // 与 SpacePay 自己的重试节奏一致，共 6 次
const MAX_ATTEMPTS = RETRY_DELAYS.length + 1;
const DELIVERY_TIMEOUT = 10_000;

// 状态只能往前走：迟到的旧事件（比如 SUCCEEDED 之后才到的 CREATED）不能把订单改回去
const STATUS_RANK = { CREATED: 0, PENDING: 0, EXPIRED: 1, CANCELED: 1, CANCELLED: 1, FAILED: 1, SUCCEEDED: 2, PARTIALLY_REFUNDED: 3, REFUNDED: 4 };
const HANDLED_EVENTS = new Set(["payment.succeeded", "payment.refunded", "payment.failed", "payment.expired", "payment.canceled"]);

/** SpacePay 签名：HMAC-SHA256(secret, t + "." + 原始请求体)，头格式 t=时间戳,v1=签名 */
export function signPayload(secret, rawBody, t = Math.floor(now() / 1000)) {
  const v1 = crypto.createHmac("sha256", secret).update(`${t}.`).update(rawBody).digest("hex");
  return `t=${t},v1=${v1}`;
}

export function verifySignature(rawBody, header, secret, toleranceSec = SIGNATURE_TOLERANCE_SEC) {
  if (!header || !secret || !Buffer.isBuffer(rawBody)) return false;
  const parts = {};
  for (const p of String(header).split(",")) {
    const i = p.indexOf("=");
    if (i > 0) {
      const k = p.slice(0, i).trim();
      // 同一个 key 可能出现多次（密钥轮换期间 SpacePay 会带两个 v1），都要试
      (parts[k] ||= []).push(p.slice(i + 1).trim());
    }
  }
  const t = Number(parts.t?.[0]);
  if (!Number.isInteger(t) || Math.abs(now() / 1000 - t) > toleranceSec) return false;
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(`${t}.`).update(rawBody).digest("hex"));
  return (parts.v1 || []).some((sig) => {
    const b = Buffer.from(sig);
    return b.length === expected.length && crypto.timingSafeEqual(b, expected);
  });
}

const centsOk = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000_000;

function orderDto(o) {
  return {
    payment_id: o.payment_id,
    reference: o.reference,
    status: o.status,
    amount_cents: o.amount_cents,
    amount: (o.amount_cents / 100).toFixed(2),
    currency: o.currency,
    refunded_cents: o.refunded_cents,
    sku: o.sku,
    description: o.description,
    gs_user_id: o.user_id ? String(o.user_id) : null,
    paid_at: o.paid_at,
    updated_at: o.updated_at,
  };
}

/** 支付单 upsert，状态单调前进；返回落库后的订单与“是否首次进入 SUCCEEDED” */
function upsertOrder(clientId, data, userId) {
  const prev = db.prepare("SELECT * FROM pay_orders WHERE client_id=? AND payment_id=?").get(clientId, data.id);
  const status = String(data.status || "").toUpperCase();
  const rankNew = STATUS_RANK[status] ?? 0;
  const t = now();
  if (!prev) {
    db.prepare(`
      INSERT INTO pay_orders (client_id, payment_id, reference, user_id, sku, description, amount_cents, currency, status,
        refunded_cents, metadata_json, paid_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      clientId, data.id, str(data.reference).slice(0, 80), userId, str(data.metadata?.sku).slice(0, 64),
      str(data.description).slice(0, 200), data.amount_cents, str(data.currency || "USD").slice(0, 8), status || "CREATED",
      centsOk(data.refunded_cents) ? data.refunded_cents : 0, JSON.stringify(data.metadata || {}).slice(0, 4096),
      Number.isFinite(data.paid_at) ? data.paid_at : (rankNew >= 2 ? t : null), t, t,
    );
  } else {
    // 金额与归属不允许被后续事件改写；只更新状态 / 退款额 / 支付时间
    if (prev.amount_cents !== data.amount_cents) {
      throw Object.assign(new Error("同一支付单的金额与之前不一致"), { status: 409 });
    }
    const rankOld = STATUS_RANK[prev.status] ?? 0;
    const nextStatus = rankNew > rankOld ? status : prev.status;
    const refunded = Math.max(prev.refunded_cents, centsOk(data.refunded_cents) ? data.refunded_cents : 0);
    db.prepare(`UPDATE pay_orders SET status=?, refunded_cents=?, paid_at=COALESCE(paid_at, ?), user_id=COALESCE(user_id, ?), updated_at=?
      WHERE client_id=? AND payment_id=?`)
      .run(nextStatus, refunded, Number.isFinite(data.paid_at) ? data.paid_at : (STATUS_RANK[nextStatus] >= 2 ? t : null), userId, t, clientId, data.id);
  }
  const order = db.prepare("SELECT * FROM pay_orders WHERE client_id=? AND payment_id=?").get(clientId, data.id);
  return { order, firstSuccess: (!prev || (STATUS_RANK[prev.status] ?? 0) < 2) && (STATUS_RANK[order.status] ?? 0) >= 2 };
}

function enqueue(client, type, payload) {
  if (!client.webhook_url || !client.webhook_secret) return null;
  const id = "gsevt_" + crypto.randomBytes(12).toString("hex");
  const body = JSON.stringify({ id, type, created: Math.floor(now() / 1000), client_id: client.id, ...payload });
  db.prepare("INSERT INTO pay_outbox (id, client_id, type, body, next_attempt_at, created_at) VALUES (?,?,?,?,?,?)")
    .run(id, client.id, type, body, now(), now());
  return id;
}

// ---------- 投递：带超时、指数退避、单实例防并发 ----------
let delivering = false;
export async function deliverDueEvents({ limit = 20 } = {}) {
  if (delivering) return 0;
  delivering = true;
  let sent = 0;
  try {
    const due = db.prepare("SELECT * FROM pay_outbox WHERE status='pending' AND next_attempt_at<=? ORDER BY next_attempt_at ASC LIMIT ?").all(now(), limit);
    for (const ev of due) {
      const client = getClient(ev.client_id);
      const fail = (msg) => {
        const attempts = ev.attempts + 1;
        const dead = attempts >= MAX_ATTEMPTS || !client || client.disabled || !client.webhook_url;
        db.prepare("UPDATE pay_outbox SET attempts=?, status=?, next_attempt_at=?, last_error=? WHERE id=?")
          .run(attempts, dead ? "failed" : "pending", now() + (RETRY_DELAYS[attempts - 1] || 0), String(msg).slice(0, 300), ev.id);
      };
      if (!client || client.disabled || !client.webhook_url || !client.webhook_secret) { fail("应用未配置 webhook_url 或已停用"); continue; }
      try {
        const res = await fetch(client.webhook_url, {
          method: "POST",
          redirect: "manual", // 不跟随重定向，防止被引到内网
          signal: AbortSignal.timeout(DELIVERY_TIMEOUT),
          headers: {
            "content-type": "application/json",
            "user-agent": "GoutouStdio-Webhooks/1.0",
            "x-gs-event": ev.type,
            "x-gs-delivery": ev.id,
            "x-gs-signature": signPayload(client.webhook_secret, Buffer.from(ev.body)),
          },
          body: ev.body,
        });
        if (res.status >= 200 && res.status < 300) {
          db.prepare("UPDATE pay_outbox SET attempts=attempts+1, status='delivered', delivered_at=?, last_error='' WHERE id=?").run(now(), ev.id);
          sent++;
        } else {
          fail(`HTTP ${res.status}`);
        }
        try { await res.body?.cancel(); } catch { /* ignore */ }
      } catch (e) {
        fail(e?.name === "TimeoutError" ? "超时" : (e?.message || "网络错误"));
      }
    }
  } finally {
    delivering = false;
  }
  return sent;
}

/** 已投递 / 已放弃的 outbox 保留 30 天便于排查 */
export function paymentsCleanup() {
  db.prepare("DELETE FROM pay_outbox WHERE status<>'pending' AND created_at < ?").run(now() - 30 * 24 * 3600e3);
  db.prepare("DELETE FROM pay_events WHERE received_at < ?").run(now() - 90 * 24 * 3600e3);
}

const hookLimit = rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false, message: { error: "rate_limited" } });
const queryLimit = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: "rate_limited" } });

const r = Router();

r.post("/spacepay/webhook/:clientId", hookLimit, express.raw({ type: () => true, limit: "64kb" }), (req, res) => {
  const client = getClient(req.params.clientId);
  // 应用不存在 / 没配 SpacePay 密钥：返回 404，SpacePay 后台能看到配置错误
  if (!client || client.disabled || !client.spacepay_secret) return res.status(404).json({ error: "unknown_app" });
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!verifySignature(raw, req.get("x-spacepay-signature"), client.spacepay_secret)) {
    return res.status(400).json({ error: "bad_signature" });
  }

  let evt;
  try { evt = JSON.parse(raw.toString("utf8")); } catch { return res.status(400).json({ error: "bad_json" }); }
  const data = evt?.data;
  const type = str(evt?.type);
  if (!evt || typeof evt !== "object" || !str(evt.id) || !type || !data || typeof data !== "object" || !str(data.id)) {
    return res.status(400).json({ error: "bad_event" });
  }
  if (!centsOk(data.amount_cents)) return res.status(400).json({ error: "bad_amount" });
  const metaClient = str(data.metadata?.gs_client_id);
  if (metaClient && metaClient !== client.id) return res.status(400).json({ error: "client_mismatch" });

  const deliveryId = str(req.get("x-spacepay-delivery")).slice(0, 120) || str(evt.id).slice(0, 120);
  const seen = db.prepare("SELECT 1 FROM pay_events WHERE client_id=? AND delivery_id=?").get(client.id, deliveryId);
  if (seen) return res.json({ ok: true, duplicate: true });

  // 不认识的事件类型：记下来并 200，避免 SpacePay 无意义重试
  const known = HANDLED_EVENTS.has(type);
  const uidRaw = str(data.metadata?.gs_user_id);
  const user = /^\d{1,12}$/.test(uidRaw) ? getUser(Number(uidRaw)) : null;

  let order = null, forwarded = null;
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO pay_events (delivery_id, client_id, event_id, type, payment_id, received_at) VALUES (?,?,?,?,?,?)")
      .run(deliveryId, client.id, str(evt.id).slice(0, 120), type.slice(0, 60), str(data.id).slice(0, 80), now());
    if (known) {
      ({ order } = upsertOrder(client.id, { ...data, id: str(data.id).slice(0, 80) }, user ? user.id : null));
      forwarded = enqueue(client, type, {
        data: {
          ...orderDto(order),
          metadata: data.metadata || {},
          gs_user: user ? { sub: String(user.id), username: user.username, display_name: user.display_name || "" } : null,
        },
        source: { provider: "spacepay", event_id: str(evt.id), delivery_id: deliveryId, created: evt.created ?? null },
      });
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    const status = e?.status === 409 ? 409 : 500;
    if (status === 500) console.error("[payments] webhook 处理失败", e);
    return res.status(status).json({ error: status === 409 ? "amount_mismatch" : "server_error" });
  }
  if (forwarded) setImmediate(() => { deliverDueEvents().catch((e) => console.error("[payments] 投递失败", e)); });
  res.json({ ok: true, handled: known, forwarded: !!forwarded });
});

/** 应用服务端按 reference 查单（Webhook 没到时的兜底对账） */
r.get("/payments/:reference", queryLimit, (req, res) => {
  res.set("Cache-Control", "no-store");
  const auth = authenticateClient(req);
  if (auth.error) {
    res.set("WWW-Authenticate", 'Basic realm="oauth"');
    return res.status(401).json({ error: "invalid_client" });
  }
  if (!auth.confidential) return res.status(403).json({ error: "confidential_client_required", error_description: "查单只对机密客户端开放（需要 client_secret）" });
  const rows = db.prepare("SELECT * FROM pay_orders WHERE client_id=? AND reference=? ORDER BY updated_at DESC LIMIT 10")
    .all(auth.client.id, str(req.params.reference).slice(0, 80));
  if (!rows.length) return res.status(404).json({ error: "not_found" });
  res.json({ payments: rows.map(orderDto) });
});

const STATUS_TEXT = {
  SUCCEEDED: ["支付成功", "ok2"], PARTIALLY_REFUNDED: ["已部分退款", "ok2"], REFUNDED: ["已退款", "bad"],
  FAILED: ["支付失败", "bad"], EXPIRED: ["已过期", "bad"], CANCELED: ["已取消", "bad"], CANCELLED: ["已取消", "bad"],
};

/** 玩家付款后跳回的结果页：SpacePay 的 success_url 可以填这里，收到 Webhook 前每 3 秒自动刷新 */
r.get("/pay/return", queryLimit, (req, res) => {
  const client = getClient(str(req.query.client_id));
  const reference = str(req.query.reference).slice(0, 80);
  if (!client || client.disabled || !reference) {
    return res.status(400).type("html").send(pageShell("支付结果", "<h1>支付结果</h1><p class=\"err\">链接不完整：缺少 client_id 或 reference。</p>"));
  }
  const o = db.prepare("SELECT * FROM pay_orders WHERE client_id=? AND reference=? ORDER BY updated_at DESC LIMIT 1").get(client.id, reference);
  // 只有登录且是订单本人才显示金额与商品；其他人只看到状态，避免订单号被猜出后泄露信息
  const mine = !!(o && req.user && o.user_id === req.user.id);
  const [text, cls] = o ? (STATUS_TEXT[o.status] || ["等待支付确认", "wait"]) : ["等待支付确认", "wait"];
  const pending = !o || (STATUS_RANK[o.status] ?? 0) < 1;
  let back = "";
  try { if (client.homepage) back = new URL(client.homepage).toString(); } catch { /* 没有合法主页就不给按钮 */ }
  const body = `
    <h1>${esc(client.name)}</h1>
    <p><span class="state ${cls}">${esc(text)}</span></p>
    ${mine ? `<div class="amount">$${esc((o.amount_cents / 100).toFixed(2))}</div>
    <dl><dt>商品</dt><dd>${esc(o.description || o.sku || "—")}</dd><dt>订单号</dt><dd>${esc(o.reference)}</dd>
    ${o.refunded_cents ? `<dt>已退款</dt><dd>$${esc((o.refunded_cents / 100).toFixed(2))}</dd>` : ""}</dl>` : `<dl><dt>订单号</dt><dd>${esc(reference)}</dd></dl>`}
    <p>${pending ? "付款完成后这里会自动刷新；通常几秒内到账，请勿重复付款。" : "道具 / 余额由应用发放，若长时间未到账请联系应用客服并提供订单号。"}</p>
    <div class="actions">${back ? `<a class="btn ok" href="${esc(back)}" rel="noopener">返回 ${esc(client.name)}</a>` : ""}<a class="btn no" href="/account#apps">查看我的支付记录</a></div>`;
  if (pending) res.set("Refresh", "3");
  res.set("Cache-Control", "no-store");
  res.status(200).type("html").send(pageShell("支付结果 · " + client.name, body));
});

export default r;
