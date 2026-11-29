// GS 仓库枪战：金币商店目录与奖励规则。客户端与服务器 import 同一份，价格和规则以服务器为准。
// 只卖外观，不卖数值：所有物品都不影响伤害、射速、移动，保证对局公平。
// 金币只能靠游戏获得（对局结算 + 每日签到），不能充值——本站不涉及任何商业活动。

export const COSMETIC_SLOTS = [
  { key: "skin", label: "武器涂装", desc: "你手里三把枪的配色（自己可见）" },
  { key: "outfit", label: "作战服", desc: "对手看到的你的服装颜色" },
  { key: "crosshair", label: "准星颜色", desc: "HUD 准星的颜色" },
  { key: "title", label: "称号", desc: "显示在房间、计分板上的头衔" },
];

export const COSMETICS = [
  // 武器涂装：gun 主体 / dark 深色件 / acc 发光件
  { id: "skin_default", slot: "skin", name: "出厂灰", price: 0, gun: 0x5d6066, dark: 0x34373c, acc: 0xffb547 },
  { id: "skin_obsidian", slot: "skin", name: "曜石黑", price: 300, gun: 0x2a2b30, dark: 0x16171a, acc: 0x8b7bff },
  { id: "skin_desert", slot: "skin", name: "沙漠迷彩", price: 300, gun: 0xb59a6a, dark: 0x6e5a3a, acc: 0xffe08a },
  { id: "skin_arctic", slot: "skin", name: "极地白", price: 450, gun: 0xdfe5ea, dark: 0x9aa5ad, acc: 0x4fc3ff },
  { id: "skin_sakura", slot: "skin", name: "樱花", price: 600, gun: 0xf0b3c8, dark: 0xb56d88, acc: 0xffffff },
  { id: "skin_gold", slot: "skin", name: "鎏金", price: 1500, gun: 0xd4a640, dark: 0x8a6a1c, acc: 0xfff1b0 },
  // 作战服：suit 主色 / vest 背心
  { id: "outfit_default", slot: "outfit", name: "仓库橙", price: 0, suit: 0x8a4a2e, vest: 0x5a3a26 },
  { id: "outfit_urban", slot: "outfit", name: "城市灰", price: 400, suit: 0x5b6068, vest: 0x3a3e45 },
  { id: "outfit_forest", slot: "outfit", name: "丛林绿", price: 400, suit: 0x4b6a3a, vest: 0x34482a },
  { id: "outfit_navy", slot: "outfit", name: "海军蓝", price: 500, suit: 0x2f4a78, vest: 0x22324e },
  { id: "outfit_crimson", slot: "outfit", name: "赤红", price: 800, suit: 0x9a2b2b, vest: 0x5e1c1c },
  // 准星颜色
  { id: "ch_default", slot: "crosshair", name: "经典白", price: 0, color: "#ffffff" },
  { id: "ch_cyan", slot: "crosshair", name: "冰川青", price: 80, color: "#4fe3ff" },
  { id: "ch_lime", slot: "crosshair", name: "荧光绿", price: 80, color: "#9dff4f" },
  { id: "ch_magenta", slot: "crosshair", name: "霓虹粉", price: 120, color: "#ff5fd2" },
  { id: "ch_gold", slot: "crosshair", name: "冠军金", price: 300, color: "#ffd34d" },
  // 称号
  { id: "title_none", slot: "title", name: "不显示", price: 0, text: "" },
  { id: "title_rookie", slot: "title", name: "新兵", price: 100, text: "新兵" },
  { id: "title_veteran", slot: "title", name: "老兵", price: 400, text: "老兵" },
  { id: "title_sharpshooter", slot: "title", name: "神射手", price: 600, text: "神射手" },
  { id: "title_legend", slot: "title", name: "传奇", price: 2000, text: "传奇" },
];

export const COSMETIC_BY_ID = new Map(COSMETICS.map((c) => [c.id, c]));
export const DEFAULT_LOADOUT = { skin: "skin_default", outfit: "outfit_default", crosshair: "ch_default", title: "title_none" };

/** 对局奖励规则（服务器结算）。练习赛打机器人收益很低，防止挂机刷币 */
export const REWARDS = {
  pvp: { participation: 10, perKill: 4, win: 30 },
  practice: { participation: 2, perKill: 1, win: 8 },
  minLiveSeconds: 45,        // 对局有效时长不足 45 秒（比如开局就退）不发奖励
  leftWinFactor: 0.5,        // 对手中途离开时，胜利奖励减半
  dailyMatchCap: 800,        // 每天（北京时间）对局金币上限
  checkin: { base: 50, streakBonus: 10, maxBonus: 50 }, // 连签第 n 天额外 +10×(n-1)，最多 +50
};

/** 本地预估（结算以服务器为准） */
export function estimateMatchReward({ practice, kills, won, liveSeconds, opponentLeft }) {
  if (liveSeconds < REWARDS.minLiveSeconds) return 0;
  const r = practice ? REWARDS.practice : REWARDS.pvp;
  const winBonus = won ? Math.round(r.win * (opponentLeft ? REWARDS.leftWinFactor : 1)) : 0;
  return r.participation + Math.max(0, kills | 0) * r.perKill + winBonus;
}
