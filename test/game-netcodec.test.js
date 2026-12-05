// 增量快照编码、背压与流量的测试（只用 Node 内置模块）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { diff, applyPatch, SnapshotEncoder, SnapshotDecoder } from "../public/game/js/netcodec.js";
import { Room } from "../server/game/room.js";
import { KEY, serializePlayer } from "../public/game/js/shared.js";

const wire = (o) => JSON.parse(JSON.stringify(o));

test("diff / applyPatch：改值、删键、数组同长与变长、null、嵌套", () => {
  const cases = [
    [{ a: 1, b: { c: 2, d: [1, 2] } }, { a: 1, b: { c: 3, d: [1, 5] } }],
    [{ a: 1, b: 2 }, { a: 1 }],
    [{ a: [1, 2, 3] }, { a: [1, 2] }],
    [{ a: null }, { a: { x: 1 } }],
    [{ a: { x: 1 } }, { a: null }],
    [{ a: [{ x: 1, y: 2 }, { x: 3 }] }, { a: [{ x: 1, y: 9 }, { x: 3, z: 0 }] }],
    [{ w: null, s: "live" }, { w: 1, s: "ended" }],
    [{ dash: 0 }, { dash: [0.1, 0.2, 0.3] }],
    [{ dash: [0.1, 0.2, 0.3] }, { dash: 0 }],
  ];
  for (const [a, b] of cases) {
    const p = diff(a, b);
    const out = applyPatch(wire(a), wire(p));
    assert.deepEqual(out, b, JSON.stringify({ a, b, p }));
  }
  assert.equal(diff({ a: 1, b: [1, { c: 2 }] }, { a: 1, b: [1, { c: 2 }] }), undefined, "相同不产生补丁");
});

test("applyPatch 写时复制：旧状态不被修改（客户端缓冲里的旧快照不能变）", () => {
  const a = { players: [{ x: 1 }, { x: 2 }], score: [0, 0] };
  const frozen = JSON.stringify(a);
  const b = applyPatch(a, diff(a, { players: [{ x: 1 }, { x: 5 }], score: [1, 0] }));
  assert.equal(JSON.stringify(a), frozen);
  assert.equal(b.players[1].x, 5);
  assert.equal(b.players[0], a.players[0], "没变的部分共享，不复制");
});

test("编码器 / 解码器：随机状态序列往返一致；基准对不上时要求 resync，关键帧恢复", () => {
  const enc = new SnapshotEncoder();
  const dec = new SnapshotDecoder();
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let i = 0; i < 300; i++) {
    const n = rnd() < 0.05 ? 1 : 2;
    const state = {
      state: rnd() < 0.9 ? "live" : "ended",
      score: [Math.floor(rnd() * 3), 0],
      winner: rnd() < 0.5 ? null : 1,
      players: Array.from({ length: n }, (_, s) => ({ slot: s, x: +(rnd() * 3).toFixed(1), alive: rnd() < 0.9, ammo: { rifle: { mag: 30 } } })),
      you: { slot: 0, ack: i, ab: [[2, 0], [1, +(rnd() * 2).toFixed(1)]], dash: rnd() < 0.8 ? 0 : [1, 2, 3] },
    };
    const msg = wire(enc.encode(state, { now: i, st: i / 30, ev: i % 7 ? undefined : [{ type: "x" }] }));
    const full = dec.decode(msg);
    assert.ok(full);
    assert.deepEqual(full.players, state.players);
    assert.deepEqual(full.score, state.score);
    assert.equal(full.winner, state.winner);
    assert.equal(full.you.ack, i);
    assert.deepEqual(full.you.dash, state.you.dash);
    assert.equal(full.you.x, state.players[0].x, "you 带上自己的位置");
    assert.equal(full.st, i / 30);
  }
  // 丢一条：解码器发现基准不对 → null；服务器 reset 后发关键帧 → 恢复
  enc.encode({ players: [], you: { slot: 0, ack: 1 } });
  const skipped = wire(enc.encode({ players: [], you: { slot: 0, ack: 2 } }));
  assert.equal(dec.decode(skipped), null);
  enc.reset();
  const key = wire(enc.encode({ players: [{ slot: 0, x: 1 }], you: { slot: 0, ack: 3 } }));
  assert.equal(key.k, 1);
  assert.equal(dec.decode(key).you.ack, 3);
});

