// 技能系统：数据表、施放流程、冷却 / 充能、效果、预测回放和服务器房间结算。
// 只用 Node 自带模块，不起服务器。
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ABILITIES,
  ABILITY_ORDER,
  ABILITY_LOCKOUT,
  abilityIdFromIndex,
  abilityBlockReason,
  activateAbility,
  tickAbilities,
  absorbDamage,
  serializeAbilities,
  serializeDash,
  applyServerAbilities,
  abilityHudState,
  startDash,
} from "../public/game/js/abilities.js";
import {
  KEY,
  TICK_DT,
  WEAPONS,
  createPlayerState,
  resetForSpawn,
  serializePlayer,
  stepPlayer,
} from "../public/game/js/shared.js";
import { Room } from "../server/game/room.js";

// 地图南侧一块半径 5 米内没有障碍的空地，足够冲刺
const OPEN = { x: -3, y: 0, z: -16, yaw: 0 };

function fresh(hp = 100) {
  const p = createPlayerState(OPEN, 0, "测试");
  p.hp = hp;
  return p;
}

function run(p, seconds, fn) {
  const n = Math.round(seconds / TICK_DT);
  for (let i = 0; i < n; i++) fn(i);
}

function settle(p) {
  // 先落地
  run(p, 0.5, () => stepPlayer(p, { keys: 0, yaw: p.yaw, pitch: 0 }, TICK_DT));
}

test("技能表：每个技能都有按键、序号、冷却，序号和按键映射一致", () => {
  const keys = new Set();
  for (const id of ABILITY_ORDER) {
    const def = ABILITIES[id];
    assert.equal(def.id, id);
    assert.ok(def.cooldown > 0 && def.charges >= 1, id);
    assert.equal(abilityIdFromIndex(def.index), id);
    assert.ok(!keys.has(def.key), "按键不能重复");
    keys.add(def.key);
  }
  assert.equal(abilityIdFromIndex(0), null);
  assert.equal(abilityIdFromIndex(9), null);
  assert.equal(abilityIdFromIndex("2"), "heal");
});

test("新玩家技能满层；冲刺 2 层充能、全局间隔、冷却恢复", () => {
  const p = fresh();
  assert.deepEqual(serializeAbilities(p), [[2, 0], [1, 0], [1, 0]]);

  assert.ok(activateAbility(p, "dash", { keys: KEY.FORWARD, yaw: 0 }));
  assert.equal(p.ab.dash.ch, 1);
  assert.equal(p.ab.dash.cd, ABILITIES.dash.cooldown);
  // 刚放完处在全局间隔里
  assert.equal(abilityBlockReason(p, "dash"), "lockout");
  assert.equal(activateAbility(p, "dash", {}), null);

  tickAbilities(p, ABILITY_LOCKOUT + 0.01);
  assert.ok(activateAbility(p, "dash", { keys: 0, yaw: 0 }), "第二层可以接着放");
  assert.equal(p.ab.dash.ch, 0);
  tickAbilities(p, ABILITY_LOCKOUT + 0.01);
  assert.equal(abilityBlockReason(p, "dash"), "cooldown");

  // 冷却按层恢复：一层 6 秒，第二层再 6 秒
  let readies = 0;
  run(p, ABILITIES.dash.cooldown, () => {
    readies += tickAbilities(p, TICK_DT).filter((e) => e === "ready:dash").length;
  });
  assert.equal(p.ab.dash.ch, 1);
  assert.equal(readies, 1);
  assert.ok(p.ab.dash.cd > ABILITIES.dash.cooldown - 0.6, "第二层接着计时");
  run(p, ABILITIES.dash.cooldown, () => tickAbilities(p, TICK_DT));
  assert.equal(p.ab.dash.ch, 2);
  assert.equal(p.ab.dash.cd, 0);
});

test("死了不能放技能；重生后技能和效果全部重置", () => {
  const p = fresh(60);
  activateAbility(p, "shield", {});
  activateAbility(p, "heal", {}); // 全局间隔里，放不出来
  assert.equal(p.ab.heal.ch, 1);
  p.alive = false;
  assert.equal(abilityBlockReason(p, "heal"), "dead");
  resetForSpawn(p, OPEN);
  assert.deepEqual(serializeAbilities(p), [[2, 0], [1, 0], [1, 0]]);
  assert.equal(p.fx.shield, 0);
  assert.equal(p.fx.shieldHp, 0);
});

