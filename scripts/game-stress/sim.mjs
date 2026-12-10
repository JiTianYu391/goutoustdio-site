// 联机压测的“虚拟时间”模拟器：不开端口、不连网，直接驱动服务器的 Room，
// 客户端照着 public/game/js/main.js 的网络部分写（预测、对账、按服务器时间插值、自适应插值延迟、
// 开火时上报 rt 做延迟补偿），中间用一条可设延迟 / 抖动 / 丢包的“TCP 管道”连起来。
//
// 量的东西：
//   - 服务器每次 update 的 CPU 耗时（真实时间，p50 / p99 / max）
//   - 每人下行流量、快照大小
//   - 命中判定：客户端画面里打中了，服务器认不认（确认率）；客户端开了枪服务器却没开（丢枪）；
//     画面里没打中服务器却判中（幽灵命中）
//   - 远端平滑度：客户端插值缓冲见底的帧占比、服务器上人类玩家一帧没吃到输入的 tick 占比
//
// 全程用虚拟时钟（替换 Date.now），所以 1 分钟的对局几秒就跑完，结果可复现（固定随机种子）。

import { Room } from "../../server/game/room.js";
import { SnapshotDecoder } from "../../public/game/js/netcodec.js";
import {
  TICK_DT,
  SNAPSHOT_DT,
  WEAPONS,
  KEY,
  clamp,
  lerpAngle,
  stepPlayer,
  eyePosition,
  raycastMap,
  raycastPlayer,
  shotDirection,
  shotSeed,
  currentSpread,
  createAmmo,
} from "../../public/game/js/shared.js";
import * as shared from "../../public/game/js/shared.js";
import { fireInterval, consumesAmmo } from "../../public/game/js/abilities.js";

// ---------- 小工具 ----------

// 和客户端用同一套“时间到了没有”的判断（新版 shared.js 带容差；旧版没有就退回 >=，用来量改前的数据）
// LEGACY = 跑在改之前的代码上（shared.js 还没有 timeReached），客户端也按旧版 main.js 的顺序算，用来出“改前”数据。
const LEGACY = !shared.timeReached;
const timeReached = shared.timeReached || ((now, at) => now >= at);
const nextSpray = shared.nextSpray || ((spray, now, last) => (now - last > 0.4 ? 0 : Math.min(8, (spray || 0) + 1)));

/** 可复现的伪随机（mulberry32） */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pct(arr, q) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

// ---------- 网络管道 ----------

/**
 * 单向“TCP”管道：按发送顺序到达（队头阻塞），单程延迟 = rtt/2 + 抖动；
 * 丢包按 TCP 重传处理：这个包晚到 RTO（≥200ms），后面的包也跟着排队。
 */
export class Link {
  constructor(clock, { rtt = 80, jitter = 0, loss = 0, spikeEvery = 0, spikeMs = 0 } = {}, rand = Math.random) {
    this.clock = clock;
    this.rtt = rtt;
    this.jitter = jitter;
    this.loss = loss;
    this.spikeEvery = spikeEvery;
    this.spikeMs = spikeMs;
    this.rand = rand;
    this.queue = [];
    this.lastArrive = 0;
    this.bytes = 0;
    this.msgs = 0;
    this.nextSpike = spikeEvery ? clock.ms + spikeEvery * (0.5 + rand()) : Infinity;
  }

  send(text) {
    const now = this.clock.ms;
    this.bytes += text.length;
    this.msgs++;
    let at = now + this.rtt / 2 + this.jitter * this.rand();
    if (this.loss && this.rand() < this.loss) at += Math.max(200, this.rtt * 1.5);
    if (now >= this.nextSpike) {
      // 偶发的网络卡顿（WiFi 扫描、路由抖动）：这一刻起的包整体晚到 spikeMs
      at += this.spikeMs;
      this.nextSpike = now + this.spikeEvery * (0.5 + this.rand());
    }
    at = Math.max(at, this.lastArrive);
    this.lastArrive = at;
    this.queue.push({ at, text });
  }

  /** 取出到点的消息 */
  poll() {
    const out = [];
    while (this.queue.length && this.queue[0].at <= this.clock.ms) out.push(this.queue.shift().text);
    return out;
  }
}

// ---------- 服务器端：模拟 index.js 的消息处理 ----------

const INPUT_BURST = 45;

