// WebSocket 入口：会话、快速匹配、邀请码房间与房间清理。

import { WebSocketServer } from "ws";
import { randomInt, randomBytes } from "node:crypto";
import { Room } from "./room.js";
import { PROTOCOL_VERSION, TICK_RATE } from "../../public/game/js/shared.js";
import * as A from "../auth.js";
import { getLoadout, settleMatch, getProfile } from "./economy.js";

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 8 * 1024,
  perMessageDeflate: false,
});
const INPUT_BURST = 45;
const rooms = new Map();
// tick 健康度：弱主机（共享 CPU 的机器人托管等）会让定时器成批延迟，这里记录下来便于判断。
const tickHealth = { last: 0, gaps: 0, maxGap: 0, busyMax: 0, windowStart: Date.now() };
const sessions = new Map();
const ipCounts = new Map();
const attachedServers = new WeakSet();
const ROOM_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const MAX_ROOMS = 300;

let tickTimer = null;
let cleanTimer = null;
let heartbeatTimer = null;

function randomCode() {
  let out = "";
  for (let i = 0; i < 5; i++) out += ROOM_ALPHABET[randomInt(ROOM_ALPHABET.length)];
  return out;
}

function uniqueCode() {
  for (let i = 0; i < 30; i++) {
    const code = randomCode();
    if (!rooms.has(code)) return code;
  }
  return randomBytes(4).toString("hex").toUpperCase();
}

// 出口流量统计（每 60 秒随 tick 健康度一起打印），用来判断主机带宽是不是瓶颈
const netStats = { bytesOut: 0, msgsOut: 0, windowStart: Date.now(), lastRate: 0 };

function send(ws, obj) {
  if (!ws || ws.readyState !== 1) return;
  try {
    const text = JSON.stringify(obj);
    netStats.bytesOut += text.length;
    netStats.msgsOut++;
    ws.send(text);
  } catch {
    /* socket closing */
  }
}

/** 从握手请求的 cookie 里取 GoutouStdio 账号（同源页面，浏览器会自动带上 gs_session） */
function accountFromRequest(req) {
  const raw = String(req.headers.cookie || "");
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== A.COOKIE) continue;
    let token = part.slice(i + 1).trim();
    try { token = decodeURIComponent(token); } catch { /* 原样使用 */ }
    const u = A.sessionUser(token);
    return u && !u.banned ? u : null;
  }
  return null;
}

function connection(ws, req) {
  const ip = req.socket.remoteAddress || "unknown";
  const account = req.gsAccount || null;
  const c = {
    ws,
    ip,
    userId: account ? account.id : null,
    account: account ? { username: account.username, displayName: account.display_name || "" } : null,
    loadout: account ? safeLoadout(account.id) : null,
    name: "玩家",
    session: null,
    room: null,
    player: null,
    greeted: false,
    closed: false,
    windowStart: Date.now(),
    msgCount: 0,
    bytes: 0,
  };
  ws._game = c;
  c.send = (obj) => send(c.ws, obj);
  c.sendRaw = (text) => {
    if (c.ws.readyState === 1) {
      netStats.bytesOut += text.length;
      netStats.msgsOut++;
      try { c.ws.send(text); } catch { /* socket closing */ }
    }
  };
  // 还没交给内核的待发字节数：房间据此判断这个客户端是不是网络跟不上（背压）
  c.buffered = () => c.ws.bufferedAmount || 0;
  ws.on("message", (data) => onMessage(c, data));
  ws.on("close", () => onClose(c));
  ws.on("error", () => {});
  ws.on("pong", () => { c.alive = true; });
  c.alive = true;
}

function safeLoadout(userId) {
  try { return getLoadout(userId); } catch (err) { console.error("[game] 读取外观失败", err); return null; }
}

function cleanName(raw) {
  const s = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .trim()
    .slice(0, 12);
  if (s) return s;
  return `玩家${randomInt(10, 99)}`;
}

function ensureSession(c, name) {
  const s = {
    id: randomBytes(16).toString("hex"),
    name,
    roomCode: null,
    slot: null,
    conn: c,
    lastSeen: Date.now(),
  };
  sessions.set(s.id, s);
  return s;
}

