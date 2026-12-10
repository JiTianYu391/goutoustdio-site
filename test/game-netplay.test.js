// 联机手感：射速计时两端一致、输入抖动缓冲、防加速、重生瞬间的延迟补偿，
// 以及用压测模拟器跑一段弱网对局，确认“本地打中 = 服务器认”。只用 Node 自带模块，不起服务器。
import { test } from "node:test";
import assert from "node:assert/strict";

import { Room } from "../server/game/room.js";
import { SnapshotDecoder } from "../public/game/js/netcodec.js";
import { KEY, TICK_DT, WEAPONS, timeReached, nextSpray, SPRAY_RESET } from "../public/game/js/shared.js";
import { runSim } from "../scripts/game-stress/sim.mjs";

function fakeConn() {
  const snaps = new SnapshotDecoder();
  return {
    sent: [],
    sessionId: "s1",
    send(obj) {
      const msg = JSON.parse(JSON.stringify(obj));
      this.sent.push(msg.t === "snap" ? snaps.decode(msg) : msg);
    },
    sendRaw(text) { this.sent.push(JSON.parse(text)); },
  };
}

function liveRoom() {
  const room = new Room("NET01", { practice: true });
  assert.ok(room.startPractice(fakeConn(), "玩家"));
  for (let i = 0; i < 200 && room.state !== "live"; i++) room.step(TICK_DT);
  assert.equal(room.state, "live");
  const me = room.seats[0];
  const bot = room.seats[1];
  bot.alive = false;
  bot.respawnAt = room.time + 999;
  const shots = [];
  const push = room.pushEvent.bind(room);
  room.pushEvent = (ev) => {
    if (ev.type === "shot" && ev.by === me.slot) shots.push(ev);
    push(ev);
  };
  return { room, me, bot, shots };
}

test("射速计时：1/30 秒累加 3 次就算到 0.1 秒，连发间隔超过 0.4 秒才重置扩散", () => {
  // 服务器时间是一帧帧累加出来的；开枪时记下“下一枪 = 现在 + 0.1”，3 帧后再比。
  // 浮点误差让其中不少次 3 帧后差一点点，旧版用 >= 比较就要等第 4 帧（射速掉 10% 左右）。
  let t = 0;
  let late = 0;
  for (let i = 0; i < 3000; i++) {
    const next = t + 0.1;
    const later = t + TICK_DT + TICK_DT + TICK_DT;
    if (!(later >= next)) late++;
    assert.ok(timeReached(later, next), `第 ${i} 帧开枪后 3 帧应该能再开`);
    t += TICK_DT;
  }
  assert.ok(late > 0, "旧比较方式确实会晚一帧");
  assert.ok(!timeReached(0.09, 0.1));
  assert.equal(nextSpray(3, 1, 1 - TICK_DT * 3), 4);
  assert.equal(nextSpray(8, 1, 1 - TICK_DT * 3), 8);
  assert.equal(nextSpray(5, 1, 1 - SPRAY_RESET - 0.05), 0);
});

test("服务器射速按输入帧计：网络抖动让输入成批到达，步枪仍然每 3 帧一枪", () => {
  const { room, me, shots } = liveRoom();
  assert.equal(me.weapon, "rifle");
  me.ammo.rifle.mag = 30;
  let seq = 1;
  // 输入到达节奏：0、2、1、3、0、1、2、0、1…（平均每 tick 一帧，但很不均匀）
  const pattern = [0, 2, 1, 3, 0, 1, 2, 0, 1, 1, 0, 2, 1];
  let sent = 0;
  for (let i = 0; sent < 60; i++) {
    const n = pattern[i % pattern.length];
    for (let k = 0; k < n && sent < 60; k++, sent++) {
      room.queueInput(me, { seq: seq++, keys: 0, yaw: me.yaw, pitch: 0, fire: true, reload: false, aim: false, slot: 0, ab: 0 });
    }
    room.step(TICK_DT);
  }
  for (let i = 0; i < 20; i++) room.step(TICK_DT);
  assert.equal(me.lastAck, 60, "60 帧输入全部处理");
  // 60 帧 = 2 秒，步枪 0.1 秒一枪 → 正好 20 枪（旧版按服务器时间计，抖动时少开 10% 以上）
  assert.equal(shots.length, 20);
  assert.equal(me.ammo.rifle.mag, 10);
});