function serverOnMessage(room, conn, text) {
  const msg = JSON.parse(text);
  const p = conn.player;
  if (msg.t === "ping") {
    if (p && Number.isFinite(msg.rtt)) p.rtt = Math.min(0.5, Math.max(0.01, msg.rtt));
    conn.send({ t: "pong", ts: msg.ts, now: Date.now() / 1000 });
    return;
  }
  if (msg.t === "resync") {
    conn.snapEnc?.reset();
    return;
  }
  if (msg.t !== "input" || !p || room.state !== "live") return;
  const seq = msg.seq | 0;
  if (seq <= (p.lastQueuedSeq || 0)) return;
  const nowMs = Date.now();
  if (!p.inputTokensAt) {
    p.inputTokens = INPUT_BURST;
    p.inputTokensAt = nowMs;
  } else {
    const dt = Math.min(2, (nowMs - p.inputTokensAt) / 1000);
    p.inputTokens = Math.min(INPUT_BURST, p.inputTokens + dt * 36);
    p.inputTokensAt = nowMs;
  }
  if (p.inputTokens < 1) {
    conn.droppedInputs = (conn.droppedInputs || 0) + 1;
    return;
  }
  p.inputTokens -= 1;
  p.lastQueuedSeq = seq;
  room.queueInput(p, {
    seq,
    keys: (msg.keys | 0) & 0x7f,
    yaw: Number(msg.yaw),
    pitch: Number(msg.pitch),
    fire: !!msg.fire,
    reload: !!msg.reload,
    aim: !!msg.aim,
    slot: msg.slot === 1 || msg.slot === 2 || msg.slot === 3 ? msg.slot : 0,
    ab: 0,
    rt: Number.isFinite(Number(msg.rt)) ? Number(msg.rt) : null,
  });
}

// ---------- 客户端：照 main.js 的网络部分 ----------

export class SimClient {
  constructor(name, clock, rand, { weapon = "rifle", aimError = 0 } = {}) {
    this.name = name;
    this.clock = clock;
    this.rand = rand;
    this.weaponPref = weapon;
    this.aimError = aimError;
    this.dec = new SnapshotDecoder();
    this.buf = [];
    this.stSamples = [];
    this.stOffset = NaN;
    this.jitterEma = 0;
    this.jitterPeak = 0;
    this.interpDelay = 0.1;
    this.local = null;
    this.history = [];
    this.seq = 0;
    this.localTime = 0;
    this.accumulator = 0;
    this.remoteView = null;
    this.remoteRenderSt = NaN;
    this.mySlot = 0;
    this.state = "waiting";
    this.rtt = 0.1;
    this.lastPingAt = -10;
    this.lastLocalShotAt = -10;
    this.strafe = 1;
    this.strafeUntil = 0;
    this.up = null;
    // 统计
    this.shots = new Map(); // seed → { localHit, srvHit, srv, at }
    this.lastSrvShot = null;
    this.stat = {
      frames: 0,
      underrun: 0,
      corrections: 0,
      srvShotsUnmatched: 0,
      hitsOnMe: 0,
      kills: 0,
      deaths: 0,
      interp: [],
      snapGap: [],
      unlag: [],
    };
    this.lastSnapRecv = 0;
  }

  now() {
    return this.clock.ms / 1000;
  }

  send(obj) {
    this.up.send(JSON.stringify(obj));
  }

  onMessage(text) {
    let msg = JSON.parse(text);
    if (msg.t === "pong") {
      const sample = this.now() - msg.ts;
      this.rtt = this.rtt * 0.8 + sample * 0.2;
      return;
    }
    if (msg.t !== "snap") return;
    const full = this.dec.decode(msg);
    if (!full) {
      this.send({ t: "resync" });
      return;
    }
    this.onSnapshot(full);
  }

