#!/usr/bin/env node
// 枪战压测脚本
//
//   node scripts/game-stress.mjs sim [--mode bot|pvp] [--rooms 4] [--seconds 60] [--rtt 150] [--jitter 30] [--loss 0.01]
//     虚拟时间模拟：直接驱动服务器 Room，客户端逻辑照抄 main.js（预测、回滚、插值、延迟补偿），
//     网络按 TCP 建模（延迟 + 抖动 + 丢包重传造成的队头阻塞）。几秒内跑完几分钟的对局，
//     报告：服务器 tick 耗时、每人上下行带宽、本地开的枪服务器有没有开、本地打中的服务器认不认、
//     服务器有多少 tick 没收到输入（=“卡一下”）。
//
//   node scripts/game-stress.mjs matrix [--seconds 90]
//     人机 / 联机 × 三档网络（40ms、150ms±30、250ms±40 加 1% 丢包）各跑一遍，出一张表。
//
//   node scripts/game-stress.mjs ws [--clients 40] [--seconds 30] [--url wss://example.com/ws/game] [--origin https://example.com]
//     真连接压测：不给 --url 就在本机起一个游戏服务器；每个客户端开一个单人练习房，
//     每秒 30 条输入、边走边开火，统计快照间隔、ping、带宽和服务器 tick 卡顿。
//     本机模式会轮换 127.0.0.x 源地址，绕开“同一 IP 最多 8 个连接”的限制。
//     对线上服务器只会受这个限制（最多 8 个），请只压自己的服务器。

import { runSim, pct } from "./game-stress/sim.mjs";

const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith("--") ? args.shift() : "matrix";
const opt = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (!a.startsWith("--")) continue;
  const key = a.slice(2);
  const next = args[i + 1];
  if (next === undefined || next.startsWith("--")) opt[key] = true;
  else { opt[key] = Number.isFinite(Number(next)) ? Number(next) : next; i++; }
}

const fmt = (v, d = 1) => (typeof v === "number" ? v.toFixed(d) : String(v));

function simRow(label, r) {
  return {
    场景: label,
    "开枪数": r.shots.local,
    "服务器没开(%)": fmt(r.shots.droppedPct),
    "打中被认(%)": fmt(r.shots.confirmPct),
    "空 tick(%)": fmt(r.smooth.starvedTickPct),
    "插值延迟(ms)": fmt(r.smooth.interpMsP50, 0),
    "tick p99(ms)": fmt(r.tick.p99, 2),
    "下行(kbps/人)": fmt(r.net.downKbpsPerPlayer),
  };
}

const NETS = [
  ["40ms", { rtt: 40, jitter: 5 }],
  ["150ms±30", { rtt: 150, jitter: 30 }],
  ["250ms±40 丢包1%", { rtt: 250, jitter: 40, loss: 0.01 }],
];

if (cmd === "sim") {
  const r = runSim({ rooms: 4, seconds: 60, ...opt });
  if (opt.json) console.log(JSON.stringify(r, null, 1));
  else {
    console.table([simRow(`${r.opt.mode} ${r.opt.rtt}ms`, r)]);
    console.log("命中细节", r.shots);
    console.log("流畅度", r.smooth);
  }
} else if (cmd === "matrix") {
  const rows = [];
  for (const mode of ["bot", "pvp"]) {
    for (const [name, net] of NETS) {
      const r = runSim({ mode, rooms: opt.rooms ?? 4, seconds: opt.seconds ?? 90, ...net });
      rows.push(simRow(`${mode === "bot" ? "人机" : "联机"} ${name}`, r));
    }
  }
  console.table(rows);
  console.log("服务器没开 = 本地开了枪、服务器没开；打中被认 = 本地看到打中、服务器也判中（已排除“自己其实已经死了”和“对方已经倒下”的枪）。");
} else if (cmd === "ws") {
  await wsStress(opt);
} else {
  console.error(`未知命令 ${cmd}，可用：sim / matrix / ws`);
  process.exit(1);
}

