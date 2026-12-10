"use strict";
/* Gnoth 桌面客户端前端。全部数据经 Rust 后端转发到 Gnoth API；DOM 一律用 h() 构造，不拼 HTML。 */
const T = window.__TAURI__;
const invoke = (cmd, args) => T.core.invoke(cmd, args);
const listen = (ev, fn) => T.event.listen(ev, fn);

const S = {
  server: "",
  user: null,
  settings: null,
  view: "store",
  stack: [],
  library: [],
  installed: {},
  running: new Set(),
  progress: {},
  friends: { friends: [], incoming: [], outgoing: [] },
  ws: null,
  libSel: null,
  storeQuery: { q: "", genre: "", sort: "featured", freeOnly: false, onSale: false },
};

// ---------------- helpers ----------------
// 让 append / replaceChildren 接受嵌套数组并忽略空值，渲染代码可以直接传 map() 结果
for (const m of ["append", "replaceChildren"]) {
  const orig = Element.prototype[m];
  Element.prototype[m] = function (...kids) {
    return orig.apply(this, kids.flat(Infinity).filter((k) => k != null && k !== false && k !== ""));
  };
}
const wide = (a) => (a?.screenshots?.length ? (typeof a.screenshots[0] === "string" ? a.screenshots[0] : a.screenshots[0].url) : a?.coverUrl);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (k === "html") throw new Error("no html");
      else el.setAttribute(k, v === true ? "" : v);
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false || kid === "") continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}
const svgNS = "http://www.w3.org/2000/svg";
function icon(name) {
  const s = document.createElementNS(svgNS, "svg");
  const u = document.createElementNS(svgNS, "use");
  u.setAttribute("href", "#i-" + name);
  s.append(u);
  return s;
}
const $ = (id) => document.getElementById(id);
/** 服务器自己的图片走 gimg:// 由 Rust 转取（服务器开了 CORP same-origin），外站图片直接加载 */
function img(u) {
  if (!u) return "";
  let path = u;
  if (/^https?:/.test(u)) {
    if (!u.startsWith(S.server + "/")) return u;
    path = u.slice(S.server.length);
  } else if (/^data:/.test(u)) return u;
  if (!path.startsWith("/")) path = "/" + path;
  return (S.settings?.platform === "windows" ? "http://gimg.localhost" : "gimg://localhost") + path;
}
function cover(url, cls = "cover", title = "") {
  const el = h("div", { class: cls });
  const src = img(url);
  if (src) el.style.backgroundImage = `url("${src.replace(/["\\\n]/g, "")}")`;
  else if (title) el.append(h("span", { class: "ph" }, title.slice(0, 1)));
  return el;
}
function money(cents, cur = "CNY") {
  if (!cents) return "免费";
  const sym = cur === "USD" ? "$" : "¥";
  return sym + (cents / 100).toFixed(cents % 100 ? 2 : 0);
}
function priceEl(app) {
  if (app.owned) return h("span", { class: "tag good" }, "已拥有");
  const eff = app.effectivePriceCents ?? app.priceCents;
  return h("span", { class: "price" },
    app.discountPct > 0 && eff > 0 ? h("span", { class: "tag sale" }, `-${app.discountPct}%`) : null,
    app.discountPct > 0 && eff > 0 ? h("s", null, money(app.priceCents, app.currency)) : null,
    money(eff, app.currency));
}
function bytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + " " + u[i];
}
function hours(sec) {
  if (!sec) return "还没玩过";
  if (sec < 3600) return Math.max(1, Math.round(sec / 60)) + " 分钟";
  return (sec / 3600).toFixed(1).replace(/\.0$/, "") + " 小时";
}
function ago(ms) {
  if (!ms) return "—";
  const d = (Date.now() - ms) / 1000;
  if (d < 60) return "刚刚";
  if (d < 3600) return Math.floor(d / 60) + " 分钟前";
  if (d < 86400) return Math.floor(d / 3600) + " 小时前";
  if (d < 86400 * 30) return Math.floor(d / 86400) + " 天前";
  return new Date(ms).toLocaleDateString("zh-CN");
}
const initial = (u) => ((u?.displayName || u?.username || "?").trim().slice(0, 1) || "?").toUpperCase();
function toast(msg, kind = "") {
  const t = h("div", { class: "toast " + kind }, msg);
  $("toasts").append(t);
  setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 300); }, 3600);
}
function modal(title, body, actions) {
  const card = $("modal-card");
  card.replaceChildren(h("h3", null, title), body, h("div", { class: "actions" }, actions));
  $("modal").hidden = false;
}
function closeModal() { $("modal").hidden = true; }
function confirmBox(title, text, okLabel = "确定", danger = false) {
  return new Promise((resolve) => {
    modal(title, h("p", { class: "muted" }, text), [
      h("button", { class: "btn ghost", onclick: () => { closeModal(); resolve(false); } }, "取消"),
      h("button", { class: "btn " + (danger ? "danger" : "primary"), onclick: () => { closeModal(); resolve(true); } }, okLabel),
    ]);
  });
}
$("modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });

async function api(method, path, body, headers) {
  const r = await invoke("api", { method, path, body: body ?? null, headers: headers ?? null });
  if (r.status === 401) { await afterLogout(); throw new Error("登录已过期，请重新登录"); }
  if (r.status >= 400) {
    const err = new Error(r.data?.error || r.data?.error_description || `请求失败（${r.status}）`);
    err.status = r.status; err.data = r.data;
    throw err;
  }
  return r.data;
}
const get = (p) => api("GET", p);
async function guard(fn) {
  try { return await fn(); } catch (e) { toast(e.message || String(e), "bad"); return undefined; }
}
const openUrl = (u) => T.opener.openUrl(u).catch(() => toast("打不开浏览器", "bad"));

// ---------------- boot / login ----------------
async function boot() {
  S.settings = await invoke("get_settings");
  S.server = S.settings.server;
  let sess = null;
  try { sess = await invoke("auth_session"); } catch (e) { toast(String(e), "bad"); }
  $("boot").hidden = true;
  if (sess?.loggedIn) await enterShell(sess.user);
  else showLogin();
}

let loginTimer = null;
async function showLogin() {
  $("shell").hidden = true;
  $("login").hidden = false;
  const body = $("login-body");
  body.replaceChildren(h("div", { class: "login-status" }, h("span", { class: "spinner" }), "正在向服务器申请登录码…"));
  clearTimeout(loginTimer);
  let d;
  try { d = await invoke("auth_start"); } catch (e) {
    body.replaceChildren(
      h("div", { class: "notice bad" }, String(e)),
      h("button", { class: "btn primary", onclick: showLogin }, "重试"));
    return;
  }
  const status = h("div", { class: "login-status" }, h("span", { class: "spinner" }), "等待你在网页上确认…");
  const qr = d.qr_svg_url ? h("img", { class: "qr", src: img(d.qr_svg_url), alt: "扫码登录" }) : null;
  body.replaceChildren(
    h("div", { class: "code-box" }, qr, h("div", null, h("div", { class: "code" }, d.user_code), h("small", null, "在网页登录页输入这个验证码"))),
    h("button", { class: "btn primary big", onclick: () => openUrl(d.verification_uri_complete || d.verification_uri) }, "在浏览器中打开并确认"),
    status);
  let interval = (d.interval || 5) * 1000;
  const deadline = Date.now() + (d.expires_in || 600) * 1000;
  const tick = async () => {
    if (Date.now() > deadline) return expired();
    let r;
    try { r = await invoke("auth_poll", { deviceCode: d.device_code }); } catch { r = { status: "pending" }; }
    if (r.status === "ok") {
      const sess = await invoke("auth_session");
      if (sess.loggedIn) return enterShell(sess.user);
    }
    if (r.status === "slow_down") interval += 5000;
    if (r.status === "denied") {
      status.replaceChildren(h("div", { class: "notice bad" }, "登录已在网页上被拒绝"));
      return body.append(h("button", { class: "btn", onclick: showLogin }, "重新获取登录码"));
    }
    if (r.status === "expired") return expired();
    loginTimer = setTimeout(tick, interval);
  };
  const expired = () => {
    status.replaceChildren(h("div", { class: "notice" }, "登录码已过期"));
    body.append(h("button", { class: "btn primary", onclick: showLogin }, "获取新的登录码"));
  };
  loginTimer = setTimeout(tick, interval);
}
$("login-server").addEventListener("click", () => serverDialog(showLogin));

function serverDialog(after) {
  const input = h("input", { class: "input", value: S.server, spellcheck: "false" });
  modal("服务器地址", h("div", { class: "field" }, h("span", null, "一般不用改，除非你在用自己部署的 Gnoth"), input), [
    h("button", { class: "btn ghost", onclick: closeModal }, "取消"),
    h("button", { class: "btn primary", onclick: async () => {
      try {
        await invoke("set_settings", { server: input.value, libraryDir: null });
        S.settings = await invoke("get_settings");
        S.server = S.settings.server;
        closeModal();
        toast("已切换服务器", "good");
        after && after();
      } catch (e) { toast(String(e), "bad"); }
    } }, "保存"),
  ]);
}

async function enterShell(user) {
  clearTimeout(loginTimer);
  S.user = user;
  $("login").hidden = true;
  $("shell").hidden = false;
  renderMe();
  await refreshInstalled();
  connectPresence();
  refreshFriends(true);
  go(S.view || "store", null, true);
  if (pendingDeepLink) { const u = pendingDeepLink; pendingDeepLink = null; handleDeepLink(u); }
}
async function afterLogout() {
  try { S.ws?.close(); } catch {}
  S.ws = null; S.user = null; S.library = [];
  showLogin();
}
function renderMe(status) {
  const u = S.user || {};
  const p = status || S.myPresence || "online";
  $("me").replaceChildren(
    h("span", { class: "avatar" }, initial(u), h("i", { class: "dot " + p })),
    h("span", { class: "who" }, h("b", null, u.displayName || u.username || "玩家"), h("small", null, p === "ingame" ? "游戏中" : "在线")));
}

// ---------------- navigation ----------------
const TITLES = { store: "商店", library: "游戏库", downloads: "下载", friends: "好友", redeem: "激活码", settings: "设置", app: "" };
const RENDER = {};
function moveInk(animate = true) {
  const active = document.querySelector(`#nav button[data-view="${S.navView}"]`);
  const ink = $("nav-ink");
  if (!active) { ink.style.opacity = "0"; return; }
  ink.classList.toggle("no-anim", !animate);
  ink.style.opacity = "1";
  ink.style.transform = `translateY(${active.offsetTop}px)`;
  if (!animate) requestAnimationFrame(() => ink.classList.remove("no-anim"));
}
function go(view, arg, reset = true) {
  if (reset) S.stack = [];
  else S.stack.push({ view: S.view, arg: S.arg });
  S.view = view; S.arg = arg;
  if (TITLES[view] !== "") S.navView = view;
  for (const b of document.querySelectorAll("#nav button")) b.classList.toggle("active", b.dataset.view === S.navView);
  moveInk(S.inkReady);
  S.inkReady = true;
  $("back").hidden = S.stack.length === 0;
  $("title").textContent = TITLES[view] || "";
  $("search").placeholder = view === "library" ? "搜索游戏库" : "搜索商店";
  const v = $("view");
  v.classList.remove("enter");
  v.classList.toggle("flush", view === "library");
  v.replaceChildren();
  void v.offsetWidth;
  v.classList.add("enter");
  v.scrollTop = 0;
  RENDER[view](v, arg);
}
function back() {
  const prev = S.stack.pop();
  if (!prev) return;
  const keep = S.stack.slice();
  go(prev.view, prev.arg, true);
  S.stack = keep;
  $("back").hidden = S.stack.length === 0;
}
$("back").addEventListener("click", back);
for (const b of document.querySelectorAll("#nav button, #me")) b.addEventListener("click", () => go(b.dataset.view));
window.addEventListener("resize", () => moveInk(false));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { if (!$("modal").hidden) closeModal(); else back(); } });
let searchTimer;
$("search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const q = e.target.value.trim();
    if (S.view === "library") { S.libFilter = q; RENDER.library($("view")); return; }
    S.storeQuery.q = q;
    if (S.view !== "store") go("store"); else loadStoreGrid();
  }, 250);
});

