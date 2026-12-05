// 技能系统：数据表、施放流程、冷却 / 充能、回溯 / 侦测 / 大招、预测回放和服务器房间结算。
// 只用 Node 自带模块，不起服务器。
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ABILITIES,
  ABILITY_ORDER,
  BASIC_ABILITIES,
  ABILITY_LOCKOUT,
  ULT,
  abilityIdFromIndex,
  abilityBlockReason,
  activateAbility,
  addUltCharge,
  tickAbilities,
  absorbDamage,
  recordTrail,
  trailPoint,
  fireInterval,
  consumesAmmo,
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
import { SnapshotDecoder } from "../public/game/js/netcodec.js";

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

test("技能表：每个技能都有按键、序号，序号和按键映射一致；只有一个大招", () => {
  const keys = new Set();
  for (const id of ABILITY_ORDER) {
    const def = ABILITIES[id];
    assert.equal(def.id, id);
    assert.ok(def.charges >= 1, id);
    if (!def.ultimate) assert.ok(def.cooldown > 0, id);
    assert.equal(abilityIdFromIndex(def.index), id);
    assert.ok(!keys.has(def.key), "按键不能重复");
    keys.add(def.key);
  }
  assert.deepEqual(BASIC_ABILITIES, ["dash", "rewind", "scan"]);
  assert.deepEqual(ABILITY_ORDER.filter((id) => ABILITIES[id].ultimate), ["overdrive"]);
  assert.equal(abilityIdFromIndex(0), null);
  assert.equal(abilityIdFromIndex(9), null);
  assert.equal(abilityIdFromIndex("4"), "overdrive");
});

