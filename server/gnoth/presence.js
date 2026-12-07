// Gnoth 实时在线状态与好友通知 WebSocket 网关（/ws/gnoth）
import { WebSocketServer } from "ws";
import { db } from "../db.js";
import * as A from "../auth.js";
import { verifyAccessToken } from "../oauth.js";
import { getUser, str } from "../util.js";

const ALLOWED_STATUS = new Set(["online", "away", "busy", "ingame", "offline"]);
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 16 * 1024,
  perMessageDeflate: false,
});

const attachedServers = new WeakSet();
// userId -> { status, appId, appTitle, richPresence, updatedAt, sockets: Set<ws> }
const states = new Map();
let pingTimer = null;

function parseCookies(header) {
  const out = {};
  for (const seg of String(header || "").split(";")) {
    const idx = seg.indexOf("=");
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function sendJson(ws, data) {
  if (!ws || ws.readyState !== 1) return;
  try { ws.send(JSON.stringify(data)); } catch { /* closing */ }
}

function friendUserIds(userId) {
  const rows = db.prepare(`
    SELECT CASE WHEN user_low = ? THEN user_high ELSE user_low END AS fid
    FROM gnoth_friendships
    WHERE (user_low = ? OR user_high = ?) AND status = 'accepted'
  `).all(userId, userId, userId);
  return rows.map((r) => r.fid);
}

export function getUserPresence(userId) {
  const st = states.get(userId);
  if (!st || (st.sockets.size === 0 && Date.now() - st.updatedAt > 5 * 60 * 1000)) {
    return { status: "offline", appId: null, appTitle: "", richPresence: null, updatedAt: st?.updatedAt || 0 };
  }
  return {
    status: st.status,
    appId: st.appId || null,
    appTitle: st.appTitle || "",
    richPresence: st.richPresence || null,
    updatedAt: st.updatedAt,
  };
}

export function notifyUser(userId, payload) {
  const st = states.get(userId);
  if (!st || !st.sockets.size) return 0;
  let sent = 0;
  for (const ws of st.sockets) {
    if (ws.readyState === 1) {
      sendJson(ws, payload);
      sent++;
    }
  }
  return sent;
}

function sanitizeRichPresence(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  if (raw.state !== undefined) out.state = str(String(raw.state)).trim().slice(0, 80);
  if (raw.details !== undefined) out.details = str(String(raw.details)).trim().slice(0, 120);
  if (Number.isFinite(Number(raw.partySize))) out.partySize = Math.max(0, Math.min(999, Math.trunc(Number(raw.partySize))));
  if (Number.isFinite(Number(raw.partyMax))) out.partyMax = Math.max(0, Math.min(999, Math.trunc(Number(raw.partyMax))));
  if (raw.joinSecret !== undefined) out.joinSecret = str(String(raw.joinSecret)).trim().slice(0, 120);
  return Object.keys(out).length ? out : null;
}

export function broadcastPresenceToFriends(userId) {
  const u = getUser(userId);
  if (!u) return;
  const presence = getUserPresence(userId);
  const payload = {
    type: "friend_presence",
    userId: u.id,
    username: u.username,
    displayName: u.display_name || u.username,
    presence,
  };
  for (const fid of friendUserIds(userId)) {
    notifyUser(fid, payload);
  }
}

export function setUserPresence(userId, patch = {}) {
  let st = states.get(userId);
  if (!st) {
    st = { status: "online", appId: null, appTitle: "", richPresence: null, updatedAt: Date.now(), sockets: new Set() };
    states.set(userId, st);
  }
  const reqStatus = str(patch.status).trim().toLowerCase();
  if (ALLOWED_STATUS.has(reqStatus)) st.status = reqStatus;
  if (patch.appId !== undefined) {
    const aid = Number(patch.appId);
    if (Number.isInteger(aid) && aid > 0) {
      const app = db.prepare("SELECT id, title FROM gnoth_apps WHERE id=?").get(aid);
      st.appId = app ? app.id : aid;
      st.appTitle = app ? app.title : str(patch.appTitle).trim().slice(0, 80);
      if (!reqStatus || reqStatus === "online") st.status = "ingame";
    } else {
      st.appId = null;
      st.appTitle = "";
      if (st.status === "ingame") st.status = "online";
    }
  }
  if (patch.richPresence !== undefined) {
    st.richPresence = sanitizeRichPresence(patch.richPresence);
  }
  st.updatedAt = Date.now();
  broadcastPresenceToFriends(userId);
  return getUserPresence(userId);
}

function authenticateUpgrade(req, url) {
  const auth = req.headers.authorization || "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  const tok = m ? m[1] : str(url.searchParams.get("token")).trim();
  if (tok) {
    const info = verifyAccessToken(tok);
    return info ? info.user : null;
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[A.COOKIE]) {
    const u = A.sessionUser(cookies[A.COOKIE]);
    if (u) return getUser(u.id);
  }
  return null;
}

export function attachGnothPresence(server) {
  if (!server || attachedServers.has(server)) return false;
  attachedServers.add(server);

  server.on("upgrade", (req, socket, head) => {
    let url;
    try { url = new URL(req.url || "/", "http://localhost"); } catch { return; }
    if (url.pathname !== "/ws/gnoth") return;

    const user = authenticateUpgrade(req, url);
    if (!user || user.banned) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws._gnothUser = user;
      ws._alive = true;
      wss.emit("connection", ws, req);
    });
  });

  if (!pingTimer) {
    pingTimer = setInterval(() => {
      for (const ws of wss.clients) {
        if (!ws._alive) {
          try { ws.terminate(); } catch { /* ignore */ }
          continue;
        }
        ws._alive = false;
        try { ws.ping(); } catch { /* ignore */ }
      }
    }, 30000);
    pingTimer.unref?.();
  }
  return true;
}

