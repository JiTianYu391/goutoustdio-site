// 房间与权威模拟：移动、射击、命中、计分、机器人和快照。
// 服务器每 tick 推进一次，客户端只发送输入，不决定伤害或位置。

import {
  TICK_DT,
  SNAPSHOT_DT,
  KILLS_TO_WIN,
  COUNTDOWN_SECONDS,
  PRACTICE_COUNTDOWN,
  RESPAWN_TIME,
  WEAPONS,
  KEY,
  TICK_RATE,
  createPlayerState,
  resetForSpawn,
  pickSpawn,
  stepPlayer,
  eyePosition,
  raycastMap,
  raycastPlayer,
  shotDirection,
  shotSeed,
  currentSpread,
  damageFor,
  collides,
  clamp,
  wrapAngle,
  serializePlayer,
  timeReached,
  nextSpray,
} from "../../public/game/js/shared.js";
import { COSMETIC_BY_ID, DEFAULT_LOADOUT } from "../../public/game/js/cosmetics.js";
import {
  ULT,
  activateAbility,
  abilityIdFromIndex,
  addUltCharge,
  recordTrail,
  trailPoint,
  fireInterval,
  consumesAmmo,
  canActivate,
  tickAbilities,
  absorbDamage,
  clearEffects,
  serializeAbilities,
  serializeDash,
} from "../../public/game/js/abilities.js";
import { SnapshotEncoder } from "../../public/game/js/netcodec.js";

const BOT_NAME = "训练机器人";
const DISCONNECT_GRACE = 15000;
const MAX_QUEUED_INPUTS = 45; // 1.5s：服务器或网络卡一下时不丢输入
// 延迟补偿最多回退 1s（和 Source 引擎 sv_maxunlag 默认值一样）。
// 回退量 ≈ 往返延迟 + 客户端插值延迟（自适应，最高 0.3s）+ 输入在服务器排队的时间；
// 旧版 0.5s 在 200ms 以上的 ping 加一点抖动时就不够了，被截断的那些枪会判在敌人“现在”的位置 → 打不中。
const MAX_UNLAG = 1.0;
// 人类玩家的输入帧时钟最多领先服务器时间这么多（防止发包加速让射速变快）
const CMD_LEAD = 0.25;
// 自适应输入缓冲最多攒几帧（见 humanStep）
const MAX_INPUT_BUFFER = 3;
const CMD_MAX_LAG = 1.5;
const BOT_REACT = 0.2;
const MAX_EVENTS = 48;
// 发送缓冲里积压超过这么多字节就跳过快照（增量快照每份约 0.1~0.4KB，16KB ≈ 落后 1 秒以上）
const SNAPSHOT_BACKLOG_BYTES = 16 * 1024;

let botSeqSeed = 100000;

export class Room {
  constructor(code, { practice = false } = {}) {
    this.code = code;
    this.practice = practice;
    this.seats = [null, null];
    this.state = "waiting";
    this.time = 0;
    this.countdownEnd = 0;
    this.winner = null;
    this.endReason = null;
    this.pendingEvents = [];
    this.history = [];
    this.lastReal = Date.now();
    this.acc = 0;
    this.lastSnapshotAt = -1;
    this.lastSnapshotSentAt = -1;
    this.emptySince = 0;
    this.createdAt = Date.now();
    this.closed = false;
  }

  humans() {
    return this.seats.filter((p) => p && !p.bot && p.connected);
  }

  other(slot) {
    return this.seats[1 - slot] || null;
  }

  seatInfo(p) {
    if (!p) return null;
    return {
      slot: p.slot,
      name: p.name,
      bot: !!p.bot,
      connected: p.connected !== false,
      kills: p.kills,
      deaths: p.deaths,
      // 账号玩家：带 ✓ 标记、称号与作战服（对手据此渲染外观）；游客与机器人用默认
      account: !!p.userId,
      title: COSMETIC_BY_ID.get(p.loadout?.title)?.text || "",
      outfit: p.loadout?.outfit || DEFAULT_LOADOUT.outfit,
    };
  }

  roomInfoFor(p) {
    return {
      t: "room",
      code: this.code,
      state: this.state,
      practice: this.practice,
      target: KILLS_TO_WIN,
      countdown: this.state === "countdown" ? Math.max(0, this.countdownEnd - this.time) : 0,
      score: [this.seats[0]?.kills || 0, this.seats[1]?.kills || 0],
      winner: this.winner,
      youSlot: p?.slot ?? null,
      seats: this.seats.map((s) => this.seatInfo(s)),
    };
  }

  broadcast(obj) {
    const text = JSON.stringify(obj);
    for (const p of this.seats) {
      if (p?.conn && p.connected !== false) p.conn.sendRaw(text);
    }
  }

  broadcastRoomInfo() {
    for (const p of this.seats) {
      if (p?.conn) p.conn.send(this.roomInfoFor(p));
    }
  }

