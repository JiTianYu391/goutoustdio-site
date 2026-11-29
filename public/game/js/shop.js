// 大厅里的账号卡片 + 金币商店。数据都来自 /api/game/*，余额与拥有关系以服务器为准。
import { COSMETICS, COSMETIC_BY_ID, COSMETIC_SLOTS, DEFAULT_LOADOUT, REWARDS } from "./cosmetics.js";

const $ = (id) => document.getElementById(id);

function h(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "style") n.setAttribute("style", v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) n.append(c.nodeType ? c : String(c));
  return n;
}

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await r.json(); } catch { /* 非 JSON */ }
  if (!r.ok) {
    const err = new Error(data.error || `请求失败（${r.status}）`);
    err.status = r.status;
    throw err;
  }
  return data;
}

const hex = (n) => "#" + Number(n).toString(16).padStart(6, "0");

/** 商品预览色块：武器 / 服装取两种主色，准星取颜色，称号显示文字 */
function swatch(item) {
  if (item.slot === "skin") return h("span", { class: "sw sw-skin", style: `--a:${hex(item.gun)};--b:${hex(item.dark)};--c:${hex(item.acc)}` });
  if (item.slot === "outfit") return h("span", { class: "sw sw-outfit", style: `--a:${hex(item.suit)};--b:${hex(item.vest)}` });
  if (item.slot === "crosshair") return h("span", { class: "sw sw-ch", style: `--a:${item.color}` }, h("i"), h("i"), h("i"), h("i"));
  return h("span", { class: "sw sw-title", text: item.text || "—" });
}

