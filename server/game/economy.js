// GS 仓库枪战的金币经济：钱包、流水、商店、装备、签到、对局结算。
// 原则：
// - 所有加减币都在一个事务里写流水（game_ledger）并更新余额，余额有 CHECK >= 0 兜底
// - 对局奖励带幂等键（房间 + 局号 + 座位），同一局不会发两次
// - 奖励只由服务器在对局结束时计算，客户端上报的数据一概不信
import { db } from "../db.js";
import {
  COSMETICS, COSMETIC_BY_ID, COSMETIC_SLOTS, DEFAULT_LOADOUT, REWARDS, estimateMatchReward,
} from "../../public/game/js/cosmetics.js";

const SLOT_KEYS = new Set(COSMETIC_SLOTS.map((s) => s.key));
const now = () => Date.now();

/** 北京时间的日期，用于每日上限与签到 */
export function cnDay(ts = now()) {
  return new Date(ts + 8 * 3600e3).toISOString().slice(0, 10);
}
const prevDay = (day) => new Date(Date.parse(day + "T00:00:00Z") - 86400e3).toISOString().slice(0, 10);

class EconomyError extends Error {
  constructor(message, status = 400, code = "bad_request") { super(message); this.status = status; this.code = code; }
}

function ensureWallet(userId) {
  db.prepare("INSERT OR IGNORE INTO game_wallets (user_id, balance, loadout_json, updated_at) VALUES (?,0,'{}',?)").run(userId, now());
  return db.prepare("SELECT * FROM game_wallets WHERE user_id=?").get(userId);
}