  addHuman(conn, name) {
    if (this.state !== "waiting") return null;
    const slot = this.seats[0] ? (this.seats[1] ? -1 : 1) : 0;
    if (slot < 0) return null;
    const enemy = this.other(slot);
    const spawn = pickSpawn(slot, enemy);
    const p = createPlayerState(spawn, slot, name);
    p.bot = false;
    p.conn = conn;
    p.connected = true;
    p.sessionId = conn.sessionId;
    p.userId = conn.userId || null;
    p.loadout = conn.loadout || { ...DEFAULT_LOADOUT };
    p.inputQueue = [];
    p.lastAck = 0;
    p.cmdTime = this.time;
    p.rtt = 0.08;
    p.lastInputYaw = p.yaw;
    p.lastInputPitch = 0;
    p.disconnectAt = 0;
    this.seats[slot] = p;
    conn.room = this;
    conn.player = p;
    if (this.humans().length > 0) this.emptySince = 0;
    this.broadcastRoomInfo();
    if (this.seats.filter(Boolean).length === 2) {
      this.beginCountdown(COUNTDOWN_SECONDS);
    }
    return p;
  }

  addBot(slot, keepStats = false) {
    const enemy = this.other(slot);
    const spawn = pickSpawn(slot, enemy);
    const p = createPlayerState(spawn, slot, BOT_NAME);
    p.bot = true;
    p.conn = null;
    p.userId = null;
    p.loadout = { ...DEFAULT_LOADOUT };
    p.connected = true;
    p.inputQueue = [];
    p.lastAck = 0;
    p.lastInputYaw = p.yaw;
    p.lastInputPitch = 0;
    p.botSeq = (++botSeqSeed) * 131;
    p.botState = {
      skill: 0.46,
      phase: Math.random() * 10,
      noiseYaw: 0,
      noisePitch: 0,
      strafe: Math.random() < 0.5 ? -1 : 1,
      strafeUntil: 0,
      burstEnd: 0,
      restUntil: 0,
      hadLos: false,
      acquireAt: 0,
      lastX: spawn.x,
      lastZ: spawn.z,
      stuck: 0,
    };
    if (keepStats && this.seats[slot]) {
      p.kills = this.seats[slot].kills;
      p.deaths = this.seats[slot].deaths;
    }
    this.seats[slot] = p;
    return p;
  }

  startPractice(conn, name) {
    const p = this.addHuman(conn, name);
    if (!p) return false;
    this.practice = true;
    this.addBot(1);
    this.seats[0].kills = 0;
    this.seats[0].deaths = 0;
    this.beginCountdown(PRACTICE_COUNTDOWN);
    return true;
  }

  beginCountdown(duration) {
    this.state = "countdown";
    this.matchSeq = (this.matchSeq || 0) + 1;
    this.liveStartedAt = null;
    this.countdownEnd = this.time + duration;
    this.winner = null;
    this.endReason = null;
    this.pendingEvents = [];
    this.history = [];
    for (const p of this.seats) {
      if (!p) continue;
      p.kills = 0;
      p.deaths = 0;
      p.inputQueue = [];
      p.lastAck = 0;
      p.cmdTime = this.time;
      p.prevFire = false;
      p.reloadEnd = 0;
      p.readyAt = 0;
      p.nextFireAt = 0;
      p.spray = 0;
      p.respawnAt = 0;
      p.ult = 0; // 新的一局大招从零开始；重生时保留
      const enemy = this.other(p.slot);
      resetForSpawn(p, pickSpawn(p.slot, enemy));
      if (p.bot) this.resetBotState(p);
    }
    this.broadcast({
      t: "start",
      code: this.code,
      countdown: duration,
      practice: this.practice,
      target: KILLS_TO_WIN,
    });
    this.broadcastRoomInfo();
    this.pushSnapshot(true);
  }

  startMatch() {
    this.state = "live";
    this.liveStartedAt = this.time;
    this.countdownEnd = 0;
    this.pendingEvents = [];
    this.history = [];
    for (const p of this.seats) {
      if (!p) continue;
      p.inputQueue = [];
      p.lastAck = 0;
      p.cmdTime = this.time;
      p.ult = 0;
      const enemy = this.other(p.slot);
      resetForSpawn(p, pickSpawn(p.slot, enemy));
      if (p.bot) this.resetBotState(p);
    }
    this.broadcast({ t: "live", at: Date.now() / 1000 });
    this.broadcastRoomInfo();
    this.pushSnapshot(true);
  }

  endMatch(winnerSlot, reason) {
    if (this.state === "ended") return;
    this.state = "ended";
    this.winner = winnerSlot;
    this.endReason = reason;
    this.pendingEvents = this.pendingEvents.slice(-12);
    this.broadcast({
      t: "ended",
      winner: winnerSlot,
      reason,
      score: [this.seats[0]?.kills || 0, this.seats[1]?.kills || 0],
      target: KILLS_TO_WIN,
    });
    this.broadcastRoomInfo();
    this.pushSnapshot(true);
    // 结算交给外部（金币、战绩）；失败不能影响对局本身
    if (this.onEnded) {
      try {
        this.onEnded(this, {
          winnerSlot,
          reason,
          liveSeconds: this.liveStartedAt === null || this.liveStartedAt === undefined ? 0 : this.time - this.liveStartedAt,
        });
      } catch (err) {
        console.error("[game] 结算失败", err);
      }
    }
  }

  /** 玩家在房间里换了外观（商店装备后） */
  setLoadout(conn, loadout) {
    const p = conn?.player;
    if (!p || p.bot || this.seats[p.slot] !== p) return;
    p.loadout = loadout;
    this.broadcastRoomInfo();
  }