test("冲刺：朝按键方向冲出 3 米以上，结束后速度回落，不会穿墙飞出地图", () => {
  const walk = fresh();
  const dash = fresh();
  settle(walk);
  settle(dash);
  const right = { keys: KEY.RIGHT, yaw: 0, pitch: 0 };
  activateAbility(dash, "dash", right);
  run(dash, 0.5, () => {
    stepPlayer(walk, right, TICK_DT);
    stepPlayer(dash, right, TICK_DT);
  });
  // yaw=0 时向右是 +x
  assert.ok(dash.x - OPEN.x > 3, `冲刺距离 ${dash.x - OPEN.x}`);
  assert.ok(dash.x - walk.x > 2, "比走路多出两米以上");
  assert.ok(Math.abs(dash.z - walk.z) < 0.05, "方向是向右");
  assert.equal(dash.fx.dash, 0);
  assert.ok(Math.hypot(dash.vx, dash.vz) <= WEAPONS.rifle.speed + 1.5, "结束后回到正常速度");

  // 不按方向键时朝视线方向（yaw=0 → -z）
  const fwd = fresh();
  settle(fwd);
  activateAbility(fwd, "dash", { keys: 0, yaw: 0 });
  run(fwd, 0.4, () => stepPlayer(fwd, { keys: 0, yaw: 0, pitch: 0 }, TICK_DT));
  assert.ok(OPEN.z - fwd.z > 2.5);

  // 对着围墙连冲：始终被限制在地图内
  const wall = fresh();
  settle(wall);
  for (let i = 0; i < 6; i++) {
    wall.ab.dash.ch = 2;
    wall.ab.lock = 0;
    activateAbility(wall, "dash", { keys: KEY.FORWARD, yaw: 0 });
    run(wall, 0.3, () => stepPlayer(wall, { keys: KEY.FORWARD, yaw: 0, pitch: 0 }, TICK_DT));
  }
  assert.ok(Math.abs(wall.x) <= 20.4 && Math.abs(wall.z) <= 20.4);
});

test("冲刺预测：客户端从服务器的冲刺状态恢复后回放，结果和服务器一致", () => {
  // 服务器：第 0 帧放冲刺，之后每帧按住 D
  const server = fresh();
  const client = fresh();
  settle(server);
  settle(client);
  const frames = [];
  for (let i = 0; i < 12; i++) frames.push({ keys: KEY.RIGHT | KEY.FORWARD, yaw: 0.3, pitch: 0, dash: i === 0 });

  const ev = activateAbility(server, "dash", frames[0]);
  assert.ok(ev && ev.dir);
  // 客户端本地预测同样的帧
  activateAbility(client, "dash", frames[0]);
  const dashDir = [client.fx.dashX, client.fx.dashZ];
  for (const f of frames) {
    stepPlayer(server, f, TICK_DT);
    stepPlayer(client, f, TICK_DT);
  }
  assert.ok(Math.abs(server.x - client.x) < 1e-9 && Math.abs(server.z - client.z) < 1e-9);

  // 对账：拿服务器在第 2 帧（冲刺中）的状态，回放剩下的帧
  const s2 = fresh();
  settle(s2);
  activateAbility(s2, "dash", frames[0]);
  for (let i = 0; i < 3; i++) stepPlayer(s2, frames[i], TICK_DT);
  const snap = { x: s2.x, y: s2.y, z: s2.z, vx: s2.vx, vy: s2.vy, vz: s2.vz, onGround: s2.onGround, dash: serializeDash(s2) };
  assert.ok(Array.isArray(snap.dash) && snap.dash[0] > 0, "冲刺中会带上剩余时间和方向");

  const replay = fresh();
  Object.assign(replay, { x: snap.x, y: snap.y, z: snap.z, vx: snap.vx, vy: snap.vy, vz: snap.vz, onGround: snap.onGround });
  replay.fx.dash = snap.dash[0];
  replay.fx.dashX = snap.dash[1];
  replay.fx.dashZ = snap.dash[2];
  for (let i = 3; i < frames.length; i++) {
    if (frames[i].dash) startDash(replay, dashDir[0], dashDir[1]);
    stepPlayer(replay, frames[i], TICK_DT);
  }
  assert.ok(Math.hypot(replay.x - server.x, replay.z - server.z) < 0.01, "回放误差小于 1 厘米");
  assert.equal(serializeDash(server), 0, "冲刺结束后不再发送");
});

