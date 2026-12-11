// 封禁申诉：被封禁用户没有登录会话，凭登录时发的申诉会话（gs_appeal）提交和跟进申诉工单
import { Router } from "express";
import { db } from "../db.js";
import * as A from "../auth.js";
import { sendNotice } from "../mail.js";
import { str, postLimit, base, mailLater } from "../util.js";
import { STATUSES } from "./tickets.js";

const r = Router();
const COOKIE_PATH = { path: "/api/appeal" };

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
  const body = str(req.body.body).trim();
  if (body.length < 10 || body.length > 8000) return res.status(400).json({ error: "申诉说明需为 10–8000 字" });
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

r.post("/appeal/:id/messages", postLimit, (req, res) => {
  const u = req.appealUser;
  const t = db.prepare("SELECT * FROM tickets WHERE id=? AND user_id=? AND category='appeal'").get(Number(req.params.id), u.id);
  if (!t) return res.status(404).json({ error: "申诉不存在" });
  if (t.status === "closed") return res.status(400).json({ error: "这个申诉已关闭" });
  const body = str(req.body.body).trim();
  if (body.length < 1 || body.length > 8000) return res.status(400).json({ error: "内容需为 1–8000 字" });
  const now = Date.now();
  db.prepare("INSERT INTO ticket_messages (ticket_id,user_id,body,staff,created_at) VALUES (?,?,?,?,?)").run(t.id, u.id, body, 0, now);
  db.prepare("UPDATE tickets SET updated_at=?, status=? WHERE id=?").run(now, t.status === "resolved" ? "open" : t.status, t.id);
  if (process.env.ADMIN_EMAIL) mailLater(sendNotice(process.env.ADMIN_EMAIL, `[工单 #${t.id}] 申诉补充：${t.title}`,
    [body.slice(0, 1500)], { link: `${base(req)}/support/${t.id}`, linkText: "查看申诉" }));
  res.status(201).json({ ok: true });
});

r.post("/appeal/logout", (req, res) => {
  A.destroyAppealSessions(req.appealUser.id);
  res.clearCookie(A.APPEAL_COOKIE, COOKIE_PATH);
  res.json({ ok: true });
});

export default r;