test("新玩家技能满层；冲刺 2 层充能、全局间隔、冷却恢复", () => {
  const p = fresh();
  assert.deepEqual(serializeAbilities(p), [[2, 0], [1, 0], [1, 0]]);

  assert.ok(activateAbility(p, "dash", { keys: KEY.FORWARD, yaw: 0 }));
  assert.equal(p.ab.dash.ch, 1);
  assert.equal(p.ab.dash.cd, ABILITIES.dash.cooldown);
  assert.equal(abilityBlockReason(p, "dash"), "lockout");
  assert.equal(activateAbility(p, "dash", {}), null);

  tickAbilities(p, ABILITY_LOCKOUT + 0.01);
  assert.ok(activateAbility(p, "dash", { keys: 0, yaw: 0 }), "第二层可以接着放");
  assert.equal(p.ab.dash.ch, 0);
  tickAbilities(p, ABILITY_LOCKOUT + 0.01);
  assert.equal(abilityBlockReason(p, "dash"), "cooldown");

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

test("死了不能放技能；重生后冷却和效果重置，大招充能保留", () => {
  const p = fresh(60);
  p.ult = ULT.max;
  activateAbility(p, "overdrive", {});
  activateAbility(p, "dash", {}); // 全局间隔里，放不出来
  assert.equal(p.ab.dash.ch, 2);
  p.alive = false;
  assert.equal(abilityBlockReason(p, "dash"), "dead");
  p.ult = 37;
  resetForSpawn(p, OPEN);
  assert.deepEqual(serializeAbilities(p), [[2, 0], [1, 0], [1, 0]]);
  assert.equal(p.fx.od, 0);
  assert.equal(p.fx.shieldHp, 0);
  assert.equal(p.ult, 37, "重生保留大招充能");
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

test("回溯：回到 2.5 秒前的位置，生命值取较高者；轨迹不够长时放不了", () => {
  const p = fresh(100);
  settle(p);
  assert.equal(abilityBlockReason(p, "rewind"), null, "客户端没有轨迹时交给服务器判断");
  recordTrail(p);
  assert.equal(abilityBlockReason(p, "rewind"), "trail", "刚重生不能回溯");

  // 先右后左走 3 秒，期间掉到 30 血；记下 0.5 秒时（2.5 秒前）的位置
  let mark = null;
  run(p, 3, (i) => {
    stepPlayer(p, { keys: i < 45 ? KEY.RIGHT : KEY.LEFT, yaw: 0, pitch: 0 }, TICK_DT);
    if (i === 60) p.hp = 30;
    recordTrail(p);
    if (i === 14) mark = { x: p.x, z: p.z };
  });
  const back = trailPoint(p);
  assert.ok(Math.hypot(back.x - mark.x, back.z - mark.z) < 1e-9, "正好是 2.5 秒前那一帧");
  assert.ok(Math.abs(back.x - p.x) > 1, "和现在的位置不同");
  assert.equal(back.hp, 100);

  const ev = activateAbility(p, "rewind", {});
  assert.ok(ev && ev.to && ev.from);
  assert.ok(Math.abs(p.x - back.x) < 1e-9 && Math.abs(p.z - back.z) < 1e-9);
  assert.equal(p.hp, 100, "回到当时的血量");
  assert.equal(ev.hp, 100);
  assert.equal(p.trail.n, 0, "回溯后重新记录");
  assert.equal(p.ab.rewind.ch, 0);

  // 当时血更少：保留现在的血量
  const q = fresh(40);
  settle(q);
  run(q, 1, () => recordTrail(q));
  q.hp = 70;
  activateAbility(q, "rewind", {});
  assert.equal(q.hp, 70);

  // 环形缓冲不会无限增长
  const r = fresh();
  run(r, 20, () => recordTrail(r));
  assert.ok(r.trail.buf.length <= Math.ceil(ABILITIES.rewind.back * 30) + 2);
});

test("侦测：40 米内命中并给出持续时间，超出范围不命中；对手死了不命中", () => {
  const p = fresh();
  const near = fresh();
  near.slot = 1;
  near.x = p.x + 30;
  const ev = activateAbility(p, "scan", {}, { enemy: near });
  assert.equal(ev.target, 1);
  assert.equal(ev.hit, true);
  assert.equal(ev.reveal, ABILITIES.scan.reveal);

  const q = fresh();
  const far = fresh();
  far.slot = 1;
  far.x = q.x + 41;
  const ev2 = activateAbility(q, "scan", {}, { enemy: far });
  assert.equal(ev2.hit, false);
  assert.equal(ev2.reveal, 0);
  assert.equal(q.ab.scan.ch, 0, "没扫到也进冷却");

  const r = fresh();
  const dead = fresh();
  dead.alive = false;
  const ev3 = activateAbility(r, "scan", {}, { enemy: dead });
  assert.equal(ev3.hit, undefined);
});

test("大招·超载：没充满放不了；开启后射速加快、不耗子弹、移速提高、50 护盾，8 秒后结束", () => {
  const p = fresh();
  settle(p);
  p.ult = 99;
  assert.equal(abilityBlockReason(p, "overdrive"), "charging");
  p.ult = ULT.max;
  p.ammo.rifle.mag = 3;
  const w = WEAPONS.rifle;
  assert.equal(fireInterval(p, w), w.interval);
  assert.equal(consumesAmmo(p), true);

  assert.ok(activateAbility(p, "overdrive", {}));
  assert.equal(p.ult, 0);
  assert.equal(p.ammo.rifle.mag, w.mag, "开大时补满弹匣");
  assert.ok(Math.abs(fireInterval(p, w) - w.interval / 1.4) < 1e-9);
  assert.equal(consumesAmmo(p), false);
  assert.equal(p.fx.shieldHp, 50);
  p.ab.lock = 0;
  assert.equal(abilityBlockReason(p, "overdrive"), "active");

  // 移速：同样按住前进 1 秒，超载的人走得更远
  const walk = fresh();
  settle(walk);
  run(p, 0.6, () => {
    stepPlayer(p, { keys: KEY.RIGHT, yaw: 0, pitch: 0 }, TICK_DT);
    stepPlayer(walk, { keys: KEY.RIGHT, yaw: 0, pitch: 0 }, TICK_DT);
  });
  const dp = p.x - OPEN.x;
  const dw = walk.x - OPEN.x;
  assert.ok(dp > dw * 1.12, `超载 ${dp.toFixed(2)} 米，普通 ${dw.toFixed(2)} 米`);

  // 超载期间不充能
  assert.equal(addUltCharge(p, 30), false);
  assert.equal(p.ult, 0);

  let ended = false;
  run(p, ABILITIES.overdrive.duration + 0.1, () => {
    if (tickAbilities(p, TICK_DT).includes("od_end")) ended = true;
  });
  assert.ok(ended);
  assert.equal(p.fx.od, 0);
  assert.equal(fireInterval(p, w), w.interval);
  assert.equal(consumesAmmo(p), true);
});

test("大招充能：被动按秒充，服务器才充；充满只报一次；HUD 百分比", () => {
  const p = fresh();
  run(p, 10, () => tickAbilities(p, TICK_DT, false));
  assert.equal(p.ult, 0, "客户端不自己充");
  run(p, 10, () => tickAbilities(p, TICK_DT, true));
  assert.ok(Math.abs(p.ult - ULT.passive * 10) < 0.05, `10 秒被动 ${p.ult}`);

  p.ult = 99.5;
  let ready = 0;
  run(p, 2, () => {
    ready += tickAbilities(p, TICK_DT, true).filter((e) => e === "ult_ready").length;
  });
  assert.equal(ready, 1);
  assert.equal(p.ult, ULT.max, "不会超过上限");
  const hud = abilityHudState(p, "overdrive");
  assert.equal(hud.ready, true);
  assert.equal(hud.percent, 100);
  assert.equal(hud.ultimate, true);

  // 死了不被动充
  const d = fresh();
  d.alive = false;
  run(d, 5, () => tickAbilities(d, TICK_DT, true));
  assert.equal(d.ult, 0);
});

test("护盾：先吸收，溢出部分扣血；打空就消失", () => {
  const p = fresh(100);
  p.ult = ULT.max;
  assert.ok(activateAbility(p, "overdrive", {}));
  const a = absorbDamage(p, 34);
  assert.deepEqual(a, { hpDamage: 0, absorbed: 34 });
  assert.equal(p.fx.shieldHp, 16);
  const b = absorbDamage(p, 28);
  assert.deepEqual(b, { hpDamage: 12, absorbed: 16 });
  assert.equal(p.fx.shield, 0, "打空就消失");
  assert.ok(p.fx.od > 0, "护盾破了，超载还在");
});

test("快照与客户端同步：序列化、反序列化、HUD 状态", () => {
  const p = fresh(70);
  activateAbility(p, "dash", { keys: 0, yaw: 0 });
  tickAbilities(p, 1);
  const wire = JSON.parse(JSON.stringify(serializeAbilities(p)));
  assert.equal(wire.length, 3, "大招充能单独发，不在技能表里");
  assert.equal(wire[0][0], 1);
  assert.ok(Math.abs(wire[0][1] - (ABILITIES.dash.cooldown - 1)) < 0.01);

  const client = fresh();
  applyServerAbilities(client, wire);
  assert.equal(client.ab.dash.ch, 1);
  client.ab.scan.ch = 0;
  applyServerAbilities(client, wire, (id) => id === "scan");
  assert.equal(client.ab.scan.ch, 0);
  applyServerAbilities(client, [[99, 999], [-3, -1], ["x", "y"]]);
  assert.equal(client.ab.dash.ch, ABILITIES.dash.charges);
  assert.equal(client.ab.dash.cd, ABILITIES.dash.cooldown);
  assert.equal(client.ab.rewind.ch, 0);

  const hud = abilityHudState(p, "dash");
  assert.equal(hud.ready, true);
  assert.equal(hud.charges, 1);
  assert.ok(hud.frac > 0 && hud.frac < 1);

  p.ult = ULT.max;
  p.ab.lock = 0;
  activateAbility(p, "overdrive", {});
  const info = serializePlayer(p);
  assert.deepEqual(Object.keys(info.fx).sort(), ["ds", "od", "sh"]);
  assert.equal(info.fx.sh, 50);
  assert.ok(info.fx.od > 7.9);
});

function fakeConn() {
  const sent = [];
  const snaps = new SnapshotDecoder();
  return {
    sent,
    sessionId: "s1",
    send(obj) {
      // 走一遍 JSON 往返 + 增量解码，和真实客户端看到的一样
      const msg = JSON.parse(JSON.stringify(obj));
      sent.push(msg.t === "snap" ? snaps.decode(msg) : msg);
    },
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

test("服务器房间：输入里带技能序号就施放，事件和快照里带技能和大招状态", () => {
  const { room, conn, me, bot } = liveRoom();
  let seq = 1;
  const frame = (extra = {}) => ({ seq: seq++, keys: KEY.RIGHT, yaw: me.yaw, pitch: 0, fire: false, reload: false, aim: false, slot: 0, ab: 0, ...extra });
  const tick = (extra) => {
    room.queueInput(me, frame(extra));
    room.step(TICK_DT);
  };

  // 放到空地上，走 1 秒攒轨迹（先左后右，回溯时会回到左边）
  Object.assign(me, { x: OPEN.x, y: OPEN.y, z: OPEN.z, yaw: 0, vx: 0, vz: 0 });
  for (let i = 0; i < 30; i++) tick({ keys: i < 15 ? KEY.LEFT : 0 });
  const x0 = me.x;
  tick({ ab: 1 });
  for (let i = 0; i < 8; i++) tick();
  assert.equal(me.ab.dash.ch, 1);
  assert.ok(me.x - x0 > 1.5, "服务器上真的冲出去了");

  const before = me.x;
  tick({ ab: 2, keys: 0 });
  assert.ok(me.x < before - 2, `回溯回到了左边 ${before.toFixed(2)} → ${me.x.toFixed(2)}`);
  for (let i = 0; i < 10; i++) tick();

  // 侦测：把对手放到 20 米外
  bot.alive = true;
  bot.x = me.x + 20;
  bot.z = me.z;
  tick({ ab: 3 });
  bot.alive = false;
  for (let i = 0; i < 10; i++) tick();

  me.ult = ULT.max;
  tick({ ab: 4 });
  assert.ok(me.fx.od > 0);
  room.pushSnapshot(true);

  const snaps = conn.sent.filter((m) => m.t === "snapshot");
  const all = snaps.flatMap((m) => m.events || []);
  const used = all.filter((e) => e.type === "ability" && e.by === me.slot);
  assert.deepEqual(used.map((e) => e.id), ["dash", "rewind", "scan", "overdrive"]);
  assert.equal(used[2].hit, true);
  assert.equal(used[2].target, bot.slot);
  const last = snaps.at(-1);
  assert.equal(last.you.armor, 50);
  assert.equal(last.you.ab.length, 3);
  assert.equal(last.you.ult, 0);
  assert.ok(last.players.find((p) => p.slot === me.slot).fx.od > 0, "对手也能看到超载");

  // 非法序号被忽略
  assert.equal(room.useAbility(me, abilityIdFromIndex(7), {}), false);
});

test("服务器房间：超载时开火更快且不扣子弹", () => {
  const { room, me } = liveRoom();
  const w = WEAPONS[me.weapon];
  me.ult = ULT.max;
  room.useAbility(me, "overdrive", {});
  const mag = me.ammo[me.weapon].mag;
  me.nextFireAt = 0;
  me.readyAt = 0;
  room.tryFire(me, 1);
  assert.equal(me.ammo[me.weapon].mag, mag);
  assert.ok(Math.abs(me.nextFireAt - room.time - w.interval / 1.4) < 1e-9);
});

test("服务器房间：伤害、击杀、死亡都充大招；打护盾减半；溢出伤害不算", () => {
  const { room, me, bot } = liveRoom();
  bot.alive = true;
  bot.ult = 0;
  me.ult = 0;
  const w = WEAPONS.rifle;
  const at = { x: me.x, y: me.y + 1, z: me.z };
  room.damage(bot, me, "body", w, at); // 机器人伤害 ×0.75 → 21
  assert.ok(Math.abs(bot.ult - 21 * ULT.perDamage) < 1e-9, `打血 ${bot.ult}`);

  bot.ult = 0;
  me.fx.shield = 5;
  me.fx.shieldHp = 50;
  room.damage(bot, me, "body", w, at);
  assert.ok(Math.abs(bot.ult - 21 * 0.5 * ULT.perDamage) < 1e-9, `打盾 ${bot.ult}`);
  assert.equal(me.fx.shieldHp, 29);

  bot.ult = 0;
  me.fx.shield = 0;
  me.fx.shieldHp = 0;
  me.hp = 10;
  room.damage(bot, me, "body", w, at);
  assert.equal(me.alive, false);
  assert.ok(Math.abs(bot.ult - (10 * ULT.perDamage + ULT.kill)) < 1e-9, `击杀 ${bot.ult}`);
  assert.equal(me.ult, ULT.death, "死亡也给一点");
  assert.equal(room.useAbility(me, "dash", {}), false, "死了不能放");

  // 超载中的人造成伤害不充能
  bot.fx.od = 3;
  const before = bot.ult;
  room.respawn(me);
  room.damage(bot, me, "body", w, at);
  assert.equal(bot.ult, before);
});

test("机器人会用技能：看见人开大、残血回溯、找不到人侦测、被打侧冲", () => {
  const { room, me, bot } = liveRoom();
  bot.alive = true;
  const realRandom = Math.random;
  Math.random = () => 0.1;
  const think = () => {
    bot.ab.lock = 0;
    bot.botState.abilityThinkAt = 0;
    room.botAbilities(bot, me, 0);
  };
  try {
    me.x = bot.x + 10;
    me.z = bot.z;
    bot.ult = ULT.max;
    bot.botState.hadLos = true;
    think();
    assert.ok(bot.fx.od > 0, "开了大招");

    // 残血回溯：轨迹里 2.5 秒前是满血
    bot.fx.od = 0;
    bot.hp = 100;
    for (let i = 0; i < 80; i++) recordTrail(bot);
    bot.hp = 30;
    bot.lastHurtAt = room.time;
    think();
    assert.equal(bot.hp, 100, "回溯回血");

    // 找不到人超过 2.5 秒：侦测
    bot.botState.hadLos = false;
    bot.botState.noLosSince = room.time - 3;
    bot.lastHurtAt = -10;
    think();
    assert.equal(bot.ab.scan.ch, 0, "用了侦测");

    // 交火被打：侧冲
    bot.botState.hadLos = true;
    bot.lastHurtAt = room.time;
    think();
    assert.ok(bot.fx.dash > 0, "冲刺躲枪");
  } finally {
    Math.random = realRandom;
  }
});