test("急救：满血不能用；3 秒回 39 血；受到生命值伤害会被打断，护盾挡下的不打断", () => {
  const full = fresh(100);
  assert.equal(abilityBlockReason(full, "heal"), "full");

  const p = fresh(40);
  assert.ok(activateAbility(p, "heal", {}));
  run(p, 1, () => tickAbilities(p, TICK_DT));
  assert.ok(Math.abs(p.hp - 53) < 0.01, `1 秒后 ${p.hp}`);
  run(p, 3, () => tickAbilities(p, TICK_DT));
  assert.ok(Math.abs(p.hp - 79) < 0.01, `结束时 ${p.hp}`);
  assert.equal(p.fx.regen, 0);

  // 回满就提前结束
  const near = fresh(95);
  activateAbility(near, "heal", {});
  run(near, 1, () => tickAbilities(near, TICK_DT));
  assert.equal(near.hp, 100);
  assert.equal(near.fx.regen, 0);

  // 打断
  const q = fresh(40);
  activateAbility(q, "heal", {});
  run(q, 0.5, () => tickAbilities(q, TICK_DT));
  const r = absorbDamage(q, 19);
  assert.equal(r.hpDamage, 19);
  assert.equal(q.fx.regen, 0, "受伤被打断");

  // 护盾全部挡下时不打断
  const s = fresh(40);
  activateAbility(s, "heal", {});
  s.ab.lock = 0;
  activateAbility(s, "shield", {});
  const r2 = absorbDamage(s, 28);
  assert.equal(r2.hpDamage, 0);
  assert.equal(r2.absorbed, 28);
  assert.ok(s.fx.regen > 0);

  // 客户端只计时不加血
  const c = fresh(40);
  activateAbility(c, "heal", {});
  run(c, 1, () => tickAbilities(c, TICK_DT, false));
  assert.equal(c.hp, 40);
});

test("护盾：先吸收 50 点，溢出部分扣血；5 秒后消失", () => {
  const p = fresh(100);
  assert.ok(activateAbility(p, "shield", {}));
  const a = absorbDamage(p, 34);
  assert.deepEqual(a, { hpDamage: 0, absorbed: 34 });
  assert.equal(p.fx.shieldHp, 16);
  const b = absorbDamage(p, 28);
  assert.deepEqual(b, { hpDamage: 12, absorbed: 16 });
  assert.equal(p.fx.shield, 0, "打空就消失");

  const q = fresh(100);
  activateAbility(q, "shield", {});
  let ended = false;
  run(q, ABILITIES.shield.duration + 0.1, () => {
    if (tickAbilities(q, TICK_DT).includes("shield_end")) ended = true;
  });
  assert.ok(ended);
  assert.equal(q.fx.shieldHp, 0);
  assert.equal(absorbDamage(q, 10).hpDamage, 10);
});

test("快照与客户端同步：序列化、反序列化、HUD 状态", () => {
  const p = fresh(70);
  activateAbility(p, "dash", { keys: 0, yaw: 0 });
  tickAbilities(p, 1);
  const wire = JSON.parse(JSON.stringify(serializeAbilities(p)));
  assert.equal(wire[0][0], 1);
  assert.ok(Math.abs(wire[0][1] - (ABILITIES.dash.cooldown - 1)) < 0.01);

  const client = fresh();
  applyServerAbilities(client, wire);
  assert.equal(client.ab.dash.ch, 1);
  // 本地刚预测施放、服务器还没确认的技能可以跳过
  client.ab.heal.ch = 0;
  applyServerAbilities(client, wire, (id) => id === "heal");
  assert.equal(client.ab.heal.ch, 0);
  // 非法数据被夹住
  applyServerAbilities(client, [[99, 999], [-3, -1], ["x", "y"]]);
  assert.equal(client.ab.dash.ch, ABILITIES.dash.charges);
  assert.equal(client.ab.dash.cd, ABILITIES.dash.cooldown);
  assert.equal(client.ab.heal.ch, 0);

  const hud = abilityHudState(p, "dash");
  assert.equal(hud.ready, true);
  assert.equal(hud.charges, 1);
  assert.ok(hud.frac > 0 && hud.frac < 1);

  activateAbility(p, "shield", { force: true });
  p.ab.lock = 0;
  activateAbility(p, "shield", {});
  const info = serializePlayer(p);
  assert.deepEqual(Object.keys(info.fx).sort(), ["ds", "rg", "sh"]);
});

function fakeConn() {
  const sent = [];
  return {
    sent,
    sessionId: "s1",
    send(obj) { sent.push(obj); },
    sendRaw(text) { sent.push(JSON.parse(text)); },
  };
}