  onSnapshot(msg) {
    const now = this.now();
    if (this.lastSnapRecv) this.stat.snapGap.push(now - this.lastSnapRecv);
    this.lastSnapRecv = now;
    const prevState = this.state;
    this.state = msg.state;
    this.mySlot = msg.you.slot ?? this.mySlot;
    this.buf.push({ recv: now, now: msg.now, st: Number(msg.st), players: msg.players || [], you: msg.you });
    if (this.buf.length > 30) this.buf.shift();
    const st = Number(msg.st);
    if (Number.isFinite(st)) {
      const sample = now - st;
      this.stSamples.push(sample);
      if (this.stSamples.length > 60) this.stSamples.shift();
      let min = Infinity;
      for (const v of this.stSamples) if (v < min) min = v;
      this.stOffset = min;
      const jit = sample - min;
      this.jitterEma = this.jitterEma * 0.92 + jit * 0.08;
      this.jitterPeak = Math.max(jit, this.jitterPeak * 0.985);
      const want = clamp(SNAPSHOT_DT * 1.5 + this.jitterPeak, 0.06, 0.3);
      this.interpDelay += (want - this.interpDelay) * (want > this.interpDelay ? 0.3 : 0.02);
    }
    const you = msg.you;
    if (msg.state === "live") {
      if (!this.local || prevState !== "live") this.initLocal(you);
      if (you.alive && !this.local.alive) this.initLocal(you);
      if (!you.alive && this.local.alive) {
        this.local.alive = false;
      }
      this.syncVitals(you);
      if (you.alive) this.reconcile(you);
    }
    this.handleEvents(msg.events || []);
  }

  initLocal(you) {
    this.local = {
      slot: you.slot,
      x: you.x, y: you.y, z: you.z,
      vx: 0, vy: 0, vz: 0,
      yaw: you.yaw || 0, pitch: 0,
      crouch: false, aiming: false, onGround: true, speed: 0, jumpHeld: false,
      alive: you.alive !== false,
      hp: you.hp,
      weapon: you.weapon || "rifle",
      ammo: you.ammo ? JSON.parse(JSON.stringify(you.ammo)) : createAmmo(),
      reloadLeft: 0,
      readyAt: this.localTime + 0.4,
      nextFireAt: this.localTime + 0.4,
      lastShotAt: -10,
      spray: 0,
      ab: null,
      fx: null,
    };
    this.history = [];
  }

  syncVitals(you) {
    const l = this.local;
    l.hp = you.hp;
    l.alive = you.alive !== false;
    if (!LEGACY) {
      this.syncWeaponState(you);
      return;
    }
    const quiet = this.now() - this.lastLocalShotAt > 0.4;
    if (you.ammo) {
      for (const id of ["rifle", "pistol", "sniper"]) {
        const srv = you.ammo[id];
        const mine = l.ammo[id];
        if (!srv || !mine) continue;
        if (quiet) {
          mine.mag = srv.mag;
          mine.reserve = srv.reserve;
        } else {
          mine.mag = Math.min(mine.mag, srv.mag);
          mine.reserve = Math.min(mine.reserve, srv.reserve);
        }
      }
    }
    if (you.reload > 0.05) l.reloadLeft = Math.max(l.reloadLeft, you.reload);
  }

  // main.js _syncWeaponState 的同款
  syncWeaponState(you) {
    if (you.alive === false) return;
    const l = this.local;
    const ack = you.ack | 0;
    const h = ack > 0 ? this.history.find((e) => e.seq === ack) : null;
    if (!h?.weapon) {
      if (you.ammo) {
        for (const id of ["rifle", "pistol", "sniper"]) {
          const srv = you.ammo[id];
          const mine = l.ammo[id];
          if (srv && mine && (this.history.length === 0 || ack >= this.seq)) {
            mine.mag = srv.mag;
            mine.reserve = srv.reserve;
          }
        }
      }
      if (you.reload > 0.05 && ack >= this.seq) l.reloadLeft = Math.max(l.reloadLeft, you.reload);
      return;
    }
    if (you.ammo) {
      for (const id of ["rifle", "pistol", "sniper"]) {
        const srv = you.ammo[id];
        const mine = l.ammo[id];
        const then = h.weapon.ammo[id];
        if (!srv || !mine || !then) continue;
        const dMag = srv.mag - then[0];
        const dRes = srv.reserve - then[1];
        if (!dMag && !dRes) continue;
        this.stat.ammoFixes = (this.stat.ammoFixes || 0) + 1;
        mine.mag = Math.max(0, Math.min(WEAPONS[id].mag, mine.mag + dMag));
        mine.reserve = Math.max(0, mine.reserve + dRes);
        for (const e of this.history) {
          // 包括 ack 这一帧自己：同一个 ack 的下一份快照不会再补一次
          if (e.seq < ack || !e.weapon) continue;
          e.weapon.ammo[id][0] += dMag;
          e.weapon.ammo[id][1] += dRes;
        }
      }
    }
    const diff = (you.reload > 0 ? you.reload : 0) - h.weapon.reload;
    if (Math.abs(diff) > TICK_DT * 0.5) {
      this.stat.reloadFixes = (this.stat.reloadFixes || 0) + 1;
      l.reloadLeft = Math.max(0, l.reloadLeft + diff);
      for (const e of this.history) if (e.seq >= ack && e.weapon) e.weapon.reload = Math.max(0, e.weapon.reload + diff);
    }
  }