function attachToRoom(c, session, room, seat) {
  if (!room || !seat || seat.bot) return false;
  if (seat.sessionId && seat.sessionId !== session.id) return false;
  if (seat.conn && seat.conn !== c) {
    const oldConn = seat.conn;
    oldConn.room = null;
    oldConn.player = null;
    try { oldConn.ws.close(4001, "session resumed elsewhere"); } catch { /* ignore */ }
  }
  const oldRoom = c.room;
  if (oldRoom && oldRoom !== room) oldRoom.removeSeat(c.player?.slot);
  seat.conn = c;
  seat.connected = true;
  seat.disconnectAt = 0;
  seat.sessionId = session.id;
  seat.inputQueue = [];
  c.room = room;
  c.player = seat;
  session.roomCode = room.code;
  session.slot = seat.slot;
  session.conn = c;
  session.lastSeen = Date.now();
  return true;
}

function onHello(c, msg) {
  if (c.greeted) {
    send(c.ws, { t: "error", message: "重复的握手消息" });
    return;
  }
  if ((msg.v | 0) !== PROTOCOL_VERSION) {
    send(c.ws, { t: "error", message: "客户端版本过旧，请刷新页面后重试", fatal: true });
    c.ws.close(4002, "version mismatch");
    return;
  }
  c.greeted = true;
  // 登录玩家一律用账号昵称，不能冒充别人；游客才用自填代号
  c.name = c.account ? cleanName(c.account.displayName || c.account.username) : cleanName(msg.name);

  let session = null;
  if (typeof msg.session === "string" && /^[a-f0-9]{32}$/.test(msg.session)) {
    session = sessions.get(msg.session) || null;
    // 会话绑定账号：换了账号（或登出）不能续上别人的座位
    if (session && (session.userId || null) !== (c.userId || null)) session = null;
  }
  let resumed = false;
  if (session) {
    if (session.conn && session.conn !== c) {
      const old = session.conn;
      old.room = null;
      old.player = null;
      try { old.ws.close(4001, "session resumed elsewhere"); } catch { /* ignore */ }
    }
    session.conn = c;
    session.lastSeen = Date.now();
    session.name = c.name;
    c.session = session;
    if (session.roomCode) {
      const room = rooms.get(session.roomCode);
      const seat = room?.seats[session.slot];
      if (room && seat && !seat.bot && seat.sessionId === session.id) {
        resumed = attachToRoom(c, session, room, seat);
      }
      if (!resumed) {
        session.roomCode = null;
        session.slot = null;
      }
    }
  } else {
    c.session = ensureSession(c, c.name);
    c.session.userId = c.userId || null;
  }
  c.sessionId = c.session.id;

  send(c.ws, {
    t: "welcome",
    id: c.session.id,
    name: c.name,
    version: PROTOCOL_VERSION,
    serverTime: Date.now() / 1000,
    resumed,
    account: c.account ? { ...c.account, coins: safeBalance(c.userId) } : null,
    loadout: c.loadout,
  });
  if (resumed && c.room) {
    const other = c.room.other(c.player.slot);
    if (other?.conn) other.conn.send({ t: "toast", message: "对手已重新连接" });
    c.room.broadcastRoomInfo();
    c.room.pushSnapshot(true);
  }
}

function safeBalance(userId) {
  try { return getProfile(userId).balance; } catch { return 0; }
}

/** 对局结束：给有账号的座位发金币、记战绩，并单独通知各自的客户端 */
function onRoomEnded(room, { winnerSlot, reason, liveSeconds }) {
  const seats = room.seats.filter((p) => p && !p.bot && p.userId).map((p) => ({
    slot: p.slot, userId: p.userId, kills: p.kills | 0, deaths: p.deaths | 0, won: p.slot === winnerSlot,
  }));
  if (!seats.length) return;
  const results = settleMatch({
    ref: `match:${room.code}:${room.createdAt}:${room.matchSeq}`,
    practice: !!room.practice,
    liveSeconds,
    opponentLeft: reason === "left",
    seats,
  });
  for (const s of seats) {
    const out = results.get(s.userId);
    const p = room.seats[s.slot];
    if (out && p?.conn) p.conn.send({ t: "reward", ...out });
  }
}

function leaveRoom(c, silent = false) {
  if (!c.room || !c.player) {
    c.room = null;
    c.player = null;
    if (c.session) {
      c.session.roomCode = null;
      c.session.slot = null;
    }
    return false;
  }
  const room = c.room;
  const player = c.player;
  room.handleLeave(player);
  if (c.session) {
    c.session.roomCode = null;
    c.session.slot = null;
  }
  c.room = null;
  c.player = null;
  if (!silent) send(c.ws, { t: "left" });
  return true;
}