function liveRoom() {
  const room = new Room("TEST1", { practice: true });
  const conn = fakeConn();
  assert.ok(room.startPractice(conn, "玩家"));
  // 跳过倒计时
  for (let i = 0; i < 200 && room.state !== "live"; i++) room.step(TICK_DT);
  assert.equal(room.state, "live");
  const me = room.seats[0];
  const bot = room.seats[1];
  // 让机器人这几帧别乱动别开枪，测试只看技能
  bot.alive = false;
  bot.respawnAt = room.time + 999;
  return { room, conn, me, bot };
}

test("服务器房间：输入里带技能序号就施放，事件和快照里带技能状态", () => {
  const { room, conn, me } = liveRoom();
  me.hp = 45;
  const x0 = me.x;
  let seq = 1;
  const frame = (extra = {}) => ({ seq: seq++, keys: KEY.RIGHT, yaw: me.yaw, pitch: 0, fire: false, reload: false, aim: false, slot: 0, ab: 0, ...extra });

  room.queueInput(me, frame({ ab: 1 }));
  room.step(TICK_DT);
  for (let i = 0; i < 8; i++) {
    room.queueInput(me, frame());
    room.step(TICK_DT);
  }
  assert.equal(me.ab.dash.ch, 1);
  assert.ok(Math.hypot(me.x - x0, 0) > 1.5, "服务器上真的冲出去了");

  room.queueInput(me, frame({ ab: 2 }));
  room.step(TICK_DT);
  assert.ok(me.fx.regen > 0, "急救生效");
  for (let i = 0; i < 10; i++) {
    room.queueInput(me, frame());
    room.step(TICK_DT);
  }
  room.queueInput(me, frame({ ab: 3 }));
  room.step(TICK_DT);
  assert.equal(me.fx.shieldHp, 50);
  room.pushSnapshot(true);

  const snaps = conn.sent.filter((m) => m.t === "snapshot");
  const all = snaps.flatMap((m) => m.events || []);
  const used = all.filter((e) => e.type === "ability" && e.by === me.slot).map((e) => e.id);
  assert.deepEqual(used, ["dash", "heal", "shield"]);
  const last = snaps.at(-1);
  assert.equal(last.you.armor, 50);
  assert.equal(last.you.ab.length, 3);
  assert.equal(last.you.ab[2][0], 0);
  assert.ok(last.you.hp > 45, "服务器在回血");
  assert.equal(last.players.find((p) => p.slot === me.slot).fx.sh, 50, "对手也能看到护盾");
});

test("服务器房间：护盾吸收伤害并随命中事件下发；致死时清空效果", () => {
  const { room, conn, me, bot } = liveRoom();
  bot.alive = true;
  me.ab.lock = 0;
  room.useAbility(me, "shield", {});
  const w = WEAPONS.rifle;
  const at = { x: me.x, y: me.y + 1, z: me.z };
  room.damage(bot, me, "body", w, at); // 机器人伤害 ×0.75 → 21
  assert.equal(me.hp, 100);
  assert.equal(me.fx.shieldHp, 29);
  room.damage(bot, me, "body", w, at);
  assert.equal(me.fx.shieldHp, 8);
  room.damage(bot, me, "body", w, at); // 吸收 8，扣血 13
  assert.equal(me.hp, 87);
  assert.equal(me.fx.shield, 0);
  room.pushSnapshot(true);
  const hits = conn.sent.filter((m) => m.t === "snapshot").flatMap((m) => m.events || []).filter((e) => e.type === "hit");
  assert.deepEqual(hits.map((h) => h.absorbed), [21, 21, 8]);
  assert.deepEqual(hits.map((h) => h.sh), [29, 8, 0]);

  me.hp = 30;
  me.ab.heal.ch = 1;
  me.ab.lock = 0;
  room.useAbility(me, "heal", {});
  room.damage(bot, me, "head", w, at);
  assert.equal(me.alive, false);
  assert.equal(me.fx.regen, 0);
  assert.equal(room.useAbility(me, "dash", {}), false, "死了不能放");
});

test("机器人会用技能：被打残开护盾、脱战补血", () => {
  const { room, me, bot } = liveRoom();
  bot.alive = true;
  const realRandom = Math.random;
  Math.random = () => 0.1;
  try {
    bot.hp = 50;
    bot.lastHurtAt = room.time;
    bot.botState.hadLos = true;
    bot.botState.abilityThinkAt = 0;
    room.botAbilities(bot, me, 0);
    assert.ok(bot.fx.shieldHp > 0, "开了护盾");

    bot.ab.lock = 0;
    bot.lastHurtAt = -10;
    bot.botState.hadLos = false;
    bot.botState.abilityThinkAt = 0;
    room.botAbilities(bot, me, 0);
    assert.ok(bot.fx.regen > 0, "补血");
  } finally {
    Math.random = realRandom;
  }
});
