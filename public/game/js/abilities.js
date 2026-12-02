// 技能系统：客户端与服务器共用（不依赖浏览器或 Node 专有 API）。
//
// 参考的成熟做法：
// - 虚幻引擎 Gameplay Ability System（GAS）：技能定义数据化；施放 = 检查（CanActivate）→ 提交消耗与冷却（Commit）
//   → 施加效果（Gameplay Effect）；效果有持续时间；能预测的只预测激活、冷却和位移，周期效果与伤害由服务器结算。
// - 《守望先锋》的大招充能：随时间被动充能 + 按造成的伤害充能，大招持续期间不充能，死亡不清空；
//   满了有提示，开大时双方都有明显的声音和画面提示（可读性、有反制空间）。
// - 《无畏契约》的大招点数：击杀、阵亡都给点数，落后的一方也能攒出大招。
// - 英雄射击游戏的常见配置：一个位移、一个保命、一个信息技能，再加一个改变战局的大招。
//
// 这套技能（1v1 对枪向）：
//   Q 冲刺：两层充能的短距离冲刺
//   E 回溯：回到 2.5 秒前的位置，生命值取那时和现在的较高者（保命 + 拉开距离）
//   F 侦测：40 米内的对手位置被标出 4 秒，穿墙可见；对手会收到“被侦测”提示
//   X 大招·超载：8 秒内射速 +40%、不耗子弹、移速 +20%，立刻装满弹匣并获得 50 护盾
//
// 网络：服务器权威。冲刺在 stepPlayer 里逐帧推进，可预测、可对账回放；回溯只由服务器执行，客户端靠对账瞬移；
// 超载的移速和射速两边都按 fx.od 计算。

import { KEY, WEAPONS, clamp } from "./shared.js";

export const ABILITIES = {
  dash: {
    id: "dash",
    index: 1,
    key: "Q",
    code: "KeyQ",
    name: "冲刺",
    desc: "朝移动方向快速冲出一段距离",
    charges: 2,
    cooldown: 6,        // 每层充能的恢复时间（秒）
    duration: 0.17,     // 冲刺持续时间
    speed: 15.5,        // 冲刺水平速度（米 / 秒）
    exitSpeed: 6.2,     // 冲刺结束后水平速度上限，避免空中飞太远
  },
  rewind: {
    id: "rewind",
    index: 2,
    key: "E",
    code: "KeyE",
    name: "回溯",
    desc: "回到 2.5 秒前的位置，生命值取那时和现在的较高者",
    charges: 1,
    cooldown: 16,
    back: 2.5,          // 回到多少秒以前
    minTrail: 0.5,      // 至少记录了这么久才能用（刚重生不能回溯）
  },
  scan: {
    id: "scan",
    index: 3,
    key: "F",
    code: "KeyF",
    name: "侦测",
    desc: "标出 40 米内对手的位置 4 秒，穿墙可见，对手会收到提示",
    charges: 1,
    cooldown: 22,
    range: 40,
    reveal: 4,
  },
  overdrive: {
    id: "overdrive",
    index: 4,
    key: "X",
    code: "KeyX",
    name: "超载",
    desc: "大招：8 秒内射速 +40%、不耗子弹、移速 +20%，并获得 50 护盾",
    ultimate: true,
    charges: 1,
    cooldown: 0,
    duration: 8,
    fireRate: 1.4,
    moveSpeed: 1.2,
    shield: 50,
  },
};

export const ABILITY_ORDER = ["dash", "rewind", "scan", "overdrive"];
export const BASIC_ABILITIES = ABILITY_ORDER.filter((id) => !ABILITIES[id].ultimate);
export const ABILITY_BY_INDEX = [null, "dash", "rewind", "scan", "overdrive"];
// 全局施放间隔：防止一帧里连按两个技能，也防止网络抖动时同一次按键被处理两次。
export const ABILITY_LOCKOUT = 0.25;

