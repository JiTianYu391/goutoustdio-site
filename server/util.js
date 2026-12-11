import crypto from "node:crypto";
import rateLimit from "express-rate-limit";
import { db, siteSecret } from "./db.js";
import * as A from "./auth.js";
import { sendNotice, sendBanMail } from "./mail.js";
import { banList, countryOf } from "./geo.js";

export const HOUR = 3600 * 1000;
export const str = (v) => (typeof v === "string" ? v : "");
export const USER_RE = /^[A-Za-z0-9_一-龥-]{2,24}$/;
export const MAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
export const PAGE_RE = /^[a-z0-9-]{1,40}$/;
export const EXAM_NO_RE = /^\d{4}$/;
export const TOPICS = { pyspos: "PySpOS 版本更新", spaceos: "SpaceOS 版本更新", announce: "站点公告", replies: "有人回复我的评论" };

/** 站点地址：邮件链接、Passkey 的 origin / rpID 都以它为准 */
export const base = (req) => process.env.SITE_URL?.replace(/\/$/, "") || `${req.protocol}://${req.get("host")}`;

const lim = (windowMs, limit, error) => rateLimit({ windowMs, limit, standardHeaders: true, legacyHeaders: false, message: { error } });
export const authLimit = lim(15 * 60 * 1000, 30, "尝试次数过多，请稍后再试");
export const postLimit = lim(60 * 1000, 8, "操作太快了，请稍后再试");

export const need = (req, res, next) => (req.user ? next() : res.status(401).json({ error: "未登录" }));
export const needAdmin = (req, res, next) =>
  !req.user ? res.status(401).json({ error: "未登录" }) : req.user.role !== "admin" ? res.status(403).json({ error: "无权限" }) : next();
export const needVerified = (req, res, next) => (req.user.email_verified ? next() : res.status(403).json({ error: "请先验证邮箱" }));
/** 敏感操作：10 分钟内需确认过密码。前端收到 sudo:true 会弹出确认框后重试 */
export const needSudo = (req, res, next) =>
  req.user.sudo_until > Date.now() ? next() : res.status(403).json({ error: "请先确认密码", sudo: true });

/** 被封禁用户通过身份验证后：返回封禁信息；不是最终决定时同时发一个只能用于申诉的短期会话 */
export function banResponse(res, u) {
  const canAppeal = !u.ban_final;
  if (canAppeal) {
    res.cookie(A.APPEAL_COOKIE, A.createAppealSession(u.id), {
      httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/api/appeal", maxAge: A.APPEAL_MS,
    });
  }
  return res.status(403).json({
    error: "账号已被封禁", banned: true,
    reason: u.ban_reason || "", final: !!u.ban_final,
    appealUrl: u.ban_appeal_url || "", ref: u.ban_ref || "", appeal: canAppeal,
    policyUrl: u.ban_kind === "geo" ? GEO_POLICY_PATH : "", policyText: u.ban_kind === "geo" ? "支持的国家和地区政策" : "",
  });
}

/**
 * 浏览器语言：前端在每个请求里带 X-Client-Lang（navigator.language），没有就看 Accept-Language。
 * 只分中文和英文：zh 开头算中文，其他语言一律英文；什么都没有时返回 ""（保持原值）。
 */
export function clientLang(req) {
  const raw = str(req.get?.("x-client-lang")) || str(req.get?.("accept-language")).split(",")[0];
  const tag = raw.trim().toLowerCase();
  if (!tag || tag === "*") return "";
  return tag.startsWith("zh") ? "zh" : "en";
}
/** 记录用户语言（有变化才写库） */
export function noteLang(req, u) {
  const lang = clientLang(req);
  if (u && lang && u.lang !== lang) { db.prepare("UPDATE users SET lang=? WHERE id=?").run(lang, u.id); u.lang = lang; }
  return u;
}

// ---- 按地区自动封禁：GoutouStdio 不向中国大陆提供服务 ----
// 按访问者真实 IP（req.ip，FadeHost 反代后由 trust proxy 从 X-Forwarded-For 取）查 IP 国家库（server/geo.js）。
// 国家代码是 ISO 3166-1：香港 HK、澳门 MO、台湾 TW 各有自己的代码，不算 CN。
// GEO_BAN_COUNTRIES 默认 "CN"，设为空字符串即关闭。只看访问者 IP 所在地，不看语言、时区、字体等浏览器特征。
// 以后如果套了 Cloudflare，可设 GEO_TRUST_CF_HEADER=1 直接用它的 CF-IPCountry 头（没套时这个头可以被伪造，默认不信）。
export function visitorCountry(req) {
  if (process.env.GEO_TRUST_CF_HEADER === "1") {
    const c = str(req.get?.("cf-ipcountry")).trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(c)) return c;
  }
  return countryOf(req.ip);
}
export function geoBlocked(req) {
  const list = banList();
  if (!list.length) return "";
  const c = visitorCountry(req);
  return c && list.includes(c) ? c : "";
}
const isAdminUser = (u) => {
  const want = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  return u.role === "admin" || !!u.admin_manual || !!(want && String(u.email || "").toLowerCase() === want);
};
// 理由只写违反了哪条政策，不写具体判断依据；政策全文在 /policy#regions
export const GEO_POLICY_PATH = "/policy#regions";
export const GEO_REASON = {
  zh: "您的账户因违反我们的《支持的国家和地区政策》已被停用。",
  en: "Your account has been disabled for being in violation of our Supported Countries and Regions Policy.",
};
/**
 * 已登录（或刚通过身份验证）的用户从受限地区访问时自动封禁。管理员、已被封禁的、被管理员解封过的地区封禁账号除外。
 * 返回最新的用户行；没封禁时原样返回。
 */