// ---------------- store ----------------
let heroTimer;
RENDER.store = async (v) => {
  clearInterval(heroTimer);
  const hero = h("div", { class: "hero skeleton" });
  const grid = h("div", { class: "grid", id: "store-grid" });
  const chips = h("div", { class: "chips", id: "store-chips" });
  const sort = h("select", { class: "select", onchange: (e) => { S.storeQuery.sort = e.target.value; loadStoreGrid(); } },
    [["featured", "推荐"], ["newest", "最新上架"], ["popular", "最受欢迎"], ["price_asc", "价格从低到高"], ["price_desc", "价格从高到低"]]
      .map(([k, l]) => h("option", { value: k, selected: S.storeQuery.sort === k }, l)));
  v.append(hero, h("div", { class: "section-h" }, h("h2", null, "浏览游戏")), h("div", { class: "toolbar" }, chips, sort), h("div", { style: { height: "18px" } }), grid);
  const all = await guard(() => get("/store/apps?sort=popular"));
  if (!all) return;
  const apps = (all.apps || []).filter((a) => a.appType !== "dlc");
  const genres = [...new Set(apps.flatMap((a) => a.genres || []))].slice(0, 8);
  const chip = (label, on, fn) => h("button", { class: "chip" + (on ? " on" : ""), onclick: fn }, label);
  const drawChips = () => chips.replaceChildren(
    chip("全部", !S.storeQuery.genre && !S.storeQuery.freeOnly && !S.storeQuery.onSale, () => { Object.assign(S.storeQuery, { genre: "", freeOnly: false, onSale: false }); drawChips(); loadStoreGrid(); }),
    chip("免费", S.storeQuery.freeOnly, () => { S.storeQuery.freeOnly = !S.storeQuery.freeOnly; drawChips(); loadStoreGrid(); }),
    chip("特惠", S.storeQuery.onSale, () => { S.storeQuery.onSale = !S.storeQuery.onSale; drawChips(); loadStoreGrid(); }),
    genres.map((g) => chip(g, S.storeQuery.genre === g, () => { S.storeQuery.genre = S.storeQuery.genre === g ? "" : g; drawChips(); loadStoreGrid(); })));
  drawChips();
  drawHero(hero, apps.slice().sort((x, y) => x.owned - y.owned).slice(0, 5));
  loadStoreGrid();
};
function drawHero(hero, list) {
  hero.classList.remove("skeleton");
  if (!list.length) { hero.replaceChildren(h("div", { class: "hero-info" }, h("h2", null, "商店还没有上架游戏"))); return; }
  let i = 0;
  const show = () => {
    const a = list[i];
    hero.onclick = () => go("app", a.id, false);
    hero.replaceChildren(
      cover(wide(a), "cover", a.title),
      h("div", { class: "hero-info" },
        h("div", { class: "eyebrow" }, a.owned ? "在你的游戏库中" : "精选推荐"),
        h("h2", null, a.title),
        h("p", null, a.tagline || ""),
        h("div", { class: "chips" }, h("button", { class: "btn primary", onclick: (e) => { e.stopPropagation(); go("app", a.id, false); } }, a.owned ? "查看" : "了解更多"), priceEl(a))),
      list.length > 1 ? h("div", { class: "hero-dots" }, list.map((_, k) => h("i", { class: k === i ? "on" : "" }))) : null);
  };
  show();
  if (list.length > 1) heroTimer = setInterval(() => { if (S.view !== "store") return clearInterval(heroTimer); i = (i + 1) % list.length; show(); }, 7000);
}
async function loadStoreGrid() {
  const grid = $("store-grid");
  if (!grid) return;
  grid.replaceChildren(...Array.from({ length: 8 }, () => h("div", { class: "game" }, h("div", { class: "cover skeleton" }))));
  const q = S.storeQuery;
  const p = new URLSearchParams({ sort: q.sort });
  if (q.q) p.set("q", q.q);
  if (q.genre) p.set("genre", q.genre);
  if (q.freeOnly) p.set("freeOnly", "1");
  if (q.onSale) p.set("onSale", "1");
  p.set("platform", S.settings.platform);
  const d = await guard(() => get("/store/apps?" + p));
  if (!d) return;
  const apps = d.apps || [];
  if (!apps.length) { grid.replaceChildren(h("div", { class: "empty" }, icon("search"), "没有找到符合条件的游戏")); return; }
  grid.replaceChildren(...apps.map(gameCard));
}
function gameCard(a) {
  const c = cover(a.coverUrl, "cover", a.title);
  if (a.owned) c.append(h("span", { class: "tag good owned" }, "已拥有"));
  return h("button", { class: "game", onclick: () => go("app", a.id, false) },
    c, h("b", null, a.title),
    h("div", { class: "meta" }, h("span", null, (a.genres || []).slice(0, 2).join(" · ") || (a.appType === "dlc" ? "DLC" : "游戏")), a.owned ? null : priceEl(a)));
}

