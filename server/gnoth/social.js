// Gnoth 社区与社交：好友系统、在线状态 REST、愿望单、实名已购玩家评价
import { Router } from "express";
import { db } from "../db.js";
import { getUser, str } from "../util.js";
import {
  appSummaryDto, getActiveEntitlement, requireGnothUser, resolveApp,
} from "./auth.js";
import { getUserPresence, notifyUser, setUserPresence } from "./presence.js";

const pairOf = (a, b) => (a < b ? [a, b] : [b, a]);

export function createSocialRouter() {
  const r = Router();

  // ================= 好友与实时在线状态 =================
  r.get("/friends", requireGnothUser("gnoth.social"), (req, res) => {
    const uid = req.gnothAuth.user.id;
    const rows = db.prepare(`
      SELECT f.*,
             u.id AS peer_id, u.username, u.display_name, u.bio
      FROM gnoth_friendships f
      JOIN users u ON u.id = CASE WHEN f.user_low = ? THEN f.user_high ELSE f.user_low END
      WHERE (f.user_low = ? OR f.user_high = ?) AND u.banned = 0
      ORDER BY f.updated_at DESC
    `).all(uid, uid, uid);

    const friends = [];
    const incoming = [];
    const outgoing = [];
    for (const row of rows) {
      const peer = {
        userId: row.peer_id,
        username: row.username,
        displayName: row.display_name || row.username,
        bio: row.bio || "",
        since: row.updated_at,
      };
      if (row.status === "accepted") {
        friends.push({ ...peer, presence: getUserPresence(row.peer_id) });
      } else if (row.status === "pending") {
        if (row.requester_id === uid) outgoing.push(peer);
        else incoming.push(peer);
      }
    }
    res.json({ friends, incoming, outgoing });
  });

  r.post("/friends/request", requireGnothUser("gnoth.social"), (req, res) => {
    const uid = req.gnothAuth.user.id;
    const rawTarget = str(req.body?.username || req.body?.userId).trim();
    const target = /^\d+$/.test(rawTarget)
      ? getUser(Number(rawTarget))
      : db.prepare("SELECT * FROM users WHERE username=?").get(rawTarget);
    if (!target || target.banned) return res.status(404).json({ error: "目标用户不存在" });
    if (target.id === uid) return res.status(400).json({ error: "不能添加自己为好友" });

    const [low, high] = pairOf(uid, target.id);
    const existing = db.prepare("SELECT * FROM gnoth_friendships WHERE user_low=? AND user_high=?").get(low, high);
    const ts = Date.now();
    if (existing) {
      if (existing.status === "blocked") return res.status(403).json({ error: "无法发送好友申请" });
      if (existing.status === "accepted") return res.status(409).json({ error: "你们已经是好友了" });
      if (existing.requester_id !== uid) {
        // 对方已发来申请 -> 直接互加通过
        db.prepare("UPDATE gnoth_friendships SET status='accepted', updated_at=? WHERE user_low=? AND user_high=?")
          .run(ts, low, high);
        return res.json({ ok: true, status: "accepted", peer: { userId: target.id, username: target.username } });
      }
      return res.json({ ok: true, status: "pending", peer: { userId: target.id, username: target.username } });
    }

    db.prepare(`
      INSERT INTO gnoth_friendships (user_low, user_high, requester_id, status, created_at, updated_at)
      VALUES (?,?,?,'pending',?,?)
    `).run(low, high, uid, ts, ts);
    notifyUser(target.id, {
      type: "friend_request",
      from: { userId: uid, username: req.gnothAuth.user.username, displayName: req.gnothAuth.user.display_name || req.gnothAuth.user.username },
    });
    res.status(201).json({ ok: true, status: "pending", peer: { userId: target.id, username: target.username } });
  });

  r.post("/friends/:userId/accept", requireGnothUser("gnoth.social"), (req, res) => {
    const uid = req.gnothAuth.user.id;
    const peerId = Number(req.params.userId);
    if (!Number.isInteger(peerId) || peerId <= 0 || peerId === uid) return res.status(400).json({ error: "无效的用户 ID" });
    const [low, high] = pairOf(uid, peerId);
    const row = db.prepare("SELECT * FROM gnoth_friendships WHERE user_low=? AND user_high=?").get(low, high);
    if (!row || row.status !== "pending" || row.requester_id === uid) {
      return res.status(404).json({ error: "没有待处理的好友申请" });
    }
    db.prepare("UPDATE gnoth_friendships SET status='accepted', updated_at=? WHERE user_low=? AND user_high=?")
      .run(Date.now(), low, high);
    notifyUser(peerId, {
      type: "friend_accepted",
      by: { userId: uid, username: req.gnothAuth.user.username, displayName: req.gnothAuth.user.display_name || req.gnothAuth.user.username },
    });
    res.json({ ok: true, status: "accepted" });
  });

  r.delete("/friends/:userId", requireGnothUser("gnoth.social"), (req, res) => {
    const uid = req.gnothAuth.user.id;
    const peerId = Number(req.params.userId);
    if (!Number.isInteger(peerId) || peerId <= 0) return res.status(400).json({ error: "无效的用户 ID" });
    const [low, high] = pairOf(uid, peerId);
    db.prepare("DELETE FROM gnoth_friendships WHERE user_low=? AND user_high=? AND status<>'blocked'").run(low, high);
    res.json({ ok: true });
  });

  r.post("/friends/:userId/block", requireGnothUser("gnoth.social"), (req, res) => {
    const uid = req.gnothAuth.user.id;
    const peerId = Number(req.params.userId);
    if (!Number.isInteger(peerId) || peerId <= 0 || peerId === uid) return res.status(400).json({ error: "无效的用户 ID" });
    const [low, high] = pairOf(uid, peerId);
    const ts = Date.now();
    db.prepare(`
      INSERT INTO gnoth_friendships (user_low, user_high, requester_id, status, created_at, updated_at)
      VALUES (?,?,?,'blocked',?,?)
      ON CONFLICT(user_low, user_high) DO UPDATE SET requester_id=excluded.requester_id, status='blocked', updated_at=excluded.updated_at
    `).run(low, high, uid, ts, ts);
    res.json({ ok: true, status: "blocked" });
  });

  // ================= 在线状态 REST 接口 =================
  r.get("/presence", requireGnothUser("gnoth.social"), (req, res) => {
    res.json({ presence: getUserPresence(req.gnothAuth.user.id) });
  });

  r.put("/presence", requireGnothUser("gnoth.social"), (req, res) => {
    const presence = setUserPresence(req.gnothAuth.user.id, req.body || {});
    res.json({ ok: true, presence });
  });

  // ================= 愿望单 =================
  r.get("/wishlist", requireGnothUser("gnoth.store"), (req, res) => {
    const uid = req.gnothAuth.user.id;
    const rows = db.prepare(`
      SELECT a.*, w.created_at AS wishlisted_at
      FROM gnoth_wishlists w JOIN gnoth_apps a ON a.id = w.app_id
      WHERE w.user_id=? AND a.status='published'
      ORDER BY w.created_at DESC
    `).all(uid);
    res.json({
      wishlist: rows.map((a) => ({ ...appSummaryDto(a, { viewerId: uid }), wishlistedAt: a.wishlisted_at })),
    });
  });

  r.put("/wishlist/:appId", requireGnothUser("gnoth.store"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app || app.status !== "published") return res.status(404).json({ error: "应用不存在或未上架" });
    db.prepare("INSERT OR IGNORE INTO gnoth_wishlists (user_id, app_id, created_at) VALUES (?,?,?)")
      .run(req.gnothAuth.user.id, app.id, Date.now());
    res.json({ ok: true, appId: app.id, wishlisted: true });
  });

  r.delete("/wishlist/:appId", requireGnothUser("gnoth.store"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    db.prepare("DELETE FROM gnoth_wishlists WHERE user_id=? AND app_id=?").run(req.gnothAuth.user.id, app.id);
    res.json({ ok: true, appId: app.id, wishlisted: false });
  });

  // ================= 玩家评测（仅已购/拥有者可发表） =================
  r.get("/store/apps/:appId/reviews", (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const rows = db.prepare(`
      SELECT r.*, u.username, u.display_name
      FROM gnoth_reviews r JOIN users u ON u.id = r.user_id
      WHERE r.app_id=? AND u.banned=0
      ORDER BY r.updated_at DESC LIMIT 100
    `).all(app.id);
    const total = rows.length;
    const positive = rows.filter((x) => x.recommended).length;
    res.json({
      summary: { total, positive, positivePct: total ? Math.round((positive / total) * 100) : null },
      reviews: rows.map((x) => ({
        userId: x.user_id,
        username: x.username,
        displayName: x.display_name || x.username,
        recommended: !!x.recommended,
        body: x.body,
        playtimeSeconds: x.playtime_at_review,
        createdAt: x.created_at,
        updatedAt: x.updated_at,
      })),
    });
  });

  r.put("/store/apps/:appId/reviews", requireGnothUser("gnoth.store"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app || app.status !== "published") return res.status(404).json({ error: "应用不存在或未上架" });
    const uid = req.gnothAuth.user.id;
    const ent = getActiveEntitlement(uid, app.id);
    if (!ent) return res.status(403).json({ error: "仅库中拥有该游戏的玩家可发表评测" });

    const recommended = req.body?.recommended === false || req.body?.recommended === 0 ? 0 : 1;
    const body = str(req.body?.body).trim().slice(0, 2000);
    if (body.length < 2) return res.status(400).json({ error: "评测正文至少 2 个字" });

    const ts = Date.now();
    db.prepare(`
      INSERT INTO gnoth_reviews (user_id, app_id, recommended, body, playtime_at_review, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(user_id, app_id) DO UPDATE SET
        recommended=excluded.recommended,
        body=excluded.body,
        playtime_at_review=excluded.playtime_at_review,
        updated_at=excluded.updated_at
    `).run(uid, app.id, recommended, body, ent.playtime_seconds || 0, ts, ts);
    res.json({ ok: true, recommended: !!recommended, body, playtimeSeconds: ent.playtime_seconds || 0 });
  });

  r.delete("/store/apps/:appId/reviews", requireGnothUser("gnoth.store"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    db.prepare("DELETE FROM gnoth_reviews WHERE user_id=? AND app_id=?").run(req.gnothAuth.user.id, app.id);
    res.json({ ok: true });
  });

  return r;
}
