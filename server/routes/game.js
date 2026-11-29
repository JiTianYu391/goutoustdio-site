// /api/game：GS 仓库枪战的账号、钱包、商店、签到、排行榜。对局奖励走 WebSocket，在服务器结算。
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { need, str } from "../util.js";
import * as E from "../game/economy.js";

const r = Router();
const shopLimit = rateLimit({ windowMs: 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false, message: { error: "操作太快了，请稍后再试" } });

const fail = (res, e) => {
  if (e instanceof E.EconomyError) return res.status(e.status).json({ error: e.message, code: e.code });
  console.error("[game]", e);
  return res.status(500).json({ error: "服务器错误" });
};

r.get("/catalog", (_req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.json({ slots: E.COSMETIC_SLOTS, items: E.COSMETICS, rewards: E.REWARDS });
});

r.get("/leaderboard", (_req, res) => res.json({ players: E.leaderboard(20) }));

r.get("/me", (req, res) => {
  if (!req.user) return res.json({ user: null });
  res.json({
    user: { id: req.user.id, username: req.user.username, displayName: req.user.display_name || "" },
    profile: E.getProfile(req.user.id),
  });
});

r.get("/ledger", need, (req, res) => res.json({ entries: E.ledger(req.user.id, Number(req.query.limit) || 30) }));

r.post("/checkin", need, shopLimit, (req, res) => {
  try {
    const out = E.checkin(req.user.id);
    res.json({ ...out, profile: E.getProfile(req.user.id) });
  } catch (e) { fail(res, e); }
});

r.post("/buy", need, shopLimit, (req, res) => {
  try {
    const out = E.buy(req.user.id, str(req.body?.itemId));
    res.json({ ...out, profile: E.getProfile(req.user.id) });
  } catch (e) { fail(res, e); }
});

r.post("/equip", need, shopLimit, (req, res) => {
  try {
    const loadout = E.equip(req.user.id, str(req.body?.slot), str(req.body?.itemId));
    res.json({ loadout, profile: E.getProfile(req.user.id) });
  } catch (e) { fail(res, e); }
});

export default r;
