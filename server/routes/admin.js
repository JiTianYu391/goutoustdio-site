// 管理后台：概览、用户（搜索 / 封禁）、评论审核、版本更新群发
import { Router } from "express";
import { db } from "../db.js";
import * as A from "../auth.js";
import { sendNotice, sendBanMail, sendUnbanMail } from "../mail.js";
import { str, TOPICS, needAdmin, base, unsubLink, visitorCountry, geoBlocked, GEO_POLICY_PATH } from "../util.js";
import { geoStatus } from "../geo.js";

const r = Router();
r.use(needAdmin);
const DAY = 24 * 3600 * 1000;
const count = (sql, ...a) => db.prepare(sql).get(...a).c;

r.get("/stats", (_req, res) => {
  const since = Date.now() - 14 * DAY;
  const reg = db.prepare("SELECT created_at FROM users WHERE created_at>?").all(since);
  const days = Array.from({ length: 14 }, (_, i) => {
    const start = new Date(Date.now() - (13 - i) * DAY); start.setHours(0, 0, 0, 0);
    const s = start.getTime(), e = s + DAY;
    return { date: start.toISOString().slice(5, 10), users: reg.filter((u) => u.created_at >= s && u.created_at < e).length };
  });
  res.json({
    users: count("SELECT COUNT(*) c FROM users"), verified: count("SELECT COUNT(*) c FROM users WHERE email_verified=1"),
    banned: count("SELECT COUNT(*) c FROM users WHERE banned=1"), twoFactor: count("SELECT COUNT(*) c FROM users WHERE totp_secret IS NOT NULL"),
    passkeys: count("SELECT COUNT(*) c FROM passkeys"), comments: count("SELECT COUNT(*) c FROM comments"),
    commentsWeek: count("SELECT COUNT(*) c FROM comments WHERE created_at>?", Date.now() - 7 * DAY),
    ticketsOpen: count("SELECT COUNT(*) c FROM tickets WHERE status IN ('open','in_progress')"),
    subscribers: Object.fromEntries(Object.keys(TOPICS).map((t) => [t, count("SELECT COUNT(*) c FROM subscriptions s JOIN users u ON u.id=s.user_id WHERE s.topic=? AND u.email_verified=1 AND u.banned=0", t)])),
    registrations: days, topics: TOPICS,
  });
});

r.get("/users", (req, res) => {
  const q = `%${str(req.query.q).trim()}%`;
  const users = db.prepare(`SELECT u.*, (SELECT COUNT(*) FROM comments c WHERE c.user_id=u.id) AS comments,
      (SELECT MAX(last_seen) FROM sessions s WHERE s.user_id=u.id) AS last_seen
    FROM users u WHERE u.username LIKE ? OR u.email LIKE ? OR u.display_name LIKE ? OR u.exam_no LIKE ? ORDER BY u.id DESC LIMIT 200`).all(q, q, q, q);
  res.json({ users: users.map((u) => ({ id: u.id, username: u.username, displayName: u.display_name, email: u.email, role: u.role,
    examNo: u.exam_no || "", department: u.department || "",
    emailVerified: !!u.email_verified, banned: !!u.banned, lang: u.lang || "", geoExempt: !!u.geo_exempt, banKind: u.ban_kind || "", banReason: u.ban_reason, banReasonEn: u.ban_reason_en || "",
    banFinal: !!u.ban_final, banAppealUrl: u.ban_appeal_url || "", banRef: u.ban_ref || "",
    bannedAt: u.banned_at || 0, twoFactor: !!u.totp_secret,
    comments: u.comments, lastSeen: u.last_seen, createdAt: u.created_at })) });
});

