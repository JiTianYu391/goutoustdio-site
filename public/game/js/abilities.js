// 技能系统：客户端与服务器共用（不依赖浏览器或 Node 专有 API）。
//
// 结构参考虚幻引擎的 Gameplay Ability System（GAS）和《守望先锋》的做法，按这个小游戏的规模做了简化：
// - 技能定义全是数据（ABILITIES 表）：按键、充能层数、冷却、效果参数，加新技能只改表 + 一个效果函数。
// - 施放流程 = 检查（canActivate：存活、冷却 / 充能、全局间隔、前置条件、被哪些效果阻止）
//   → 提交（commit：扣一层充能、开始冷却）→ 施加效果（effect）。和 GAS 的 CanActivate / Commit / Apply 一一对应。
// - 效果（fx）用固定字段的小对象存剩余时间，没有每帧分配；周期效果（回血）、护盾吸收都在这里结算。
// - 标签式打断：效果可以声明“受到生命值伤害时取消”（急救）。
// - 网络：服务器权威。客户端只预测“激活 + 冷却 + 位移”（冲刺），回血和伤害不预测，跟 GAS 的预测边界一致；
//   冲刺计时放在 stepPlayer 里逐帧推进，服务器快照带回冲刺状态，客户端对账回放时能复现。

import { KEY, clamp } from "./shared.js";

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
  heal: {
    id: "heal",
    index: 2,
    key: "E",
    code: "KeyE",
    name: "急救",
    desc: "3 秒内回复 39 点生命，受到伤害会被打断",
    charges: 1,
    cooldown: 15,
    duration: 3,
    rate: 13,           // 每秒回复
    requiresHurt: true, // 满血不能用
    cancelOnDamage: true,
  },
  shield: {
    id: "shield",
    index: 3,
    key: "F",
    code: "KeyF",
    name: "护盾",
    desc: "获得 50 点护盾，先于生命值承受伤害，持续 5 秒",
    charges: 1,
    cooldown: 20,
    duration: 5,
    amount: 50,
  },
};

export const ABILITY_ORDER = ["dash", "heal", "shield"];
export const ABILITY_BY_INDEX = [null, "dash", "heal", "shield"];
// 全局施放间隔：防止一帧里连按两个技能，也防止网络抖动时同一次按键被处理两次。
export const ABILITY_LOCKOUT = 0.25;

export function createAbilityState() {
  const ab = { lock: 0 };
  for (const id of ABILITY_ORDER) ab[id] = { ch: ABILITIES[id].charges, cd: 0 };
  return ab;
}

export function createEffectState() {
  return { dash: 0, dashX: 0, dashZ: 0, regen: 0, shield: 0, shieldHp: 0 };
}

export function resetAbilities(p) {
  p.ab = createAbilityState();
  p.fx = createEffectState();
}

export function clearEffects(p) {
  if (!p.fx) p.fx = createEffectState();
  const fx = p.fx;
  fx.dash = 0;
  fx.regen = 0;
  fx.shield = 0;
  fx.shieldHp = 0;
}

export function abilityIdFromIndex(index) {
  return ABILITY_BY_INDEX[index | 0] || null;
}

/** 返回不能施放的原因；能施放返回 null。 */
export function abilityBlockReason(p, id) {
  const def = ABILITIES[id];
  if (!def) return "unknown";
  if (!p || p.alive === false) return "dead";
  if (!p.ab) resetAbilities(p);
  const st = p.ab[id];
  if (st.ch <= 0) return "cooldown";
  if (p.ab.lock > 0) return "lockout";
  if (def.requiresHurt && p.hp >= 100) return "full";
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
  if (p.crouch) p.crouch = false;
}

/**
 * 施放技能：检查 → 提交（扣充能、开始冷却）→ 施加效果。
 * input 只用到 keys / yaw（冲刺方向）。成功返回事件对象，失败返回 null。
 */
