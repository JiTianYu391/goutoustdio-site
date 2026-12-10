// Gnoth CD-Key 激活码全生命周期系统：
// 参照 Steamworks Keys & Packages / GOG / Epic Games 成熟实践：
// - 标准 4×4 格式 XXXX-XXXX-XXXX-XXXX：32 位防混淆字符集（剔除 0/O/1/I）+ 15 位 CSPRNG 载荷 + 第 16 位 Luhn mod-32 校验位
// - 兑换校验只用 SHA-256 哈希；明文另以 AES-256-GCM 加密保存（vault.js），管理员可随时再次查看 / 导出
// - 批次治理与 Steamworks 密钥类型：standard（正式发行）/ beta_override（测试覆盖）/ promo（活动多人公码）/ dev_comp（内部 QA）
// - 支持开发者与平台管理员签发、主游戏 + DLC 捆绑激活、孤儿 DLC 主体前置校验（未拥有本体不消耗激活码）
// - 两步兑换：POST /keys/preview 预览校验 -> POST /keys/redeem 原子事务入库 + 兑换凭证记录
// - 防爆破：SQLite 持久化用户/IP 失败计数锁定 + Express 限流
// - Steamworks 风格批量作废（按批次 / ID / 粘贴原码列表），支持仅禁未来兑换或追溯收回库内权限
import crypto from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { db } from "../db.js";
import { str } from "../util.js";
import {
  appSummaryDto, getActiveEntitlement, grantEntitlement,
  requireAppManager, requireGnothAdmin, requireGnothUser, resolveApp, safeJson, sha256,
} from "./auth.js";
import { openSecret, sealSecret } from "./vault.js";

export const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars，剔除 0/O/1/I
const KEY_ALPHA_MAP = new Map([...KEY_ALPHABET].map((ch, idx) => [ch, idx]));
const STD_HYPHEN_RE = /(?:^|[^A-Z0-9])([A-Z0-9]{4})[\s\-_]+([A-Z0-9]{4})[\s\-_]+([A-Z0-9]{4})[\s\-_]+([A-Z0-9]{4})(?:$|[^A-Z0-9])/i;
const STD_COMPACT_RE = /^[A-Z0-9]{16}$/i;
const STD_PARTIAL_RE = /^[A-Z0-9]{4}(?:[\s\-_]+[A-Z0-9]{4}){2}[\s\-_]+[A-Z0-9]{1,3}$/i;
const CUSTOM_CODE_RE = /^[A-Z0-9][A-Z0-9-]{2,30}[A-Z0-9]$/;
const AMBIGUOUS_RE = /[0O1I]/;

export const KEY_TYPE_LABELS = {
  standard: "正式发行码",
  beta_override: "测试 / 媒体覆盖码",
  promo: "活动公码 / 多人码",
  dev_comp: "开发者内部码",
};
const ALLOWED_KEY_TYPES = new Set(Object.keys(KEY_TYPE_LABELS));

const ATTEMPT_WINDOW_MS = 30 * 60 * 1000;
const MAX_USER_FAILS = 10;
const MAX_IP_FAILS = 30;

const keyRedeemLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 80,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "激活码请求过于频繁，请稍后再试" },
});

/** Luhn mod-32 校验位（对 15 位载荷计算第 16 位校验字符，100% 捕获单字拼写错与相邻换位错） */
export function computeCheckChar(payload15) {
  const n = KEY_ALPHABET.length;
  let factor = 2;
  let sum = 0;
  for (let i = payload15.length - 1; i >= 0; i--) {
    const codePoint = KEY_ALPHA_MAP.get(payload15[i]);
    if (codePoint === undefined) return null;
    const addend = factor * codePoint;
    sum += Math.floor(addend / n) + (addend % n);
    factor = factor === 2 ? 1 : 2;
  }
  const check = (n - (sum % n)) % n;
  return KEY_ALPHABET[check];
}

export function verifyStandardKeyBody(body16) {
  if (typeof body16 !== "string" || body16.length !== 16) return false;
  const expected = computeCheckChar(body16.slice(0, 15));
  return expected !== null && expected === body16[15];
}

export function generateStandardCdKey() {
  let payload = "";
  for (let i = 0; i < 15; i++) {
    payload += KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)];
  }
  const full = payload + computeCheckChar(payload);
  return `${full.slice(0, 4)}-${full.slice(4, 8)}-${full.slice(8, 12)}-${full.slice(12, 16)}`;
}

export function maskCdKey(plain, kind = "standard") {
  const up = str(plain).trim().toUpperCase();
  if (kind === "standard" && /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(up)) {
    return `${up.slice(0, 4)}-****-****-${up.slice(-4)}`;
  }
  if (up.length <= 6) return `${up.slice(0, 2)}***${up.slice(-1)}`;
  return `${up.slice(0, 3)}***${up.slice(-3)}`;
}

/** 智能解析用户输入（支持从粘贴文字中自动提取 XXXX-XXXX-XXXX-XXXX，也支持自定义活动码） */
export function parseKeyInput(raw) {
  const text = str(raw).trim();
  if (!text) return { ok: false, errorCode: "EMPTY_CODE", error: "请输入激活码" };

  let stdBody = null;
  const hyphenMatch = STD_HYPHEN_RE.exec(text);
  if (hyphenMatch) {
    stdBody = (hyphenMatch[1] + hyphenMatch[2] + hyphenMatch[3] + hyphenMatch[4]).toUpperCase();
  } else {
    const compact = text.toUpperCase().replace(/[\s\-_]+/g, "");
    if (STD_COMPACT_RE.test(compact) && /^[A-Z0-9\s\-_]+$/i.test(text)) {
      stdBody = compact;
    }
  }

  if (stdBody) {
    if (AMBIGUOUS_RE.test(stdBody)) {
      return {
        ok: false,
        kind: "standard",
        errorCode: "AMBIGUOUS_CHAR",
        error: "标准激活码不包含易混淆字符 0、O、1、I，请检查拼写",
      };
    }
    if (!verifyStandardKeyBody(stdBody)) {
      return {
        ok: false,
        kind: "standard",
        errorCode: "INVALID_CHECK_DIGIT",
        error: "激活码校验位不匹配，请检查是否输错或漏输字符",
      };
    }
    return {
      ok: true,
      kind: "standard",
      normalized: stdBody,
      formatted: `${stdBody.slice(0, 4)}-${stdBody.slice(4, 8)}-${stdBody.slice(8, 12)}-${stdBody.slice(12, 16)}`,
    };
  }

  if (STD_PARTIAL_RE.test(text)) {
    return {
      ok: false,
      kind: "standard",
      errorCode: "INVALID_FORMAT",
      error: "标准激活码格式应为 XXXX-XXXX-XXXX-XXXX（4 组 4 位，共 16 位字符）",
    };
  }

  const norm = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (norm.length < 4 || norm.length > 32) {
    return {
      ok: false,
      kind: "custom",
      errorCode: "INVALID_FORMAT",
      error: "激活码格式不正确（标准码为 XXXX-XXXX-XXXX-XXXX，活动码为 4–32 位字母数字）",
    };
  }
  return {
    ok: true,
    kind: "custom",
    normalized: norm,
    formatted: text.toUpperCase(),
  };
}