  reconcile(you) {
    const ack = you.ack | 0;
    const idx = this.history.findIndex((h) => h.seq === ack);
    if (idx < 0) return;
    const h = this.history[idx];
    const err = Math.hypot(you.x - h.after.x, you.y - h.after.y, you.z - h.after.z);
    if (err > 0.06) {
      this.stat.corrections++;
      const l = this.local;
      l.x = you.x; l.y = you.y; l.z = you.z;
      l.vx = you.vx || 0; l.vy = you.vy || 0; l.vz = you.vz || 0;
      l.onGround = you.onGround !== false;
      l.crouch = !!you.crouch;
      for (const h2 of this.history.slice(idx + 1)) {
        stepPlayer(l, { keys: h2.frame.keys, yaw: h2.frame.yaw, pitch: h2.frame.pitch, aim: h2.frame.aim }, TICK_DT);
        h2.after = { x: l.x, y: l.y, z: l.z };
      }
    }
    this.history = this.history.slice(idx + 1);
  }

  handleEvents(events) {
    for (const ev of events) {
      if (ev.type === "shot" && ev.by === this.mySlot) {
        const rec = this.shots.get(ev.seed);
        if (rec) rec.srv = true;
        else this.stat.srvShotsUnmatched++;
        this.lastSrvShot = rec || null;
        continue;
      }
      if (ev.type === "hit" && ev.by === this.mySlot) {
        if (this.lastSrvShot) this.lastSrvShot.srvHit = true;
      } else if (ev.type === "hit" && ev.target === this.mySlot) {
        this.stat.hitsOnMe++;
      } else if (ev.type === "kill") {
        if (ev.by === this.mySlot) this.stat.kills++;
        if (ev.target === this.mySlot) {
          this.stat.deaths++;
          // 服务器上已经死了、客户端还不知道时开的枪，服务器理所当然不认（“死后开枪”），单独统计
          const since = this.now() - this.rtt * 1.3 - 0.06;
          for (const s of this.shots.values()) if (s.at > since) s.posthumous = true;
        }
      }
      this.lastSrvShot = null;
    }
  }

  // main.js _sampleRemoteSt 的同款
  sampleRemote(now) {
    if (!this.buf.length || !Number.isFinite(this.stOffset)) return null;
    const remoteSlot = 1 - this.mySlot;
    const buf = this.buf;
    const latest = buf[buf.length - 1];
    let renderSt = now - this.stOffset - this.interpDelay;
    let a = null;
    let b = null;
    let extra = 0;
    if (renderSt >= latest.st) {
      a = b = latest;
      extra = Math.min(0.06, renderSt - latest.st);
      if (renderSt - latest.st > 0.005) this.stat.underrun++;
      renderSt = latest.st + extra;
    } else {
      for (let i = buf.length - 1; i >= 0; i--) {
        if (buf[i].st <= renderSt) {
          a = buf[i];
          b = buf[i + 1] || buf[i];
          break;
        }
      }
      if (!a) {
        a = b = buf[0];
        renderSt = a.st;
      }
    }
    const p0 = a.players.find((p) => p.slot === remoteSlot) || b.players.find((p) => p.slot === remoteSlot);
    const p1 = b.players.find((p) => p.slot === remoteSlot) || p0;
    if (!p0 || !p1) return null;
    const span = b.st - a.st;
    const t = span > 1e-6 ? clamp((renderSt - a.st) / span, 0, 1) : 1;
    let x = p0.x + (p1.x - p0.x) * t;
    let y = p0.y + (p1.y - p0.y) * t;
    let z = p0.z + (p1.z - p0.z) * t;
    if (Math.hypot(p1.x - p0.x, p1.z - p0.z) > 3 || p0.alive !== p1.alive) {
      x = p1.x; y = p1.y; z = p1.z;
    } else if (extra > 0 && p1.alive) {
      x += (p1.vx || 0) * extra;
      z += (p1.vz || 0) * extra;
    }
    this.remoteRenderSt = renderSt;
    return {
      slot: remoteSlot,
      x, y, z,
      yaw: lerpAngle(p0.yaw, p1.yaw, t),
      crouch: !!p1.crouch,
      alive: p1.alive !== false,
    };
  }