test("防加速：一次塞一大堆输入，服务器处理的帧数不会明显超过真实经过的时间", () => {
  const { room, me } = liveRoom();
  let seq = 1;
  for (let i = 0; i < 45; i++) {
    room.queueInput(me, { seq: seq++, keys: KEY.UP, yaw: me.yaw, pitch: 0, fire: false, reload: false, aim: false, slot: 0, ab: 0 });
  }
  for (let i = 0; i < 15; i++) room.step(TICK_DT);
  // 0.5 秒真实时间 = 15 帧，最多再领先 0.25 秒（约 7 帧）
  assert.ok(me.lastAck <= 15 + 8, `处理了 ${me.lastAck} 帧`);
  assert.ok(me.lastAck >= 15, "积压的输入在追，不会卡在原地");
});

test("输入断粮过一次后，服务器会多留一点缓冲，之后每个 tick 都有输入可吃", () => {
  const { room, me } = liveRoom();
  let seq = 1;
  const send = () => room.queueInput(me, { seq: seq++, keys: KEY.RIGHT, yaw: me.yaw, pitch: 0, fire: false, reload: false, aim: false, slot: 0, ab: 0 });
  // 先正常 1 秒，然后来一次 2 帧的空档（随后 3 帧一起到）
  for (let i = 0; i < 30; i++) { send(); room.step(TICK_DT); }
  room.step(TICK_DT);
  room.step(TICK_DT);
  send(); send(); send();
  let starved = 0;
  for (let i = 0; i < 60; i++) {
    const before = me.lastAck;
    room.step(TICK_DT);
    if (me.lastAck === before) starved++;
    send();
  }
  assert.ok(me.inBuf > 0, "有了缓冲目标");
  assert.ok(starved <= 2, `之后 60 个 tick 里空了 ${starved} 次`);
});

test("延迟补偿：回退到对手刚重生的那一刻，用的是重生后的位置，不是尸体", () => {
  const room = new Room("NET02", { practice: true });
  room.history = [
    { t: 1, slots: [{ slot: 1, x: 10, y: 0, z: 10, crouch: false, alive: false }] },
    { t: 1 + TICK_DT, slots: [{ slot: 1, x: -20, y: 0, z: -20, crouch: false, alive: true }] },
  ];
  const at = room.positionAt(1, 1 + TICK_DT * 0.4);
  assert.equal(at.x, -20);
  assert.equal(at.alive, true);
  // 正常移动仍然在两帧之间插值
  room.history[1].slots[0] = { slot: 1, x: 11, y: 0, z: 10, crouch: false, alive: false };
  assert.ok(Math.abs(room.positionAt(1, 1 + TICK_DT / 2).x - 10.5) < 1e-9);
});

test("弱网压测（150ms ± 30ms）：人机和联机里，本地开的枪服务器都开了，本地打中的服务器都认", () => {
  for (const mode of ["bot", "pvp"]) {
    const r = runSim({ mode, rooms: 2, seconds: 45, rtt: 150, jitter: 30, seed: 11 });
    assert.ok(r.shots.local > 80, `${mode} 开了足够多的枪 (${r.shots.local})`);
    assert.ok(r.shots.droppedPct <= 1, `${mode} 服务器没开的枪 ${r.shots.droppedPct.toFixed(1)}%`);
    assert.ok(r.shots.confirmPct >= 95, `${mode} 打中被认 ${r.shots.confirmPct.toFixed(1)}%`);
    assert.equal(r.smooth.weaponFixes, 0, `${mode} 弹药 / 换弹预测和服务器一致`);
    assert.ok(r.smooth.starvedTickPct < 6, `${mode} 服务器空 tick ${r.smooth.starvedTickPct.toFixed(1)}%`);
  }
});

test("rifle 数据：0.1 秒一枪（上面的射速测试依赖它）", () => {
  assert.equal(WEAPONS.rifle.interval, 0.1);
});