  rematch() {
    if (this.state !== "ended") return false;
    if (!this.seats[0] || !this.seats[1]) return false;
    this.beginCountdown(COUNTDOWN_SECONDS);
    return true;
  }

  replaceWithBot(slot) {
    const old = this.seats[slot];
    if (!old || old.bot) return;
    this.addBot(slot, true);
    this.broadcast({ t: "toast", message: "对手离开了，机器人接管了对局" });
    this.broadcastRoomInfo();
    this.pushSnapshot(true);
  }

  removeSeat(slot) {
    const p = this.seats[slot];
    if (!p) return;
    if (p.conn) {
      p.conn.room = null;
      p.conn.player = null;
    }
    this.seats[slot] = null;
    if (this.state === "countdown" && this.seats.filter(Boolean).length < 2) {
      this.state = "waiting";
      this.countdownEnd = 0;
    }
    if (this.state === "live" && this.seats.filter(Boolean).length < 2) {
      this.endMatch(this.seats[0] ? 0 : 1, "left");
    }
    if (!this.humans().length) this.emptySince = Date.now();
    this.broadcastRoomInfo();
  }

  handleDisconnect(player) {
    if (!player || player.bot) return;
    player.connected = false;
    player.conn = null;
    player.disconnectAt = Date.now();
    player.inputQueue = [];
    if (this.state === "waiting") {
      this.removeSeat(player.slot);
      return;
    }
    const other = this.other(player.slot);
    if (other?.conn) {
      other.conn.send({ t: "toast", message: "对手连接中断，等待重连…" });
    }
    this.broadcastRoomInfo();
    if (!this.humans().length) this.emptySince = Date.now();
  }

  handleLeave(player) {
    if (!player) return;
    const other = this.other(player.slot);
    if (this.state === "waiting") {
      this.removeSeat(player.slot);
      return;
    }
    if (other && !other.bot) {
      this.replaceWithBot(player.slot);
    } else {
      this.removeSeat(player.slot);
    }
    player.conn = null;
    if (!this.humans().length) this.emptySince = Date.now();
  }

  queueInput(player, frame) {
    if (!player || player.bot) return;
    player.lastInputAt = this.time;
    player.inputQueue.push(frame);
    if (player.inputQueue.length > MAX_QUEUED_INPUTS) {
      player.inputQueue.splice(0, player.inputQueue.length - MAX_QUEUED_INPUTS);
    }
  }

  update() {
    if (this.closed) return;
    const now = Date.now();
    let elapsed = (now - this.lastReal) / 1000;
    this.lastReal = now;
    if (elapsed > 0.5) elapsed = 0.5;
    this.acc += elapsed;
    let steps = 0;
    // 主机卡顿后补跑最多 10 帧（333ms），并且每补一帧就发一次快照：客户端按模拟时间插值，
    // 补发的帧能还原中间轨迹，而不是一次跳过去。
    while (this.acc >= TICK_DT && steps < 10) {
      this.step(TICK_DT);
      this.acc -= TICK_DT;
      steps++;
      if (this.state !== "waiting" && this.time - this.lastSnapshotAt >= SNAPSHOT_DT - 1e-6) this.pushSnapshot();
    }
    if (steps === 10) this.acc = 0;

    if (!this.humans().length && !this.emptySince) this.emptySince = now;
  }

  step(dt) {
    this.time += dt;

    if (this.state === "countdown" && this.time >= this.countdownEnd) {
      this.startMatch();
    }

    if (this.state === "live") {
      for (const p of this.seats) {
        if (!p) continue;
        // 人类玩家的换弹按输入帧计时，在 applyInput 里结算；这里只管机器人
        if (p.bot && p.reloadEnd > 0 && timeReached(this.time, p.reloadEnd)) this.finishReload(p);
        if (!p.alive && this.time >= p.respawnAt) this.respawn(p);
        if (p.alive) this.tickAbilities(p);
        if (p.alive) {
          if (p.bot) this.botStep(p);
          else this.humanStep(p);
        }
        // 回溯用的位置记录：固定 30Hz，预分配环形缓冲
        if (p.alive) recordTrail(p);
      }
      this.recordHistory();
    }

    if (this.state === "ended") {
      for (const p of this.seats) if (p) p.speed = 0;
    }

    for (const p of this.seats) {
      if (!p || p.bot || p.connected !== false) continue;
      if (Date.now() - p.disconnectAt > DISCONNECT_GRACE) {
        const other = this.other(p.slot);
        if (other && !other.bot) this.replaceWithBot(p.slot);
        else this.removeSeat(p.slot);
      }
    }
  }

  // 武器计时用的时钟：人类玩家按“已处理的输入帧数 × 1/30 秒”计（p.cmdTime），和客户端预测用的 localTime
  // 一帧一帧对齐；网络抖动让输入成批到达时，服务器时间和输入时间对不上，旧版按服务器时间算射速，
  // 同一枪客户端开了、服务器拒了（也会让连发扩散的随机种子错开），画面上打中的枪服务器判空。
  // 机器人没有输入流，直接用服务器时间。
  clockOf(p) {
    return p.bot ? this.time : p.cmdTime ?? this.time;
  }