export function geoAutoBan(req, u) {
  if (!u || u.banned || u.geo_exempt || !geoBlocked(req)) return u;
  const full = getUser(u.id);
  if (!full || full.banned || full.geo_exempt || isAdminUser(full)) return u;
  noteLang(req, full);
  const now = Date.now();
  const ref = `GS-${now.toString(36).toUpperCase()}-${full.id}`;
  db.prepare(`UPDATE users SET banned=1, ban_reason=?, ban_reason_en=?, ban_final=0, ban_appeal_url='', ban_ref=?, banned_at=?, banned_by=NULL, ban_kind='geo' WHERE id=?`)
    .run(GEO_REASON.zh, GEO_REASON.en, ref, now, full.id);
  db.prepare("INSERT INTO ban_events (user_id, action, reason, final, created_by, created_at) VALUES (?, 'ban', ?, 0, NULL, ?)")
    .run(full.id, `auto:geo:${geoBlocked(req)} ip=${req.ip || ""}`, now);
  A.destroyUserSessions(full.id);
  mailLater(sendBanMail(full.email, { lang: full.lang, kind: "geo", ref, appealLink: `${base(req)}/login`, policyUrl: base(req) + GEO_POLICY_PATH }));
  return getUser(full.id);
}

export const getUser = (id) => db.prepare("SELECT * FROM users WHERE id=?").get(id);
export const pubUser = (u) => ({
  id: u.id, username: u.username, email: u.email, role: u.role, displayName: u.display_name || "", bio: u.bio || "",
  examNo: u.exam_no || "", department: u.department || "",
  emailVerified: !!u.email_verified, twoFactor: !!u.totp_secret, createdAt: u.created_at,
});
/** 公开信息：不含邮箱 */
export const publicUser = (u) => ({ username: u.username, displayName: u.display_name || "", bio: u.bio || "", admin: u.role === "admin", createdAt: u.created_at });

/** 管理员 = 邮箱等于 ADMIN_EMAIL 且已验证，或后台手动授权的管理员（admin_manual=1）；条件不满足时自动降级 */
export function syncAdmin(userId) {
  const want = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const u = db.prepare("SELECT email, email_verified, role, admin_manual FROM users WHERE id=?").get(userId);
  if (!u) return;
  const byEnv = !!(want && u.email.toLowerCase() === want && u.email_verified);
  const role = (byEnv || u.admin_manual) ? "admin" : "user";
  if (role !== u.role) db.prepare("UPDATE users SET role=? WHERE id=?").run(role, userId);
}

export const mailLater = (p) => p.catch((err) => console.error("[mail]", err.message));

export function sendVerify(req, uid, email) {
  const t = A.createEmailToken(uid, "verify", 24 * HOUR);
  mailLater(sendNotice(email, "验证你的 GoutouStdio 账号邮箱", ["点击下面的按钮验证邮箱，链接 24 小时内有效。"],
    { link: `${base(req)}/verify?token=${t}`, linkText: "验证邮箱" }));
}

/** 安全提醒：密码、两步验证、Passkey 变动时通知本人 */
export function securityNotice(req, user, what) {
  mailLater(sendNotice(user.email, `安全提醒：${what}`, [
    `你的 GoutouStdio 账号 ${user.username} 刚刚${what}。`,
    `时间：${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}（北京时间）\nIP：${req.ip || "未知"}`,
    "如果这不是你本人的操作，请立即重置密码并检查登录设备。",
  ], { link: `${base(req)}/account#security`, linkText: "检查账号安全" }));
}

/** 退订链接：HMAC 签名，免登录一键退订 */
export function unsubSig(userId, topic) {
  return crypto.createHmac("sha256", siteSecret()).update(`${userId}:${topic}`).digest("base64url").slice(0, 32);
}
export const unsubLink = (req, userId, topic) => `${base(req)}/api/unsubscribe?u=${userId}&t=${topic}&s=${unsubSig(userId, topic)}`;
export const isSubscribed = (userId, topic) => !!db.prepare("SELECT 1 FROM subscriptions WHERE user_id=? AND topic=?").get(userId, topic);