r.post("/users/:id/ban", (req, res) => {
  const u = db.prepare("SELECT * FROM users WHERE id=?").get(Number(req.params.id));
  if (!u) return res.status(404).json({ error: "用户不存在" });
  if (u.role === "admin") return res.status(400).json({ error: "不能封禁管理员" });

  const banned = !!req.body.banned;
  if (!banned) {
    if (!u.banned) return res.json({ ok: true, ref: "", emailed: false });
    const now = Date.now();
    // 封禁以来是否提交过申诉：决定邮件里写"收到您的申诉后"还是"经过进一步审查"
    const appeals = db.prepare("SELECT id, status FROM tickets WHERE user_id=? AND category='appeal' AND created_at>=?").all(u.id, u.banned_at || 0);
    // 地区自动封禁被管理员解封：说明核实过不在受限地区（比如只是网络线路经过），以后不再自动封禁
    const geoExempt = u.ban_kind === "geo" ? 1 : u.geo_exempt;
    db.prepare(`UPDATE users SET banned=0, ban_reason='', ban_reason_en='', ban_final=0, ban_appeal_url='', ban_ref='', banned_at=0, banned_by=NULL, ban_kind='', geo_exempt=? WHERE id=?`).run(geoExempt, u.id);
    db.prepare("INSERT INTO ban_events (user_id, action, reason, final, created_by, created_at) VALUES (?, 'unban', '', 0, ?, ?)")
      .run(u.id, req.user.id, now);
    A.destroyAppealSessions(u.id);
    // 还开着的申诉工单：留一条记录并标记为已解决，用户登录后能在工单里看到
    for (const t of appeals.filter((t) => t.status === "open" || t.status === "in_progress")) {
      db.prepare("INSERT INTO ticket_messages (ticket_id,user_id,body,staff,created_at) VALUES (?,?,?,?,?)")
        .run(t.id, req.user.id, u.lang === "en" ? "We have reviewed your appeal and reinstated your account. You can sign in again now." : "经过审查，我们已恢复你的账户，现在可以正常登录了。", 1, now);
      db.prepare("UPDATE tickets SET status='resolved', updated_at=? WHERE id=?").run(now, t.id);
    }
    const emailed = !!req.body.sendEmail;
    if (emailed) {
      sendUnbanMail(u.email, { lang: u.lang, kind: u.ban_kind, ref: u.ban_ref, bannedAt: u.banned_at, appealed: appeals.length > 0,
        policyUrl: u.ban_kind === "geo" ? base(req) + GEO_POLICY_PATH : process.env.USAGE_POLICY_URL || base(req) + "/policy/conduct" })
        .catch((err) => console.warn("[admin] 解封邮件发送失败：", err.message));
    }
    return res.json({ ok: true, ref: u.ban_ref || "", emailed, appealed: appeals.length > 0 });
  }

  const reason = str(req.body.reason).trim().slice(0, 4000);
  if (!reason) return res.status(400).json({ error: "请填写封禁理由" });
  const reasonEn = str(req.body.reasonEn).trim().slice(0, 4000);
  const final = req.body.final ? 1 : 0;
  let appealUrl = str(req.body.appealUrl).trim().slice(0, 500);
  if (appealUrl && !/^https?:\/\//.test(appealUrl) && !/^\//.test(appealUrl)) {
    return res.status(400).json({ error: "申诉链接需以 http(s):// 或 / 开头" });
  }
  const ref = u.ban_ref || `GS-${Date.now().toString(36).toUpperCase()}-${u.id}`;
  db.prepare(`UPDATE users SET banned=1, ban_reason=?, ban_reason_en=?, ban_final=?, ban_appeal_url=?, ban_ref=?, banned_at=?, banned_by=?, ban_kind='' WHERE id=?`)
    .run(reason, reasonEn, final, appealUrl, ref, Date.now(), req.user.id, u.id);
  db.prepare("INSERT INTO ban_events (user_id, action, reason, final, created_by, created_at) VALUES (?, 'ban', ?, ?, ?, ?)")
    .run(u.id, reason, final, req.user.id, Date.now());
  A.destroyUserSessions(u.id);

  if (req.body.sendEmail) {
    const site = (process.env.SITE_URL || "").replace(/\/$/, "");
    // 站内申诉都在封禁页完成：用被封禁的账号登录后，封禁页会引导到申诉表单
    const appealLink = /^https?:\/\//.test(appealUrl) ? appealUrl : site + "/login";
    sendBanMail(u.email, { lang: u.lang, reason, reasonEn, final: !!final, ref, appealLink,
      policyUrl: process.env.USAGE_POLICY_URL || base(req) + "/policy/conduct" })
      .catch((err) => console.warn("[admin] 封禁邮件发送失败：", err.message));
  }
  res.json({ ok: true, ref });
});