export class Shop {
  constructor({ toast, onLoadout, onAccount }) {
    this.toast = toast || (() => {});
    this.onLoadout = onLoadout || (() => {});
    this.onAccount = onAccount || (() => {});
    this.user = null;
    this.profile = null;
    this.tab = COSMETIC_SLOTS[0].key;
    this.busy = false;
    this.card = $("account-card");
    this.el = {
      root: $("shop"), balance: $("shop-balance"), tabs: $("shop-tabs"), desc: $("shop-desc"), grid: $("shop-grid"),
      earn: $("shop-earn"), ledger: $("shop-ledger"), board: $("shop-board"), close: $("shop-close"),
    };
    this.el.close?.addEventListener("click", () => this.close());
    this.el.root?.addEventListener("click", (e) => { if (e.target === this.el.root) this.close(); });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.isOpen()) { e.stopPropagation(); this.close(); }
    }, true);
  }

  get loggedIn() { return !!this.user; }
  get loadout() { return this.profile?.loadout || { ...DEFAULT_LOADOUT }; }
  isOpen() { return this.el.root && !this.el.root.classList.contains("hidden"); }

  async load() {
    try {
      const d = await api("GET", "/api/game/me");
      this.user = d.user;
      this.profile = d.profile || null;
    } catch {
      this.user = null;
      this.profile = null;
    }
    this.renderCard();
    this.onAccount(this.user);
    this.onLoadout(this.loadout, false);
    return this.user;
  }

  /** 服务器推来的对局奖励：直接更新余额，不用再请求一次 */
  applyReward(r) {
    if (!this.profile || !r) return;
    this.profile.balance = r.balance;
    this.profile.todayMatchCoins = Math.min(REWARDS.dailyMatchCap, (this.profile.todayMatchCoins || 0) + (r.coins || 0));
    this.renderCard();
  }

  renderCard() {
    const c = this.card;
    if (!c) return;
    c.replaceChildren();
    if (!this.user) {
      const next = encodeURIComponent("/game");
      c.append(
        h("div", { class: "acct-main" },
          h("span", { class: "acct-avatar guest", text: "?" }),
          h("div", { class: "acct-text" },
            h("b", { text: "游客模式" }),
            h("span", { text: "登录 GoutouStdio 账号，对局和签到可以赚金币换外观" }),
          ),
        ),
        h("div", { class: "acct-actions" },
          h("a", { class: "gbtn gbtn-small gbtn-primary", href: `/login?next=${next}` }, "登录"),
          h("a", { class: "gbtn gbtn-small", href: `/register?next=${next}` }, "注册"),
        ),
      );
      return;
    }
    const p = this.profile;
    const name = this.user.displayName || this.user.username;
    const title = COSMETIC_BY_ID.get(p.loadout.title)?.text;
    c.append(
      h("div", { class: "acct-main" },
        h("span", { class: "acct-avatar", text: name.slice(0, 1).toUpperCase() }),
        h("div", { class: "acct-text" },
          h("b", null, name, title ? h("em", { class: "acct-title", text: title }) : null),
          h("span", { text: `胜 ${p.stats.pvpWins} / ${p.stats.pvpMatches} 场对战 · 今日对局 ${p.todayMatchCoins}/${p.dailyMatchCap}` }),
        ),
        h("span", { class: "acct-coins", title: "金币余额" }, h("i", { class: "coin" }), String(p.balance)),
      ),
      h("div", { class: "acct-actions" },
        h("button", { type: "button", class: "gbtn gbtn-small gbtn-primary", onclick: () => this.open() }, "商店"),
        h("button", {
          type: "button", class: "gbtn gbtn-small", disabled: p.checkin.today,
          title: p.checkin.today ? `已连续签到 ${p.checkin.streak} 天` : `签到 +${p.checkin.next}`,
          onclick: (e) => this.checkin(e.currentTarget),
        }, p.checkin.today ? `已签到 · ${p.checkin.streak} 天` : `签到 +${p.checkin.next}`),
      ),
    );
  }

  async checkin(btn) {
    if (this.busy) return;
    this.busy = true;
    if (btn) btn.disabled = true;
    try {
      const d = await api("POST", "/api/game/checkin", {});
      this.profile = d.profile;
      this.toast(`签到成功 +${d.amount} 金币（连续 ${d.streak} 天）`);
    } catch (e) {
      this.toast(e.message);
    } finally {
      this.busy = false;
      this.renderCard();
      if (this.isOpen()) this.render();
    }
  }

  async open() {
    if (!this.user) { this.toast("登录后才能使用商店"); return; }
    this.el.root.classList.remove("hidden");
    this.render();
    this.el.close?.focus();
    try {
      const [led, board] = await Promise.all([api("GET", "/api/game/ledger?limit=12"), api("GET", "/api/game/leaderboard")]);
      this.renderLists(led.entries, board.players);
    } catch { /* 列表是附加信息，失败不影响购买 */ }
  }

  close() {
    this.el.root?.classList.add("hidden");
  }

  render() {
    const p = this.profile;
    if (!p) return;
    this.el.balance.textContent = String(p.balance);
    this.el.tabs.replaceChildren(...COSMETIC_SLOTS.map((s) => h("button", {
      type: "button", role: "tab", class: "shop-tab", "aria-selected": String(this.tab === s.key),
      onclick: () => { this.tab = s.key; this.render(); },
    }, s.label)));
    const slot = COSMETIC_SLOTS.find((s) => s.key === this.tab);
    this.el.desc.textContent = slot ? slot.desc + "。只改外观，不影响任何数值。" : "";
    const owned = new Set(p.owned);
    this.el.grid.replaceChildren(...COSMETICS.filter((it) => it.slot === this.tab).map((it) => {
      const has = owned.has(it.id);
      const on = p.loadout[it.slot] === it.id;
      const afford = p.balance >= it.price;
      let action;
      if (on) action = h("span", { class: "shop-state on", text: "使用中" });
      else if (has) action = h("button", { type: "button", class: "gbtn gbtn-small", onclick: () => this.equip(it) }, "装备");
      else action = h("button", {
        type: "button", class: "gbtn gbtn-small gbtn-primary", disabled: !afford,
        title: afford ? "" : `还差 ${it.price - p.balance} 金币`, onclick: () => this.buy(it),
      }, h("i", { class: "coin" }), String(it.price));
      return h("div", { class: "shop-item" + (on ? " is-on" : "") + (has ? " is-owned" : "") },
        swatch(it),
        h("div", { class: "shop-item-name" }, h("b", { text: it.name }), h("span", { text: it.price === 0 ? "默认" : has ? "已拥有" : `${it.price} 金币` })),
        action,
      );
    }));
    const r = REWARDS;
    this.el.earn.replaceChildren(
      h("span", null, "怎么赚：对战 ", h("b", { text: `+${r.pvp.participation}` }), " 参与、", h("b", { text: `+${r.pvp.perKill}` }), "/杀、", h("b", { text: `+${r.pvp.win}` }), " 胜利；"),
      h("span", null, "练习赛收益约为 1/5；每日签到 ", h("b", { text: `+${r.checkin.base}` }), " 起，连签递增；对局每天最多 ", h("b", { text: String(r.dailyMatchCap) }), "。"),
    );
  }

  renderLists(entries, players) {
    const REASON = { match: "对局", checkin: "签到", purchase: "购买", admin: "调整" };
    this.el.ledger.replaceChildren(...(entries.length ? entries.map((e) => h("li", null,
      h("span", { text: e.note || REASON[e.reason] || e.reason }),
      h("b", { class: e.delta >= 0 ? "plus" : "minus", text: (e.delta >= 0 ? "+" : "") + e.delta }),
    )) : [h("li", { class: "empty", text: "还没有流水" })]));
    this.el.board.replaceChildren(...(players.length ? players.map((pl) => h("li", null,
      h("span", null, `${pl.rank}. ${pl.displayName || pl.username}`, pl.title ? h("em", { class: "acct-title", text: pl.title }) : null),
      h("b", { text: `${pl.pvpWins} 胜` }),
    )) : [h("li", { class: "empty", text: "还没有人上榜" })]));
  }

  async buy(item) {
    if (this.busy) return;
    this.busy = true;
    try {
      const d = await api("POST", "/api/game/buy", { itemId: item.id });
      this.profile = d.profile;
      this.toast(`已购买「${item.name}」`);
      // 买完直接装上，少点一下
      await this.equip(item, true);
    } catch (e) {
      this.toast(e.message);
    } finally {
      this.busy = false;
      this.render();
      this.renderCard();
    }
  }

  async equip(item, silent = false) {
    try {
      const d = await api("POST", "/api/game/equip", { slot: item.slot, itemId: item.id });
      this.profile = d.profile;
      this.onLoadout(this.profile.loadout, true);
      if (!silent) this.toast(`已装备「${item.name}」`);
    } catch (e) {
      this.toast(e.message);
    }
    this.render();
    this.renderCard();
  }
}