// ---------------- app detail ----------------
RENDER.app = async (v, appId) => {
  v.append(h("div", { class: "detail-hero skeleton" }));
  const d = await guard(() => get(`/store/apps/${appId}`));
  if (!d) return;
  const a = d.app;
  $("title").textContent = a.title;
  const buyBox = h("div", { class: "card buy" });
  const drawBuy = () => {
    const wish = h("button", { class: "btn" + (a.wishlisted ? " on" : ""), onclick: async () => {
      const r = await guard(() => api(a.wishlisted ? "DELETE" : "PUT", `/wishlist/${a.id}`));
      if (r !== undefined) { a.wishlisted = !a.wishlisted; toast(a.wishlisted ? "已加入愿望单" : "已移出愿望单"); drawBuy(); }
    } }, icon("heart"), a.wishlisted ? "已在愿望单" : "愿望单");
    let main;
    if (a.owned) main = h("button", { class: "btn play big", onclick: () => { S.libSel = a.id; go("library"); } }, icon("library"), "在游戏库中查看");
    else if (a.isFree) main = h("button", { class: "btn primary big", onclick: () => claim(a, drawBuy) }, "免费领取");
    else main = h("button", { class: "btn primary big", onclick: () => buy(a, drawBuy) }, "购买");
    buyBox.replaceChildren(
      a.owned ? h("div", { class: "tag good" }, "已在你的游戏库中") : h("div", { class: "price-big" }, priceEl(a)),
      main,
      a.owned ? null : h("div", { class: "row" }, wish),
      h("dl", { class: "facts" },
        h("dt", null, "开发者"), h("dd", null, a.developer?.displayName || "—"),
        h("dt", null, "发行商"), h("dd", null, a.publisher || "—"),
        h("dt", null, "平台"), h("dd", null, (a.platforms || []).map((p) => ({ windows: "Windows", macos: "macOS", linux: "Linux" }[p] || p)).join(" / ")),
        h("dt", null, "评测"), h("dd", null, a.stats?.totalReviews ? `${a.stats.positivePct}% 好评（${a.stats.totalReviews}）` : "暂无"),
        h("dt", null, "拥有人数"), h("dd", null, String(a.stats?.owners ?? 0))));
  };
  drawBuy();
  const left = h("div", null);
  if (a.screenshots?.length) left.append(h("div", { class: "shots" }, a.screenshots.map((s) => cover(typeof s === "string" ? s : s.url))));
  left.append(h("div", { class: "section-h" }, h("h2", null, "关于这款游戏")), h("div", { class: "prose" }, a.description || a.tagline || "开发者还没写介绍。"));
  if (d.dlcs?.length) {
    left.append(h("div", { class: "section-h" }, h("h2", null, "扩展内容")),
      d.dlcs.map((x) => h("div", { class: "dlc" }, cover(x.coverUrl, "cover", x.title), h("div", null, h("b", null, x.title), h("small", { class: "muted" }, x.tagline || "")), priceEl(x),
        h("button", { class: "btn sm", onclick: () => go("app", x.id, false) }, "查看"))));
  }
  if (d.achievements?.length) {
    left.append(h("div", { class: "section-h" }, h("h2", null, `成就（${d.achievements.length}）`)),
      h("div", { class: "ach-grid" }, d.achievements.map((x) => achEl({ ...x, unlocked: false }, true))));
  }
  const reviews = h("div", null);
  left.append(h("div", { class: "section-h" }, h("h2", null, "玩家评测")), reviews);
  loadReviews(a, reviews);
  v.replaceChildren(
    h("div", { class: "detail-hero" }, cover(wide(a), "cover", a.title), h("div", null,
      h("div", { class: "chips" }, (a.genres || []).map((g) => h("span", { class: "tag accent" }, g))),
      h("h2", null, a.title), h("p", null, a.tagline || ""))),
    h("div", { class: "detail-grid" }, left, buyBox));
};
async function claim(a, redraw) {
  const r = await guard(() => api("POST", `/apps/${a.id}/claim`));
  if (r === undefined) return;
  a.owned = true; redraw();
  toast(`《${a.title}》已加入游戏库`, "good");
  refreshLibrary();
}
async function buy(a, redraw) {
  const ok = await confirmBox("确认购买", `将为《${a.title}》创建 ${money(a.effectivePriceCents, a.currency)} 的订单，并在浏览器打开支付页面。`, "去支付");
  if (!ok) return;
  const key = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random();
  const r = await guard(() => api("POST", "/orders", { appId: a.id }, { "Idempotency-Key": key }));
  if (!r) return;
  if (r.freeClaimed) { a.owned = true; redraw(); toast("已免费入库", "good"); refreshLibrary(); return; }
  const o = r.order;
  const payUrl = o.checkoutUrl || o.qrUrl || "";
  if (payUrl) openUrl(payUrl);
  const check = async () => {
    const s = await guard(() => get(`/orders/${encodeURIComponent(o.orderNo)}`));
    const st = s?.order?.status || s?.status;
    if (st === "paid" || st === "completed" || st === "fulfilled") {
      closeModal(); a.owned = true; redraw(); toast(`购买成功，《${a.title}》已入库`, "good"); refreshLibrary();
    } else toast("还没收到支付结果，完成支付后再点一次");
  };
  modal("在浏览器中完成支付", h("div", { class: "field" },
    h("p", { class: "muted" }, `订单号 ${o.orderNo}，金额 ${money(o.amountCents, o.currency)}。`),
    payUrl ? h("button", { class: "link-btn", onclick: () => openUrl(payUrl) }, "重新打开支付页面")
      : h("div", { class: "notice" }, "服务器还没有接入支付，这笔订单暂时无法在客户端付款。可以到网页版 Gnoth 完成。")), [
    h("button", { class: "btn ghost", onclick: closeModal }, "稍后"),
    h("button", { class: "btn primary", onclick: check }, "我已完成支付"),
  ]);
}
async function loadReviews(a, box) {
  const d = await guard(() => get(`/store/apps/${a.id}/reviews`));
  if (!d) return;
  const list = d.reviews || [];
  box.replaceChildren();
  if (a.owned) {
    const text = h("textarea", { class: "input", placeholder: "说说你对这款游戏的看法（至少 2 个字）" });
    let rec = true;
    const up = h("button", { class: "chip on", onclick: () => { rec = true; up.classList.add("on"); down.classList.remove("on"); } }, "推荐");
    const down = h("button", { class: "chip", onclick: () => { rec = false; down.classList.add("on"); up.classList.remove("on"); } }, "不推荐");
    box.append(h("div", { class: "card field" }, h("b", null, "写评测"), text, h("div", { class: "toolbar" }, h("div", { class: "chips" }, up, down),
      h("button", { class: "btn primary sm", onclick: async () => {
        const r = await guard(() => api("PUT", `/store/apps/${a.id}/reviews`, { recommended: rec, body: text.value }));
        if (r !== undefined) { toast("评测已发布", "good"); loadReviews(a, box); }
      } }, "发布"))));
  }
  if (!list.length) { box.append(h("p", { class: "muted" }, "还没有评测。")); return; }
  box.append(list.slice(0, 20).map((r) => h("div", { class: "review" },
    h("header", null, h("span", { class: "avatar" }, initial(r.user || r)), h("div", null,
      h("b", null, r.user?.displayName || r.displayName || r.username || "玩家"),
      h("div", null, h("span", { class: "tag " + (r.recommended ? "good" : "") }, r.recommended ? "推荐" : "不推荐"), " ", h("small", { class: "dim" }, ago(r.updatedAt || r.createdAt))))),
    h("div", { class: "prose" }, r.body))));
}
function achEl(x, preview) {
  const unlocked = !!x.unlocked;
  const ico = h("div", { class: "ico" }, x.iconUrl ? null : icon("trophy"));
  if (x.iconUrl) ico.style.backgroundImage = `url("${img(x.iconUrl).replace(/["\\\n]/g, "")}")`;
  return h("div", { class: "ach " + (preview ? "" : unlocked ? "unlocked" : "locked") }, ico,
    h("div", null, h("b", null, x.name), h("small", null, x.description || ""),
      !preview && x.globalUnlockPct != null ? h("small", { class: "dim" }, `${Number(x.globalUnlockPct).toFixed(1)}% 的玩家已解锁` + (unlocked ? ` · ${ago(x.unlockedAt)}` : "")) : null));
}