// 大招充能（百分比）：被动 + 伤害 + 击杀 / 阵亡。按 1v1 节奏调：大约两次击杀或 100 秒左右一次大招。
export const ULT = {
  max: 100,
  // 数值按 10 杀一局约 3~4 分钟调：每人一局大约能开 2~3 次大招。
  passive: 0.5,       // 每秒（只靠被动约 200 秒充满）
  perDamage: 0.12,    // 每造成 1 点伤害（打在护盾上减半，参考《守望先锋》打额外生命的规则）
  kill: 8,            // 击杀（参考《无畏契约》击杀 / 阵亡都给大招点）
  death: 5,           // 阵亡，给落后的一方一点补偿
};

const TRAIL_HZ = 30;
const TRAIL_LEN = Math.ceil(ABILITIES.rewind.back * TRAIL_HZ) + 2;

export function createAbilityState() {
  const ab = { lock: 0 };
  for (const id of BASIC_ABILITIES) ab[id] = { ch: ABILITIES[id].charges, cd: 0 };
  return ab;
}

export function createEffectState() {
  return { dash: 0, dashX: 0, dashZ: 0, dashEnding: false, od: 0, shield: 0, shieldHp: 0 };
}

/** 重生 / 开局：技能冷却和效果全部重置。keepUlt=true 时保留大招充能（重生时保留，开新局清零）。 */
export function resetAbilities(p, keepUlt = false) {
  p.ab = createAbilityState();
  p.fx = createEffectState();
  if (!keepUlt || !Number.isFinite(p.ult)) p.ult = 0;
  if (p.trail) p.trail.n = 0;
}

export function clearEffects(p) {
  if (!p.fx) p.fx = createEffectState();
  const fx = p.fx;
  fx.dash = 0;
  fx.dashEnding = false;
  fx.od = 0;
  fx.shield = 0;
  fx.shieldHp = 0;
  if (p.trail) p.trail.n = 0;
}

export function abilityIdFromIndex(index) {
  return ABILITY_BY_INDEX[index | 0] || null;
}

// ---- 回溯轨迹：固定长度环形缓冲，预分配，记录时不产生垃圾 ----
function createTrail() {
  const buf = [];
  for (let i = 0; i < TRAIL_LEN; i++) buf.push({ x: 0, y: 0, z: 0, hp: 0, crouch: false });
  return { buf, head: 0, n: 0 };
}

/** 服务器每 tick 记录一次（客户端不记录，所以客户端不预测回溯的位置）。 */
export function recordTrail(p) {
  if (!p.trail) p.trail = createTrail();
  const t = p.trail;
  const e = t.buf[t.head];
  e.x = p.x;
  e.y = p.y;
  e.z = p.z;
  e.hp = p.hp;
  e.crouch = !!p.crouch;
  t.head = (t.head + 1) % TRAIL_LEN;
  if (t.n < TRAIL_LEN) t.n++;
}

/** 取约 back 秒前的记录（记录不够长时取最早的一条）。 */
export function trailPoint(p, back = ABILITIES.rewind.back) {
  const t = p.trail;
  if (!t || !t.n) return null;
  const steps = Math.min(t.n - 1, Math.round(back * TRAIL_HZ));
  const idx = (t.head - 1 - steps + TRAIL_LEN * 2) % TRAIL_LEN;
  return t.buf[idx];
}

/** 返回不能施放的原因；能施放返回 null。 */
export function abilityBlockReason(p, id) {
  const def = ABILITIES[id];
  if (!def) return "unknown";
  if (!p || p.alive === false) return "dead";
  if (!p.ab) resetAbilities(p);
  if (p.ab.lock > 0) return "lockout";
  if (def.ultimate) {
    if (p.fx?.od > 0) return "active";
    if ((p.ult || 0) < ULT.max) return "charging";
    return null;
  }
  const st = p.ab[id];
  if (st.ch <= 0) return "cooldown";
  // 回溯：服务器有轨迹时才检查长度（客户端没有轨迹，交给服务器判断）
  if (id === "rewind" && p.trail && p.trail.n < def.minTrail * TRAIL_HZ) return "trail";
  return null;
}