async function wsStress(o) {
  const { WebSocket } = await import("ws");
  const { SnapshotDecoder } = await import("../public/game/js/netcodec.js");
  const { PROTOCOL_VERSION } = await import("../public/game/js/shared.js");
  const clients = o.clients ?? 40;
  const seconds = o.seconds ?? 30;
  let url = o.url;
  let origin = o.origin;
  let local = null;

  if (!url) {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const http = await import("node:http");
    const dir = mkdtempSync(path.join(tmpdir(), "gs-stress-"));
    process.env.DATA_DIR = dir;
    process.env.NODE_ENV = process.env.NODE_ENV || "test";
    const game = await import("../server/game/index.js");
    const server = http.createServer((req, res) => { res.statusCode = 404; res.end(); });
    game.attachGameServer(server);
    await new Promise((r) => server.listen(0, "0.0.0.0", r));
    url = `ws://127.0.0.1:${server.address().port}/ws/game`;
    local = { game, server, dir, rmSync };
  }

  const stats = { gaps: [], pings: [], bytes: 0, msgs: 0, errors: 0, connected: 0, closed: 0, inRoom: 0 };
  const conns = [];
  const startAt = Date.now();
  for (let i = 0; i < clients; i++) {
    const wsOpts = {};
    if (origin) wsOpts.headers = { origin };
    if (local) wsOpts.localAddress = `127.0.0.${2 + Math.floor(i / 6)}`;
    const ws = new WebSocket(url, wsOpts);
    const c = { ws, dec: new SnapshotDecoder(), lastSnap: 0, seq: 0, live: false, yaw: Math.random() * 6.28 };
    conns.push(c);
    ws.on("open", () => {
      stats.connected++;
      ws.send(JSON.stringify({ t: "hello", v: PROTOCOL_VERSION, name: `压测${i}` }));
      ws.send(JSON.stringify({ t: "create", practice: true }));
    });
    ws.on("message", (data) => {
      stats.bytes += data.length;
      stats.msgs++;
      let m;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.t === "snap") {
        const full = c.dec.decode(m);
        if (!full) { ws.send(JSON.stringify({ t: "resync" })); return; }
        const now = performance.now();
        if (c.lastSnap && Date.now() - startAt > 5000) stats.gaps.push(now - c.lastSnap);
        c.lastSnap = now;
        if (full.state === "live" && !c.live) { c.live = true; stats.inRoom++; }
      } else if (m.t === "pong") {
        if (Date.now() - startAt > 5000) stats.pings.push(performance.now() - m.ts);
      }
    });
    ws.on("error", () => { stats.errors++; });
    ws.on("close", () => { stats.closed++; });
    await new Promise((r) => setTimeout(r, 20));
  }

  const inputTimer = setInterval(() => {
    for (const c of conns) {
      if (c.ws.readyState !== 1 || !c.live) continue;
      c.seq++;
      c.yaw += (Math.random() - 0.5) * 0.2;
      const keys = [1, 2, 4, 8][(c.seq >> 5) & 3];
      const msg = { t: "input", seq: c.seq, yaw: +c.yaw.toFixed(4), pitch: 0, keys };
      if (c.seq % 3 === 0) msg.fire = 1;
      c.ws.send(JSON.stringify(msg));
    }
  }, 1000 / 30);
  const pingTimer = setInterval(() => {
    for (const c of conns) if (c.ws.readyState === 1) c.ws.send(JSON.stringify({ t: "ping", ts: performance.now() }));
  }, 1000);

  await new Promise((r) => setTimeout(r, seconds * 1000));
  clearInterval(inputTimer);
  clearInterval(pingTimer);
  const elapsed = (Date.now() - startAt) / 1000;
  const serverStats = local ? local.game.gameStats() : null;
  for (const c of conns) { try { c.ws.close(); } catch { /* ignore */ } }
  if (local) {
    local.game.closeGameServer();
    local.server.close();
    local.rmSync(local.dir, { recursive: true, force: true });
  }

  console.table([{
    "客户端": clients,
    "连上": stats.connected,
    "进对局": stats.inRoom,
    "出错/断开": `${stats.errors}/${stats.closed}`,
    "快照间隔 p50(ms)": fmt(pct(stats.gaps, 0.5)),
    "快照间隔 p99(ms)": fmt(pct(stats.gaps, 0.99)),
    "ping p50(ms)": fmt(pct(stats.pings, 0.5)),
    "ping p99(ms)": fmt(pct(stats.pings, 0.99)),
    "下行(kbps/人)": fmt((stats.bytes * 8) / 1000 / elapsed / Math.max(1, stats.connected)),
  }]);
  if (serverStats) console.log("服务器", serverStats);
  process.exit(0);
}