// ---------------- library ----------------
async function refreshInstalled() {
  const list = await invoke("installed_games").catch(() => []);
  S.installed = Object.fromEntries(list.map((g) => [g.appId, g]));
  S.running = new Set(await invoke("running_games").catch(() => []));
}
async function refreshLibrary() {
  const d = await guard(() => get("/library"));
  if (d) S.library = d.library || [];
  return S.library;
}
function channelFor(a) {
  const plat = S.settings.platform;
  const inst = S.installed[a.id];
  const chs = (a.channels || []).filter((c) => c.platform === plat || c.platform === "universal");
  return chs.find((c) => c.name === (inst?.channel || "stable")) || chs.find((c) => c.name === "stable") || chs[0] || null;
}
function needsUpdate(a) {
  const inst = S.installed[a.id];
  const ch = channelFor(a);
  return !!(inst && ch && ch.buildId && ch.buildId !== inst.buildId);
}
RENDER.library = async (v) => {
  if (!S.library.length || !v.dataset.cached) await refreshLibrary();
  await refreshInstalled();
  const filter = (S.libFilter || "").toLowerCase();
  const games = S.library.filter((a) => !filter || a.title.toLowerCase().includes(filter));
  if (!S.library.length) {
    v.replaceChildren(h("div", { class: "empty" }, icon("library"), h("b", null, "游戏库还是空的"), h("span", null, "去商店领一款免费游戏，或者兑换激活码。"),
      h("div", { class: "chips" }, h("button", { class: "btn primary", onclick: () => go("store") }, "逛逛商店"), h("button", { class: "btn", onclick: () => go("redeem") }, "兑换激活码"))));
    return;
  }
  if (!S.libSel || !S.library.some((a) => a.id === S.libSel)) S.libSel = (games.find((a) => S.installed[a.id]) || games[0] || S.library[0]).id;
  const installed = games.filter((a) => S.installed[a.id]);
  const rest = games.filter((a) => !S.installed[a.id]);
  const item = (a) => h("button", { class: "lib-item" + (a.id === S.libSel ? " on" : ""), onclick: () => { S.libSel = a.id; RENDER.library(v); } },
    cover(a.iconUrl || a.coverUrl, "cover", a.title), h("span", null, a.title),
    S.installed[a.id] ? h("i", { class: needsUpdate(a) ? "upd" : "", title: needsUpdate(a) ? "有更新" : "已安装" }) : null);
  const main = h("div", { class: "lib-main" });
  v.replaceChildren(h("div", { class: "lib" }, h("div", { class: "lib-list" },
    installed.length ? [h("div", { class: "lib-group" }, `已安装 · ${installed.length}`), installed.map(item)] : null,
    rest.length ? [h("div", { class: "lib-group" }, `未安装 · ${rest.length}`), rest.map(item)] : null,
    !games.length ? h("p", { class: "muted", style: { padding: "10px" } }, "没有匹配的游戏") : null), main));
  const a = S.library.find((x) => x.id === S.libSel);
  if (a) drawLibDetail(main, a);
};
function actionButton(a) {
  const inst = S.installed[a.id];
  const prog = S.progress[a.id];
  if (prog && !["done", "error"].includes(prog.phase)) {
    return h("button", { class: "btn big", onclick: () => invoke("cancel_install", { appId: a.id }) }, icon("x"), "暂停下载");
  }
  if (S.running.has(a.id)) return h("button", { class: "btn big", disabled: true }, "运行中");
  if (inst && needsUpdate(a)) return h("button", { class: "btn primary big", onclick: () => install(a) }, icon("download"), "更新");
  if (inst) return h("button", { class: "btn play big", onclick: () => launch(a) }, icon("play"), "开始游戏");
  const ch = channelFor(a);
  if (!ch) return h("button", { class: "btn big", disabled: true, title: "开发者还没上传这个平台的版本" }, "暂不支持此平台");
  return h("button", { class: "btn primary big", onclick: () => install(a) }, icon("download"), "安装");
}
function drawLibDetail(main, a) {
  const inst = S.installed[a.id];
  const ach = a.achievementsSummary || { unlocked: 0, total: 0 };
  const prog = S.progress[a.id];
  const progEl = prog && !["done", "error"].includes(prog.phase) ? progressEl(prog) : null;
  const tabs = [["achievements", "成就", "trophy"], ["cloud", "云存档", "cloud"], ["stats", "数据与排行", "chart"], ["manage", "管理", "folder"]];
  const tabBar = h("div", { class: "tabs" });
  const ink = h("span", { class: "ink" });
  const body = h("div", null);
  let cur = S.libTab || "achievements";
  const selTab = (k, animate = true) => {
    cur = k; S.libTab = k;
    for (const b of tabBar.querySelectorAll("button")) b.classList.toggle("on", b.dataset.k === k);
    const b = tabBar.querySelector(`button[data-k="${k}"]`);
    ink.style.transition = animate ? "" : "none";
    ink.style.width = b.offsetWidth + "px";
    ink.style.transform = `translateX(${b.offsetLeft}px)`;
    body.replaceChildren();
    ({ achievements: libAchievements, cloud: libCloud, stats: libStats, manage: libManage })[k](body, a);
  };
  tabBar.append(ink, tabs.map(([k, l]) => h("button", { "data-k": k, onclick: () => selTab(k) }, l)));
  main.replaceChildren(
    h("div", { class: "lib-hero" }, cover(wide(a), "cover", a.title), h("h2", null, a.title)),
    h("div", { class: "lib-bar", id: "lib-bar" },
      actionButton(a),
      progEl || h("div", { class: "stat" }, h("small", null, "游玩时间"), h("b", null, hours(a.entitlement?.playtimeSeconds))),
      progEl ? null : h("div", { class: "stat" }, h("small", null, "上次游玩"), h("b", null, ago(a.entitlement?.lastPlayedAt))),
      progEl ? null : h("div", { class: "stat" }, h("small", null, "成就"), h("b", null, ach.total ? `${ach.unlocked} / ${ach.total}` : "—")),
      h("div", { class: "grow" }),
      inst ? h("span", { class: "tag" }, `${inst.version || "版本 " + inst.buildId} · ${inst.channel}`) : null,
      h("button", { class: "icon-btn", title: "商店页面", onclick: () => go("app", a.id, false) }, icon("store"))),
    h("div", { class: "lib-body" }, tabBar, body));
  requestAnimationFrame(() => selTab(cur, false));
}
async function libAchievements(box, a) {
  const d = await guard(() => get(`/apps/${a.id}/achievements`));
  if (!d) return;
  const list = d.achievements || [];
  if (!list.length) { box.append(h("p", { class: "muted" }, "这款游戏没有成就。")); return; }
  const pct = d.totalCount ? Math.round((d.unlockedCount / d.totalCount) * 100) : 0;
  box.append(
    h("div", { class: "card", style: { marginBottom: "14px" } }, h("div", { class: "toolbar" }, h("b", null, `已解锁 ${d.unlockedCount} / ${d.totalCount}`), h("span", { class: "muted" }, pct + "%")),
      h("div", { class: "bar", style: { marginTop: "10px" } }, h("i", { style: { width: pct + "%" } }))),
    h("div", { class: "ach-grid" }, list.sort((x, y) => (y.unlocked - x.unlocked)).map((x) => achEl(x))));
}
async function libCloud(box, a) {
  const d = await guard(() => get(`/apps/${a.id}/cloud`));
  if (!d) return;
  const used = d.quotaBytes ? Math.min(100, (d.usedBytes / d.quotaBytes) * 100) : 0;
  box.append(h("div", { class: "card", style: { marginBottom: "14px" } },
    h("div", { class: "toolbar" }, h("b", null, "云存储空间"), h("span", { class: "muted" }, `${bytes(d.usedBytes)} / ${bytes(d.quotaBytes)}`)),
    h("div", { class: "bar", style: { marginTop: "10px" } }, h("i", { style: { width: used + "%" } }))));
  const upload = async (slot, baseRevision) => {
    const file = await T.dialog.open({ multiple: false, directory: false, title: "选择要上传的存档文件" });
    if (!file) return;
    const name = slot || (await askText("存档名称", "比如 slot1 或 autosave", String(file).split(/[\\/]/).pop()));
    if (!name) return;
    let r = await invoke("cloud_upload", { appId: a.id, slot: name, file, baseRevision: baseRevision ?? null, force: false }).catch((e) => ({ status: 0, data: { error: String(e) } }));
    if (r.status === 409) {
      const ok = await confirmBox("云端有更新的存档", "云端这个存档比你上次同步的新。要用本地文件覆盖吗？覆盖后云端那份就没了。", "覆盖", true);
      if (!ok) return;
      r = await invoke("cloud_upload", { appId: a.id, slot: name, file, baseRevision: null, force: true });
    }
    if (r.status >= 400 || r.status === 0) return toast(r.data?.error || "上传失败", "bad");
    toast("存档已上传", "good");
    box.replaceChildren(); libCloud(box, a);
  };
  box.append(h("div", { class: "toolbar", style: { marginBottom: "12px" } }, h("b", null, `存档（${d.slots.length}）`), h("button", { class: "btn sm", onclick: () => upload(null, null) }, "上传存档")));
  if (!d.slots.length) box.append(h("p", { class: "muted" }, "云端还没有存档。游戏接入云存档后会自动同步，也可以手动上传。"));
  for (const s of d.slots) {
    box.append(h("div", { class: "list-row" }, icon("cloud"),
      h("div", { class: "grow" }, h("b", null, s.slot), h("small", null, `${bytes(s.sizeBytes)} · 第 ${s.revision} 版 · ${ago(s.updatedAt)}`)),
      h("button", { class: "btn sm", onclick: async () => {
        const file = await T.dialog.save({ defaultPath: s.slot.split("/").pop(), title: "保存存档到" });
        if (!file) return;
        const n = await invoke("cloud_download", { appId: a.id, slot: s.slot, file }).catch((e) => toast(String(e), "bad"));
        if (n != null) toast(`已下载 ${bytes(n)}`, "good");
      } }, "下载"),
      h("button", { class: "btn sm", onclick: () => upload(s.slot, s.revision) }, "覆盖上传"),
      h("button", { class: "btn sm danger", onclick: async () => {
        if (!(await confirmBox("删除云存档", `确定删除“${s.slot}”？删除后无法恢复。`, "删除", true))) return;
        const r = await guard(() => api("DELETE", `/apps/${a.id}/cloud/${s.slot.split("/").map(encodeURIComponent).join("/")}`));
        if (r !== undefined) { toast("已删除"); box.replaceChildren(); libCloud(box, a); }
      } }, "删除")));
  }
}
async function libStats(box, a) {
  const d = await guard(() => get(`/apps/${a.id}/stats`));
  if (!d) return;
  const keys = Object.keys(d.stats || {});
  if (!keys.length) { box.append(h("p", { class: "muted" }, "还没有游戏数据。玩一会儿之后这里会出现你的数据和排行榜。")); return; }
  const lb = h("div", { class: "card" });
  const pick = async (k) => {
    lb.replaceChildren(h("div", { class: "toolbar" }, h("b", null, `排行榜 · ${k}`)));
    const r = await guard(() => get(`/apps/${a.id}/leaderboard/${encodeURIComponent(k)}?limit=20`));
    if (!r) return;
    lb.append(h("table", { class: "lb" }, h("tbody", null, (r.entries || []).map((e) =>
      h("tr", { class: e.userId === S.user?.id ? "me" : "" }, h("td", null, "#" + e.rank), h("td", null, e.displayName), h("td", null, String(e.value)))))));
  };
  box.append(h("div", { class: "grid", style: { gridTemplateColumns: "repeat(auto-fill,minmax(180px,1fr))", marginBottom: "16px" } },
    keys.map((k) => h("button", { class: "card", style: { textAlign: "left" }, onclick: () => pick(k) }, h("small", { class: "muted" }, k), h("div", { style: { fontSize: "22px", fontWeight: 700 } }, String(d.stats[k].value))))), lb);
  pick(keys[0]);
}
async function libManage(box, a) {
  const inst = S.installed[a.id];
  const chans = await guard(() => get(`/apps/${a.id}/channels?platform=${S.settings.platform}`));
  const list = chans?.channels || [];
  box.append(h("div", { class: "card", style: { marginBottom: "14px" } }, h("b", null, "版本通道"), h("p", { class: "muted" }, "切换通道会重新下载对应版本。测试版可能需要开发者给的密码。"),
    list.length ? list.map((c) => h("div", { class: "list-row" },
      h("div", { class: "grow" }, h("b", null, c.name, c.locked ? " 🔒" : ""), h("small", null, c.unlocked ? `${c.version || "—"} · ${bytes(c.totalSize)}` : "需要密码")),
      inst?.channel === c.name ? h("span", { class: "tag good" }, "当前") :
        h("button", { class: "btn sm", onclick: async () => {
          let pw = null;
          if (c.locked && !c.unlocked) { pw = await askText("通道密码", "开发者提供的测试密码", "", true); if (!pw) return; }
          install(a, c.name, pw);
        } }, "切换到这里"))) : h("p", { class: "muted" }, "这个平台暂时没有可下载的版本。")));
  if (inst) {
    box.append(h("div", { class: "card" }, h("b", null, "本地文件"),
      h("p", { class: "muted" }, `${inst.path} · ${bytes(inst.sizeBytes)} · 安装于 ${ago(inst.installedAt)}`),
      h("div", { class: "chips" },
        h("button", { class: "btn sm", onclick: () => invoke("open_game_folder", { appId: a.id }).catch((e) => toast(String(e), "bad")) }, icon("folder"), "打开文件夹"),
        h("button", { class: "btn sm", onclick: () => install(a) }, "校验文件"),
        h("button", { class: "btn sm danger", onclick: async () => {
          if (!(await confirmBox("卸载游戏", `确定卸载《${a.title}》？本地文件会被删除，云存档和成就不受影响。`, "卸载", true))) return;
          await invoke("uninstall_game", { appId: a.id }).catch((e) => toast(String(e), "bad"));
          await refreshInstalled(); toast("已卸载"); RENDER.library($("view"));
        } }, "卸载"))));
  }
}
function askText(title, hint, value = "", secret = false) {
  return new Promise((resolve) => {
    const input = h("input", { class: "input", value, type: secret ? "password" : "text", placeholder: hint });
    modal(title, input, [
      h("button", { class: "btn ghost", onclick: () => { closeModal(); resolve(null); } }, "取消"),
      h("button", { class: "btn primary", onclick: () => { closeModal(); resolve(input.value.trim() || null); } }, "确定"),
    ]);
    setTimeout(() => input.focus(), 50);
  });
}
async function install(a, channel, branchPassword) {
  S.progress[a.id] = { appId: a.id, phase: "start", done: 0, total: 0, title: a.title, cover: a.coverUrl };
  updateDownloadsUi();
  try {
    await invoke("install_game", { appId: a.id, channel: channel ?? null, branchPassword: branchPassword ?? null });
    toast(`《${a.title}》已安装好`, "good");
  } catch (e) {
    toast(String(e), "bad");
  }
  await refreshInstalled();
  if (S.view === "library") RENDER.library($("view"));
  updateDownloadsUi();
}
async function launch(a) {
  try {
    await invoke("launch_game", { appId: a.id });
    toast(`正在启动《${a.title}》`);
  } catch (e) { toast(String(e), "bad"); }
}