wss.on("connection", (ws) => {
  const user = ws._gnothUser;
  let st = states.get(user.id);
  const wasOffline = !st || st.sockets.size === 0;
  if (!st) {
    st = { status: "online", appId: null, appTitle: "", richPresence: null, updatedAt: Date.now(), sockets: new Set() };
    states.set(user.id, st);
  }
  st.sockets.add(ws);
  if (st.status === "offline") st.status = "online";
  st.updatedAt = Date.now();

  const friendsSnap = friendUserIds(user.id).map((fid) => {
    const fu = getUser(fid);
    return fu ? {
      userId: fu.id,
      username: fu.username,
      displayName: fu.display_name || fu.username,
      presence: getUserPresence(fu.id),
    } : null;
  }).filter(Boolean);

  sendJson(ws, {
    type: "hello",
    userId: user.id,
    username: user.username,
    presence: getUserPresence(user.id),
    friends: friendsSnap,
  });

  if (wasOffline) broadcastPresenceToFriends(user.id);

  ws.on("pong", () => { ws._alive = true; });
  ws.on("message", (buf) => {
    let msg;
    try { msg = JSON.parse(String(buf)); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ping") {
      sendJson(ws, { type: "pong", ts: Date.now() });
      return;
    }
    if (msg.type === "presence") {
      const updated = setUserPresence(user.id, msg);
      sendJson(ws, { type: "presence_ack", presence: updated });
    }
  });
  ws.on("close", () => {
    const cur = states.get(user.id);
    if (!cur) return;
    cur.sockets.delete(ws);
    if (cur.sockets.size === 0) {
      cur.status = "offline";
      cur.appId = null;
      cur.appTitle = "";
      cur.richPresence = null;
      cur.updatedAt = Date.now();
      broadcastPresenceToFriends(user.id);
    }
  });
  ws.on("error", () => {});
});

export function closeGnothPresence() {
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  for (const ws of wss.clients) {
    try { ws.terminate(); } catch { /* ignore */ }
  }
  states.clear();
  wss.close();
}

export function getOnlineStats() {
  let onlineUsers = 0;
  let inGameUsers = 0;
  for (const st of states.values()) {
    if (st.sockets.size > 0 && st.status !== "offline") {
      onlineUsers++;
      if (st.status === "ingame") inGameUsers++;
    }
  }
  return { onlineUsers, inGameUsers, activeSockets: wss.clients.size };
}
