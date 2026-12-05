// GS 仓库枪战 × GoutouStdio 账号：钱包、签到、商店、装备、对局结算（服务器权威、幂等、每日上限）
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { SnapshotDecoder } from "../public/game/js/netcodec.js";
import { PROTOCOL_VERSION } from "../public/game/js/shared.js";

const tmpDir = mkdtempSync(path.join(tmpdir(), "gs-eco-"));
process.env.DATA_DIR = tmpDir;
process.env.NODE_ENV = "test";
process.env.SITE_URL = "http://127.0.0.1";

const { app } = await import("../server/index.js");
const { db } = await import("../server/db.js");
const { attachGameServer, closeGameServer, __test } = await import("../server/game/index.js");
const E = await import("../server/game/economy.js");

let server, base, cookie, uid, cookie2, uid2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookiesFrom = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
async function api(method, p, body, ck) {
  const headers = { origin: base };
  if (ck) headers.cookie = ck;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() };
}
async function register(username) {
  const r = await fetch(`${base}/api/register`, {
    method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ username, email: `${username}@example.com`, password: "password123" }),
  });
  return { cookie: cookiesFrom(r), id: db.prepare("SELECT id FROM users WHERE username=?").get(username).id };
}
function open(name, ck) {
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws/game`, { headers: { origin: base, ...(ck ? { cookie: ck } : {}) } });
  const c = { ws, msgs: [], closed: false };
  const snaps = new SnapshotDecoder();
  ws.on("message", (d) => {
    let m;
    try { m = JSON.parse(d.toString()); } catch { return; }
    if (m.t === "snap") m = snaps.decode(m) || m;
    c.msgs.push(m);
  });
  ws.on("close", () => { c.closed = true; });
  return new Promise((resolve, reject) => {
    ws.on("open", () => { ws.send(JSON.stringify({ t: "hello", v: PROTOCOL_VERSION, name })); resolve(c); });
    ws.on("error", reject);
  });
}
async function waitFor(c, pred, timeout = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const m = c.msgs.find(pred);
    if (m) return m;
    await sleep(20);
  }
  throw new Error("timeout");
}

before(async () => {
  server = app.listen(0);
  attachGameServer(server);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  ({ cookie, id: uid } = await register("gunner"));
  ({ cookie: cookie2, id: uid2 } = await register("rival"));
});

after(() => {
  closeGameServer();
  server.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

test("目录公开；未登录 /me 返回空；新账号余额 0 且默认外观已拥有", async () => {
  const cat = await api("GET", "/api/game/catalog");
  assert.ok(cat.json.items.some((i) => i.id === "skin_gold"));
  assert.equal((await api("GET", "/api/game/me")).json.user, null);
  const me = await api("GET", "/api/game/me", undefined, cookie);
  assert.equal(me.json.user.username, "gunner");
  assert.equal(me.json.profile.balance, 0);
  assert.ok(me.json.profile.owned.includes("skin_default"));
  assert.equal(me.json.profile.loadout.crosshair, "ch_default");
});

test("签到：每天一次，连签加成", async () => {
  const r = await api("POST", "/api/game/checkin", {}, cookie);
  assert.equal(r.status, 200);
  assert.equal(r.json.amount, 50);
  assert.equal(r.json.balance, 50);
  assert.equal((await api("POST", "/api/game/checkin", {}, cookie)).status, 409);
  // 模拟昨天签过（连签第 2 天 +10）
  await api("GET", "/api/game/me", undefined, cookie2); // 建钱包
  db.prepare("UPDATE game_wallets SET checkin_day=?, checkin_streak=1 WHERE user_id=?")
    .run(new Date(Date.now() + 8 * 3600e3 - 86400e3).toISOString().slice(0, 10), uid2);
  const r2 = await api("POST", "/api/game/checkin", {}, cookie2);
  assert.equal(r2.json.amount, 60);
  assert.equal(r2.json.streak, 2);
});

test("对局结算：规则、幂等、太短不发、自己打自己不发、每日上限", () => {
  const ref = "match:T1:1:1";
  const res = E.settleMatch({ ref, practice: false, liveSeconds: 120, opponentLeft: false, seats: [
    { userId: uid, kills: 10, deaths: 3, won: true }, { userId: uid2, kills: 3, deaths: 10, won: false },
  ] });
  assert.equal(res.get(uid).coins, 10 + 10 * 4 + 30);   // 参与 + 击杀 + 胜利
  assert.equal(res.get(uid2).coins, 10 + 3 * 4);
  assert.equal(res.get(uid).balance, 50 + 80);
  // 同一局重复结算不再发
  const again = E.settleMatch({ ref, practice: false, liveSeconds: 120, opponentLeft: false, seats: [{ userId: uid, kills: 10, deaths: 3, won: true }] });
  assert.equal(again.size, 0);
  // 秒退的对局不发、不计战绩
  const short = E.settleMatch({ ref: "match:T2:1:1", practice: false, liveSeconds: 10, opponentLeft: true, seats: [{ userId: uid, kills: 0, deaths: 0, won: true }] });
  assert.equal(short.get(uid).coins, 0);
  assert.equal(short.get(uid).tooShort, true);
  // 自己开两个窗口刷
  const self = E.settleMatch({ ref: "match:T3:1:1", practice: false, liveSeconds: 300, opponentLeft: false, seats: [
    { userId: uid2, kills: 10, deaths: 0, won: true }, { userId: uid2, kills: 0, deaths: 10, won: false },
  ] });
  assert.equal(self.size, 0);
  const st = db.prepare("SELECT * FROM game_stats WHERE user_id=?").get(uid);
  assert.equal(st.matches, 1);
  assert.equal(st.pvp_wins, 1);
  assert.equal(st.kills, 10);
  // 每日上限：今天已拿 80，假设再打很多局
  let total = 80;
  for (let i = 0; i < 20; i++) {
    const r = E.settleMatch({ ref: `match:cap:${i}:1`, practice: false, liveSeconds: 300, opponentLeft: false, seats: [{ userId: uid, kills: 10, deaths: 0, won: true }] });
    total += r.get(uid).coins;
  }
  assert.equal(total, 800);
  assert.equal(E.matchEarnedToday(uid), 800);
});

test("商店：余额不足 409、购买扣币、不能重复买、未拥有不能装备", async () => {
  // rival 只有签到的 60 + 对局 22 = 82
  assert.equal((await api("POST", "/api/game/buy", { itemId: "skin_gold" }, cookie2)).status, 409);
  assert.equal((await api("POST", "/api/game/buy", { itemId: "nope" }, cookie2)).status, 404);
  assert.equal((await api("POST", "/api/game/buy", { itemId: "ch_cyan" })).status, 401);
  const ok = await api("POST", "/api/game/buy", { itemId: "ch_cyan" }, cookie2);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.balance, 82 - 80);
  assert.equal((await api("POST", "/api/game/buy", { itemId: "ch_cyan" }, cookie2)).status, 409);
  assert.equal((await api("POST", "/api/game/buy", { itemId: "ch_lime" }, cookie2)).status, 409, "余额 2 买不起");
  assert.equal((await api("POST", "/api/game/equip", { slot: "skin", itemId: "skin_gold" }, cookie2)).status, 403);
  assert.equal((await api("POST", "/api/game/equip", { slot: "skin", itemId: "ch_cyan" }, cookie2)).status, 400);
  const eq = await api("POST", "/api/game/equip", { slot: "crosshair", itemId: "ch_cyan" }, cookie2);
  assert.equal(eq.json.loadout.crosshair, "ch_cyan");
  const led = await api("GET", "/api/game/ledger", undefined, cookie2);
  assert.deepEqual(led.json.entries.map((e) => e.reason), ["purchase", "match", "checkin"]);
  assert.ok(led.json.entries.every((e) => e.balanceAfter >= 0));
  const w = db.prepare("SELECT balance FROM game_wallets WHERE user_id=?").get(uid2);
  assert.equal(w.balance, 2);
});

test("WebSocket：登录玩家用账号昵称、不能改名；外观同步到房间；练习赛结束收到金币", async () => {
  // 先给 gunner 买并装备称号与作战服
  await api("POST", "/api/game/buy", { itemId: "title_veteran" }, cookie);
  await api("POST", "/api/game/buy", { itemId: "outfit_urban" }, cookie);
  await api("POST", "/api/game/equip", { slot: "title", itemId: "title_veteran" }, cookie);

  const c = await open("冒充别人", cookie);
  const welcome = await waitFor(c, (m) => m.t === "welcome");
  assert.equal(welcome.name, "gunner");
  assert.equal(welcome.account.username, "gunner");
  assert.equal(welcome.loadout.title, "title_veteran");
  c.ws.send(JSON.stringify({ t: "name", name: "改个名" }));
  const nm = await waitFor(c, (m) => m.t === "name-ok");
  assert.equal(nm.name, "gunner");
  assert.equal(nm.locked, true);

  c.ws.send(JSON.stringify({ t: "create", practice: true }));
  const room = await waitFor(c, (m) => m.t === "room");
  const me = room.seats[room.youSlot];
  assert.equal(me.account, true);
  assert.equal(me.title, "老兵");

  // 局中装备作战服：服务器从库里重读，房间广播新外观
  await api("POST", "/api/game/equip", { slot: "outfit", itemId: "outfit_urban" }, cookie);
  c.msgs.length = 0;
  c.ws.send(JSON.stringify({ t: "loadout" }));
  const info = await waitFor(c, (m) => m.t === "room" && m.seats[m.youSlot]?.outfit === "outfit_urban");
  assert.ok(info);

  // 模拟打满 60 秒并 10 杀获胜
  const r = __test.rooms.get(room.code);
  await waitFor(c, () => r.state === "live", 8000);
  r.liveStartedAt = r.time - 60;
  r.seats[room.youSlot].kills = 10;
  const before = db.prepare("SELECT balance FROM game_wallets WHERE user_id=?").get(uid).balance;
  r.endMatch(room.youSlot, "kills");
  const reward = await waitFor(c, (m) => m.t === "reward");
  // 今天对局金币已达上限，练习赛奖励被夹到 0
  assert.equal(reward.coins, 0);
  assert.equal(reward.capped, true);
  assert.equal(db.prepare("SELECT balance FROM game_wallets WHERE user_id=?").get(uid).balance, before);
  c.ws.close();
});

test("游客照常游玩，不发金币；伪造的会话 cookie 当游客处理", async () => {
  const g = await open("路人甲", "gs_session=forged");
  const w = await waitFor(g, (m) => m.t === "welcome");
  assert.equal(w.account, null);
  assert.equal(w.name, "路人甲");
  g.ws.send(JSON.stringify({ t: "create", practice: true }));
  const room = await waitFor(g, (m) => m.t === "room");
  const r = __test.rooms.get(room.code);
  await waitFor(g, () => r.state === "live", 8000);
  r.liveStartedAt = r.time - 60;
  r.endMatch(room.youSlot, "kills");
  await sleep(150);
  assert.equal(g.msgs.some((m) => m.t === "reward"), false);
  g.ws.close();
});