function ipHashOf(req) {
  return sha256(`gnoth-key-ip:${req.ip || "local"}`).slice(0, 24);
}

function checkAttemptLockout(userId, ipHash) {
  const cutoff = Date.now() - ATTEMPT_WINDOW_MS;
  const uRows = db.prepare(
    "SELECT attempted_at FROM gnoth_cdkey_attempts WHERE user_id=? AND attempted_at>? ORDER BY attempted_at ASC",
  ).all(userId, cutoff);
  if (uRows.length >= MAX_USER_FAILS) {
    const oldestRelevant = uRows[uRows.length - MAX_USER_FAILS].attempted_at;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldestRelevant + ATTEMPT_WINDOW_MS - Date.now()) / 1000));
    return { locked: true, scope: "account", retryAfterSeconds };
  }
  const iRows = db.prepare(
    "SELECT attempted_at FROM gnoth_cdkey_attempts WHERE ip_hash=? AND attempted_at>? ORDER BY attempted_at ASC",
  ).all(ipHash, cutoff);
  if (iRows.length >= MAX_IP_FAILS) {
    const oldestRelevant = iRows[iRows.length - MAX_IP_FAILS].attempted_at;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldestRelevant + ATTEMPT_WINDOW_MS - Date.now()) / 1000));
    return { locked: true, scope: "ip", retryAfterSeconds };
  }
  return { locked: false, retryAfterSeconds: 0 };
}

function recordFailedAttempt(userId, ipHash) {
  const ts = Date.now();
  db.prepare("INSERT INTO gnoth_cdkey_attempts (user_id, ip_hash, attempted_at) VALUES (?,?,?)")
    .run(userId || null, ipHash, ts);
  db.prepare("DELETE FROM gnoth_cdkey_attempts WHERE attempted_at < ?").run(ts - 24 * 3600 * 1000);
}

function clearUserAttempts(userId) {
  if (userId) db.prepare("DELETE FROM gnoth_cdkey_attempts WHERE user_id=?").run(userId);
}

function resolveBatchApps(keyRow, batchRow) {
  const mainApp = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(keyRow.app_id);
  if (!mainApp) return { mainApp: null, targetApps: [] };
  const extraIds = safeJson(batchRow?.extra_app_ids_json, []).map(Number).filter((id) => Number.isInteger(id) && id > 0 && id !== mainApp.id);
  const targetApps = [mainApp];
  const seen = new Set([mainApp.id]);
  for (const id of extraIds) {
    if (seen.has(id)) continue;
    const a = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(id);
    if (a) {
      targetApps.push(a);
      seen.add(a.id);
    }
  }
  return { mainApp, targetApps };
}

function keyStatusOf(keyRow, batchRow, now = Date.now()) {
  if (keyRow.revoked_at || batchRow?.status === "revoked") return "revoked";
  const maxUses = Math.max(1, Number(keyRow.max_uses) || 1);
  const usesCount = Number(keyRow.uses_count) || (keyRow.redeemed_at ? 1 : 0);
  if (usesCount >= maxUses) return "redeemed";
  const exp = keyRow.expires_at || batchRow?.expires_at || null;
  if (exp && exp < now) return "expired";
  if (usesCount > 0) return "partial";
  return "unused";
}