  /** 一个渲染帧（main.js _frame 里与网络有关的部分） */
  frame(dt) {
    const now = this.now();
    this.stat.frames++;
    if (now - this.lastPingAt >= 2) {
      this.lastPingAt = now;
      this.send({ t: "ping", ts: now, rtt: +this.rtt.toFixed(3) });
    }
    if (!this.local) return;
    this.remoteView = this.sampleRemote(now);
    if (this.state === "live" && this.local.alive) {
      this.stat.interp.push(this.interpDelay);
      this.accumulator += dt;
      let steps = 0;
      while (this.accumulator >= TICK_DT && steps < 5) {
        this.step();
        this.accumulator -= TICK_DT;
        steps++;
      }
    } else {
      this.accumulator = 0;
    }
  }

  /** “玩家”：对着画面里的敌人胸口打（可加准星误差），左右横移，看不见就往对方那边走 */
  brain() {
    const l = this.local;
    const r = this.remoteView;
    const now = this.now();
    let keys = 0;
    let yaw = l.yaw;
    let pitch = l.pitch;
    let fire = false;
    if (now > this.strafeUntil) {
      this.strafe = this.rand() < 0.5 ? -1 : 1;
      this.strafeUntil = now + 0.5 + this.rand() * 1.0;
    }
    if (r && r.alive) {
      const eye = eyePosition(l);
      const tx = r.x;
      const ty = r.y + (r.crouch ? 0.75 : 1.05);
      const tz = r.z;
      const dx = tx - eye.x;
      const dy = ty - eye.y;
      const dz = tz - eye.z;
      const flat = Math.hypot(dx, dz) || 1e-3;
      const dist = Math.hypot(flat, dy);
      yaw = Math.atan2(-dx, -dz) + (this.rand() - 0.5) * this.aimError;
      pitch = Math.atan2(dy, flat) + (this.rand() - 0.5) * this.aimError;
      const los = raycastMap(eye.x, eye.y, eye.z, dx / dist, dy / dist, dz / dist, dist) > dist - 0.3;
      if (los) {
        fire = true;
        keys |= this.strafe > 0 ? KEY.RIGHT : KEY.LEFT;
      } else {
        // 卡住（0.5 秒没挪动）就换个随机方向走一会儿，免得两个“玩家”顶着同一个墙角
        if (Math.hypot(l.x - (this.lastX ?? 0), l.z - (this.lastZ ?? 0)) > 0.3 || this.lastMoveAt === undefined) {
          this.lastX = l.x;
          this.lastZ = l.z;
          this.lastMoveAt = now;
        } else if (now - this.lastMoveAt > 0.5 && now > (this.wanderUntil || 0)) {
          const a = this.rand() * Math.PI * 2;
          this.wander = [Math.cos(a), Math.sin(a)];
          this.wanderUntil = now + 0.6 + this.rand() * 0.8;
          this.lastMoveAt = now;
        }
        let gx = dx / flat;
        let gz = dz / flat;
        if (now < (this.wanderUntil || 0)) [gx, gz] = this.wander;
        const safe = Room.prototype.avoid.call(null, l, gx, gz);
        const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
        const rx = Math.cos(yaw), rz = -Math.sin(yaw);
        const f = safe.x * fx + safe.z * fz;
        const s = safe.x * rx + safe.z * rz;
        if (f > 0.25) keys |= KEY.FORWARD; else if (f < -0.25) keys |= KEY.BACK;
        if (s > 0.25) keys |= KEY.RIGHT; else if (s < -0.25) keys |= KEY.LEFT;
        if (Math.hypot(l.vx, l.vz) < 0.3 && l.onGround && this.rand() < 0.1) keys |= KEY.JUMP;
      }
    }
    return { keys, yaw: Math.round(yaw * 1e4) / 1e4, pitch: Math.round(clamp(pitch, -1.5, 1.5) * 1e4) / 1e4, fire };
  }

