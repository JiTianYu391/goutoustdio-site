// 封禁申诉：被封禁用户没有登录会话，凭登录时发的申诉会话（gs_appeal）提交和跟进申诉工单
import { Router } from "express";
import { db } from "../db.js";
import * as A from "../auth.js";
import { sendNotice } from "../mail.js";
import { str, postLimit, base, mailLater } from "../util.js";
import { STATUSES } from "./tickets.js";

const r = Router();
const COOKIE_PATH = { path: "/api/appeal" };
export const FACTORS = {
  travel: "最近出差或在国外使用", vpn: "使用了 VPN、代理或加速器", shared: "和别人共用电脑、网络或账号",
  tools: "用了脚本、外挂检测误报的软件或第三方工具", payment: "最近的付款或退款有异常",
};

r.use("/appeal", (req, res, next) => {
  req.appealUser = A.appealUser(req.cookies?.[A.APPEAL_COOKIE]);
  if (!req.appealUser) {
    res.clearCookie(A.APPEAL_COOKIE, COOKIE_PATH);
    return res.status(401).json({ error: "申诉页面已过期，请重新登录", restart: true });
  }
  next();
});

const appeals = (uid) => db.prepare("SELECT * FROM tickets WHERE user_id=? AND category='appeal' ORDER BY id DESC").all(uid)
  .map((t) => ({
    id: t.id, title: t.title, status: t.status, statusText: STATUSES[t.status], createdAt: t.created_at, updatedAt: t.updated_at,
    messages: db.prepare("SELECT id, body, staff, created_at FROM ticket_messages WHERE ticket_id=? ORDER BY id").all(t.id)
      .map((m) => ({ id: m.id, body: m.body, staff: !!m.staff, createdAt: m.created_at })),
  }));
const openAppeal = (uid) => db.prepare("SELECT * FROM tickets WHERE user_id=? AND category='appeal' AND status IN ('open','in_progress') ORDER BY id DESC").get(uid);

r.get("/appeal", (req, res) => {
  const u = req.appealUser;
  res.json({
    user: { username: u.username, email: u.email },
    ban: { reason: u.ban_reason || "", ref: u.ban_ref || "", bannedAt: u.banned_at || 0 },
    appeals: appeals(u.id), canCreate: !openAppeal(u.id),
  });
});

r.post("/appeal", postLimit, (req, res) => {
  const u = req.appealUser;
  // 申诉表单：理由（必填）、平时用途（选填）、可能导致误判的情况（多选）；旧客户端只传 body
  const reason = str(req.body.reason || req.body.body).trim();
  const usage = str(req.body.usage).trim();
  const factors = Array.isArray(req.body.factors) ? [...new Set(req.body.factors.filter((f) => FACTORS[f]))] : [];
  if (reason.length < 10 || reason.length > 4000) return res.status(400).json({ error: "申诉理由需为 10–4000 字" });
  if (usage.length > 2000) return res.status(400).json({ error: "用途说明不能超过 2000 字" });
  const body = [
    `【申诉理由】\n${reason}`,
    usage ? `【平时用途】\n${usage}` : "",
    factors.length ? `【可能导致误判的情况】\n${factors.map((f) => "· " + FACTORS[f]).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
  const existing = openAppeal(u.id);
  if (existing) return res.status(409).json({ error: "你已有一个正在处理的申诉，可以在下面补充说明", id: existing.id });
  const now = Date.now();
  const title = `封禁申诉 · ${u.ban_ref || u.username}`;
  const id = Number(db.prepare("INSERT INTO tickets (user_id,title,category,status,created_at,updated_at) VALUES (?,?,?,?,?,?)")
    .run(u.id, title, "appeal", "open", now, now).lastInsertRowid);
  db.prepare("INSERT INTO ticket_messages (ticket_id,user_id,body,staff,created_at) VALUES (?,?,?,?,?)").run(id, u.id, body, 0, now);
  if (process.env.ADMIN_EMAIL) mailLater(sendNotice(process.env.ADMIN_EMAIL, `[工单 #${id}] ${title}`,
    [`被封禁用户 ${u.username} 提交了申诉：`, body.slice(0, 1500)], { link: `${base(req)}/support/${id}`, linkText: "处理申诉" }));
  res.status(201).json({ id });
});

// 申诉是表单：每次封禁提交一次，之后只看进度和结果，不做对话式的补充回复

r.post("/appeal/logout", (req, res) => {
  A.destroyAppealSessions(req.appealUser.id);
  res.clearCookie(A.APPEAL_COOKIE, COOKIE_PATH);
  res.json({ ok: true });
});

export default r;