  humanStep(p) {
    const q = p.inputQueue;
    // 自适应输入缓冲（jitter buffer，思路同 Overwatch 的服务器输入缓冲 / 语音通话的抖动缓冲）：
    // 理想情况每个 tick 正好吃 1 帧输入。网络抖动时输入有时一帧没到（这个 tick 人停住）、
    // 下一 tick 到两帧，旧版一来就全吃掉，缓冲永远是空的，于是对手看到的人一顿一顿（联机尤其明显）。
    // 现在：断粮过就多留几帧做缓冲（最多 3 帧 = 100ms），平稳 20 秒左右再慢慢退回去。
    if (!q.length) {
      if (this.time - (p.lastInputAt ?? -10) < 0.5) {
        p.inBuf = Math.min(MAX_INPUT_BUFFER, (p.inBuf || 0) + 0.5);
      }
      return;
    }
    p.inBuf = Math.max(0, (p.inBuf || 0) - TICK_DT / 20);
    // 客户端停发过输入（切后台等）时输入时钟会落后；最多只承认落后 1.5 秒（= 输入队列上限），
    // 免得攒下的“欠账”被拿来连续多吃帧加速
    if ((p.cmdTime ?? this.time) < this.time - CMD_MAX_LAG) p.cmdTime = this.time - CMD_MAX_LAG;
    const extra = q.length - 1 - Math.round(p.inBuf || 0);
    // 积压超过缓冲目标就多吃一帧慢慢追；网络卡顿后成批到达（积压很多）就一次多吃几帧
    const budget = 1 + (extra > 0 ? 1 : 0) + (extra > 6 ? 2 : 0);
    let processed = 0;
    while (q.length && processed < budget) {
      // 防加速：输入帧时钟不能领先服务器时间太多（客户端发包比 30/s 快时，多出来的帧排队等着）
      if ((p.cmdTime ?? this.time) + TICK_DT > this.time + CMD_LEAD) break;
      const frame = q.shift();
      if (!frame) continue;
      if (frame.seq > p.lastAck) p.lastAck = frame.seq;
      p.cmdTime = (p.cmdTime ?? this.time) + TICK_DT;
      this.applyInput(p, frame);
      processed++;
      if (!p.alive) break;
    }
    // 只推进真正收到的输入帧，避免服务器凭空多走一步导致客户端预测反复回滚。
  }

  applyInput(p, frame) {
    if (!p.alive) return;
    // 和客户端 _step 同序：先结算到点的换弹，再切枪 / 换弹 / 技能 / 移动 / 开火
    if (p.reloadEnd > 0 && timeReached(this.clockOf(p), p.reloadEnd)) this.finishReload(p);
    if (frame.slot === 1 || frame.slot === 2 || frame.slot === 3) {
      const id = frame.slot === 1 ? "rifle" : frame.slot === 2 ? "pistol" : "sniper";
      if (id !== p.weapon && timeReached(this.clockOf(p), p.readyAt)) {
        p.weapon = id;
        p.readyAt = this.clockOf(p) + 0.35;
        p.reloadEnd = 0;
        p.spray = 0;
        this.pushEvent({ type: "switch", by: p.slot, weapon: id });
      }
    }
    if (!frame.idle && frame.reload) this.startReload(p);
    // 技能在移动之前结算：冲刺当帧就生效，和客户端预测的顺序一致
    if (!frame.idle && frame.ab) this.useAbility(p, abilityIdFromIndex(frame.ab), frame);

    stepPlayer(p, frame, TICK_DT);
    p.lastInputYaw = p.yaw;
    p.lastInputPitch = p.pitch;

    if (!frame.idle && frame.fire) {
      const w = WEAPONS[p.weapon];
      const edge = w.auto ? true : !p.prevFire;
      p.prevFire = true;
      if (edge) this.tryFire(p, frame.seq, frame.rt);
    } else {
      p.prevFire = false;
    }
  }

  tickAbilities(p) {
    const events = tickAbilities(p, TICK_DT, true);
    for (const e of events) {
      if (e === "ult_ready") this.pushEvent({ type: "ult_ready", by: p.slot });
      else if (e === "od_end") this.pushEvent({ type: "ability_end", by: p.slot, id: "overdrive" });
    }
  }

  chargeUlt(p, amount) {
    if (addUltCharge(p, amount)) this.pushEvent({ type: "ult_ready", by: p.slot });
  }

  useAbility(p, id, input) {
    if (!id || !p.alive || this.state !== "live") return false;
    const ev = activateAbility(p, id, input, { enemy: this.other(p.slot) });
    if (!ev) return false;
    this.pushEvent(ev);
    return true;
  }

  startReload(p) {
    if (!p.alive || p.reloadEnd > 0 || !timeReached(this.clockOf(p), p.readyAt)) return false;
    const w = WEAPONS[p.weapon];
    const ammo = p.ammo[p.weapon];
    if (ammo.mag >= w.mag || ammo.reserve <= 0) return false;
    p.reloadEnd = this.clockOf(p) + w.reload;
    p.spray = 0;
    this.pushEvent({ type: "reload", by: p.slot, weapon: p.weapon, time: w.reload });
    return true;
  }

  finishReload(p) {
    const w = WEAPONS[p.weapon];
    const ammo = p.ammo[p.weapon];
    const need = w.mag - ammo.mag;
    const take = Math.min(need, ammo.reserve);
    ammo.mag += take;
    ammo.reserve -= take;
    p.reloadEnd = 0;
    p.spray = 0;
    this.pushEvent({ type: "reloaded", by: p.slot, weapon: p.weapon });
  }