// 地区封禁自检：看服务器拿到的访问者 IP、查到的国家和 IP 库状态（用来确认 FadeHost 反代传过来的是真实 IP）
r.get("/geo", (req, res) => {
  res.json({ ip: req.ip || "", forwardedFor: req.get("x-forwarded-for") || "", country: visitorCountry(req), blocked: !!geoBlocked(req),
    banCountries: (process.env.GEO_BAN_COUNTRIES ?? "CN"), db: geoStatus() });
});

r.get("/comments", (req, res) => {
  const q = `%${str(req.query.q).trim()}%`;
  const rows = db.prepare(`SELECT c.id, c.page, c.body, c.created_at, c.parent_id, u.username, u.display_name, u.banned,
      (SELECT COUNT(*) FROM comment_likes l WHERE l.comment_id=c.id) AS likes
    FROM comments c JOIN users u ON u.id=c.user_id WHERE c.body LIKE ? OR u.username LIKE ? OR c.page LIKE ? ORDER BY c.id DESC LIMIT 200`).all(q, q, q);
  res.json({ comments: rows.map((c) => ({ id: c.id, page: c.page, body: c.body, createdAt: c.created_at, reply: !!c.parent_id, likes: c.likes,
    author: { username: c.username, name: c.display_name || c.username, banned: !!c.banned } })) });
});

// ---- 群发：版本更新 / 公告。逐封发送并控制速率，避免触发邮箱服务商限流 ----
r.get("/broadcasts", (_req, res) => {
  res.json({ broadcasts: db.prepare("SELECT * FROM broadcasts ORDER BY id DESC LIMIT 50").all()
    .map((b) => ({ id: b.id, topic: b.topic, subject: b.subject, recipients: b.recipients, sent: b.sent, createdAt: b.created_at })), topics: TOPICS });
});

r.post("/broadcasts", (req, res) => {
  const topic = str(req.body.topic), subject = str(req.body.subject).trim(), body = str(req.body.body).trim(), link = str(req.body.link).trim();
  if (!["pyspos", "spaceos", "announce"].includes(topic)) return res.status(400).json({ error: "请选择订阅主题" });
  if (subject.length < 2 || subject.length > 120) return res.status(400).json({ error: "标题需为 2–120 字" });
  if (body.length < 2 || body.length > 5000) return res.status(400).json({ error: "正文需为 2–5000 字" });
  if (link && !/^https?:\/\//.test(link)) return res.status(400).json({ error: "链接需以 http(s):// 开头" });
  const to = db.prepare(`SELECT u.id, u.email FROM subscriptions s JOIN users u ON u.id=s.user_id
    WHERE s.topic=? AND u.email_verified=1 AND u.banned=0`).all(topic);
  if (req.body.dryRun) return res.json({ recipients: to.length });
  const id = Number(db.prepare("INSERT INTO broadcasts (topic,subject,body,link,recipients,created_by,created_at) VALUES (?,?,?,?,?,?,?)")
    .run(topic, subject, body, link, to.length, req.user.id, Date.now()).lastInsertRowid);
  (async () => {
    let sent = 0;
    for (const u of to) {
      try {
        await sendNotice(u.email, subject, body.split(/\n{2,}/), { link: link || base(req), linkText: link ? "查看详情" : "访问 GoutouStdio", unsubscribe: unsubLink(req, u.id, topic) });
        db.prepare("UPDATE broadcasts SET sent=? WHERE id=?").run(++sent, id);
      } catch (err) { console.error("[broadcast]", u.email, err.message); }
      await new Promise((ok) => setTimeout(ok, 1500));
    }
  })();
  res.status(202).json({ id, recipients: to.length });
});

export default r;