  step() {
    const l = this.local;
    const b = this.brain();
    const frame = { seq: ++this.seq, keys: b.keys, yaw: b.yaw, pitch: b.pitch, fire: b.fire, aim: false };
    this.localTime += TICK_DT;
    if (!LEGACY) this.tickReload();
    stepPlayer(l, frame, TICK_DT);
    if (LEGACY) this.tickReload();
    if (frame.fire) this.localFire(frame);
    const a = l.ammo;
    this.history.push({
      seq: frame.seq,
      frame,
      after: { x: l.x, y: l.y, z: l.z },
      weapon: {
        ammo: { rifle: [a.rifle.mag, a.rifle.reserve], pistol: [a.pistol.mag, a.pistol.reserve], sniper: [a.sniper.mag, a.sniper.reserve] },
        reload: Math.max(0, l.reloadLeft || 0),
      },
    });
    if (this.history.length > 150) this.history.shift();
    const msg = { t: "input", seq: frame.seq, yaw: frame.yaw, pitch: frame.pitch };
    if (frame.keys) msg.keys = frame.keys;
    if (frame.fire) msg.fire = 1;
    if (frame.fire && Number.isFinite(this.remoteRenderSt)) msg.rt = +this.remoteRenderSt.toFixed(4);
    this.send(msg);
  }

  tickReload() {
    const l = this.local;
    if (!(l.reloadLeft > 0)) return;
    if (LEGACY) {
      l.reloadLeft = Math.max(0, l.reloadLeft - TICK_DT);
      if (l.reloadLeft !== 0) return;
    } else {
      l.reloadLeft -= TICK_DT;
      if (l.reloadLeft > shared.TIME_EPS) return;
      l.reloadLeft = 0;
    }
    const w = WEAPONS[l.weapon];
    const ammo = l.ammo[l.weapon];
    const take = Math.min(w.mag - ammo.mag, ammo.reserve);
    ammo.mag += take;
    ammo.reserve -= take;
  }

  // main.js _localFire 的同款（去掉画面和声音）
  localFire(frame) {
    const l = this.local;
    const w = WEAPONS[l.weapon] || WEAPONS.rifle;
    if (!timeReached(this.localTime, l.readyAt)) return;
    if (l.reloadLeft > 0) return;
    const ammo = l.ammo[l.weapon];
    if (ammo.mag <= 0) {
      if (ammo.mag < w.mag && ammo.reserve > 0) {
        l.reloadLeft = w.reload;
        l.spray = 0;
      }
      return;
    }
    if (!timeReached(this.localTime, l.nextFireAt)) return;
    if (consumesAmmo(l)) ammo.mag--;
    l.nextFireAt = this.localTime + fireInterval(l, w);
    this.lastLocalShotAt = this.now();
    l.spray = nextSpray(l.spray, this.localTime, LEGACY ? l.lastShotAt || -10 : l.lastShotAt ?? -10);
    l.lastShotAt = this.localTime;
    const spread = currentSpread(l, l.weapon, l.spray);
    const seed = shotSeed(this.mySlot, frame.seq, l.spray);
    const dir = shotDirection(frame.yaw, frame.pitch, spread, seed);
    const eye = eyePosition(l);
    const endT = Math.min(raycastMap(eye.x, eye.y, eye.z, dir.x, dir.y, dir.z, w.range), w.range);
    let localHit = false;
    if (this.remoteView?.alive) localHit = !!raycastPlayer(eye.x, eye.y, eye.z, dir.x, dir.y, dir.z, this.remoteView, endT);
    this.shots.set(seed, { localHit, srv: false, srvHit: false, at: this.now() });
  }

  summary(cutoff, deadTarget) {
    let local = 0, srv = 0, localHit = 0, confirmed = 0, phantom = 0, posthumous = 0, overkill = 0;
    for (const [seed, s] of this.shots) {
      if (s.at > cutoff) continue; // 最后一秒还在路上的不算
      if (s.posthumous && !s.srv) {
        posthumous++;
        continue;
      }
      // 打的是服务器上已经死掉的对手（前一枪已经打死，画面还没收到）：不算判定问题
      if (deadTarget.has(`${this.mySlot}:${seed}`)) {
        overkill++;
        continue;
      }
      local++;
      if (s.srv) srv++;
      if (s.localHit) {
        localHit++;
        if (s.srvHit) confirmed++;
      } else if (s.srvHit) phantom++;
    }
    return { local, srv, localHit, confirmed, phantom, posthumous, overkill };
  }
}

// ---------- 一场模拟 ----------