export function canActivate(p, id) {
  return abilityBlockReason(p, id) === null;
}

// 移动方向：和 stepPlayer 的 wish 方向同一套算法；没按方向键时朝视线水平方向。
export function dashDirection(yaw, keys) {
  keys = (keys | 0) >>> 0;
  const fwd = ((keys & KEY.FORWARD) ? 1 : 0) - ((keys & KEY.BACK) ? 1 : 0);
  const strafe = ((keys & KEY.RIGHT) ? 1 : 0) - ((keys & KEY.LEFT) ? 1 : 0);
  const sy = Math.sin(yaw);
  const cy = Math.cos(yaw);
  let x = -sy;
  let z = -cy;
  if (fwd || strafe) {
    x = -sy * fwd + cy * strafe;
    z = -cy * fwd - sy * strafe;
  }
  const len = Math.hypot(x, z) || 1;
  return { x: x / len, z: z / len };
}

/** 开始冲刺（施加效果）。客户端对账回放时也调用它，所以只依赖参数。 */
export function startDash(p, dx, dz) {
  const def = ABILITIES.dash;
  if (!p.fx) p.fx = createEffectState();
  p.fx.dash = def.duration;
  p.fx.dashX = dx;
  p.fx.dashZ = dz;
  p.fx.dashEnding = false;
  if (p.crouch) p.crouch = false;
}

/** 超载开启时装满所有枪的弹匣（不扣备弹），并取消换弹。 */
function refillMagazines(p) {
  if (!p.ammo) return;
  for (const id of Object.keys(p.ammo)) {
    const w = WEAPONS[id];
    if (w) p.ammo[id].mag = w.mag;
  }
  if ("reloadEnd" in p) p.reloadEnd = 0;
  if ("reloadLeft" in p) p.reloadLeft = 0;
}

/**
 * 施放技能：检查 → 提交（扣充能 / 冷却 / 大招充能）→ 施加效果。
 * input 用到 keys / yaw（冲刺方向）。opts.enemy：侦测的目标（服务器传）。
 * 成功返回事件对象，失败返回 null。
 */
export function activateAbility(p, id, input = {}, opts = {}) {
  if (abilityBlockReason(p, id) !== null) return null;
  const def = ABILITIES[id];
  // commit
  if (def.ultimate) {
    p.ult = 0;
  } else {
    const st = p.ab[id];
    st.ch--;
    if (st.cd <= 0) st.cd = def.cooldown;
  }
  p.ab.lock = ABILITY_LOCKOUT;
  // apply
  const fx = p.fx || (p.fx = createEffectState());
  const ev = { type: "ability", by: p.slot, id };
  if (id === "dash") {
    const yaw = Number.isFinite(input.yaw) ? input.yaw : p.yaw;
    const dir = dashDirection(yaw, input.keys);
    startDash(p, dir.x, dir.z);
    ev.dir = [+dir.x.toFixed(3), +dir.z.toFixed(3)];
  } else if (id === "rewind") {
    const back = trailPoint(p);
    if (back) {
      ev.from = [+p.x.toFixed(3), +p.y.toFixed(3), +p.z.toFixed(3)];
      p.x = back.x;
      p.y = back.y;
      p.z = back.z;
      p.crouch = back.crouch;
      p.vx = 0;
      p.vy = 0;
      p.vz = 0;
      p.hp = Math.max(p.hp, back.hp);
      fx.dash = 0;
      fx.dashEnding = false;
      p.trail.n = 0; // 回溯后重新记录，不能连着往回跳
      ev.to = [+p.x.toFixed(3), +p.y.toFixed(3), +p.z.toFixed(3)];
      ev.hp = Math.ceil(p.hp);
    }
  } else if (id === "scan") {
    const enemy = opts.enemy;
    if (enemy && enemy.alive !== false) {
      const d = Math.hypot(enemy.x - p.x, enemy.z - p.z);
      ev.target = enemy.slot;
      ev.hit = d <= def.range;
      ev.reveal = ev.hit ? def.reveal : 0;
    }
  } else if (id === "overdrive") {
    fx.od = def.duration;
    fx.shield = def.duration;
    fx.shieldHp = def.shield;
    refillMagazines(p);
  }
  return ev;
}