// ---------------- downloads ----------------
function progressEl(p) {
  const pct = p.total ? Math.min(100, (p.done / p.total) * 100) : 0;
  const phase = { start: "准备中", downloading: "下载中", verifying: "校验中", extracting: "解压中" }[p.phase] || p.phase;
  return h("div", { class: "lib-progress" },
    h("div", { class: "toolbar" }, h("span", null, `${phase} ${pct.toFixed(0)}%`), h("span", null, p.bytesPerSec ? bytes(p.bytesPerSec) + "/s" : "")),
    h("div", { class: "bar" }, h("i", { style: { width: pct + "%" } })),
    h("span", null, `${bytes(p.done)} / ${bytes(p.total)}`));
}
function activeDownloads() { return Object.values(S.progress).filter((p) => !["done", "error"].includes(p.phase)); }
function updateDownloadsUi() {
  const act = activeDownloads();
  $("dl-badge").hidden = !act.length;
  $("dl-badge").textContent = act.length;
  const side = $("side-dl");
  side.hidden = !act.length;
  if (act.length) {
    const p = act[0];
    side.replaceChildren(h("b", null, p.title || "下载中"), progressEl(p));
    side.onclick = () => go("downloads");
  }
  if (S.view === "downloads") RENDER.downloads($("view"));
  if (S.view === "library") {
    const bar = $("lib-bar");
    const a = S.library.find((x) => x.id === S.libSel);
    if (bar && a && S.progress[a.id]) {
      const p = S.progress[a.id];
      const live = !["done", "error"].includes(p.phase);
      const pe = bar.querySelector(".lib-progress");
      if (live && pe) pe.replaceWith(progressEl(p));
      else drawLibDetail(bar.parentElement, a);
    }
  }
}
RENDER.downloads = (v) => {
  const act = activeDownloads();
  const done = Object.values(S.installed);
  v.replaceChildren(
    h("div", { class: "section-h", style: { marginTop: 0 } }, h("h2", null, "正在下载")),
    act.length ? act.map((p) => h("div", { class: "dl-item" }, cover(p.cover, "cover", p.title || ""),
      h("div", { class: "grow" }, h("b", null, p.title || "游戏"), progressEl(p)),
      h("button", { class: "btn sm", onclick: () => invoke("cancel_install", { appId: p.appId }) }, "暂停"))) :
      h("p", { class: "muted" }, "没有进行中的下载。"),
    h("div", { class: "section-h" }, h("h2", null, `已安装（${done.length}）`)),
    done.length ? done.map((g) => h("div", { class: "list-row" }, icon("check"),
      h("div", { class: "grow" }, h("b", null, g.title), h("small", null, `${g.version || "版本 " + g.buildId} · ${g.channel} · ${bytes(g.sizeBytes)}`)),
      h("button", { class: "btn sm", onclick: () => { S.libSel = g.appId; go("library"); } }, "打开"))) :
      h("p", { class: "muted" }, "还没有安装任何游戏。"));
};
listen("download-progress", (e) => {
  const p = e.payload;
  const prev = S.progress[p.appId] || {};
  S.progress[p.appId] = { ...prev, ...p };
  if (p.phase === "error" || p.phase === "done") setTimeout(() => { delete S.progress[p.appId]; updateDownloadsUi(); }, 600);
  updateDownloadsUi();
});
listen("game-state", async (e) => {
  const { appId, running } = e.payload;
  if (running) S.running.add(appId); else S.running.delete(appId);
  S.myPresence = running ? "ingame" : "online";
  renderMe();
  if (!running) await refreshLibrary();
  if (S.view === "library") RENDER.library($("view"));
});

