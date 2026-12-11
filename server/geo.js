// IP 所在国家查询：只用于"不向中国大陆提供服务"的地区封禁。
// 数据：DB-IP「IP to Country Lite」免费库（CC BY 4.0，https://db-ip.com），每月更新。
// 服务器启动时自动下载并只保留要封禁国家的 IP 段，存到 DATA_DIR/geo-ranges.json；之后每天检查一次，跨月就重新下载。
// 也可以手动运行：npm run geo:update。数据还没下载好时不封禁任何人（只在日志里提醒）。
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import zlib from "node:zlib";
import readline from "node:readline";
import { Readable } from "node:stream";

const DAY = 24 * 3600 * 1000;
export const banList = () => (process.env.GEO_BAN_COUNTRIES ?? "CN").split(",").map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
const dataDir = () => process.env.DATA_DIR || path.resolve("data");
export const geoFile = () => process.env.GEO_RANGES_FILE || path.join(dataDir(), "geo-ranges.json");

let db = null; // { month, countries, v4: [[start,end,cc]...] (数字), v6: [[start,end,cc]...] (BigInt) }

/** IPv4 / IPv6 文本 → 数值（v4 用 Number，v6 用 BigInt）；IPv4 映射的 IPv6（::ffff:1.2.3.4）按 IPv4 处理 */
export function ipValue(ip) {
  ip = String(ip || "").trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) ip = mapped[1];
  const v = net.isIP(ip);
  if (v === 4) return { v: 4, n: ip.split(".").reduce((a, b) => a * 256 + Number(b), 0) };
  if (v === 6) {
    let [head, tail = ""] = ip.split("::");
    const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
    // 末尾可能是点分 IPv4
    const fix = (arr) => arr.flatMap((p) => (p.includes(".") ? (() => { const n = ipValue(p).n; return [(n >>> 16).toString(16), (n & 0xffff).toString(16)]; })() : [p]));
    const hh = fix(h), tt = fix(t);
    const parts = ip.includes("::") ? [...hh, ...Array(8 - hh.length - tt.length).fill("0"), ...tt] : hh;
    return { v: 6, n: parts.reduce((a, p) => (a << 16n) + BigInt(parseInt(p || "0", 16)), 0n) };
  }
  return null;
}

function compile(raw) {
  const v4 = [], v6 = [];
  for (const [s, e, cc] of raw.ranges) {
    const a = ipValue(s), b = ipValue(e);
    if (!a || !b || a.v !== b.v) continue;
    (a.v === 4 ? v4 : v6).push([a.n, b.n, cc]);
  }
  const cmp = (x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0);
  v4.sort(cmp); v6.sort(cmp);
  return { month: raw.month, countries: raw.countries, v4, v6 };
}

export function loadGeo(file = geoFile()) {
  try { db = compile(JSON.parse(fs.readFileSync(file, "utf8"))); }
  catch { db = null; }
  return db;
}
/** 测试用：直接给数据 */
export const setGeoData = (raw) => { db = raw ? compile(raw) : null; };
export const geoStatus = () => (db ? { ready: true, month: db.month, countries: db.countries, v4: db.v4.length, v6: db.v6.length } : { ready: false });

/** 查国家代码；查不到（或数据未就绪、内网地址）返回 "" */
export function countryOf(ip) {
  if (!db) return "";
  const x = ipValue(ip);
  if (!x) return "";
  const arr = x.v === 4 ? db.v4 : db.v6;
  let lo = 0, hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, [s, e, cc] = arr[mid];
    if (x.n < s) hi = mid - 1; else if (x.n > e) lo = mid + 1; else return cc;
  }
  return "";
}

const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);

/** 下载 DB-IP 国家库（csv.gz），只保留要封禁的国家，写到 geo-ranges.json */
export async function updateGeo({ month = monthOf(), file = geoFile(), countries = banList() } = {}) {
  if (!countries.length) return null;
  let res, used = month;
  for (const m of [month, monthOf(new Date(Date.now() - 28 * DAY))]) { // 月初新库可能还没发布，退回上个月
    res = await fetch(`https://download.db-ip.com/free/dbip-country-lite-${m}.csv.gz`);
    if (res.ok) { used = m; break; }
  }
  if (!res.ok) throw new Error(`下载 IP 库失败：HTTP ${res.status}`);
  const want = new Set(countries), ranges = [];
  const rl = readline.createInterface({ input: Readable.fromWeb(res.body).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    const [s, e, cc] = line.split(",");
    if (want.has(cc)) ranges.push([s, e, cc]);
  }
  if (!ranges.length) throw new Error("IP 库里没有找到要封禁国家的记录");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ source: "DB-IP IP to Country Lite (CC BY 4.0, https://db-ip.com)", month: used, countries, ranges }));
  fs.renameSync(tmp, file);
  return loadGeo(file);
}

/** 服务器启动时调用：先读本地文件，缺失或过期就后台下载，之后每天检查一次 */
export function startGeo() {
  if (!banList().length || process.env.GEO_AUTO_UPDATE === "0") { loadGeo(); return; }
  const check = () => {
    const cur = loadGeo();
    const stale = !cur || cur.month !== monthOf() || banList().some((c) => !cur.countries.includes(c));
    if (stale) updateGeo().then((d) => console.log(`[geo] IP 库已更新：${d.month}，${d.v4.length} 段 IPv4 / ${d.v6.length} 段 IPv6`))
      .catch((err) => console.warn(`[geo] IP 库更新失败${cur ? "，继续用 " + cur.month + " 的数据" : "，地区封禁暂不生效"}：`, err.message));
  };
  check();
  setInterval(check, DAY).unref();
}