/** 大招充能。超载期间不充能（参考《守望先锋》：大招持续期间不充能）。返回是否刚好充满。 */
export function addUltCharge(p, amount) {
  if (!(amount > 0) || p.fx?.od > 0) return false;
  const before = p.ult || 0;
  if (before >= ULT.max) return false;
  p.ult = Math.min(ULT.max, before + amount);
  return p.ult >= ULT.max;
}

/**
 * 每帧推进冷却和持续效果（冲刺除外，冲刺在 stepPlayer 里推进）。
 * authoritative=true 是服务器：会被动充大招。客户端只走计时。
 * 返回本帧发生的事件名数组（"ready:<id>" / "ult_ready" / "od_end" / "shield_end"），没事件时返回空数组常量。
 */
const NO_EVENTS = Object.freeze([]);
export function tickAbilities(p, dt, authoritative = true) {
  if (!p.ab) resetAbilities(p);
  let events = NO_EVENTS;
  const push = (e) => {
    if (events === NO_EVENTS) events = [];
    events.push(e);
  };
  const ab = p.ab;
  if (ab.lock > 0) ab.lock = Math.max(0, ab.lock - dt);
  for (let i = 0; i < BASIC_ABILITIES.length; i++) {
    const id = BASIC_ABILITIES[i];
    const def = ABILITIES[id];
    const st = ab[id];
    if (st.ch >= def.charges) {
      st.cd = 0;
      continue;
    }
    st.cd -= dt;
    if (st.cd <= 0) {
      st.ch++;
      st.cd = st.ch < def.charges ? st.cd + def.cooldown : 0;
      push(`ready:${id}`);
    }
  }

  const fx = p.fx;
  if (authoritative && p.alive !== false && addUltCharge(p, ULT.passive * dt)) push("ult_ready");
  if (fx.od > 0) {
    fx.od -= dt;
    if (fx.od <= 0) {
      fx.od = 0;
      push("od_end");
    }
  }
  if (fx.shield > 0) {
    fx.shield -= dt;
    if (fx.shield <= 0 || fx.shieldHp <= 0) {
      fx.shield = 0;
      fx.shieldHp = 0;
      push("shield_end");
    }
  }
  return events;
}

/**
 * 伤害结算：护盾先吸收，剩下的扣生命值。返回 { hpDamage, absorbed }，生命值本身由调用方扣。
 */
export function absorbDamage(p, dmg) {
  const fx = p.fx;
  let absorbed = 0;
  if (fx && fx.shield > 0 && fx.shieldHp > 0) {
    absorbed = Math.min(fx.shieldHp, dmg);
    fx.shieldHp -= absorbed;
    if (fx.shieldHp <= 0) {
      fx.shieldHp = 0;
      fx.shield = 0;
    }
  }
  return { hpDamage: dmg - absorbed, absorbed };
}

/** 射击间隔（超载时变快）。服务器 tryFire 和客户端预测开火共用。 */
export function fireInterval(p, weapon) {
  return p.fx?.od > 0 ? weapon.interval / ABILITIES.overdrive.fireRate : weapon.interval;
}

/** 开一枪要不要扣子弹（超载时不扣）。 */
export function consumesAmmo(p) {
  return !(p.fx?.od > 0);
}

/** 移速倍率：stepPlayer 调用。 */
export function moveMultiplier(p) {
  return p.fx?.od > 0 ? ABILITIES.overdrive.moveSpeed : 1;
}