// ---------------- friends ----------------
async function refreshFriends(silent) {
  const d = silent ? await get("/friends").catch(() => null) : await guard(() => get("/friends"));
  if (!d) return;
  S.friends = d;
  $("fr-badge").hidden = !d.incoming.length;
  $("fr-badge").textContent = d.incoming.length;
  if (S.view === "friends") RENDER.friends($("view"));
}
function presenceText(p) {
  if (!p || p.status === "offline") return ["离线", ""];
  if (p.status === "ingame") return [`正在玩 ${p.appTitle || "游戏"}${p.richPresence ? " · " + p.richPresence : ""}`, "ingame"];
  if (p.status === "away") return ["离开", ""];
  return ["在线", ""];
}
RENDER.friends = (v) => {
  const { friends, incoming, outgoing } = S.friends;
  const order = { ingame: 0, online: 1, away: 2, offline: 3 };
  const sorted = friends.slice().sort((a, b) => (order[a.presence?.status || "offline"] - order[b.presence?.status || "offline"]));
  const input = h("input", { class: "input", placeholder: "输入对方的用户名" });
  const add = async () => {
    const name = input.value.trim();
    if (!name) return;
    const r = await guard(() => api("POST", "/friends/request", { username: name }));
    if (r !== undefined) { toast("好友请求已发送", "good"); input.value = ""; refreshFriends(); }
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") add(); });
  const person = (f, actions) => {
    const [txt, cls] = presenceText(f.presence);
    return h("div", { class: "friend" }, h("span", { class: "avatar" }, initial(f), f.presence ? h("i", { class: "dot " + (f.presence.status || "") }) : null),
      h("div", { class: "grow" }, h("b", null, f.displayName), h("small", { class: cls }, f.presence ? txt : "@" + f.username)), actions);
  };
  v.replaceChildren(h("div", { class: "friends" },
    h("div", null,
      h("div", { class: "section-h", style: { marginTop: 0 } }, h("h2", null, `好友（${friends.length}）`), h("span", { class: "muted" }, `${friends.filter((f) => f.presence && f.presence.status !== "offline").length} 人在线`)),
      sorted.length ? sorted.map((f) => person(f, h("button", { class: "icon-btn", title: "删除好友", onclick: async () => {
        if (!(await confirmBox("删除好友", `确定把 ${f.displayName} 从好友中删除？`, "删除", true))) return;
        const r = await guard(() => api("DELETE", `/friends/${f.userId}`));
        if (r !== undefined) refreshFriends();
      } }, icon("x")))) : h("div", { class: "empty" }, icon("users"), "还没有好友，在右边输入用户名加一个吧。")),
    h("div", { class: "card field" },
      h("b", null, "添加好友"), h("div", { class: "settings" }, h("div", { class: "row" }, input, h("button", { class: "btn primary", onclick: add }, "发送"))),
      incoming.length ? [h("b", { style: { marginTop: "10px" } }, `收到的请求（${incoming.length}）`), incoming.map((f) => person(f, h("span", { class: "chips" },
        h("button", { class: "btn sm primary", onclick: async () => { if ((await guard(() => api("POST", `/friends/${f.userId}/accept`))) !== undefined) refreshFriends(); } }, "接受"),
        h("button", { class: "btn sm", onclick: async () => { if ((await guard(() => api("DELETE", `/friends/${f.userId}`))) !== undefined) refreshFriends(); } }, "忽略"))))] : null,
      outgoing.length ? [h("b", { style: { marginTop: "10px" } }, "等待对方确认"), outgoing.map((f) => person(f, h("button", { class: "btn sm", onclick: async () => {
        if ((await guard(() => api("DELETE", `/friends/${f.userId}`))) !== undefined) refreshFriends();
      } }, "撤回")))] : null)));
};
let wsRetry = 0;
async function connectPresence() {
  if (!S.user) return;
  let url;
  try { url = await invoke("presence_url"); } catch { return; }
  const ws = new WebSocket(url);
  S.ws = ws;
  ws.onopen = () => { wsRetry = 0; ws.send(JSON.stringify({ type: "presence", status: S.myPresence || "online" })); };
  ws.onmessage = (m) => {
    let msg; try { msg = JSON.parse(m.data); } catch { return; }
    if (msg.type === "friend_presence") {
      const f = S.friends.friends.find((x) => x.userId === msg.userId);
      if (f) {
        const was = f.presence?.status;
        f.presence = msg.presence;
        if (msg.presence?.status === "ingame" && was !== "ingame") toast(`${f.displayName} 开始玩 ${msg.presence.appTitle || "游戏"}`);
        if (S.view === "friends") RENDER.friends($("view"));
      } else refreshFriends(true);
    } else if (msg.type === "friend_request" || msg.type === "friends_changed") refreshFriends(true);
  };
  ws.onclose = () => {
    if (S.ws !== ws || !S.user) return;
    setTimeout(connectPresence, Math.min(30000, 2000 * 2 ** wsRetry++));
  };
}

// ---------------- redeem ----------------
RENDER.redeem = (v, preset) => {
  const input = h("input", { class: "input key-input", placeholder: "XXXX-XXXX-XXXX-XXXX", value: preset || "", spellcheck: "false" });
  const out = h("div", { style: { display: "grid", gap: "14px" } });
  const preview = async () => {
    const code = input.value.trim();
    if (!code) return;
    out.replaceChildren(h("div", { class: "login-status" }, h("span", { class: "spinner" }), "正在查询…"));
    let p;
    try { p = await api("POST", "/keys/preview", { code }); } catch (e) { out.replaceChildren(h("div", { class: "notice bad" }, e.message)); return; }
    const app = p.app || {};
    out.replaceChildren(h("div", { class: "card" }, h("div", { class: "preview-card" }, cover(app.coverUrl, "cover", app.title || ""),
      h("div", null, h("small", { class: "muted" }, "这个激活码可以兑换"), h("h3", { style: { margin: "4px 0" } }, app.title || "未知内容"),
        p.grantCount > 1 ? h("small", { class: "muted" }, `共 ${p.grantCount} 项内容，你已拥有 ${p.alreadyOwnedCount || 0} 项`) : null))));
    if (!p.canRedeem) { out.append(h("div", { class: "notice bad" }, p.blockingReason || "这个激活码现在不能兑换")); return; }
    out.append(h("button", { class: "btn primary big", onclick: async () => {
      const r = await guard(() => api("POST", "/keys/redeem", { code }));
      if (!r) return;
      out.replaceChildren(h("div", { class: "notice good" }, `兑换成功，${app.title ? "《" + app.title + "》" : "内容"}已加入游戏库。`),
        h("button", { class: "btn play", onclick: () => { S.libSel = app.id; go("library"); } }, "去游戏库"));
      input.value = "";
      refreshLibrary(); loadHistory();
    } }, "确认兑换"));
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") preview(); });
  const hist = h("div", null);
  const loadHistory = async () => {
    const d = await get("/keys/history").catch(() => null);
    const list = d?.history || d?.redemptions || [];
    hist.replaceChildren(h("div", { class: "section-h" }, h("h2", null, "兑换记录")),
      list.length ? list.slice(0, 20).map((x) => h("div", { class: "list-row" }, icon("key"), h("div", { class: "grow" }, h("b", null, x.app?.title || (x.grantedApps || []).map((g) => g.title).join("、") || "内容"), h("small", null, `${x.hint || ""} · ${x.keyTypeLabel || ""} · ${ago(x.redeemedAt)}${x.revoked ? " · 已撤销" : ""}`)))) :
        h("p", { class: "muted" }, "还没有兑换过激活码。"));
  };
  v.replaceChildren(h("div", { class: "redeem" }, h("div", { class: "card field" }, h("b", null, "输入激活码"),
    h("p", { class: "muted", style: { margin: 0 } }, "大小写和横杠都不影响。兑换前会先告诉你能拿到什么。"), input,
    h("button", { class: "btn primary", onclick: preview }, "查询")), h("div", { style: { height: "14px" } }), out, hist));
  loadHistory();
  if (preset) preview();
};

// ---------------- settings ----------------
RENDER.settings = (v) => {
  const u = S.user || {};
  const lib = h("input", { class: "input", value: S.settings.libraryDir, readonly: true });
  v.replaceChildren(h("div", { class: "settings" },
    h("div", { class: "card" }, h("h3", null, "账号"), h("div", { class: "account" }, h("span", { class: "avatar lg" }, initial(u)),
      h("div", { class: "grow" }, h("b", null, u.displayName || u.username), h("div", { class: "muted" }, "@" + (u.username || ""))),
      h("button", { class: "btn", onclick: () => openUrl(S.server + "/account") }, "账号中心"),
      h("button", { class: "btn danger", onclick: async () => {
        if (!(await confirmBox("退出登录", "退出后需要重新扫码登录，已安装的游戏不受影响。", "退出"))) return;
        await invoke("auth_logout").catch(() => {});
        afterLogout();
      } }, "退出登录"))),
    h("div", { class: "card" }, h("h3", null, "游戏安装位置"), h("div", { class: "row" }, lib,
      h("button", { class: "btn", onclick: async () => {
        const dir = await T.dialog.open({ directory: true, title: "选择游戏安装目录" });
        if (!dir) return;
        try { await invoke("set_settings", { server: null, libraryDir: dir }); S.settings = await invoke("get_settings"); lib.value = S.settings.libraryDir; toast("新游戏会安装到这里", "good"); } catch (e) { toast(String(e), "bad"); }
      } }, "更改"))),
    h("div", { class: "card" }, h("h3", null, "服务器"), h("div", { class: "row" }, h("input", { class: "input", value: S.server, readonly: true }),
      h("button", { class: "btn", onclick: () => serverDialog(() => { afterLogout(); }) }, "更改"))),
    h("div", { class: "card" }, h("h3", null, "关于"), h("p", { class: "muted", style: { margin: 0 } }, `Gnoth 桌面客户端 ${S.settings.version} · ${({ windows: "Windows", macos: "macOS", linux: "Linux" })[S.settings.platform]}`),
      h("div", { class: "chips", style: { marginTop: "12px" } }, h("button", { class: "btn sm", onclick: () => openUrl(S.server + "/gnoth/download") }, "检查新版本")))));
};

// ---------------- deep links ----------------
let pendingDeepLink = null;
function handleDeepLink(raw) {
  if (!S.user) { pendingDeepLink = raw; return; }
  let u;
  try { u = new URL(raw); } catch { return; }
  const kind = u.hostname || u.pathname.replace(/^\/+/, "").split("/")[0];
  const rest = (u.hostname ? u.pathname : u.pathname.replace(/^\/+[^/]+/, "")).replace(/^\/+/, "").split("/").filter(Boolean);
  const id = Number(rest[0] || u.searchParams.get("app") || 0);
  if (kind === "store" && id) go("app", id, false);
  else if (kind === "install" && id) {
    S.libSel = id; go("library");
    refreshLibrary().then(async (lib) => {
      const a = lib.find((x) => x.id === id);
      if (a && !S.installed[id] && (await confirmBox("安装游戏", `网页请求安装《${a.title}》，现在开始下载吗？`, "安装"))) install(a);
    });
  } else if (kind === "run" && id) {
    S.libSel = id; go("library");
    refreshLibrary().then(async (lib) => {
      const a = lib.find((x) => x.id === id);
      if (a && S.installed[id] && (await confirmBox("启动游戏", `网页请求启动《${a.title}》，现在启动吗？`, "开始游戏"))) launch(a);
    });
  } else if (kind === "redeem") go("redeem", u.searchParams.get("code") || rest[0] || "");
  else if (kind === "library") go("library");
}
listen("deep-link", (e) => handleDeepLink(e.payload));

boot().catch((e) => { $("boot").replaceChildren(h("span", null, "启动失败：" + (e?.message || e))); });