function fakeConn(opts = {}) {
  const c = { sessionId: "s", sent: [], bytes: 0, snaps: new SnapshotDecoder(), buffered: opts.buffered };
  c.send = (o) => {
    const text = JSON.stringify(o);
    c.bytes += Buffer.byteLength(text);
    const m = JSON.parse(text);
    if (m.t === "snap") {
      const full = c.snaps.decode(m);
      assert.ok(full);
      c.sent.push(full);
    } else c.sent.push(m);
  };
  c.sendRaw = (text) => { c.bytes += Buffer.byteLength(text); c.sent.push(JSON.parse(text)); };
  return c;
}

function liveRoom(conn) {
  const room = new Room("NET01", { practice: true });
  assert.ok(room.startPractice(conn, "玩家"));
  room.countdownEnd = room.time;
  room.step(1 / 30);
  assert.equal(room.state, "live");
  return room;
}

test("房间快照：解码后和旧版完整快照字段一致", () => {
  const conn = fakeConn();
  const room = liveRoom(conn);
  const me = room.seats[0];
  for (let i = 1; i <= 90; i++) {
    room.queueInput(me, { seq: i, keys: KEY.FORWARD | (i % 20 < 10 ? KEY.LEFT : KEY.RIGHT), yaw: i * 0.01, pitch: 0, fire: i % 4 === 0 });
    room.step(1 / 30);
    room.pushSnapshot();
    const snap = conn.sent.filter((m) => m.t === "snapshot").at(-1);
    const legacyPlayers = room.seats.filter(Boolean).map((s) => {
      const info = serializePlayer(s);
      info.respawn = s.alive ? 0 : Math.max(0, +(s.respawnAt - room.time).toFixed(2));
      return info;
    });
    assert.deepEqual(snap.players, wire(legacyPlayers));
    const mine = wire(legacyPlayers.find((p) => p.slot === me.slot));
    for (const k of Object.keys(mine)) assert.deepEqual(snap.you[k], mine[k], `you.${k}`);
    assert.equal(snap.you.ack, me.lastAck);
    assert.equal(snap.state, "live");
  }
});

test("流量：增量快照比旧版完整快照小很多", () => {
  const conn = fakeConn();
  const room = liveRoom(conn);
  const me = room.seats[0];
  conn.bytes = 0;
  let legacyBytes = 0;
  for (let i = 1; i <= 300; i++) {
    room.queueInput(me, { seq: i, keys: KEY.FORWARD | (i % 40 < 20 ? KEY.LEFT : KEY.RIGHT), yaw: i * 0.02, pitch: 0, fire: i % 3 === 0 });
    room.step(1 / 30);
    room.pushSnapshot();
    const snap = conn.sent.filter((m) => m.t === "snapshot").at(-1);
    legacyBytes += Buffer.byteLength(JSON.stringify(snap));
  }
  assert.ok(conn.bytes * 3 < legacyBytes, `增量 ${conn.bytes}B 应远小于完整 ${legacyBytes}B`);
});

test("背压：客户端发送缓冲积压时跳过快照，事件留到下一帧补发，不丢不错位", () => {
  let backlog = 0;
  const conn = fakeConn({ buffered: () => backlog });
  const room = liveRoom(conn);
  const me = room.seats[0];
  const countSnaps = () => conn.sent.filter((m) => m.t === "snapshot").length;
  const before = countSnaps();
  backlog = 64 * 1024;
  for (let i = 1; i <= 15; i++) {
    room.queueInput(me, { seq: i, keys: 0, yaw: 0, pitch: 0, fire: true });
    room.step(1 / 30);
    room.pushSnapshot();
  }
  assert.equal(countSnaps(), before, "积压时不再发快照");
  assert.ok(room.snapSkipped >= 15);
  backlog = 0;
  room.step(1 / 30);
  room.pushSnapshot();
  const snap = conn.sent.filter((m) => m.t === "snapshot").at(-1);
  assert.ok(snap.events.filter((e) => e.type === "shot" && e.by === me.slot).length >= 2, "积压期间的开火事件补发了");
  assert.equal(snap.you.ack, 15);
});