/** 冲刺期间的水平速度覆盖：stepPlayer 调用。返回 true 表示本帧由冲刺接管水平速度。 */
export function applyDashVelocity(p, dt) {
  const fx = p.fx;
  if (!fx || !(fx.dash > 0)) return false;
  const def = ABILITIES.dash;
  p.vx = fx.dashX * def.speed;
  p.vz = fx.dashZ * def.speed;
  fx.dash -= dt;
  if (fx.dash <= 1e-6) {
    fx.dash = 0;
    fx.dashEnding = true;
  }
  return true;
}

export function finishDash(p) {
  const fx = p.fx;
  if (!fx || !fx.dashEnding) return;
  fx.dashEnding = false;
  const sp = Math.hypot(p.vx, p.vz);
  const cap = ABILITIES.dash.exitSpeed;
  if (sp > cap) {
    p.vx *= cap / sp;
    p.vz *= cap / sp;
  }
}

/** 发给自己的技能状态：[[充能, 冷却剩余], ...] 按 BASIC_ABILITIES。大招充能单独发 ult。 */
export function serializeAbilities(p) {
  if (!p.ab) resetAbilities(p);
  return BASIC_ABILITIES.map((id) => [p.ab[id].ch, +clamp(p.ab[id].cd, 0, 99).toFixed(2)]);
}

/** 发给所有人的效果状态（对手画面要显示护盾 / 超载）。 */
export function serializeEffects(p) {
  const fx = p.fx || createEffectState();
  return {
    sh: Math.max(0, Math.round(fx.shield > 0 ? fx.shieldHp : 0)),
    od: fx.od > 0 ? +fx.od.toFixed(2) : 0,
    ds: fx.dash > 0 ? 1 : 0,
  };
}

/** 发给自己的冲刺状态，用于客户端对账。 */
export function serializeDash(p) {
  const fx = p.fx;
  if (!fx || !(fx.dash > 0)) return 0;
  return [+fx.dash.toFixed(4), +fx.dashX.toFixed(4), +fx.dashZ.toFixed(4)];
}

/** 客户端：用服务器快照覆盖本地技能状态。skip(id) 返回 true 的技能保留本地预测。 */
export function applyServerAbilities(p, list, skip = null) {
  if (!Array.isArray(list)) return;
  if (!p.ab) resetAbilities(p);
  for (let i = 0; i < BASIC_ABILITIES.length; i++) {
    const id = BASIC_ABILITIES[i];
    if (skip && skip(id)) continue;
    const row = list[i];
    if (!Array.isArray(row)) continue;
    const def = ABILITIES[id];
    p.ab[id].ch = clamp(row[0] | 0, 0, def.charges);
    p.ab[id].cd = clamp(Number(row[1]) || 0, 0, def.cooldown);
  }
}

/** HUD 用：0~1 的冷却 / 充能进度（1 = 就绪）、层数、剩余秒数。 */
export function abilityHudState(p, id) {
  const def = ABILITIES[id];
  if (def.ultimate) {
    const ult = clamp(p?.ult || 0, 0, ULT.max);
    const active = p?.fx?.od > 0;
    return {
      ready: ult >= ULT.max && !active,
      charges: ult >= ULT.max ? 1 : 0,
      max: 1,
      left: 0,
      frac: ult / ULT.max,
      percent: Math.floor(ult),
      ultimate: true,
    };
  }
  const st = p?.ab?.[id];
  if (!st) return { ready: true, charges: def.charges, max: def.charges, left: 0, frac: 1 };
  const recharging = st.ch < def.charges;
  return {
    ready: st.ch > 0,
    charges: st.ch,
    max: def.charges,
    left: recharging ? Math.max(0, st.cd) : 0,
    frac: recharging ? clamp(1 - st.cd / def.cooldown, 0, 1) : 1,
  };
}