function evaluateKeyForUser(keyRow, batchRow, user) {
  const now = Date.now();
  const uid = user.id;
  const keyType = ALLOWED_KEY_TYPES.has(keyRow.key_type) ? keyRow.key_type : (batchRow?.key_type || "standard");
  const maxUses = Math.max(1, Number(keyRow.max_uses) || 1);
  const usesCount = Number(keyRow.uses_count) || (keyRow.redeemed_at ? 1 : 0);
  const expiresAt = keyRow.expires_at || batchRow?.expires_at || null;
  const { mainApp, targetApps } = resolveBatchApps(keyRow, batchRow);

  const items = targetApps.map((a) => ({
    ...appSummaryDto(a, { viewerId: uid }),
    alreadyOwned: Boolean(getActiveEntitlement(uid, a.id)),
  }));
  const toGrant = targetApps.filter((a) => !getActiveEntitlement(uid, a.id));
  const alreadyOwnedApps = targetApps.filter((a) => Boolean(getActiveEntitlement(uid, a.id)));

  const baseResult = {
    mainApp,
    targetApps,
    items,
    toGrant,
    alreadyOwnedApps,
    keyMeta: {
      hint: keyRow.code_hint,
      keyType,
      keyTypeLabel: KEY_TYPE_LABELS[keyType] || keyType,
      maxUses,
      usesCount,
      remainingUses: Math.max(0, maxUses - usesCount),
      expiresAt,
      batchName: batchRow?.name || keyRow.batch_note || "",
    },
    canRedeem: false,
    httpStatus: 200,
    blockingCode: null,
    blockingReason: "",
    missingBaseApp: null,
  };

  if (!mainApp) {
    return { ...baseResult, httpStatus: 404, blockingCode: "APP_NOT_FOUND", blockingReason: "该激活码关联的游戏已不存在" };
  }
  if (keyRow.revoked_at || batchRow?.status === "revoked") {
    const reason = keyRow.revoke_reason || batchRow?.revoke_reason || "";
    return {
      ...baseResult,
      httpStatus: 410,
      blockingCode: "KEY_REVOKED",
      blockingReason: reason ? `该激活码已被发行商作废（${reason}）` : "该激活码已被发行商作废",
    };
  }
  if (expiresAt && expiresAt < now) {
    return { ...baseResult, httpStatus: 410, blockingCode: "KEY_EXPIRED", blockingReason: "该激活码已超过有效期，无法兑换" };
  }

  const prevRedemption = db.prepare(
    "SELECT * FROM gnoth_cdkey_redemptions WHERE key_id=? AND user_id=?",
  ).get(keyRow.id, uid);
  if (prevRedemption && !prevRedemption.revoked_at) {
    return {
      ...baseResult,
      httpStatus: 409,
      blockingCode: "ALREADY_REDEEMED_BY_YOU",
      blockingReason: "你的账号已经兑换过此激活码",
    };
  }
  if (usesCount >= maxUses) {
    const when = keyRow.redeemed_at ? new Date(keyRow.redeemed_at).toLocaleDateString("zh-CN") : "";
    return {
      ...baseResult,
      httpStatus: 409,
      blockingCode: "KEY_DEPLETED",
      blockingReason: maxUses > 1
        ? "该活动激活码名额已被领完"
        : (when ? `该激活码已于 ${when} 被使用，每个激活码仅限兑换一次` : "该激活码已被使用"),
    };
  }

  if (mainApp.status === "suspended") {
    return { ...baseResult, httpStatus: 409, blockingCode: "APP_SUSPENDED", blockingReason: `《${mainApp.title}》已被下架，暂无法激活` };
  }
  const canBypassUnpublished = keyType === "beta_override" || keyType === "dev_comp"
    || user.role === "admin" || mainApp.developer_user_id === uid;
  if (mainApp.status !== "published" && !canBypassUnpublished) {
    return {
      ...baseResult,
      httpStatus: 409,
      blockingCode: "APP_UNPUBLISHED",
      blockingReason: `《${mainApp.title}》尚未正式上架，正式发行码需等待发布后再兑换（或使用测试覆盖码）`,
    };
  }

  // 孤儿 DLC 前置校验：兑换 DLC 时必须已拥有本体，或该激活码捆绑了本体
  const bundleIds = new Set(targetApps.map((a) => a.id));
  for (const a of targetApps) {
    if (a.app_type === "dlc" && a.parent_app_id) {
      const hasBase = bundleIds.has(a.parent_app_id) || Boolean(getActiveEntitlement(uid, a.parent_app_id));
      if (!hasBase) {
        const baseApp = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(a.parent_app_id);
        return {
          ...baseResult,
          httpStatus: 409,
          blockingCode: "DLC_MISSING_BASE_GAME",
          blockingReason: `兑换 DLC《${a.title}》前，当前账号需先拥有主体游戏《${baseApp ? baseApp.title : "#" + a.parent_app_id}》（激活码未被消耗）`,
          missingBaseApp: baseApp ? appSummaryDto(baseApp, { viewerId: uid }) : null,
        };
      }
    }
  }

  if (toGrant.length === 0) {
    const names = targetApps.map((a) => `《${a.title}》`).join("、");
    return {
      ...baseResult,
      httpStatus: 409,
      blockingCode: "ALREADY_OWNED",
      blockingReason: `你的游戏库中已拥有${names}，激活码未被消耗`,
    };
  }

  return { ...baseResult, canRedeem: true, httpStatus: 200 };
}

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 公共批次签发逻辑（供开发者与平台管理员复用） */
function issueKeyBatch({ app, actor, body }) {
  const keyType = ALLOWED_KEY_TYPES.has(str(body?.keyType)) ? str(body?.keyType) : "standard";
  const batchName = str(body?.batchName || body?.batchNote).trim().slice(0, 80) || `${KEY_TYPE_LABELS[keyType]}批次`;
  const customCodeRaw = str(body?.customCode).trim().toUpperCase();

  if (customCodeRaw && keyType !== "promo") {
    return { status: 400, error: "仅活动公码（promo）模式支持自定义口令" };
  }
  if (customCodeRaw) {
    if (!CUSTOM_CODE_RE.test(customCodeRaw)) {
      return { status: 400, error: "自定义活动码需为 4–32 位大写字母、数字或连字符" };
    }
    const normCustom = customCodeRaw.replace(/[^A-Z0-9]/g, "");
    if (normCustom.length === 16) {
      return { status: 400, error: "自定义活动码请避开 16 位标准激活码长度（XXXX-XXXX-XXXX-XXXX）" };
    }
    if (db.prepare("SELECT 1 FROM gnoth_cdkeys WHERE code_hash=?").get(sha256(normCustom))) {
      return { status: 409, error: `活动码「${customCodeRaw}」已被占用` };
    }
  }

  const count = customCodeRaw ? 1 : Math.max(1, Math.min(200, Math.trunc(Number(body?.count) || 5)));
  const maxUses = keyType === "promo"
    ? Math.max(1, Math.min(10000, Math.trunc(Number(body?.maxUses) || 1)))
    : 1;

  const ts = Date.now();
  let expiresAt = null;
  if (body?.expiresAt) {
    const parsedExp = Number(body.expiresAt);
    if (!Number.isFinite(parsedExp) || parsedExp <= ts + 60 * 1000) {
      return { status: 400, error: "过期时间必须晚于当前时间至少 1 分钟" };
    }
    expiresAt = Math.trunc(parsedExp);
  } else if (body?.expiresInDays) {
    const days = Number(body.expiresInDays);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) {
      return { status: 400, error: "有效天数需在 1–3650 天之间" };
    }
    expiresAt = ts + Math.round(days * 24 * 3600 * 1000);
  }

  const extraRaw = Array.isArray(body?.extraAppIds) ? body.extraAppIds : [];
  const extraAppIds = [];
  for (const rawId of extraRaw.slice(0, 10)) {
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0 || id === app.id || extraAppIds.includes(id)) continue;
    const sub = db.prepare("SELECT * FROM gnoth_apps WHERE id=?").get(id);
    if (!sub || (sub.developer_user_id !== actor.id && actor.role !== "admin")) {
      return { status: 400, error: `无权捆绑附加应用 #${id}` };
    }
    extraAppIds.push(id);
  }

  const created = [];
  const csvLines = ["code,hint,app_id,app_title,key_type,max_uses,expires_at,batch_name"];
  let batchId;
  db.exec("BEGIN IMMEDIATE");
  try {
    batchId = Number(db.prepare(`
      INSERT INTO gnoth_cdkey_batches (app_id, name, key_type, extra_app_ids_json, max_uses_per_key, total_count, expires_at, status, created_by, created_at)
      VALUES (?,?,?,?,?,?,?,'active',?,?)
    `).run(app.id, batchName, keyType, JSON.stringify(extraAppIds), maxUses, count, expiresAt, actor.id, ts).lastInsertRowid);

    const ins = db.prepare(`
      INSERT INTO gnoth_cdkeys (app_id, batch_id, code_hash, code_hint, code_enc, batch_note, key_type, max_uses, uses_count, expires_at, created_by, created_at)
      VALUES (?,?,?,?,?,?,?,?,0,?,?,?)
    `);

    for (let i = 0; i < count; i++) {
      let plain;
      let norm;
      let hint;
      if (customCodeRaw) {
        plain = customCodeRaw;
        norm = customCodeRaw.replace(/[^A-Z0-9]/g, "");
        hint = maskCdKey(plain, "custom");
      } else {
        for (let tries = 0; tries < 5; tries++) {
          plain = generateStandardCdKey();
          norm = plain.replace(/[^A-Z0-9]/g, "");
          if (!db.prepare("SELECT 1 FROM gnoth_cdkeys WHERE code_hash=?").get(sha256(norm))) break;
        }
        hint = maskCdKey(plain, "standard");
      }
      ins.run(app.id, batchId, sha256(norm), hint, sealSecret(plain, "cdkey"), batchName, keyType, maxUses, expiresAt, actor.id, ts);
      created.push(plain);
      csvLines.push([
        plain, hint, app.id, app.title, keyType, maxUses, expiresAt ? new Date(expiresAt).toISOString() : "", batchName,
      ].map(csvEscape).join(","));
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return {
    status: 201,
    payload: {
      ok: true,
      app: { id: app.id, title: app.title, slug: app.slug },
      batch: {
        id: batchId,
        appId: app.id,
        appTitle: app.title,
        name: batchName,
        keyType,
        keyTypeLabel: KEY_TYPE_LABELS[keyType],
        extraAppIds,
        maxUsesPerKey: maxUses,
        totalCount: created.length,
        expiresAt,
        createdAt: ts,
      },
      keys: created,
      csv: csvLines.join("\n"),
    },
  };
}

/** 重新导出批次明文（scopeAppId 为 null 时管理员可跨应用） */
function exportBatch(batchId, scopeAppId) {
  const batch = db.prepare("SELECT * FROM gnoth_cdkey_batches WHERE id=?").get(batchId);
  if (!batch || (scopeAppId && batch.app_id !== scopeAppId)) return { status: 404, error: "批次不存在" };
  const app = db.prepare("SELECT id, title FROM gnoth_apps WHERE id=?").get(batch.app_id);
  const rows = db.prepare("SELECT * FROM gnoth_cdkeys WHERE batch_id=? ORDER BY id ASC").all(batch.id);
  const keys = [];
  const csvLines = ["code,hint,app_id,app_title,key_type,max_uses,uses,status,expires_at,batch_name"];
  let missing = 0;
  for (const k of rows) {
    const code = openSecret(k.code_enc, "cdkey");
    if (!code) missing += 1;
    const st = keyStatusOf(k, batch);
    keys.push({ id: k.id, code: code || null, hint: k.code_hint, status: st, usesCount: Number(k.uses_count) || 0, maxUses: k.max_uses });
    const exp = k.expires_at || batch.expires_at;
    csvLines.push([
      code || "", k.code_hint, batch.app_id, app?.title || "", k.key_type, k.max_uses, Number(k.uses_count) || 0, st,
      exp ? new Date(exp).toISOString() : "", batch.name,
    ].map(csvEscape).join(","));
  }
  return {
    status: 200,
    payload: {
      batch: { id: batch.id, appId: batch.app_id, appTitle: app?.title || "", name: batch.name, keyType: batch.key_type },
      keys,
      missingPlaintext: missing,
      csv: csvLines.join("\n"),
    },
  };
}

/** 公共批量作废逻辑（scopeAppId 为 null 时允许管理员跨应用作废） */
function revokeKeys({ scopeAppId = null, body }) {
  const batchId = body?.batchId ? Number(body.batchId) : null;
  const keyIdsInput = Array.isArray(body?.keyIds) ? body.keyIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  const rawCodes = Array.isArray(body?.codes)
    ? body.codes
    : (typeof body?.codes === "string" ? body.codes.split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean) : []);
  const revokeEntitlements = Boolean(body?.revokeEntitlements);
  const reason = str(body?.reason).trim().slice(0, 120) || "发行商作废";

  if (!batchId && !keyIdsInput.length && !rawCodes.length) {
    return { status: 400, error: "请提供 batchId、keyIds 或待作废的 codes 列表" };
  }

  const targetIds = new Set();
  let unmatchedCodesCount = 0;

  if (batchId) {
    const batch = scopeAppId
      ? db.prepare("SELECT * FROM gnoth_cdkey_batches WHERE id=? AND app_id=?").get(batchId, scopeAppId)
      : db.prepare("SELECT * FROM gnoth_cdkey_batches WHERE id=?").get(batchId);
    if (!batch) return { status: 404, error: "指定批次不存在" };
    const rows = scopeAppId
      ? db.prepare("SELECT id FROM gnoth_cdkeys WHERE batch_id=? AND app_id=?").all(batchId, scopeAppId)
      : db.prepare("SELECT id FROM gnoth_cdkeys WHERE batch_id=?").all(batchId);
    for (const k of rows) targetIds.add(k.id);
  }
  for (const id of keyIdsInput) {
    const k = scopeAppId
      ? db.prepare("SELECT id FROM gnoth_cdkeys WHERE id=? AND app_id=?").get(id, scopeAppId)
      : db.prepare("SELECT id FROM gnoth_cdkeys WHERE id=?").get(id);
    if (k) targetIds.add(k.id);
  }
  for (const raw of rawCodes.slice(0, 500)) {
    const p = parseKeyInput(raw);
    if (!p.ok) {
      unmatchedCodesCount += 1;
      continue;
    }
    const k = scopeAppId
      ? db.prepare("SELECT id FROM gnoth_cdkeys WHERE code_hash=? AND app_id=?").get(sha256(p.normalized), scopeAppId)
      : db.prepare("SELECT id FROM gnoth_cdkeys WHERE code_hash=?").get(sha256(p.normalized));
    if (k) targetIds.add(k.id);
    else unmatchedCodesCount += 1;
  }

  const ts = Date.now();
  let revokedKeysCount = 0;
  let revokedEntitlementsCount = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    if (batchId) {
      db.prepare("UPDATE gnoth_cdkey_batches SET status='revoked', revoked_at=COALESCE(revoked_at, ?), revoke_reason=? WHERE id=?")
        .run(ts, reason, batchId);
    }
    const revokeKeyStmt = db.prepare("UPDATE gnoth_cdkeys SET revoked_at=?, revoke_reason=? WHERE id=? AND revoked_at IS NULL");
    const getRedsStmt = db.prepare("SELECT * FROM gnoth_cdkey_redemptions WHERE key_id=? AND revoked_at IS NULL");
    const markRedStmt = db.prepare("UPDATE gnoth_cdkey_redemptions SET revoked_at=? WHERE id=?");
    const revokeEntStmt = db.prepare(`
      UPDATE gnoth_entitlements
      SET revoked_at = ?
      WHERE user_id = ? AND app_id = ? AND revoked_at IS NULL AND source = 'cdkey' AND (order_no = ? OR order_no = '')
    `);

    for (const keyId of targetIds) {
      const resKey = revokeKeyStmt.run(ts, reason, keyId);
      if (resKey.changes) revokedKeysCount += 1;
      if (revokeEntitlements) {
        const reds = getRedsStmt.all(keyId);
        for (const red of reds) {
          markRedStmt.run(ts, red.id);
          const appIds = safeJson(red.granted_app_ids_json, [red.app_id]);
          for (const targetAppId of appIds) {
            const resEnt = revokeEntStmt.run(ts, red.user_id, targetAppId, `KEY-${keyId}`);
            revokedEntitlementsCount += resEnt.changes;
          }
        }
        if (!reds.length) {
          const legacy = db.prepare("SELECT redeemed_by, app_id FROM gnoth_cdkeys WHERE id=?").get(keyId);
          if (legacy?.redeemed_by) {
            const resEnt = revokeEntStmt.run(ts, legacy.redeemed_by, legacy.app_id, `KEY-${keyId}`);
            revokedEntitlementsCount += resEnt.changes;
          }
        }
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return {
    status: 200,
    payload: {
      ok: true,
      revokedKeysCount,
      revokedEntitlementsCount,
      unmatchedCodesCount,
      retroactive: revokeEntitlements,
    },
  };
}

function lookupKeyDto(keyRow) {
  const batchRow = keyRow.batch_id
    ? db.prepare("SELECT * FROM gnoth_cdkey_batches WHERE id=?").get(keyRow.batch_id)
    : null;
  const app = db.prepare("SELECT id, title, slug, app_type, status FROM gnoth_apps WHERE id=?").get(keyRow.app_id);
  const redemptions = db.prepare(`
    SELECT r.*, u.username, u.display_name
    FROM gnoth_cdkey_redemptions r LEFT JOIN users u ON u.id = r.user_id
    WHERE r.key_id = ? ORDER BY r.redeemed_at DESC
  `).all(keyRow.id).map((row) => ({
    id: row.id,
    userId: row.user_id,
    username: row.username || `#${row.user_id}`,
    displayName: row.display_name || row.username || "",
    grantedAppIds: safeJson(row.granted_app_ids_json, []),
    redeemedAt: row.redeemed_at,
    revoked: Boolean(row.revoked_at),
    revokedAt: row.revoked_at || null,
  }));

  const st = keyStatusOf(keyRow, batchRow);
  return {
    found: true,
    app: app ? { id: app.id, title: app.title, slug: app.slug, appType: app.app_type, status: app.status } : null,
    key: {
      id: keyRow.id,
      appId: keyRow.app_id,
      batchId: keyRow.batch_id || null,
      batchName: batchRow?.name || keyRow.batch_note || "",
      hint: keyRow.code_hint,
      keyType: keyRow.key_type,
      keyTypeLabel: KEY_TYPE_LABELS[keyRow.key_type] || keyRow.key_type,
      status: st,
      maxUses: Math.max(1, Number(keyRow.max_uses) || 1),
      usesCount: Number(keyRow.uses_count) || (keyRow.redeemed_at ? 1 : 0),
      expiresAt: keyRow.expires_at || batchRow?.expires_at || null,
      revoked: st === "revoked",
      revokedAt: keyRow.revoked_at || batchRow?.revoked_at || null,
      revokeReason: keyRow.revoke_reason || batchRow?.revoke_reason || "",
      createdAt: keyRow.created_at,
    },
    redemptions,
  };
}

export function getKeyStats() {
  const total = db.prepare("SELECT COUNT(*) c FROM gnoth_cdkeys").get().c;
  const redeemed = db.prepare("SELECT COALESCE(SUM(uses_count), 0) c FROM gnoth_cdkeys").get().c;
  const revoked = db.prepare("SELECT COUNT(*) c FROM gnoth_cdkeys WHERE revoked_at IS NOT NULL").get().c;
  const batches = db.prepare("SELECT COUNT(*) c FROM gnoth_cdkey_batches").get().c;
  return { cdkeysTotal: total, cdkeysRedeemed: redeemed, cdkeysRevoked: revoked, cdkeyBatchesTotal: batches };
}

export function createKeysRouter() {
  const r = Router();

  // ================= 玩家端：步骤 1 预览校验（不消耗激活码） =================
  r.post("/keys/preview", keyRedeemLimit, requireGnothUser("gnoth.library"), (req, res) => {
    const user = req.gnothAuth.user;
    const ipHash = ipHashOf(req);
    const lock = checkAttemptLockout(user.id, ipHash);
    if (lock.locked) {
      return res.status(429).json({
        error: `连续输入无效激活码过多，请 ${Math.ceil(lock.retryAfterSeconds / 60)} 分钟后再试`,
        errorCode: "RATE_LOCKED",
        retryAfterSeconds: lock.retryAfterSeconds,
      });
    }

    const parsed = parseKeyInput(req.body?.code || req.body?.key);
    if (!parsed.ok) {
      return res.status(400).json({ error: parsed.error, errorCode: parsed.errorCode });
    }

    const keyRow = db.prepare("SELECT * FROM gnoth_cdkeys WHERE code_hash=?").get(sha256(parsed.normalized));
    if (!keyRow) {
      recordFailedAttempt(user.id, ipHash);
      return res.status(404).json({ error: "激活码无效，请检查拼写", errorCode: "KEY_NOT_FOUND" });
    }
    const batchRow = keyRow.batch_id
      ? db.prepare("SELECT * FROM gnoth_cdkey_batches WHERE id=?").get(keyRow.batch_id)
      : null;

    const ev = evaluateKeyForUser(keyRow, batchRow, user);
    res.json({
      ok: true,
      canRedeem: ev.canRedeem,
      blockingCode: ev.blockingCode,
      blockingReason: ev.blockingReason,
      missingBaseApp: ev.missingBaseApp,
      account: {
        id: user.id,
        username: user.username,
        displayName: user.display_name || user.username,
      },
      key: ev.keyMeta,
      app: ev.mainApp ? appSummaryDto(ev.mainApp, { viewerId: user.id }) : null,
      items: ev.items,
      grantCount: ev.toGrant.length,
      alreadyOwnedCount: ev.alreadyOwnedApps.length,
    });
  });

  // ================= 玩家端：步骤 2 原子事务确认兑换 =================
  r.post("/keys/redeem", keyRedeemLimit, requireGnothUser("gnoth.library"), (req, res) => {
    const user = req.gnothAuth.user;
    const uid = user.id;
    const ipHash = ipHashOf(req);
    const lock = checkAttemptLockout(uid, ipHash);
    if (lock.locked) {
      return res.status(429).json({
        error: `连续输入无效激活码过多，请 ${Math.ceil(lock.retryAfterSeconds / 60)} 分钟后再试`,
        errorCode: "RATE_LOCKED",
        retryAfterSeconds: lock.retryAfterSeconds,
      });
    }

    const parsed = parseKeyInput(req.body?.code || req.body?.key);
    if (!parsed.ok) {
      return res.status(400).json({ error: parsed.error, errorCode: parsed.errorCode });
    }

    const hash = sha256(parsed.normalized);
    const probe = db.prepare("SELECT id FROM gnoth_cdkeys WHERE code_hash=?").get(hash);
    if (!probe) {
      recordFailedAttempt(uid, ipHash);
      return res.status(404).json({ error: "激活码无效，请检查拼写", errorCode: "KEY_NOT_FOUND" });
    }

    const ts = Date.now();
    let result;
    db.exec("BEGIN IMMEDIATE");
    try {
      const keyRow = db.prepare("SELECT * FROM gnoth_cdkeys WHERE code_hash=?").get(hash);
      const batchRow = keyRow?.batch_id
        ? db.prepare("SELECT * FROM gnoth_cdkey_batches WHERE id=?").get(keyRow.batch_id)
        : null;
      const ev = evaluateKeyForUser(keyRow, batchRow, user);
      if (!ev.canRedeem) {
        db.exec("ROLLBACK");
        return res.status(ev.httpStatus).json({
          error: ev.blockingReason,
          errorCode: ev.blockingCode,
          missingBaseApp: ev.missingBaseApp,
        });
      }

      const upd = db.prepare(`
        UPDATE gnoth_cdkeys
        SET uses_count = uses_count + 1,
            redeemed_by = CASE WHEN max_uses = 1 THEN ? ELSE redeemed_by END,
            redeemed_at = CASE WHEN uses_count + 1 >= max_uses THEN ? ELSE redeemed_at END
        WHERE id = ? AND revoked_at IS NULL AND uses_count < max_uses
      `).run(uid, ts, keyRow.id);
      if (!upd.changes) {
        db.exec("ROLLBACK");
        return res.status(409).json({ error: "该激活码已被使用", errorCode: "KEY_DEPLETED" });
      }

      const grantedIds = ev.toGrant.map((a) => a.id);
      const redId = Number(db.prepare(`
        INSERT INTO gnoth_cdkey_redemptions (key_id, batch_id, user_id, app_id, granted_app_ids_json, ip_hash, redeemed_at)
        VALUES (?,?,?,?,?,?,?)
      `).run(keyRow.id, keyRow.batch_id || null, uid, ev.mainApp.id, JSON.stringify(grantedIds), ipHash, ts).lastInsertRowid);

      const orderTag = `KEY-${keyRow.id}`;
      for (const a of ev.toGrant) {
        grantEntitlement({ userId: uid, appId: a.id, source: "cdkey", orderNo: orderTag });
      }

      db.exec("COMMIT");
      result = {
        ok: true,
        redemptionId: redId,
        key: ev.keyMeta,
        app: appSummaryDto(ev.mainApp, { viewerId: uid }),
        grantedApps: ev.toGrant.map((a) => appSummaryDto(a, { viewerId: uid })),
        skippedOwnedApps: ev.alreadyOwnedApps.map((a) => appSummaryDto(a, { viewerId: uid })),
        deepLinks: {
          install: `gnoth://install/${ev.mainApp.id}`,
          run: `gnoth://run/${ev.mainApp.id}`,
        },
      };
    } catch (err) {
      db.exec("ROLLBACK");
      if (String(err?.message || "").includes("UNIQUE")) {
        return res.status(409).json({ error: "你的账号已经兑换过此激活码", errorCode: "ALREADY_REDEEMED_BY_YOU" });
      }
      throw err;
    }

    clearUserAttempts(uid);
    res.json(result);
  });

  // ================= 玩家端：我的激活码兑换记录 =================
  r.get("/keys/history", requireGnothUser("gnoth.library"), (req, res) => {
    const uid = req.gnothAuth.user.id;
    const rows = db.prepare(`
      SELECT r.*, k.code_hint, k.key_type, k.batch_note, b.name AS batch_name,
             a.title AS app_title, a.slug AS app_slug, a.app_type, a.cover_url
      FROM gnoth_cdkey_redemptions r
      JOIN gnoth_cdkeys k ON k.id = r.key_id
      LEFT JOIN gnoth_cdkey_batches b ON b.id = r.batch_id
      LEFT JOIN gnoth_apps a ON a.id = r.app_id
      WHERE r.user_id = ?
      ORDER BY r.redeemed_at DESC, r.id DESC
      LIMIT 100
    `).all(uid);

    const history = rows.map((row) => {
      const grantedIds = safeJson(row.granted_app_ids_json, []);
      const grantedApps = grantedIds.map((id) => {
        const a = db.prepare("SELECT id, title, slug, app_type FROM gnoth_apps WHERE id=?").get(id);
        return a ? { id: a.id, title: a.title, slug: a.slug, appType: a.app_type } : null;
      }).filter(Boolean);
      return {
        id: row.id,
        hint: row.code_hint,
        keyType: row.key_type,
        keyTypeLabel: KEY_TYPE_LABELS[row.key_type] || row.key_type,
        batchName: row.batch_name || row.batch_note || "",
        app: row.app_title
          ? { id: row.app_id, title: row.app_title, slug: row.app_slug, appType: row.app_type, coverUrl: row.cover_url }
          : null,
        grantedApps,
        redeemedAt: row.redeemed_at,
        revoked: Boolean(row.revoked_at),
        revokedAt: row.revoked_at || null,
      };
    });
    res.json({ history });
  });

  // ================= 开发者后台：查询批次与密钥列表 =================
  r.get("/dev/apps/:appId/keys", requireGnothUser(), requireAppManager, (req, res) => {
    const appId = req.gnothApp.id;
    const now = Date.now();
    const filterBatchId = req.query.batchId ? Number(req.query.batchId) : null;
    const filterStatus = str(req.query.status).trim().toLowerCase();
    const q = str(req.query.q).trim().toLowerCase();
    const limit = Math.max(1, Math.min(500, Math.trunc(Number(req.query.limit) || 200)));

    const batchRows = db.prepare(`
      SELECT b.*,
             (SELECT COUNT(*) FROM gnoth_cdkeys k WHERE k.batch_id = b.id) AS keys_count,
             (SELECT COUNT(*) FROM gnoth_cdkeys k WHERE k.batch_id = b.id AND k.revoked_at IS NOT NULL) AS revoked_count,
             (SELECT COALESCE(SUM(k.uses_count), 0) FROM gnoth_cdkeys k WHERE k.batch_id = b.id) AS uses_total,
             (SELECT COALESCE(SUM(k.max_uses), 0) FROM gnoth_cdkeys k WHERE k.batch_id = b.id) AS capacity_total
      FROM gnoth_cdkey_batches b
      WHERE b.app_id = ?
      ORDER BY b.id DESC
    `).all(appId);

    const batches = batchRows.map((b) => {
      const extraIds = safeJson(b.extra_app_ids_json, []);
      const extraApps = extraIds.map((id) => {
        const a = db.prepare("SELECT id, title, app_type FROM gnoth_apps WHERE id=?").get(id);
        return a ? { id: a.id, title: a.title, appType: a.app_type } : null;
      }).filter(Boolean);
      return {
        id: b.id,
        appId: b.app_id,
        name: b.name,
        keyType: b.key_type,
        keyTypeLabel: KEY_TYPE_LABELS[b.key_type] || b.key_type,
        extraApps,
        maxUsesPerKey: b.max_uses_per_key,
        totalCount: b.keys_count || b.total_count,
        revokedCount: b.revoked_count || 0,
        usesTotal: b.uses_total || 0,
        capacityTotal: b.capacity_total || b.total_count,
        expiresAt: b.expires_at || null,
        expired: Boolean(b.expires_at && b.expires_at < now),
        status: b.status,
        revokedAt: b.revoked_at || null,
        revokeReason: b.revoke_reason || "",
        createdAt: b.created_at,
      };
    });

    const batchMap = new Map(batchRows.map((b) => [b.id, b]));
    const allKeys = db.prepare(`
      SELECT k.*, u.username AS redeemed_username
      FROM gnoth_cdkeys k LEFT JOIN users u ON u.id = k.redeemed_by
      WHERE k.app_id = ?
      ORDER BY k.id DESC
    `).all(appId);

    const summary = { total: allKeys.length, unused: 0, partial: 0, redeemed: 0, revoked: 0, expired: 0, totalRedemptions: 0 };
    const filtered = [];
    for (const k of allKeys) {
      const b = k.batch_id ? batchMap.get(k.batch_id) : null;
      const st = keyStatusOf(k, b, now);
      summary[st] = (summary[st] || 0) + 1;
      summary.totalRedemptions += Number(k.uses_count) || (k.redeemed_at ? 1 : 0);

      if (filterBatchId && k.batch_id !== filterBatchId) continue;
      if (filterStatus && st !== filterStatus) continue;
      if (q) {
        const hay = `${k.code_hint} ${k.batch_note || ""} ${b?.name || ""} ${k.redeemed_username || ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      if (filtered.length < limit) {
        filtered.push({
          id: k.id,
          batchId: k.batch_id || null,
          batchName: b?.name || k.batch_note || "",
          hint: k.code_hint,
          revealable: Boolean(k.code_enc),
          keyType: k.key_type,
          keyTypeLabel: KEY_TYPE_LABELS[k.key_type] || k.key_type,
          status: st,
          maxUses: Math.max(1, Number(k.max_uses) || 1),
          usesCount: Number(k.uses_count) || (k.redeemed_at ? 1 : 0),
          redeemed: st === "redeemed",
          redeemedBy: k.redeemed_username || null,
          redeemedAt: k.redeemed_at || null,
          expiresAt: k.expires_at || b?.expires_at || null,
          revoked: st === "revoked",
          revokedAt: k.revoked_at || b?.revoked_at || null,
          revokeReason: k.revoke_reason || b?.revoke_reason || "",
          createdAt: k.created_at,
        });
      }
    }

    res.json({ summary, batches, keys: filtered });
  });

  // ================= 开发者后台：批量签发 CD-Key 批次 =================
  r.post("/dev/apps/:appId/keys", requireGnothUser(), requireAppManager, (req, res) => {
    const out = issueKeyBatch({ app: req.gnothApp, actor: req.gnothAuth.user, body: req.body });
    if (out.error) return res.status(out.status).json({ error: out.error });
    res.status(out.status).json(out.payload);
  });

  // ================= 随时再次查看单个激活码明文 =================
  r.get("/dev/apps/:appId/keys/:keyId/code", requireGnothUser(), requireAppManager, (req, res) => {
    res.set("Cache-Control", "no-store");
    const row = db.prepare("SELECT id, code_enc FROM gnoth_cdkeys WHERE id=? AND app_id=?")
      .get(Number(req.params.keyId), req.gnothApp.id);
    if (!row) return res.status(404).json({ error: "激活码不存在" });
    const code = openSecret(row.code_enc, "cdkey");
    if (!code) return res.status(404).json({ error: "这枚激活码是旧版本签发的，只保存了哈希，无法找回明文", errorCode: "CODE_NOT_STORED" });
    res.json({ id: row.id, code });
  });

  // ================= 随时重新导出整个批次（含明文） =================
  r.get("/dev/apps/:appId/keys/batches/:batchId/export", requireGnothUser(), requireAppManager, (req, res) => {
    res.set("Cache-Control", "no-store");
    const out = exportBatch(Number(req.params.batchId), req.gnothApp.id);
    if (out.error) return res.status(out.status).json({ error: out.error });
    res.json(out.payload);
  });

  // ================= 开发者后台：客服单码查询（Steamworks Query CD Key） =================
  r.post("/dev/apps/:appId/keys/lookup", requireGnothUser(), requireAppManager, (req, res) => {
    const parsed = parseKeyInput(req.body?.code || req.body?.key);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error, errorCode: parsed.errorCode });

    const keyRow = db.prepare("SELECT * FROM gnoth_cdkeys WHERE code_hash=? AND app_id=?")
      .get(sha256(parsed.normalized), req.gnothApp.id);
    if (!keyRow) return res.json({ found: false });
    res.json(lookupKeyDto(keyRow));
  });

  // ================= 开发者后台：批量作废（Steamworks Ban Steam Keys） =================
  r.post("/dev/apps/:appId/keys/revoke", requireGnothUser(), requireAppManager, (req, res) => {
    const out = revokeKeys({ scopeAppId: req.gnothApp.id, body: req.body });
    if (out.error) return res.status(out.status).json({ error: out.error });
    res.status(out.status).json(out.payload);
  });

  // ================= 平台管理员：全站 CD-Key 发行、批次总览、全局查询与作废 =================
  r.get("/admin/keys", requireGnothUser(), requireGnothAdmin, (req, res) => {
    const now = Date.now();
    const filterAppId = req.query.appId ? Number(req.query.appId) : null;
    const batchRows = filterAppId
      ? db.prepare(`
          SELECT b.*, a.title AS app_title, a.slug AS app_slug, a.app_type,
                 u.username AS creator_username,
                 (SELECT COUNT(*) FROM gnoth_cdkeys k WHERE k.batch_id = b.id) AS keys_count,
                 (SELECT COUNT(*) FROM gnoth_cdkeys k WHERE k.batch_id = b.id AND k.revoked_at IS NOT NULL) AS revoked_count,
                 (SELECT COALESCE(SUM(k.uses_count), 0) FROM gnoth_cdkeys k WHERE k.batch_id = b.id) AS uses_total,
                 (SELECT COALESCE(SUM(k.max_uses), 0) FROM gnoth_cdkeys k WHERE k.batch_id = b.id) AS capacity_total
          FROM gnoth_cdkey_batches b
          JOIN gnoth_apps a ON a.id = b.app_id
          LEFT JOIN users u ON u.id = b.created_by
          WHERE b.app_id = ?
          ORDER BY b.id DESC LIMIT 100
        `).all(filterAppId)
      : db.prepare(`
          SELECT b.*, a.title AS app_title, a.slug AS app_slug, a.app_type,
                 u.username AS creator_username,
                 (SELECT COUNT(*) FROM gnoth_cdkeys k WHERE k.batch_id = b.id) AS keys_count,
                 (SELECT COUNT(*) FROM gnoth_cdkeys k WHERE k.batch_id = b.id AND k.revoked_at IS NOT NULL) AS revoked_count,
                 (SELECT COALESCE(SUM(k.uses_count), 0) FROM gnoth_cdkeys k WHERE k.batch_id = b.id) AS uses_total,
                 (SELECT COALESCE(SUM(k.max_uses), 0) FROM gnoth_cdkeys k WHERE k.batch_id = b.id) AS capacity_total
          FROM gnoth_cdkey_batches b
          JOIN gnoth_apps a ON a.id = b.app_id
          LEFT JOIN users u ON u.id = b.created_by
          ORDER BY b.id DESC LIMIT 100
        `).all();

    const batches = batchRows.map((b) => {
      const extraIds = safeJson(b.extra_app_ids_json, []);
      const extraApps = extraIds.map((id) => {
        const a = db.prepare("SELECT id, title, app_type FROM gnoth_apps WHERE id=?").get(id);
        return a ? { id: a.id, title: a.title, appType: a.app_type } : null;
      }).filter(Boolean);
      return {
        id: b.id,
        appId: b.app_id,
        appTitle: b.app_title,
        appSlug: b.app_slug,
        appType: b.app_type,
        creatorUsername: b.creator_username || "",
        name: b.name,
        keyType: b.key_type,
        keyTypeLabel: KEY_TYPE_LABELS[b.key_type] || b.key_type,
        extraApps,
        maxUsesPerKey: b.max_uses_per_key,
        totalCount: b.keys_count || b.total_count,
        revokedCount: b.revoked_count || 0,
        usesTotal: b.uses_total || 0,
        capacityTotal: b.capacity_total || b.total_count,
        expiresAt: b.expires_at || null,
        expired: Boolean(b.expires_at && b.expires_at < now),
        status: b.status,
        revokedAt: b.revoked_at || null,
        revokeReason: b.revoke_reason || "",
        createdAt: b.created_at,
      };
    });

    res.json({ stats: getKeyStats(), batches });
  });

  r.post("/admin/keys", requireGnothUser(), requireGnothAdmin, (req, res) => {
    const app = resolveApp(req.body?.appId);
    if (!app) return res.status(404).json({ error: "目标游戏 / 应用不存在" });
    const out = issueKeyBatch({ app, actor: req.gnothAuth.user, body: req.body });
    if (out.error) return res.status(out.status).json({ error: out.error });
    res.status(out.status).json(out.payload);
  });

  r.get("/admin/keys/batches/:batchId/export", requireGnothUser(), requireGnothAdmin, (req, res) => {
    res.set("Cache-Control", "no-store");
    const out = exportBatch(Number(req.params.batchId), null);
    if (out.error) return res.status(out.status).json({ error: out.error });
    res.json(out.payload);
  });

  r.post("/admin/keys/lookup", requireGnothUser(), requireGnothAdmin, (req, res) => {
    const parsed = parseKeyInput(req.body?.code || req.body?.key);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error, errorCode: parsed.errorCode });
    const keyRow = db.prepare("SELECT * FROM gnoth_cdkeys WHERE code_hash=?").get(sha256(parsed.normalized));
    if (!keyRow) return res.json({ found: false });
    res.json(lookupKeyDto(keyRow));
  });

  r.post("/admin/keys/revoke", requireGnothUser(), requireGnothAdmin, (req, res) => {
    const out = revokeKeys({ scopeAppId: null, body: req.body });
    if (out.error) return res.status(out.status).json({ error: out.error });
    res.status(out.status).json(out.payload);
  });

  return r;
}