function createRoomFor(c, practice) {
  if (rooms.size >= MAX_ROOMS) {
    send(c.ws, { t: "error", message: "服务器房间已满，请稍后再试" });
    return null;
  }
  const code = uniqueCode();
  const room = new Room(code, { practice });
  room.onEnded = onRoomEnded;
  rooms.set(code, room);
  return room;
}

function onMessage(c, data) {
  const now = Date.now();
  if (now - c.windowStart > 1000) {
    c.windowStart = now;
    c.msgCount = 0;
  }
  c.msgCount++;
  c.bytes += data.length;
  if (c.msgCount > 220 || c.bytes > 400 * 1024) {
    c.ws.close(4003, "rate limit");
    return;
  }

  let msg;
  try {
    msg = JSON.parse(data.toString("utf8"));
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") return;

  if (msg.t === "hello") {
    onHello(c, msg);
    return;
  }
  if (!c.greeted || !c.session) {
    send(c.ws, { t: "error", message: "请先完成握手" });
    return;
  }

  switch (msg.t) {
    case "ping": {
      const ts = Number(msg.ts) || 0;
      const rtt = Number(msg.rtt);
      if (c.player && Number.isFinite(rtt)) {
        c.player.rtt = Math.min(0.5, Math.max(0.01, rtt));
      }
      send(c.ws, { t: "pong", ts, now: Date.now() / 1000, serverTime: Date.now() / 1000 });
      break;
    }

    case "create": {
      if (c.room) leaveRoom(c, true);
      const practice = !!msg.practice;
      const room = createRoomFor(c, practice);
      if (!room) return;
      const ok = practice ? room.startPractice(c, c.name) : (room.addHuman(c, c.name) ? true : false);
      if (!ok) {
        rooms.delete(room.code);
        send(c.ws, { t: "error", message: "创建房间失败" });
        return;
      }
      c.session.roomCode = room.code;
      c.session.slot = c.player.slot;
      send(c.ws, room.roomInfoFor(c.player));
      break;
    }

    case "quick": {
      if (c.room) leaveRoom(c, true);
      let chosen = null;
      for (const room of rooms.values()) {
        if (room.state !== "waiting" || room.practice) continue;
        const humans = room.humans();
        if (humans.length !== 1) continue;
        if (!room.seats[0] || !room.seats[1]) {
          chosen = room;
          break;
        }
      }
      if (!chosen) {
        chosen = createRoomFor(c, false);
        if (!chosen) return;
      }
      const added = chosen.addHuman(c, c.name);
      if (!added) {
        if (!chosen.humans().length) rooms.delete(chosen.code);
        send(c.ws, { t: "error", message: "匹配失败，请重试" });
        return;
      }
      c.session.roomCode = chosen.code;
      c.session.slot = c.player.slot;
      send(c.ws, chosen.roomInfoFor(c.player));
      break;
    }

    case "join": {
      if (c.room) leaveRoom(c, true);
      const code = String(msg.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
      const room = rooms.get(code);
      if (!room) {
        send(c.ws, { t: "error", message: "房间不存在或已结束" });
        return;
      }
      if (room.practice) {
        send(c.ws, { t: "error", message: "该房间是单人练习，无法加入" });
        return;
      }
      if (room.state !== "waiting") {
        send(c.ws, { t: "error", message: "对局已经开始，无法加入" });
        return;
      }
      const seat = room.addHuman(c, c.name);
      if (!seat) {
        send(c.ws, { t: "error", message: "房间已满" });
        return;
      }
      c.session.roomCode = room.code;
      c.session.slot = seat.slot;
      send(c.ws, room.roomInfoFor(seat));
      break;
    }

    case "leave":
      leaveRoom(c);
      break;

    case "resync":
      // 客户端增量快照的基准对不上（极少见）：下一帧发完整关键帧
      c.snapEnc?.reset();
      break;

    case "loadout": {
      // 商店里换了装备：从数据库重新读（不信客户端发来的物品 id）
      if (!c.userId) return;
      c.loadout = safeLoadout(c.userId);
      if (c.room && c.loadout) c.room.setLoadout(c, c.loadout);
      send(c.ws, { t: "loadout", loadout: c.loadout });
      break;
    }

    case "name": {
      if (c.account) {
        send(c.ws, { t: "name-ok", name: c.name, locked: true });
        break;
      }
      const name = cleanName(msg.name);
      c.name = name;
      c.session.name = name;
      if (c.player && !c.player.bot && (!c.room || c.room.state === "waiting")) {
        c.player.name = name;
        c.room?.broadcastRoomInfo();
      }
      send(c.ws, { t: "name-ok", name });
      break;
    }

    case "rematch":
      if (!c.room) {
        send(c.ws, { t: "error", message: "你不在对局中" });
        return;
      }
      c.room.rematch();
      break;

    case "input": {
      const p = c.player;
      if (!p || c.room?.state !== "live" || p.bot) return;
      const seq = msg.seq | 0;
      if (seq <= 0 || seq > 2_000_000_000) return;
      if (seq <= (p.lastQueuedSeq || 0)) return;
      const nowMs = Date.now();
      if (!p.inputTokensAt) {
        p.inputTokens = INPUT_BURST;
        p.inputTokensAt = nowMs;
      } else {
        // 长期速率仍限制在 ~36/s（防加速挂），但允许 1.5s 的突发：弱网 / TCP 队头阻塞时
        // 输入会成批到达，旧版桶容量只有 6，多出来的帧（包括开火）被直接丢掉 → “打了没反应”。
        const dt = Math.min(2, (nowMs - p.inputTokensAt) / 1000);
        p.inputTokens = Math.min(INPUT_BURST, p.inputTokens + dt * 36);
        p.inputTokensAt = nowMs;
      }
      if (p.inputTokens < 1) return;
      p.inputTokens -= 1;
      p.lastQueuedSeq = seq;

      const yaw = Number(msg.yaw);
      const pitch = Number(msg.pitch);
      if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) return;
      c.room.queueInput(p, {
        seq,
        keys: (msg.keys | 0) & 0x7f,
        yaw,
        pitch,
        fire: !!msg.fire,
        reload: !!msg.reload,
        aim: !!msg.aim,
        slot: msg.slot === 1 || msg.slot === 2 || msg.slot === 3 ? msg.slot : 0,
        // 技能：1 冲刺 / 2 回溯 / 3 侦测 / 4 大招，其他值忽略（是否能放由 room 判断）
        ab: Number.isInteger(msg.ab) && msg.ab >= 1 && msg.ab <= 4 ? msg.ab : 0,
        // 开火时客户端画面上敌人所处的服务器模拟时间，用于精确延迟补偿（由 room 夹到合法范围）
        rt: Number.isFinite(Number(msg.rt)) ? Number(msg.rt) : null,
      });
      break;
    }

    default:
      break;
  }
}

function onClose(c) {
  c.closed = true;
  const session = c.session;
  if (session) {
    session.lastSeen = Date.now();
    if (session.conn === c) session.conn = null;
  }
  if (c.room && c.player) {
    try { c.room.handleDisconnect(c.player); } catch { /* ignore */ }
  }
  c.room = null;
  c.player = null;
  const left = (ipCounts.get(c.ip) || 1) - 1;
  if (left <= 0) ipCounts.delete(c.ip);
  else ipCounts.set(c.ip, left);
}

function tickRooms() {
  const start = Date.now();
  if (tickHealth.last) {
    const gap = start - tickHealth.last;
    if (gap > 60) tickHealth.gaps++;
    if (gap > tickHealth.maxGap) tickHealth.maxGap = gap;
  }
  tickHealth.last = start;
  for (const room of rooms.values()) {
    try {
      room.update();
    } catch (err) {
      console.error("[game] room tick failed", room.code, err);
    }
  }
  const busy = Date.now() - start;
  if (busy > tickHealth.busyMax) tickHealth.busyMax = busy;
  if (start - tickHealth.windowStart >= 60000) {
    const secs = (start - tickHealth.windowStart) / 1000;
    netStats.lastRate = netStats.bytesOut / secs;
    let skipped = 0;
    for (const room of rooms.values()) {
      skipped += room.snapSkipped || 0;
      room.snapSkipped = 0;
    }
    if (rooms.size && (tickHealth.gaps || tickHealth.busyMax > 15)) {
      console.warn(`[game] 过去 60s tick 卡顿 ${tickHealth.gaps} 次（间隔 >60ms），最长间隔 ${tickHealth.maxGap}ms，单次最长耗时 ${tickHealth.busyMax}ms。频繁出现说明主机 CPU 被限流 / 超售。`);
    }
    if (skipped) {
      console.warn(`[game] 过去 60s 有 ${skipped} 个快照因客户端网络积压被跳过；出口 ${(netStats.lastRate / 1024).toFixed(1)} KB/s。经常出现说明主机或玩家的带宽不够。`);
    }
    netStats.bytesOut = 0;
    netStats.msgsOut = 0;
    netStats.windowStart = start;
    tickHealth.gaps = 0;
    tickHealth.maxGap = 0;
    tickHealth.busyMax = 0;
    tickHealth.windowStart = start;
  }
}

function cleanup() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.closed) {
      rooms.delete(code);
      continue;
    }
    if (!room.humans().length) {
      if (!room.emptySince) room.emptySince = now;
      if (now - room.emptySince > 20000) {
        room.closed = true;
        rooms.delete(code);
        if (room.seats) {
          for (const s of room.seats) {
            if (s?.conn) {
              s.conn.room = null;
              s.conn.player = null;
              s.conn.send({ t: "toast", message: "房间已关闭" });
            }
          }
        }
      }
    } else {
      room.emptySince = 0;
    }
  }
  for (const [id, s] of sessions) {
    if (now - s.lastSeen > 10 * 60 * 1000) sessions.delete(id);
  }
}