export function activateAbility(p, id, input = {}) {
  if (abilityBlockReason(p, id) !== null) return null;
  const def = ABILITIES[id];
  const st = p.ab[id];
  // commit
  st.ch--;
  if (st.cd <= 0) st.cd = def.cooldown;
  p.ab.lock = ABILITY_LOCKOUT;
  // apply
  const fx = p.fx || (p.fx = createEffectState());
  const ev = { type: "ability", by: p.slot, id };
  if (id === "dash") {
    const yaw = Number.isFinite(input.yaw) ? input.yaw : p.yaw;
    const dir = dashDirection(yaw, input.keys);
    startDash(p, dir.x, dir.z);
    ev.dir = [+dir.x.toFixed(3), +dir.z.toFixed(3)];
  } else if (id === "heal") {
    fx.regen = def.duration;
  } else if (id === "shield") {
    fx.shield = def.duration;
    fx.shieldHp = def.amount;
  }
  return ev;
}

/**
 * 每帧推进冷却和持续效果（冲刺除外，冲刺在 stepPlayer 里推进）。
 * applyHealing=false 时只走计时不改生命值（客户端用：生命值以服务器为准）。
 * 返回本帧发生的事件名数组（"regen_end" / "shield_end" / "ready:<id>"），没事件时返回空数组常量。
 */
const NO_EVENTS = Object.freeze([]);
export function tickAbilities(p, dt, applyHealing = true) {
  if (!p.ab) resetAbilities(p);
  let events = NO_EVENTS;
  const push = (e) => {
    if (events === NO_EVENTS) events = [];
    events.push(e);
  };
  const ab = p.ab;
  if (ab.lock > 0) ab.lock = Math.max(0, ab.lock - dt);
  for (let i = 0; i < ABILITY_ORDER.length; i++) {
    const id = ABILITY_ORDER[i];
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
  if (fx.regen > 0) {
    const step = Math.min(dt, fx.regen);
    fx.regen -= step;
    if (applyHealing && p.alive !== false) p.hp = Math.min(100, p.hp + ABILITIES.heal.rate * step);
    if (applyHealing && p.hp >= 100) fx.regen = 0;
    if (fx.regen <= 0) {
      fx.regen = 0;
      push("regen_end");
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
 * 伤害结算：护盾先吸收，剩下的扣生命值。扣到生命值时打断“受伤取消”的效果（急救）。
 * 返回 { hpDamage, absorbed }，生命值本身由调用方扣。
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
  const hpDamage = dmg - absorbed;
  if (hpDamage > 0 && fx && fx.regen > 0 && ABILITIES.heal.cancelOnDamage) fx.regen = 0;
  return { hpDamage, absorbed };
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

/** 发给自己的技能状态：[[充能, 冷却剩余], ...] 按 ABILITY_ORDER。 */
export function serializeAbilities(p) {
  if (!p.ab) resetAbilities(p);
  return ABILITY_ORDER.map((id) => [p.ab[id].ch, +clamp(p.ab[id].cd, 0, 99).toFixed(2)]);
}

/** 发给所有人的效果状态（对手画面要显示护盾 / 回血）。 */
export function serializeEffects(p) {
  const fx = p.fx || createEffectState();
  return {
    sh: Math.max(0, Math.round(fx.shield > 0 ? fx.shieldHp : 0)),
    rg: fx.regen > 0 ? 1 : 0,
    ds: fx.dash > 0 ? 1 : 0,
  };
}

/** 发给自己的冲刺状态，用于客户端对账。 */
export function serializeDash(p) {
  const fx = p.fx;
  if (!fx || !(fx.dash > 0)) return 0;
  return [+fx.dash.toFixed(4), +fx.dashX.toFixed(4), +fx.dashZ.toFixed(4)];
}

/** 客户端：用服务器快照覆盖本地技能状态。 */
export function applyServerAbilities(p, list, skip = null) {
  if (!Array.isArray(list)) return;
  if (!p.ab) resetAbilities(p);
  for (let i = 0; i < ABILITY_ORDER.length; i++) {
    const id = ABILITY_ORDER[i];
    if (skip && skip(id)) continue;
    const row = list[i];
    if (!Array.isArray(row)) continue;
    const def = ABILITIES[id];
    p.ab[id].ch = clamp(row[0] | 0, 0, def.charges);
    p.ab[id].cd = clamp(Number(row[1]) || 0, 0, def.cooldown);
  }
}

/** HUD 用：0~1 的冷却进度（1 = 就绪）、层数、剩余秒数。 */
export function abilityHudState(p, id) {
  const def = ABILITIES[id];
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