/**
 * @param {object} o
 * @param {"bot"|"pvp"} o.mode   人机（练习房）或两人联机
 * @param {number} o.rooms       同时开多少个房间（压服务器 CPU）
 * @param {number} o.seconds     每个房间开打后模拟多少秒
 * @param {number} o.rtt         往返延迟 ms
 * @param {number} o.jitter      单程额外随机延迟上限 ms
 * @param {number} o.loss        丢包率（0~1），按 TCP 重传算
 * @param {number} o.spikeEvery  平均多少 ms 来一次网络卡顿（0 = 不卡）
 * @param {number} o.spikeMs     每次卡顿多长 ms
 * @param {number} o.fps         客户端帧率
 * @param {number} o.hostJitter  服务器定时器抖动上限 ms（弱主机）
 * @param {number} o.aimError    “玩家”准星误差（弧度）
 * @param {number} o.seed        随机种子
 */
export function runSim(o = {}) {
  const opt = {
    mode: "bot", rooms: 1, seconds: 60, rtt: 80, jitter: 10, loss: 0, spikeEvery: 0, spikeMs: 0,
    fps: 60, hostJitter: 2, aimError: 0, seed: 7, ...o,
  };
  const rand = rng(opt.seed);
  const clock = { ms: 1_700_000_000_000 };
  const realNow = Date.now;
  const realRandom = Math.random;
  Date.now = () => clock.ms;
  Math.random = rand; // 机器人行为也可复现
  try {
    return simulate(opt, clock, rand);
  } finally {
    Date.now = realNow;
    Math.random = realRandom;
  }
}