function tx(fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** 在事务内改余额并写流水；ref 重复时返回 null（幂等） */
function applyDelta(userId, delta, reason, { ref = null, note = "" } = {}) {
  const w = ensureWallet(userId);
  if (ref && db.prepare("SELECT 1 FROM game_ledger WHERE user_id=? AND ref=?").get(userId, ref)) return null;
  const balance = w.balance + delta;
  if (balance < 0) throw new EconomyError("金币不足", 409, "insufficient_funds");
  db.prepare("UPDATE game_wallets SET balance=?, lifetime_earned=lifetime_earned+?, updated_at=? WHERE user_id=?")
    .run(balance, Math.max(0, delta), now(), userId);
  db.prepare("INSERT INTO game_ledger (user_id, delta, reason, ref, note, day, balance_after, created_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(userId, delta, reason, ref, note.slice(0, 120), cnDay(), balance, now());
  return balance;
}

function ownedSet(userId) {
  const owned = new Set(COSMETICS.filter((c) => c.price === 0).map((c) => c.id));
  for (const r of db.prepare("SELECT item_id FROM game_inventory WHERE user_id=?").all(userId)) owned.add(r.item_id);
  return owned;
}

/** 当前装备：只认自己拥有、且目录里还存在的物品，其余回落到默认 */
export function getLoadout(userId) {
  if (!userId) return { ...DEFAULT_LOADOUT };
  const w = db.prepare("SELECT loadout_json FROM game_wallets WHERE user_id=?").get(userId);
  let raw = {};
  try { raw = JSON.parse(w?.loadout_json || "{}"); } catch { /* 坏数据按默认 */ }
  const owned = ownedSet(userId);
  const out = { ...DEFAULT_LOADOUT };
  for (const slot of SLOT_KEYS) {
    const item = COSMETIC_BY_ID.get(raw[slot]);
    if (item && item.slot === slot && owned.has(item.id)) out[slot] = item.id;
  }
  return out;
}

export function matchEarnedToday(userId) {
  return db.prepare("SELECT COALESCE(SUM(delta),0) s FROM game_ledger WHERE user_id=? AND reason='match' AND day=?").get(userId, cnDay()).s;
}

export function getProfile(userId) {
  const w = ensureWallet(userId);
  const st = db.prepare("SELECT * FROM game_stats WHERE user_id=?").get(userId) || { matches: 0, wins: 0, kills: 0, deaths: 0, pvp_matches: 0, pvp_wins: 0 };
  const today = cnDay();
  return {
    balance: w.balance,
    lifetimeEarned: w.lifetime_earned,
    owned: [...ownedSet(userId)],
    loadout: getLoadout(userId),
    checkin: {
      today: w.checkin_day === today,
      streak: w.checkin_day === today || w.checkin_day === prevDay(today) ? w.checkin_streak : 0,
      next: checkinAmount(w.checkin_day === prevDay(today) ? w.checkin_streak + 1 : 1),
    },
    todayMatchCoins: matchEarnedToday(userId),
    dailyMatchCap: REWARDS.dailyMatchCap,
    stats: { matches: st.matches, wins: st.wins, kills: st.kills, deaths: st.deaths, pvpMatches: st.pvp_matches, pvpWins: st.pvp_wins },
  };
}

const checkinAmount = (streak) => REWARDS.checkin.base + Math.min(REWARDS.checkin.maxBonus, REWARDS.checkin.streakBonus * Math.max(0, streak - 1));

export function checkin(userId) {
  return tx(() => {
    const w = ensureWallet(userId);
    const today = cnDay();
    if (w.checkin_day === today) throw new EconomyError("今天已经签到过了", 409, "already_checked_in");
    const streak = w.checkin_day === prevDay(today) ? w.checkin_streak + 1 : 1;
    const amount = checkinAmount(streak);
    const balance = applyDelta(userId, amount, "checkin", { ref: `checkin:${today}`, note: `连续签到第 ${streak} 天` });
    db.prepare("UPDATE game_wallets SET checkin_day=?, checkin_streak=? WHERE user_id=?").run(today, streak, userId);
    return { amount, streak, balance };
  });
}

export function buy(userId, itemId) {
  const item = COSMETIC_BY_ID.get(String(itemId || ""));
  if (!item) throw new EconomyError("商品不存在", 404, "not_found");
  return tx(() => {
    ensureWallet(userId);
    if (item.price === 0 || db.prepare("SELECT 1 FROM game_inventory WHERE user_id=? AND item_id=?").get(userId, item.id)) {
      throw new EconomyError("已经拥有这件物品", 409, "already_owned");
    }
    const balance = applyDelta(userId, -item.price, "purchase", { ref: `buy:${item.id}`, note: `购买「${item.name}」` });
    db.prepare("INSERT INTO game_inventory (user_id, item_id, acquired_at) VALUES (?,?,?)").run(userId, item.id, now());
    return { item: item.id, balance };
  });
}

export function equip(userId, slot, itemId) {
  if (!SLOT_KEYS.has(slot)) throw new EconomyError("装备栏位不存在");
  const item = itemId ? COSMETIC_BY_ID.get(String(itemId)) : COSMETIC_BY_ID.get(DEFAULT_LOADOUT[slot]);
  if (!item || item.slot !== slot) throw new EconomyError("这件物品不能装备在该栏位");
  if (!ownedSet(userId).has(item.id)) throw new EconomyError("还没有拥有这件物品", 403, "not_owned");
  return tx(() => {
    ensureWallet(userId);
    const loadout = { ...getLoadout(userId), [slot]: item.id };
    db.prepare("UPDATE game_wallets SET loadout_json=?, updated_at=? WHERE user_id=?").run(JSON.stringify(loadout), now(), userId);
    return loadout;
  });
}

export function ledger(userId, limit = 30) {
  return db.prepare("SELECT delta, reason, note, balance_after, created_at FROM game_ledger WHERE user_id=? ORDER BY id DESC LIMIT ?")
    .all(userId, Math.max(1, Math.min(100, limit | 0)))
    .map((r) => ({ delta: r.delta, reason: r.reason, note: r.note, balanceAfter: r.balance_after, createdAt: r.created_at }));
}

export function leaderboard(limit = 20) {
  return db.prepare(`
    SELECT s.user_id, s.pvp_wins, s.pvp_matches, s.kills, s.deaths, u.username, u.display_name, w.loadout_json
    FROM game_stats s JOIN users u ON u.id = s.user_id LEFT JOIN game_wallets w ON w.user_id = s.user_id
    WHERE u.banned = 0 AND s.matches > 0
    ORDER BY s.pvp_wins DESC, s.kills DESC, s.user_id ASC LIMIT ?
  `).all(Math.max(1, Math.min(50, limit | 0))).map((r, i) => {
    const title = COSMETIC_BY_ID.get(getLoadout(r.user_id).title)?.text || "";
    return {
      rank: i + 1, username: r.username, displayName: r.display_name || "", title,
      pvpWins: r.pvp_wins, pvpMatches: r.pvp_matches, kills: r.kills, deaths: r.deaths,
    };
  });
}

/**
 * 对局结算。seats：[{ userId, kills, deaths, won }]，由房间在 endMatch 时提供。
 * 返回 Map<userId, { coins, capped, balance, breakdown }>，没有账号的座位不参与。
 */
export function settleMatch({ ref, practice, liveSeconds, opponentLeft, seats }) {
  const results = new Map();
  const ids = seats.map((s) => s.userId).filter(Boolean);
  // 自己开两个窗口打自己：不发奖励，也不计战绩
  const selfPlay = ids.length === 2 && ids[0] === ids[1];
  for (const s of seats) {
    if (!s.userId || selfPlay) continue;
    const u = db.prepare("SELECT banned FROM users WHERE id=?").get(s.userId);
    if (!u || u.banned) continue;
    const raw = estimateMatchReward({ practice, kills: s.kills, won: s.won, liveSeconds, opponentLeft: opponentLeft && s.won });
    const r = practice ? REWARDS.practice : REWARDS.pvp;
    const matchRef = `${ref}:${s.userId}`;
    const out = tx(() => {
      ensureWallet(s.userId);
      // 幂等：这一局已经结算过就什么都不做（战绩也不能重复累加）
      if (db.prepare("SELECT 1 FROM game_ledger WHERE user_id=? AND ref=?").get(s.userId, matchRef)) return null;
      // 战绩：有效对局才计（太短的对局可能是误进/秒退）
      if (liveSeconds >= REWARDS.minLiveSeconds) {
        db.prepare(`INSERT INTO game_stats (user_id, matches, wins, kills, deaths, pvp_matches, pvp_wins, updated_at) VALUES (?,1,?,?,?,?,?,?)
          ON CONFLICT(user_id) DO UPDATE SET matches=matches+1, wins=wins+excluded.wins, kills=kills+excluded.kills,
            deaths=deaths+excluded.deaths, pvp_matches=pvp_matches+excluded.pvp_matches, pvp_wins=pvp_wins+excluded.pvp_wins, updated_at=excluded.updated_at`)
          .run(s.userId, s.won ? 1 : 0, s.kills | 0, s.deaths | 0, practice ? 0 : 1, !practice && s.won ? 1 : 0, now());
      }
      const left = Math.max(0, REWARDS.dailyMatchCap - matchEarnedToday(s.userId));
      const coins = Math.min(raw, left);
      // 0 金币也记一条流水：它同时是这局的“已结算”标记
      const capNote = coins < raw ? "（今日对局金币已达上限）" : "";
      const balance = applyDelta(s.userId, coins, "match", {
        ref: matchRef,
        note: `${practice ? "练习赛" : "对战"}${s.won ? "胜利" : "结束"} · 击杀 ${s.kills}${capNote}`,
      });
      return {
        coins,
        capped: coins < raw,
        balance,
        breakdown: liveSeconds < REWARDS.minLiveSeconds ? [] : [
          { label: "参与", coins: r.participation },
          { label: `击杀 ×${s.kills}`, coins: (s.kills | 0) * r.perKill },
          ...(s.won ? [{ label: opponentLeft ? "胜利（对手离开，减半）" : "胜利", coins: Math.round(r.win * (opponentLeft ? REWARDS.leftWinFactor : 1)) }] : []),
        ],
        tooShort: liveSeconds < REWARDS.minLiveSeconds,
      };
    });
    if (out) results.set(s.userId, out);
  }
  return results;
}

export { EconomyError, COSMETICS, COSMETIC_SLOTS, REWARDS };