export function attachGameServer(server) {
  if (!server || attachedServers.has(server)) return false;
  attachedServers.add(server);
  server.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname === "/ws/gnoth") return;
    if (url.pathname !== "/ws/game") {
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (origin) {
      const allowed = new Set();
      const host = (req.headers.host || "").toLowerCase();
      if (host) allowed.add(host);
      const fwd = (req.headers["x-forwarded-host"] || "").toString().toLowerCase();
      if (fwd) allowed.add(fwd);
      try {
        const site = new URL(process.env.SITE_URL || "");
        if (site.host) allowed.add(site.host.toLowerCase());
      } catch { /* SITE_URL unset */ }
      let originHost = "";
      try { originHost = new URL(origin).host.toLowerCase(); } catch { /* invalid */ }
      if (!originHost || !allowed.has(originHost)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    const ip = req.socket.remoteAddress || "unknown";
    if ((ipCounts.get(ip) || 0) >= 8) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    try { req.gsAccount = accountFromRequest(req); } catch { req.gsAccount = null; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
      wss.emit("connection", ws, req);
    });
  });
  startTimers();
  return true;
}

function startTimers() {
  if (!tickTimer) {
    tickTimer = setInterval(tickRooms, 1000 / TICK_RATE);
    tickTimer.unref?.();
  }
  if (!cleanTimer) {
    cleanTimer = setInterval(cleanup, 2000);
    cleanTimer.unref?.();
  }
  if (!heartbeatTimer) {
    heartbeatTimer = setInterval(() => {
      for (const ws of wss.clients) {
        if (!ws._game?.alive) {
          try { ws.terminate(); } catch { /* ignore */ }
          continue;
        }
        ws._game.alive = false;
        try { ws.ping(); } catch { /* ignore */ }
      }
      for (const [id, s] of sessions) {
        if (Date.now() - s.lastSeen > 10 * 60 * 1000) sessions.delete(id);
      }
    }, 30000);
    heartbeatTimer.unref?.();
  }
}

export function closeGameServer() {
  if (tickTimer) clearInterval(tickTimer);
  if (cleanTimer) clearInterval(cleanTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  tickTimer = cleanTimer = heartbeatTimer = null;
  for (const ws of wss.clients) {
    try { ws.terminate(); } catch { /* ignore */ }
  }
  rooms.clear();
  sessions.clear();
  ipCounts.clear();
  wss.close();
}

wss.on("connection", connection);

export const gameStats = () => ({
  rooms: rooms.size,
  sessions: sessions.size,
  tickStalls: tickHealth.gaps,
  tickMaxGapMs: tickHealth.maxGap,
  tickBusyMaxMs: tickHealth.busyMax,
  bytesOutPerSec: Math.round(netStats.lastRate),
});

/** 仅供测试：直接读写房间（模拟对局结束等） */
export const __test = { rooms };