function simulate(opt, clock, rand) {
  const games = [];
  const linkOpt = { rtt: opt.rtt, jitter: opt.jitter, loss: opt.loss, spikeEvery: opt.spikeEvery, spikeMs: opt.spikeMs };
  for (let i = 0; i < opt.rooms; i++) {
    const room = new Room(`S${i}`, { practice: opt.mode === "bot" });
    const clients = [];
    const humans = opt.mode === "bot" ? 1 : 2;
    for (let h = 0; h < humans; h++) {
      const cl = new SimClient(`P${i}-${h}`, clock, rand, { aimError: opt.aimError });
      const up = new Link(clock, linkOpt, rand);
      const down = new Link(clock, linkOpt, rand);
      cl.up = up;
      const conn = {
        sessionId: `s${i}-${h}`,
        send: (obj) => down.send(JSON.stringify(obj)),
        sendRaw: (text) => down.send(text),
        buffered: () => 0,
      };
      clients.push({ cl, up, down, conn, nextFrame: clock.ms + rand() * 16 });
    }
    if (opt.mode === "bot") room.startPractice(clients[0].conn, "压测");
    else for (const c of clients) room.addHuman(c.conn, c.cl.name);
    for (const c of clients) c.player = c.conn.player;
    // 压测要一直打下去：到 10 杀也不结束（比分照常累计）
    room.endMatch = () => {};
    // 记下“开枪那一刻对手在服务器上已经死了”的枪（只用于统计分类）
    const deadTarget = new Set();
    const origPush = room.pushEvent.bind(room);
    room.pushEvent = (ev) => {
      if (ev.type === "shot") {
        const enemy = room.other(ev.by);
        if (enemy && !enemy.alive) deadTarget.add(`${ev.by}:${ev.seed}`);
      }
      origPush(ev);
    };
    // 统计人类玩家每个 tick 吃掉几个输入（理想是每 tick 正好 1 个）
    const feed = { zero: 0, one: 0, multi: 0, queue: [] };
    const orig = room.humanStep.bind(room);
    room.humanStep = (p) => {
      const before = p.lastAck;
      const q = p.inputQueue.length;
      orig(p);
      const n = p.lastAck - before;
      if (room.time - (room.liveStartedAt ?? 0) > 1 && p.alive) {
        feed.queue.push(q);
        if (n <= 0) feed.zero++;
        else if (n === 1) feed.one++;
        else feed.multi++;
      }
    };
    games.push({ room, clients, feed, liveAt: null, deadTarget });
  }

  const tickMs = 1000 / 30;
  let nextTick = clock.ms;
  const updateCost = [];
  const endAt = clock.ms + (opt.seconds + 8) * 1000; // 倒计时 + 开打
  const frameMs = 1000 / opt.fps;
  while (clock.ms < endAt) {
    clock.ms += 1;
    for (const g of games) {
      for (const c of g.clients) {
        for (const t of c.up.poll()) serverOnMessage(g.room, c.conn, t);
        for (const t of c.down.poll()) c.cl.onMessage(t);
      }
    }
    if (clock.ms >= nextTick) {
      nextTick += tickMs + (rand() - 0.5) * opt.hostJitter * 2;
      const t0 = performance.now();
      for (const g of games) g.room.update();
      updateCost.push(performance.now() - t0);
      for (const g of games) if (g.room.state === "live" && g.liveAt === null) g.liveAt = clock.ms;
    }
    for (const g of games) {
      for (const c of g.clients) {
        if (clock.ms >= c.nextFrame) {
          const dt = frameMs / 1000;
          c.nextFrame += frameMs;
          c.cl.frame(dt);
        }
      }
    }
  }

  // 汇总
  const cutoff = clock.ms / 1000 - 1.5;
  const agg = { local: 0, srv: 0, localHit: 0, confirmed: 0, phantom: 0, posthumous: 0, overkill: 0 };
  const per = [];
  let underrun = 0, frames = 0, corrections = 0, unmatched = 0, kills = 0, deaths = 0, hitsOnMe = 0, weaponFixes = 0;
  const interp = [];
  const snapGap = [];
  let downBytes = 0, upBytes = 0, snapMsgs = 0;
  const feed = { zero: 0, one: 0, multi: 0, queue: [] };
  let liveSeconds = 0;
  for (const g of games) {
    liveSeconds += g.liveAt ? (clock.ms - g.liveAt) / 1000 : 0;
    feed.zero += g.feed.zero; feed.one += g.feed.one; feed.multi += g.feed.multi;
    feed.queue.push(...g.feed.queue);
    for (const c of g.clients) {
      const s = c.cl.summary(cutoff, g.deadTarget);
      per.push(s);
      for (const k of Object.keys(agg)) agg[k] += s[k];
      underrun += c.cl.stat.underrun;
      frames += c.cl.stat.frames;
      corrections += c.cl.stat.corrections;
      unmatched += c.cl.stat.srvShotsUnmatched;
      kills += c.cl.stat.kills;
      deaths += c.cl.stat.deaths;
      hitsOnMe += c.cl.stat.hitsOnMe;
      weaponFixes += (c.cl.stat.ammoFixes || 0) + (c.cl.stat.reloadFixes || 0);
      interp.push(...c.cl.stat.interp);
      snapGap.push(...c.cl.stat.snapGap);
      downBytes += c.down.bytes;
      upBytes += c.up.bytes;
      snapMsgs += c.down.msgs;
    }
  }
  const humans = games.reduce((n, g) => n + g.clients.length, 0);
  const secs = opt.seconds + 8;
  const ticks = feed.zero + feed.one + feed.multi || 1;
  return {
    opt,
    tick: {
      p50: pct(updateCost, 0.5),
      p99: pct(updateCost, 0.99),
      max: Math.max(0, ...updateCost),
      perRoomP50: pct(updateCost, 0.5) / opt.rooms,
    },
    net: {
      downKbpsPerPlayer: (downBytes * 8) / 1000 / secs / humans,
      upKbpsPerPlayer: (upBytes * 8) / 1000 / secs / humans,
      avgMsgBytes: downBytes / Math.max(1, snapMsgs),
      snapGapP50: pct(snapGap, 0.5) * 1000,
      snapGapP99: pct(snapGap, 0.99) * 1000,
    },
    shots: {
      ...agg,
      dropped: agg.local - agg.srv,
      droppedPct: agg.local ? (100 * (agg.local - agg.srv)) / agg.local : 0,
      confirmPct: agg.localHit ? (100 * agg.confirmed) / agg.localHit : 100,
      phantomPct: agg.local - agg.localHit ? (100 * agg.phantom) / (agg.local - agg.localHit) : 0,
      unmatchedSrv: unmatched,
    },
    smooth: {
      underrunPct: frames ? (100 * underrun) / frames : 0,
      interpMsP50: pct(interp, 0.5) * 1000,
      starvedTickPct: (100 * feed.zero) / ticks,
      multiTickPct: (100 * feed.multi) / ticks,
      queueP50: pct(feed.queue, 0.5),
      queueP99: pct(feed.queue, 0.99),
      weaponFixes,
      correctionsPerMin: corrections / Math.max(1e-6, liveSeconds / 60) / (humans / opt.rooms),
    },
    match: { kills, deaths, hitsOnMe },
  };
}