  tryFire(p, seq, renderTime = null) {
    if (!p.alive || this.state !== "live") return;
    // 判断顺序和客户端 _localFire 一致：切枪中 → 换弹中 → 空弹匣（立刻开始换弹）→ 射速冷却
    const clock = this.clockOf(p);
    if (!timeReached(clock, p.readyAt)) return;
    if (p.reloadEnd > 0 && !timeReached(clock, p.reloadEnd)) return;
    const w = WEAPONS[p.weapon];
    const ammo = p.ammo[p.weapon];
    if (!ammo || ammo.mag <= 0) {
      this.startReload(p);
      return;
    }
    if (!timeReached(clock, p.nextFireAt)) return;
    if (consumesAmmo(p)) ammo.mag--;
    p.nextFireAt = clock + fireInterval(p, w);
    p.spray = nextSpray(p.spray, clock, p.lastShotAt);
    p.lastShotAt = clock;

    const eye = eyePosition(p);
    const spread = currentSpread(p, p.weapon, p.spray);
    const seed = shotSeed(p.slot, seq, p.spray);
    const dir = shotDirection(p.yaw, p.pitch, spread, seed);
    const range = w.range;
    const mapT = raycastMap(eye.x, eye.y, eye.z, dir.x, dir.y, dir.z, range);
    let endT = Math.min(mapT, range);
    let hit = null;
    let target = null;

    const enemy = this.other(p.slot);
    if (enemy && enemy.alive) {
      // 延迟补偿（Source / Overwatch 做法）：客户端随开火帧上报“画面里敌人所处的服务器时间”，
      // 服务器回退到那一刻并在两帧历史之间插值，命中判定 = 玩家屏幕上看到的位置。
      // 人机看到的就是当前状态，不回退；旧客户端没上报时退回 RTT 估算。
      let targetPos = enemy;
      if (!p.bot) {
        const t = Number.isFinite(renderTime)
          ? clamp(renderTime, this.time - MAX_UNLAG, this.time)
          : this.time - clamp((p.rtt || 0.08) / 2 + 0.1, 0.04, 0.28);
        targetPos = this.positionAt(enemy.slot, t) || enemy;
      }
      // 那一刻对手在服务器上是死的（还没重生），打不到
      if (targetPos.alive === false) targetPos = null;
      const res = targetPos && raycastPlayer(
        eye.x, eye.y, eye.z, dir.x, dir.y, dir.z,
        { ...targetPos, crouch: targetPos.crouch }, endT
      );
      if (res) {
        hit = res;
        target = enemy;
        endT = res.t;
      }
    }

    const to = {
      x: +(eye.x + dir.x * endT).toFixed(3),
      y: +(eye.y + dir.y * endT).toFixed(3),
      z: +(eye.z + dir.z * endT).toFixed(3),
    };
    this.pushEvent({
      type: "shot",
      by: p.slot,
      weapon: p.weapon,
      from: [+eye.x.toFixed(3), +eye.y.toFixed(3), +eye.z.toFixed(3)],
      to: [to.x, to.y, to.z],
      seed,
    });

    if (hit && target) {
      this.damage(p, target, hit.part, w, to);
    }
  }

  damage(shooter, target, part, weapon, point) {
    if (!target.alive) return;
    let dmg = damageFor(part, weapon.id);
    if (shooter.bot) dmg = Math.max(1, Math.round(dmg * 0.75));
    const { hpDamage, absorbed } = absorbDamage(target, dmg);
    const lost = Math.min(target.hp, hpDamage); // 溢出的伤害不算充能
    target.hp = Math.max(0, target.hp - hpDamage);
    target.lastHurtAt = this.time;
    target.lastHurtBy = shooter.slot;
    // 大招充能：打在生命值上全额，打在护盾上减半
    this.chargeUlt(shooter, (lost + absorbed * 0.5) * ULT.perDamage);
    const sEye = eyePosition(shooter);
    this.pushEvent({
      type: "hit",
      by: shooter.slot,
      target: target.slot,
      part,
      dmg,
      hp: Math.ceil(target.hp),
      sh: absorbed > 0 ? Math.round(target.fx.shieldHp) : undefined,
      absorbed: absorbed > 0 ? Math.round(absorbed) : undefined,
      at: [point.x, point.y, point.z],
      from: [+sEye.x.toFixed(2), +sEye.y.toFixed(2), +sEye.z.toFixed(2)],
    });
    if (target.hp <= 0) {
      target.alive = false;
      target.hp = 0;
      target.deaths++;
      target.respawnAt = this.time + RESPAWN_TIME;
      target.reloadEnd = 0;
      // 死亡后还在路上的旧输入作废：否则重生时会先执行几帧死前的操作（乱走、空放一枪）
      target.inputQueue = [];
      target.vx = 0;
      target.vy = 0;
      target.vz = 0;
      target.speed = 0;
      target.spray = 0;
      clearEffects(target);
      shooter.kills++;
      this.chargeUlt(shooter, ULT.kill);
      this.chargeUlt(target, ULT.death);
      this.pushEvent({
        type: "kill",
        by: shooter.slot,
        target: target.slot,
        part,
        weapon: weapon.id,
        kills: shooter.kills,
        deaths: target.deaths,
      });
      if (shooter.kills >= KILLS_TO_WIN) {
        this.endMatch(shooter.slot, "kills");
      } else {
        this.broadcastRoomInfo();
      }
    }
  }

  respawn(p) {
    const enemy = this.other(p.slot);
    resetForSpawn(p, pickSpawn(p.slot, enemy));
    if (!p.bot) {
      p.inputQueue = [];
      p.cmdTime = this.time;
    }
    p.readyAt = this.clockOf(p) + 0.4;
    p.nextFireAt = this.clockOf(p) + 0.4;
    if (p.bot) this.resetBotState(p);
    this.pushEvent({ type: "respawn", slot: p.slot });
  }

  recordHistory() {
    const entry = { t: this.time, slots: [] };
    for (const p of this.seats) {
      if (!p) continue;
      entry.slots.push({
        slot: p.slot,
        x: p.x,
        y: p.y,
        z: p.z,
        crouch: p.crouch,
        alive: p.alive,
      });
    }
    this.history.push(entry);
    while (this.history.length > TICK_RATE * 2) this.history.shift();
  }

  // 取 t 时刻的位置：在前后两条历史之间线性插值（旧版直接取前一帧，最多差 33ms）。
  positionAt(slot, t) {
    let after = null;
    let afterT = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const entry = this.history[i];
      const found = entry.slots.find((s) => s.slot === slot);
      if (!found) continue;
      if (entry.t <= t) {
        if (!after || afterT - entry.t < 1e-6) return found;
        // 重生 / 冲刺这种瞬移不插值，直接取后一帧：客户端插值（main.js _sampleRemoteSt）也是这么画的，
        // 旧版取“时间上更近的那帧”，刚重生那一下客户端画的是新位置、服务器却拿尸体的位置判命中。
        if (Math.hypot(after.x - found.x, after.z - found.z) > 3 || found.alive !== after.alive) {
          return after;
        }
        const k = (t - entry.t) / (afterT - entry.t);
        return {
          slot,
          x: found.x + (after.x - found.x) * k,
          y: found.y + (after.y - found.y) * k,
          z: found.z + (after.z - found.z) * k,
          crouch: k < 0.5 ? found.crouch : after.crouch,
          alive: found.alive,
        };
      }
      after = found;
      afterT = entry.t;
    }
    return after;
  }

  pushEvent(ev) {
    this.pendingEvents.push(ev);
    if (this.pendingEvents.length > 48) this.pendingEvents.splice(0, this.pendingEvents.length - 48);
  }

  pushSnapshot(force = false) {
    if (this.state === "waiting") return;
    if (!force && this.time - this.lastSnapshotAt < SNAPSHOT_DT - 1e-6) return;
    this.lastSnapshotAt = this.time;
    const events = this.pendingEvents;
    this.pendingEvents = [];
    // 所有人共用的部分只序列化一次
    const players = this.seats.filter(Boolean).map((s) => {
      const info = serializePlayer(s);
      info.respawn = s.alive ? 0 : Math.max(0, +(s.respawnAt - this.time).toFixed(2));
      return info;
    });
    const score = [this.seats[0]?.kills || 0, this.seats[1]?.kills || 0];
    const countdown = this.state === "countdown" ? Math.max(0, +(this.countdownEnd - this.time).toFixed(2)) : 0;
    const now = +(Date.now() / 1000).toFixed(3);
    const st = +this.time.toFixed(4);
    let sent = 0;
    for (const p of this.seats) {
      if (!p?.conn || p.connected === false) continue;
      const conn = p.conn;
      const evs = p.evBacklog?.length ? p.evBacklog.concat(events).slice(-MAX_EVENTS) : events;
      // 背压（uWebSockets / Valve 的 rate 限速思路）：这个客户端的发送缓冲还积着没发出去的数据，
      // 说明它的网络跟不上，再塞快照只会让队列越排越长、延迟越来越大。旧快照反正过时了，
      // 这一帧先跳过，事件留到下一帧一起发；增量的基准是“上一份真正发出去的”，跳过不会错位。
      const buffered = typeof conn.buffered === "function" ? conn.buffered() : 0;
      if (!force && buffered > SNAPSHOT_BACKLOG_BYTES) {
        p.evBacklog = evs;
        this.snapSkipped = (this.snapSkipped || 0) + 1;
        sent++;
        continue;
      }
      p.evBacklog = null;
      const enc = conn.snapEnc || (conn.snapEnc = new SnapshotEncoder());
      // 完整状态只描述“世界”；you 里只放自己独有的字段，位置等由客户端从 players 里取，不再重复一遍
      const state = {
        state: this.state,
        countdown,
        score,
        target: KILLS_TO_WIN,
        winner: this.winner,
        reason: this.endReason,
        players,
        you: {
          slot: p.slot,
          ack: p.lastAck || 0,
          rtt: +(p.rtt || 0.08).toFixed(3),
          // 换弹剩余时间按这个玩家自己的时钟（人类 = 截至 ack 那一帧的输入时间）
          reload: p.reloadEnd > this.clockOf(p) ? +(p.reloadEnd - this.clockOf(p)).toFixed(2) : 0,
          respawn: p.alive ? 0 : Math.max(0, +(p.respawnAt - this.time).toFixed(2)),
          armor: Math.round(p.fx?.shield > 0 ? p.fx.shieldHp : 0),
          ab: serializeAbilities(p),
          ult: Math.floor((p.ult || 0) * 10) / 10,
          dash: serializeDash(p),
        },
      };
      const extra = { now, st };
      if (evs.length) extra.ev = evs;
      conn.send(enc.encode(state, extra));
      sent++;
    }
    if (!sent) {
      this.pendingEvents = events.slice(-12);
    }
  }

  resetBotState(p) {
    const enemy = this.other(p.slot);
    p.botState = {
      skill: 0.46,
      phase: Math.random() * 10,
      noiseYaw: 0,
      noisePitch: 0,
      strafe: Math.random() < 0.5 ? -1 : 1,
      strafeUntil: 0,
      burstEnd: 0,
      restUntil: 0,
      hadLos: false,
      acquireAt: 0,
      lastX: p.x,
      lastZ: p.z,
      stuck: 0,
    };
    if (enemy) p.pitch = 0;
    p.lastAck = 0;
    p.prevFire = false;
  }

  botStep(p) {
    const enemy = this.other(p.slot);
    const bs = p.botState;
    if (!bs) {
      this.resetBotState(p);
      return;
    }
    if (p.reloadEnd > 0 && timeReached(this.time, p.reloadEnd)) this.finishReload(p);

    const eye = eyePosition(p);
    let wantFire = false;
    let keys = 0;

    if (enemy && enemy.alive) {
      const eEye = eyePosition(enemy);
      const dx = enemy.x - p.x;
      const dz = enemy.z - p.z;
      const flatDist = Math.hypot(dx, dz) || 0.001;
      const vertical = eEye.y - eye.y;
      const dist = Math.hypot(dx, dz, vertical);

      const mapT = raycastMap(
        eye.x, eye.y, eye.z,
        dx / dist, vertical / dist, dz / dist,
        dist
      );
      const los = mapT > dist - 0.25;
      if (los && !bs.hadLos) {
        // 人类视觉反应约 250ms，再加上判断时间；刚看到时准星偏差大，之后逐渐收敛
        bs.acquireAt = this.time + 0.45 + (1 - bs.skill) * 0.5 + Math.random() * 0.25;
        bs.errMag = 0.1 + (1 - bs.skill) * 0.06;
        bs.errAng = Math.random() * Math.PI * 2;
      }
      bs.hadLos = los;

      // 瞄准用的是 BOT_REACT 秒前看到的位置：对横移目标会自然“跟慢半拍”，像真人一样需要预判
      const seen = this.positionAt(enemy.slot, this.time - BOT_REACT) || enemy;
      const sdx = seen.x - p.x;
      const sdz = seen.z - p.z;
      const chestY = seen.y + (seen.crouch ? 0.7 : 0.98);
      const chestDy = chestY - eye.y;
      let wantYaw = Math.atan2(-sdx, -sdz);
      let wantPitch = Math.atan2(chestDy, Math.hypot(sdx, sdz) || 0.001);

      // 误差：时间常数约 0.75s 收敛到下限；被打中时会“受惊”放大（类似真人的 aim punch）
      bs.phase += TICK_DT * (2.1 + bs.skill * 2.6);
      const floor = 0.03 + (1 - bs.skill) * 0.02;
      bs.errMag = Math.max(floor, (bs.errMag || floor) * Math.exp(-TICK_DT / 0.75));
      if (this.time - (p.lastHurtAt || -10) < TICK_DT * 1.5) bs.errMag = Math.min(0.16, bs.errMag + 0.05);
      bs.errAng = (bs.errAng || 0) + TICK_DT * (1.1 + Math.sin(bs.phase) * 0.6);
      wantYaw += Math.cos(bs.errAng) * bs.errMag;
      wantPitch += Math.sin(bs.errAng) * bs.errMag * 0.6;

      const turn = (2.8 + bs.skill * 4.2) * TICK_DT;
      p.yaw = wrapAngle(p.yaw + clamp(wrapAngle(wantYaw - p.yaw), -turn, turn));
      p.pitch = clamp(p.pitch + clamp(wantPitch - p.pitch, -turn * 0.8, turn * 0.8), -1.2, 1.2);

      let mx = 0;
      let mz = 0;
      const nx = dx / flatDist;
      const nz = dz / flatDist;
      if (!los) {
        mx = nx;
        mz = nz;
      } else if (flatDist > 15) {
        mx = nx;
        mz = nz;
        mx += -nz * bs.strafe * 0.35;
        mz += nx * bs.strafe * 0.35;
      } else if (flatDist < 5) {
        mx = -nx;
        mz = -nz;
        mx += -nz * bs.strafe * 0.6;
        mz += nx * bs.strafe * 0.6;
      } else {
        if (this.time > bs.strafeUntil) {
          bs.strafe = Math.random() < 0.5 ? -1 : 1;
          bs.strafeUntil = this.time + 0.8 + Math.random() * 1.1;
        }
        mx = -nz * bs.strafe + nx * 0.22;
        mz = nx * bs.strafe + nz * 0.22;
      }
      const safe = this.avoid(p, mx, mz);
      mx = safe.x;
      mz = safe.z;

      const fwdX = -Math.sin(p.yaw);
      const fwdZ = -Math.cos(p.yaw);
      const rightX = Math.cos(p.yaw);
      const rightZ = -Math.sin(p.yaw);
      const f = mx * fwdX + mz * fwdZ;
      const r = mx * rightX + mz * rightZ;
      if (f > 0.25) keys |= KEY.FORWARD;
      else if (f < -0.25) keys |= KEY.BACK;
      if (r > 0.25) keys |= KEY.RIGHT;
      else if (r < -0.25) keys |= KEY.LEFT;

      if (Math.hypot(mx, mz) > 0.2) {
        if (Math.hypot(p.x - bs.lastX, p.z - bs.lastZ) < 0.02) bs.stuck += TICK_DT;
        else bs.stuck = 0;
        bs.lastX = p.x;
        bs.lastZ = p.z;
        if (bs.stuck > 0.5 && p.onGround && Math.random() < 0.08) {
          keys |= KEY.JUMP;
          bs.stuck = 0;
        }
      }

      const aimErr = Math.abs(wrapAngle(wantYaw - p.yaw)) + Math.abs(wantPitch - p.pitch) * 0.7;
      if (los && dist < 62 && this.time > bs.restUntil && this.time >= bs.acquireAt) {
        if (this.time > bs.burstEnd) {
          bs.burstEnd = this.time + 0.16 + Math.random() * 0.24;
        }
        if (aimErr < 0.07) wantFire = true;
        if (this.time >= bs.burstEnd) {
          bs.restUntil = this.time + 0.6 + Math.random() * 0.85;
        }
      }
    } else {
      bs.hadLos = false;
      if (this.time > bs.strafeUntil) {
        bs.strafe = Math.random() < 0.5 ? -1 : 1;
        bs.strafeUntil = this.time + 0.8 + Math.random();
      }
      keys |= bs.strafe > 0 ? KEY.LEFT : KEY.RIGHT;
    }

    if (p.reloadEnd <= 0 && p.ammo[p.weapon].mag <= 0) this.startReload(p);
    if (p.reloadEnd > 0 && timeReached(this.time, p.reloadEnd)) this.finishReload(p);

    if (wantFire || this.time < bs.burstEnd) keys |= KEY.WALK;

    this.botAbilities(p, enemy, keys);

    const seq = ++p.botSeq;
    stepPlayer(p, { keys, yaw: p.yaw, pitch: p.pitch }, TICK_DT);
    if (wantFire) this.tryFire(p, seq);
    if (p.reloadEnd > 0 && timeReached(this.time, p.reloadEnd)) this.finishReload(p);
  }

  // 机器人用技能：简单规则，强度和它的枪法一样“陪练级”。
  botAbilities(p, enemy, keys) {
    const bs = p.botState;
    if (!bs) return;
    if (bs.hadLos) bs.noLosSince = 0;
    else if (!bs.noLosSince) bs.noLosSince = this.time;
    if (this.time < (bs.abilityThinkAt || 0)) return;
    bs.abilityThinkAt = this.time + 0.25; // 每秒想 4 次，开销可以忽略
    const hurtRecently = this.time - (p.lastHurtAt || -10) < 0.4;
    const input = { keys, yaw: p.yaw };
    const dist = enemy ? Math.hypot(enemy.x - p.x, enemy.z - p.z) : Infinity;
    // 大招：看得见、距离合适就开
    if (enemy?.alive && bs.hadLos && dist < 35 && canActivate(p, "overdrive") && Math.random() < 0.5) {
      this.useAbility(p, "overdrive", input);
      return;
    }
    // 残血且 2.5 秒前血更多：回溯
    if (hurtRecently && p.hp < 45 && canActivate(p, "rewind")) {
      const back = trailPoint(p);
      if (back && back.hp > p.hp + 15 && Math.random() < 0.6) {
        this.useAbility(p, "rewind", input);
        return;
      }
    }
    // 找不到人超过 2.5 秒：侦测
    if (enemy?.alive && bs.noLosSince && this.time - bs.noLosSince > 2.5 && canActivate(p, "scan") && Math.random() < 0.4) {
      this.useAbility(p, "scan", input);
      return;
    }
    // 交火中被打：偶尔侧向冲刺躲枪
    if (enemy?.alive && bs.hadLos && hurtRecently && canActivate(p, "dash") && Math.random() < 0.3) {
      const side = bs.strafe > 0 ? KEY.RIGHT : KEY.LEFT;
      this.useAbility(p, "dash", { keys: side, yaw: p.yaw });
    }
  }

  avoid(p, mx, mz) {
    const len = Math.hypot(mx, mz);
    if (len < 1e-4) return { x: 0, z: 0 };
    mx /= len;
    mz /= len;
    const angles = [0, 0.55, -0.55, 1.1, -1.1, 1.7, -1.7, 2.4, -2.4];
    for (const a of angles) {
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const nx = mx * ca - mz * sa;
      const nz = mx * sa + mz * ca;
      const probe = { x: p.x + nx * 1.25, y: p.y + 0.05, z: p.z + nz * 1.25, crouch: false };
      if (!collides(probe)) return { x: nx, z: nz };
      probe.y = p.y + 0.6;
      if (!collides(probe)) return { x: nx, z: nz };
    }
    return { x: 0, z: 0 };
  }
}
