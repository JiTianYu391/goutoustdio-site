/* GoutouStdio Gnoth 平台供给门户 & Gnothworks 开发者控制台 */
(function () {
  "use strict";

  var el = GS.el, icon = GS.icon;
  var root = document.getElementById("gnoth-root");
  var adminNav = document.getElementById("gnoth-admin-nav");
  var navBtns = Array.prototype.slice.call(document.querySelectorAll(".gnoth-nav-item[data-tab]"));
  var navEl = document.getElementById("gnoth-nav");
  var indicator = document.getElementById("gnoth-nav-indicator");
  var pageTitle = document.getElementById("gnoth-page-title");
  var pageSub = document.getElementById("gnoth-page-sub");
  var VALID_TABS = ["store", "library", "redeem", "social", "dev", "connect", "admin"];
  var ADMIN_TABS = ["dev", "connect", "admin"];
  var TAB_META = {
    store: ["商店", "发现并获取接入 Gnoth 的游戏"],
    library: ["游戏库", "你拥有的游戏、云存档与成就"],
    redeem: ["兑换激活码", "输入 XXXX-XXXX-XXXX-XXXX 格式的激活码，把游戏加入库中"],
    social: ["好友", "在线状态、好友申请与正在玩的游戏"],
    dev: ["发布台", "管理游戏、版本、激活码与成就（仅管理员）"],
    admin: ["审核与总览", "上架审核、全站激活码与运营数据（仅管理员）"],
    connect: ["对接信息", "客户端与游戏服务端接入所需的地址和参数（仅管理员）"],
  };
  var KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

  var state = {
    me: null,
    activeTab: "store",
    discovery: null,
    devApps: [],
    pendingRedeemCode: new URLSearchParams(location.search).get("code") || "",
    ws: null,
    wsPresence: null,
    wsFriends: [],
  };

  function fail(err) {
    if (err && !err.cancelled) GS.toast(err.message || "操作失败");
  }
  function badge(text, kind) {
    return el("span", { class: "label" + (kind ? " ui-soft-" + kind : ""), text: text });
  }
  function fmtPrice(cents, currency) {
    if (!cents || cents <= 0) return "免费";
    var sym = currency === "USD" ? "$" : "¥";
    return sym + (cents / 100).toFixed(2);
  }
  function fmtBytes(n) {
    var b = Number(n) || 0;
    if (b < 1024) return b + " B";
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
    if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(2) + " MB";
    return (b / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }
  function fmtPlaytime(sec) {
    var s = Number(sec) || 0;
    if (s < 60) return s > 0 ? "< 1 分钟" : "未游玩";
    if (s < 3600) return Math.round(s / 60) + " 分钟";
    return (s / 3600).toFixed(1) + " 小时";
  }
  function statusBadge(st) {
    if (st === "published") return badge("已上架", "success");
    if (st === "pending_review") return badge("待审核", "attention");
    if (st === "suspended") return badge("已下架", "danger");
    return badge("草稿");
  }
  function presenceText(p) {
    if (!p || p.status === "offline") return "离线";
    if (p.status === "ingame") {
      var detail = p.richPresence && p.richPresence.state ? " · " + p.richPresence.state : "";
      return "正在游玩 " + (p.appTitle || ("#" + p.appId)) + detail;
    }
    if (p.status === "away") return "离开";
    if (p.status === "busy") return "请勿打扰";
    return "在线";
  }
  function copyText(txt, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { GS.toast(okMsg || "已复制"); }).catch(fallback);
    } else fallback();
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = txt;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); GS.toast(okMsg || "已复制"); } catch (_e) { GS.toast("请手动复制"); }
      ta.remove();
    }
  }
  function readFileAsDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result || "")); };
      r.onerror = function () { reject(new Error("读取文件失败")); };
      r.readAsDataURL(file);
    });
  }

  function fmtDateTime(ts) {
    if (!ts) return "—";
    try { return new Date(ts).toLocaleString("zh-CN", { hour12: false }); } catch (_e) { return String(ts); }
  }
  function keyStatusBadge(st) {
    if (st === "redeemed") return badge("已兑完", "success");
    if (st === "partial") return badge("部分已领", "accent");
    if (st === "revoked") return badge("已作废", "danger");
    if (st === "expired") return badge("已过期", "attention");
    return badge("可用");
  }
  function luhnMod32CheckChar(payload15) {
    var n = KEY_ALPHABET.length;
    var factor = 2, sum = 0;
    for (var i = payload15.length - 1; i >= 0; i--) {
      var idx = KEY_ALPHABET.indexOf(payload15[i]);
      if (idx < 0) return null;
      var addend = factor * idx;
      sum += Math.floor(addend / n) + (addend % n);
      factor = factor === 2 ? 1 : 2;
    }
    return KEY_ALPHABET[(n - (sum % n)) % n];
  }
  function inspectKeyInput(raw) {
    var text = String(raw || "").trim();
    if (!text) return { state: "empty", text: "输入 XXXX-XXXX-XXXX-XXXX 标准激活码或活动口令" };
    var m = /(?:^|[^A-Z0-9])([A-Z0-9]{4})[\s\-_]+([A-Z0-9]{4})[\s\-_]+([A-Z0-9]{4})[\s\-_]+([A-Z0-9]{4})(?:$|[^A-Z0-9])/i.exec(text);
    var body = null;
    if (m) {
      body = (m[1] + m[2] + m[3] + m[4]).toUpperCase();
    } else if (/^[A-Z0-9\s\-_]+$/i.test(text)) {
      var compact = text.toUpperCase().replace(/[\s\-_]+/g, "");
      if (compact.length === 16) body = compact;
    }
    if (body) {
      var formatted = body.slice(0, 4) + "-" + body.slice(4, 8) + "-" + body.slice(8, 12) + "-" + body.slice(12, 16);
      if (/[0O1I]/.test(body)) {
        return { state: "error", formatted: formatted, text: "标准激活码不含易混淆字符 0、O、1、I，请检查拼写" };
      }
      var expected = luhnMod32CheckChar(body.slice(0, 15));
      if (!expected || expected !== body[15]) {
        return { state: "error", formatted: formatted, text: "校验位不匹配，请检查是否输错或漏输字符" };
      }
      return { state: "valid_std", formatted: formatted, text: "校验位通过 · 可立即验证预览" };
    }
    var norm = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (norm.length >= 4 && norm.length <= 32) {
      return { state: "custom", formatted: text.toUpperCase(), text: "活动口令 / 自定义码模式" };
    }
    return { state: "typing", text: "标准格式：XXXX-XXXX-XXXX-XXXX（4 组 4 位，共 16 位）" };
  }
  function downloadCsv(filename, content) {
    var blob = new Blob(["\uFEFF" + content], { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function buildOneTimeExportBox(res, labelPrefix) {
    var plainText = res.keys.join("\n");
    var ta = el("textarea", { rows: Math.min(8, Math.max(3, res.keys.length)), readonly: true, text: plainText });
    ta.value = plainText;
    return el("div", { class: "gnoth-key-export" },
      el("div", { class: "gnoth-kv-row" },
        el("strong", { text: (labelPrefix || "新签发批次") + " #" + res.batch.id + " · 共 " + res.keys.length + " 枚激活码" }),
        el("div", { class: "row" },
          el("button", { type: "button", class: "btn btn-sm btn-primary", text: "复制全部", onclick: function () { copyText(res.keys.join("\n"), "已复制 " + res.keys.length + " 枚激活码"); } }),
          el("button", { type: "button", class: "btn btn-sm", text: "导出 CSV", onclick: function () { downloadCsv("gnoth-keys-batch-" + res.batch.id + ".csv", res.csv || res.keys.join("\n")); } }),
        ),
      ),
      el("span", { class: "small muted", text: "激活码已加密保存，关掉也没关系：在批次列表里点「导出」或在明细里点「显示」都能再次查看。" }),
      ta,
    );
  }
  /* 重新导出整个批次（明文已加密保存，随时可取） */
  function exportBatch(url, host) {
    GS.api("GET", url).then(function (r) {
      var keys = r.keys.map(function (k) { return k.code; }).filter(Boolean);
      host.textContent = "";
      host.append(buildOneTimeExportBox({ keys: keys, csv: r.csv, batch: r.batch }, r.batch.name || "批次"));
      if (r.missingPlaintext) GS.toast(r.missingPlaintext + " 枚是旧版本签发的，只存了哈希，导出里留空");
      host.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }).catch(fail);
  }

  function renderLookupResult(host, d) {
    host.textContent = "";
    if (!d.found) {
      host.append(el("span", { class: "small muted", text: "未找到匹配的激活码记录。" }));
      return;
    }
    var k = d.key;
    var box = el("div", { class: "gnoth-kv", style: "margin-top:.5rem" },
      el("div", { class: "gnoth-kv-row" },
        el("div", { class: "row" },
          el("code", { text: k.hint }),
          keyStatusBadge(k.status),
          badge(k.keyTypeLabel),
          d.app ? badge("#" + d.app.id + " " + d.app.title) : null,
        ),
        el("span", { class: "small muted", text: "已用 " + k.usesCount + " / " + k.maxUses + (k.batchName ? " · 批次：" + k.batchName : "") }),
      ),
      k.revoked ? el("div", { class: "small", style: "color:var(--ui-danger)", text: "作废原因：" + (k.revokeReason || "发行商作废") + "（" + fmtDateTime(k.revokedAt) + "）" }) : null,
      k.expiresAt ? el("div", { class: "small muted", text: "有效期至：" + fmtDateTime(k.expiresAt) }) : null,
    );
    if (d.redemptions && d.redemptions.length) {
      d.redemptions.forEach(function (rd) {
        box.append(el("div", { class: "gnoth-kv-row small" },
          el("span", { text: "兑换用户：@" + rd.username + (rd.displayName && rd.displayName !== rd.username ? "（" + rd.displayName + "）" : "") }),
          el("span", { class: "muted", text: fmtDateTime(rd.redeemedAt) + (rd.revoked ? " · 已追溯收回权限" : "") }),
        ));
      });
    } else {
      box.append(el("span", { class: "small muted", text: "暂无兑换记录。" }));
    }
    host.append(box);
  }

  function parseInitialTab() {
    var h = location.hash.replace(/^#/, "").trim();
    if (VALID_TABS.indexOf(h) !== -1) return h;
    var seg = location.pathname.replace(/^\/gnoth\/?/, "").split("/")[0];
    if (VALID_TABS.indexOf(seg) !== -1) return seg;
    if (state.pendingRedeemCode) return "redeem";
    return "store";
  }

  function isAdmin() { return Boolean(state.me && state.me.role === "admin"); }

  /* 选中块：一个独立的指示器在导航项之间平滑滑动（只动 transform / 尺寸，不再整块闪现） */
  function moveIndicator(instant) {
    if (!indicator || !navEl) return;
    var btn = navBtns.find(function (b) { return b.dataset.tab === state.activeTab && b.offsetParent !== null; });
    if (!btn) { indicator.style.opacity = "0"; return; }
    var navBox = navEl.getBoundingClientRect();
    var box = btn.getBoundingClientRect();
    if (instant) indicator.classList.add("no-anim");
    indicator.style.width = box.width + "px";
    indicator.style.height = box.height + "px";
    indicator.style.transform = "translate(" + (box.left - navBox.left + navEl.scrollLeft) + "px," + (box.top - navBox.top + navEl.scrollTop) + "px)";
    indicator.style.opacity = "1";
    if (instant) {
      void indicator.offsetWidth;
      indicator.classList.remove("no-anim");
    }
  }
  window.addEventListener("resize", function () { moveIndicator(true); });

  function switchTab(tab) {
    if (VALID_TABS.indexOf(tab) === -1) tab = "store";
    if (ADMIN_TABS.indexOf(tab) !== -1 && !isAdmin()) tab = "store";
    var first = !state.tabShown;
    state.tabShown = true;
    state.activeTab = tab;
    navBtns.forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.tab === tab)); });
    moveIndicator(first);
    var meta = TAB_META[tab] || ["Gnoth", ""];
    if (pageTitle) pageTitle.textContent = meta[0];
    if (pageSub) pageSub.textContent = meta[1];
    document.title = meta[0] + " · Gnoth";
    var keepSearch = tab === "redeem" && state.pendingRedeemCode ? ("?code=" + encodeURIComponent(state.pendingRedeemCode)) : "";
    history.replaceState(null, "", "/gnoth" + keepSearch + "#" + tab);
    renderActiveTab();
    if (!first) {
      root.classList.remove("is-entering");
      void root.offsetWidth;
      root.classList.add("is-entering");
    }
  }
  navBtns.forEach(function (b) {
    b.addEventListener("click", function () { switchTab(b.dataset.tab); });
  });

  function requireLoginCard(title, desc) {
    root.textContent = "";
    var nextUrl = "/gnoth" + (state.activeTab === "redeem" && state.pendingRedeemCode ? ("/redeem?code=" + encodeURIComponent(state.pendingRedeemCode)) : ("#" + state.activeTab));
    root.append(el("div", { class: "gnoth-empty" }, el("div", { class: "blankslate" },
      icon("shield"),
      el("h3", { text: title || "需要登录 GoutouStdio 账号" }),
      el("p", { text: desc || "用 GoutouStdio 账号登录后，就能查看游戏库、兑换激活码和管理好友。" }),
      el("a", { class: "btn btn-primary", href: "/login?next=" + encodeURIComponent(nextUrl), text: "立即登录 →" }),
    )));
  }

  /* ---------- WebSocket 实时在线状态连接 ---------- */
  function connectPresenceWs() {
    if (!state.me || state.ws || !window.WebSocket) return;
    try {
      var proto = location.protocol === "https:" ? "wss:" : "ws:";
      var ws = new WebSocket(proto + "//" + location.host + "/ws/gnoth");
      state.ws = ws;
      ws.addEventListener("message", function (ev) {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (_e) { return; }
        if (msg.type === "hello") {
          state.wsPresence = msg.presence;
          state.wsFriends = msg.friends || [];
          if (state.activeTab === "social") renderSocialTab();
        } else if (msg.type === "friend_presence") {
          var hit = state.wsFriends.find(function (f) { return f.userId === msg.userId; });
          if (hit) hit.presence = msg.presence;
          if (state.activeTab === "social") renderSocialTab();
        } else if (msg.type === "friend_request") {
          GS.toast("收到来自 @" + msg.from.username + " 的好友申请");
          if (state.activeTab === "social") renderSocialTab();
        } else if (msg.type === "achievement_unlocked") {
          GS.toast("🏆 解锁成就：" + msg.achievement.name + "（+" + msg.achievement.points + " 分）");
        }
      });
      ws.addEventListener("close", function () { state.ws = null; });
      ws.addEventListener("error", function () { state.ws = null; });
    } catch (_e) { /* ignore */ }
  }

  /* ---------- 1. 商店（参考 Steam / Epic：头图推荐 + 筛选条 + 卡片网格） ---------- */
  var PLATFORM_META = {
    windows: ["i-g-win", "Windows"],
    linux: ["i-g-linux", "Linux"],
    macos: ["i-g-mac", "macOS"],
    android: ["i-g-android", "Android"],
    universal: ["i-g-library", "通用"],
  };
  function svgUse(id, cls) {
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", cls || "icon");
    svg.setAttribute("aria-hidden", "true");
    var use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#" + id);
    svg.appendChild(use);
    return svg;
  }
  function platformIcons(list) {
    return el("span", { class: "gnoth-plats" }, (list || []).map(function (p) {
      var m = PLATFORM_META[p];
      if (!m) return null;
      var s = el("span", { class: "gnoth-plat", title: m[1] }, svgUse(m[0]));
      s.setAttribute("aria-label", m[1]);
      return s;
    }));
  }
  function coverNode(app, cls) {
    var hue = 0;
    for (var i = 0; i < app.title.length; i++) hue = (hue * 31 + app.title.charCodeAt(i)) % 360;
    return el("div", { class: cls || "gnoth-cover", style: "--h:" + hue },
      app.coverUrl
        ? el("img", { src: app.coverUrl, alt: "", loading: "lazy" })
        : el("span", { class: "gnoth-cover-fallback", text: app.title.slice(0, 2).toUpperCase() }),
    );
  }
  function priceNode(app) {
    var onSale = app.discountPct > 0 && app.priceCents > 0;
    return el("div", { class: "gnoth-price" + (onSale ? " is-sale" : "") },
      onSale ? el("span", { class: "gnoth-sale", text: "-" + app.discountPct + "%" }) : null,
      onSale ? el("del", { text: fmtPrice(app.priceCents, app.currency) }) : null,
      el("span", { class: "gnoth-price-now", text: fmtPrice(app.effectivePriceCents, app.currency) }),
    );
  }

  function renderStoreTab() {
    root.textContent = "";
    var filters = { platform: "", sort: "featured", freeOnly: false, q: "" };
    var hero = el("div", { class: "gnoth-hero-host" });
    var qInp = el("input", { type: "search", placeholder: "搜索游戏", "aria-label": "搜索游戏" });
    var searchBox = el("label", { class: "gnoth-search" }, icon("search"), qInp);
    var chips = el("div", { class: "gnoth-chips", role: "group", "aria-label": "按平台筛选" });
    [["", "全部"], ["windows", "Windows"], ["linux", "Linux"], ["macos", "macOS"], ["android", "Android"]].forEach(function (p) {
      var b = el("button", { type: "button", class: "gnoth-chip", "aria-pressed": String(p[0] === ""), text: p[1] });
      b.addEventListener("click", function () {
        filters.platform = p[0];
        Array.prototype.forEach.call(chips.children, function (c) { c.setAttribute("aria-pressed", String(c === b)); });
        load();
      });
      chips.append(b);
    });
    var sortSel = el("select", { "aria-label": "排序方式", class: "gnoth-select" },
      el("option", { value: "featured", text: "推荐" }),
      el("option", { value: "newest", text: "最新" }),
      el("option", { value: "popular", text: "最热门" }),
      el("option", { value: "rating", text: "好评最多" }),
      el("option", { value: "price_asc", text: "价格从低到高" }),
    );
    var freeBtn = el("button", { type: "button", class: "gnoth-chip", "aria-pressed": "false", text: "只看免费" });
    freeBtn.addEventListener("click", function () {
      filters.freeOnly = !filters.freeOnly;
      freeBtn.setAttribute("aria-pressed", String(filters.freeOnly));
      load();
    });
    var countNode = el("span", { class: "gnoth-count" });
    var grid = el("div", { class: "gnoth-store-grid" });

    root.append(
      hero,
      el("div", { class: "gnoth-toolbar" },
        searchBox,
        chips,
        el("div", { class: "gnoth-toolbar-end" }, freeBtn, sortSel),
      ),
      el("div", { class: "gnoth-section-head" }, el("h2", { text: "全部游戏" }), countNode),
      grid,
    );

    function renderHero(app) {
      hero.textContent = "";
      if (!app) return;
      hero.append(el("article", { class: "gnoth-hero", onclick: function () { openAppDetailModal(app.id, load); } },
        coverNode(app, "gnoth-hero-art"),
        el("div", { class: "gnoth-hero-body" },
          el("span", { class: "gnoth-eyebrow", text: app.owned ? "已在你的库中" : "推荐" }),
          el("h2", { text: app.title }),
          el("p", { text: app.tagline || app.description || "" }),
          el("div", { class: "gnoth-hero-foot" },
            priceNode(app),
            el("button", { type: "button", class: "btn btn-primary", text: app.owned ? "查看" : (app.isFree ? "免费获取" : "查看详情") }),
            platformIcons(app.platforms),
          ),
        ),
      ));
    }

    function load() {
      filters.q = qInp.value.trim();
      filters.sort = sortSel.value;
      var qs = ["sort=" + encodeURIComponent(filters.sort)];
      if (filters.q) qs.push("q=" + encodeURIComponent(filters.q));
      if (filters.platform) qs.push("platform=" + encodeURIComponent(filters.platform));
      if (filters.freeOnly) qs.push("freeOnly=1");
      var filtered = Boolean(filters.q || filters.platform || filters.freeOnly);
      grid.classList.add("is-loading");
      GS.api("GET", "/api/gnoth/v1/store/apps?" + qs.join("&")).then(function (d) {
        grid.classList.remove("is-loading");
        grid.textContent = "";
        countNode.textContent = d.apps.length ? d.apps.length + " 款" : "";
        renderHero(!filtered && filters.sort === "featured" ? d.apps[0] : null);
        if (!d.apps.length) {
          grid.append(el("div", { class: "gnoth-empty", style: "grid-column:1/-1" }, el("div", { class: "blankslate" },
            svgUse("i-g-store"),
            el("h3", { text: filtered ? "没有符合条件的游戏" : "商店里还没有游戏" }),
            el("p", { text: filtered ? "换个关键词或平台再试试。" : "游戏上架后会出现在这里。" }),
            isAdmin() && !filtered ? el("button", { type: "button", class: "btn btn-primary", text: "去发布台上架", onclick: function () { switchTab("dev"); } }) : null,
          )));
          return;
        }
        d.apps.forEach(function (app, i) {
          var card = el("article", { class: "gnoth-app-card", style: "--i:" + Math.min(i, 12), tabindex: "0", role: "button", "aria-label": app.title },
            el("div", { class: "gnoth-cover-wrap" },
              coverNode(app),
              app.owned ? el("span", { class: "gnoth-owned", title: "已在库中" }, icon("check"), "已拥有") : null,
            ),
            el("div", { class: "gnoth-app-body" },
              el("h3", { class: "gnoth-app-title", text: app.title }),
              el("p", { class: "gnoth-app-tagline", text: app.tagline || (app.genres || []).join(" · ") || "暂无简介" }),
              el("div", { class: "gnoth-app-foot" },
                platformIcons(app.platforms),
                priceNode(app),
              ),
            ),
          );
          function open() { openAppDetailModal(app.id, load); }
          card.addEventListener("click", open);
          card.addEventListener("keydown", function (ev) { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); open(); } });
          grid.append(card);
        });
      }).catch(function (err) { grid.classList.remove("is-loading"); fail(err); });
    }

    var timer = 0;
    qInp.addEventListener("input", function () { clearTimeout(timer); timer = setTimeout(load, 220); });
    sortSel.addEventListener("change", load);
    load();
  }

  function openAppDetailModal(appId, onRefresh) {
    Promise.all([
      GS.api("GET", "/api/gnoth/v1/store/apps/" + appId),
      GS.api("GET", "/api/gnoth/v1/store/apps/" + appId + "/reviews"),
    ]).then(function (res) {
      var app = res[0].app;
      var dlcs = res[0].dlcs || [];
      var achs = res[0].achievements || [];
      var revData = res[1];

      var dlg = el("dialog", { class: "ui-dialog ui gnoth-modal", "aria-label": app.title });
      dlg.setAttribute("data-lenis-prevent", "");
      function close() { dlg.close(); dlg.remove(); }

      var actRow = el("div", { class: "row" });
      if (app.owned) {
        actRow.append(
          el("a", { class: "btn btn-primary", href: app.deepLinks.install, text: "在 Gnoth 客户端中安装" }),
          el("a", { class: "btn", href: app.deepLinks.run, text: "启动游戏" }),
        );
      } else if (!state.me) {
        actRow.append(el("a", { class: "btn btn-primary", href: "/login?next=" + encodeURIComponent("/gnoth#store"), text: "登录后领取 / 购买" }));
      } else if (app.isFree) {
        var claimBtn = el("button", { type: "button", class: "btn btn-primary", text: "免费入库" });
        claimBtn.addEventListener("click", function () {
          var done = GS.busy(claimBtn, "入库中…");
          GS.api("POST", "/api/gnoth/v1/apps/" + app.id + "/claim", {}).then(function () {
            GS.toast("《" + app.title + "》已加入你的 Gnoth 游戏库");
            close();
            if (onRefresh) onRefresh();
          }).catch(fail).finally(done);
        });
        actRow.append(claimBtn);
      } else {
        var buyBtn = el("button", { type: "button", class: "btn btn-primary", text: "购买 " + fmtPrice(app.effectivePriceCents, app.currency) });
        buyBtn.addEventListener("click", function () {
          var done = GS.busy(buyBtn, "下单中…");
          GS.api("POST", "/api/gnoth/v1/orders", { appId: app.id }).then(function (r) {
            if (r.freeClaimed) {
              GS.toast("已入库");
              close();
              if (onRefresh) onRefresh();
              return;
            }
            var ord = r.order;
            if (ord.paymentProvider === "spacepay" && ord.checkoutUrl) {
              GS.toast("已创建 SpacePay 订单，正在打开收款页…");
              window.open(ord.checkoutUrl, "_blank", "noopener");
              return;
            }
            return GS.dialog({
              title: "虚拟沙盒支付确认",
              text: "订单号 " + ord.orderNo + "，金额 " + fmtPrice(ord.amountCents, ord.currency) + "（当前未配置 SpacePay 密钥，使用虚拟沙盒直接结算入库）。",
              confirm: "确认支付并入库",
            }).then(function (ok) {
              if (!ok) return;
              return GS.api("POST", "/api/gnoth/v1/orders/" + ord.orderNo + "/dev-pay", {}).then(function () {
                GS.toast("支付成功，《" + app.title + "》已入库！");
                close();
                if (onRefresh) onRefresh();
              });
            });
          }).catch(fail).finally(done);
        });
        actRow.append(buyBtn);
      }

      if (state.me) {
        var wishBtn = el("button", {
          type: "button",
          class: "btn btn-sm",
          text: app.wishlisted ? "★ 已在愿望单" : "☆ 加入愿望单",
          onclick: function () {
            var method = app.wishlisted ? "DELETE" : "PUT";
            GS.api(method, "/api/gnoth/v1/wishlist/" + app.id, {}).then(function (r) {
              app.wishlisted = r.wishlisted;
              wishBtn.textContent = app.wishlisted ? "★ 已在愿望单" : "☆ 加入愿望单";
              GS.toast(app.wishlisted ? "已加入愿望单" : "已移出愿望单");
            }).catch(fail);
          },
        });
        actRow.append(wishBtn);
      }

      var chRows = app.channels.length
        ? app.channels.map(function (c) {
          return el("div", { class: "gnoth-kv-row" },
            el("span", { text: c.platform.toUpperCase() + " · " + c.name + (c.locked ? " 🔒" : "") }),
            el("code", { text: "v" + c.version + " · " + fmtBytes(c.totalSize) + " (" + c.deliveryMode + ")" }),
          );
        })
        : [el("span", { class: "muted small", text: "开发者尚未推送构建版本" })];

      var revBox = el("div", { style: "display:grid;gap:.55rem" });
      if (app.owned && state.me) {
        var recSel = el("select", null,
          el("option", { value: "1", text: "👍 推荐" }),
          el("option", { value: "0", text: "👎 不推荐" }),
        );
        var revTa = el("textarea", { rows: "2", placeholder: "写下你的游玩评测（仅已购玩家可见）…" });
        var pubRevBtn = el("button", { type: "button", class: "btn btn-sm btn-primary", text: "提交评测" });
        pubRevBtn.addEventListener("click", function () {
          var done = GS.busy(pubRevBtn, "提交中…");
          GS.api("PUT", "/api/gnoth/v1/store/apps/" + app.id + "/reviews", {
            recommended: recSel.value === "1",
            body: revTa.value,
          }).then(function () {
            GS.toast("评测已发布");
            close();
            openAppDetailModal(app.id, onRefresh);
          }).catch(fail).finally(done);
        });
        revBox.append(el("div", { class: "gnoth-kv" },
          el("div", { class: "row" }, el("strong", { text: "发表评测" }), recSel),
          revTa,
          el("div", { class: "row", style: "justify-content:flex-end" }, pubRevBtn),
        ));
      }
      if (!revData.reviews.length) {
        revBox.append(el("p", { class: "muted small", style: "margin:0", text: "暂无玩家评测。" }));
      } else {
        revData.reviews.slice(0, 8).forEach(function (rv) {
          revBox.append(el("div", { class: "gnoth-kv" },
            el("div", { class: "gnoth-kv-row" },
              el("strong", { text: rv.displayName + " (@" + rv.username + ")" }),
              badge(rv.recommended ? "👍 推荐" : "👎 不推荐", rv.recommended ? "success" : "danger"),
            ),
            el("div", { text: rv.body }),
            el("span", { class: "muted small", text: "评测时游玩时长：" + fmtPlaytime(rv.playtimeSeconds) }),
          ));
        });
      }

      var body = el("div", { class: "dialog-body", style: "display:grid;gap:.9rem;max-height:74dvh;overflow-y:auto" },
        app.coverUrl ? el("div", { class: "gnoth-cover", style: "border-radius:var(--ui-r)" }, el("img", { src: app.coverUrl, alt: app.title })) : null,
        el("div", { class: "gnoth-tags" },
          badge("AppID #" + app.id, "accent"),
          badge(app.slug),
          el("span", { class: "small muted", text: "发行商：" + app.publisher + " · 拥有人数：" + app.stats.owners }),
        ),
        el("p", { style: "margin:0;white-space:pre-wrap", text: app.description || app.tagline || "暂无详细介绍。" }),
        actRow,
        el("div", { class: "gnoth-kv" }, el("strong", { text: "可用构建通道（供 Gnoth 原生客户端拉取）" }), chRows),
        achs.length ? el("div", { class: "gnoth-kv" },
          el("strong", { text: "游戏成就（" + achs.length + " 项）" }),
          achs.slice(0, 12).map(function (a) {
            return el("div", { class: "gnoth-kv-row" },
              el("span", { text: "🏆 " + a.name + " — " + a.description }),
              badge("+" + a.points + " pts"),
            );
          }),
        ) : null,
        dlcs.length ? el("div", { class: "gnoth-kv" },
          el("strong", { text: "扩展内容 DLC（" + dlcs.length + "）" }),
          dlcs.map(function (d) {
            return el("div", { class: "gnoth-kv-row" },
              el("span", { text: d.title }),
              el("span", { text: d.owned ? "已拥有" : fmtPrice(d.effectivePriceCents, d.currency) }),
            );
          }),
        ) : null,
        el("strong", { class: "small", text: "玩家评测" + (revData.summary.positivePct !== null ? "（好评率 " + revData.summary.positivePct + "%）" : "") }),
        revBox,
      );

      dlg.append(
        el("header", null, icon("window"), el("span", { class: "grow", text: app.title }), badge(fmtPrice(app.effectivePriceCents, app.currency), "accent")),
        body,
        el("footer", null, el("button", { type: "button", class: "btn", text: "关闭", onclick: close })),
      );
      document.body.appendChild(dlg);
      dlg.addEventListener("cancel", function (e) { e.preventDefault(); close(); });
      dlg.showModal();
    }).catch(fail);
  }

  /* ---------- 2. 我的游戏库 ---------- */
  function renderLibraryTab() {
    if (!state.me) return requireLoginCard("登录查看你的 Gnoth 游戏库", "登录后可查看已购游戏、兑换 CD-Key、检查云存档与成就进度。");
    root.textContent = "";

    var listHost = el("div", { class: "gnoth-rows" });
    root.append(
      el("div", { class: "gnoth-bar" },
        el("div", { class: "gnoth-bar-left" }, el("span", { class: "small muted", text: "装了客户端后，「开始游戏」会直接在客户端里打开。" })),
        el("div", { class: "gnoth-bar-right" },
          el("button", { type: "button", class: "btn btn-sm", onclick: function () { switchTab("redeem"); } }, svgUse("i-g-key"), "兑换激活码"),
        ),
      ),
      listHost,
    );

    function load() {
      GS.api("GET", "/api/gnoth/v1/library").then(function (d) {
        listHost.textContent = "";
        if (!d.library.length) {
          listHost.append(el("div", { class: "box" }, el("div", { class: "blankslate" },
            icon("layers"),
            el("h3", { text: "游戏库还是空的" }),
            el("p", { text: "去商店领取免费游戏、购买作品，或前往「激活码兑换」输入 CD-Key 激活入库。" }),
            el("div", { class: "row", style: "justify-content:center" },
              el("button", { type: "button", class: "btn btn-primary", text: "浏览商店", onclick: function () { switchTab("store"); } }),
              el("button", { type: "button", class: "btn", text: "兑换 CD-Key", onclick: function () { switchTab("redeem"); } }),
            ),
          )));
          return;
        }
        var SOURCE = { purchase: "购买", free: "免费领取", cdkey: "激活码", developer: "开发者", admin: "管理员发放", gift: "礼物" };
        d.library.forEach(function (item, i) {
          var ach = item.achievementsSummary || { unlocked: 0, total: 0 };
          listHost.append(el("div", { class: "gnoth-row gnoth-lib-row", style: "--i:" + Math.min(i, 12) },
            coverNode(item, "gnoth-row-thumb"),
            el("div", { class: "gnoth-row-main" },
              el("strong", { text: item.title }),
              el("span", { class: "small muted", text: "游玩 " + fmtPlaytime(item.entitlement.playtimeSeconds) + " · 成就 " + ach.unlocked + "/" + ach.total + " · " + (SOURCE[item.entitlement.source] || item.entitlement.source) }),
              ach.total ? el("div", { class: "gnoth-key-progress", title: "成就进度" }, el("span", { style: "width:" + Math.round(ach.unlocked / ach.total * 100) + "%" })) : null,
            ),
            el("div", { class: "gnoth-row-acts row" },
              el("button", { type: "button", class: "btn btn-sm", text: "存档与成就", onclick: function () { openPlayerServicesModal(item); } }),
              el("a", { class: "btn btn-sm btn-primary", href: item.deepLinks.run }, icon("play"), "开始游戏"),
            ),
          ));
        });
      }).catch(fail);
    }

    load();
  }

  /* ---------- 2.5 CD-Key 激活码兑换中心（两步预览确认 + 历史记录） ---------- */
  function renderRedeemTab() {
    if (!state.me) {
      return requireLoginCard("登录以兑换 Gnoth 激活码", "激活码一经兑换将永久绑定到当前登录的 GoutouStdio 账号，请确认登录正确账号。");
    }
    root.textContent = "";

    var keyInp = el("input", {
      type: "text",
      class: "gnoth-key-input",
      placeholder: "XXXX-XXXX-XXXX-XXXX 或活动口令",
      autocomplete: "off",
      spellcheck: "false",
      value: state.pendingRedeemCode || "",
    });
    var checkBtn = el("button", { type: "button", class: "btn btn-primary", text: "验证并预览" });
    var liveHint = el("span", { class: "small muted", text: "支持直接粘贴含激活码的整段文本，自动提取 XXXX-XXXX-XXXX-XXXX" });
    var liveBadge = el("span");
    var previewHost = el("div", { style: "display:grid;gap:.85rem" });
    var historyHost = el("div", { style: "display:grid;gap:.45rem" });

    function updateLiveStatus() {
      var info = inspectKeyInput(keyInp.value);
      liveBadge.textContent = "";
      if (info.state === "valid_std") {
        liveBadge.append(badge("校验位通过", "success"));
        liveHint.textContent = info.text;
        liveHint.style.color = "var(--ui-success)";
      } else if (info.state === "error") {
        liveBadge.append(badge("格式 / 校验错误", "danger"));
        liveHint.textContent = info.text;
        liveHint.style.color = "var(--ui-danger)";
      } else if (info.state === "custom") {
        liveBadge.append(badge("活动口令", "accent"));
        liveHint.textContent = info.text;
        liveHint.style.color = "";
      } else {
        liveHint.textContent = info.text;
        liveHint.style.color = "";
      }
      return info;
    }

    keyInp.addEventListener("paste", function (ev) {
      var pasted = (ev.clipboardData || window.clipboardData) && (ev.clipboardData || window.clipboardData).getData("text");
      if (!pasted) return;
      var m = /(?:^|[^A-Z0-9])([A-Z0-9]{4})[\s\-_]+([A-Z0-9]{4})[\s\-_]+([A-Z0-9]{4})[\s\-_]+([A-Z0-9]{4})(?:$|[^A-Z0-9])/i.exec(pasted);
      if (m) {
        ev.preventDefault();
        keyInp.value = (m[1] + "-" + m[2] + "-" + m[3] + "-" + m[4]).toUpperCase();
        updateLiveStatus();
      }
    });
    keyInp.addEventListener("input", function () {
      var raw = keyInp.value.toUpperCase();
      var compact = raw.replace(/[^A-Z0-9]/g, "");
      if (compact.length === 16 && /^[A-Z0-9\s\-_]+$/.test(raw)) {
        keyInp.value = compact.slice(0, 4) + "-" + compact.slice(4, 8) + "-" + compact.slice(8, 12) + "-" + compact.slice(12, 16);
      }
      updateLiveStatus();
    });
    keyInp.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") { ev.preventDefault(); runPreview(); }
    });

    function runPreview() {
      var info = updateLiveStatus();
      var code = (info.formatted || keyInp.value).trim();
      if (!code) return GS.toast("请输入激活码");
      if (info.state === "error") return GS.toast(info.text);
      var done = GS.busy(checkBtn, "验证中…");
      previewHost.textContent = "";
      GS.api("POST", "/api/gnoth/v1/keys/preview", { code: code }).then(function (p) {
        renderPreviewCard(code, p);
      }).catch(function (err) {
        previewHost.append(el("div", { class: "gnoth-preview-card is-blocked" },
          el("strong", { style: "color:var(--ui-danger)", text: "无法验证该激活码" }),
          el("span", { class: "small muted", text: err && err.message ? err.message : "请检查激活码拼写" }),
        ));
      }).finally(done);
    }

    function renderPreviewCard(code, p) {
      previewHost.textContent = "";
      var app = p.app;
      var thumb = el("div", { class: "gnoth-preview-thumb" },
        app && app.coverUrl
          ? el("img", { src: app.coverUrl, alt: app.title })
          : el("span", { class: "gnoth-cover-fallback", style: "font-size:1.1rem", text: (app ? app.title : "G").slice(0, 2).toUpperCase() }),
      );
      var itemsList = el("div", { style: "display:grid;gap:.35rem" },
        (p.items || []).map(function (it) {
          return el("div", { class: "gnoth-kv-row small" },
            el("div", { class: "row" },
              el("strong", { text: it.title }),
              badge(it.appType === "dlc" ? "DLC 扩展" : it.appType === "tool" ? "工具" : "游戏本体"),
            ),
            it.alreadyOwned ? badge("已在库中 · 自动跳过", "attention") : badge("待入库", "success"),
          );
        }),
      );

      var actionsRow = el("div", { class: "row" });
      if (p.canRedeem) {
        var confirmBtn = el("button", { type: "button", class: "btn btn-primary", text: "确认兑换并绑定到 @" + p.account.username });
        confirmBtn.addEventListener("click", function () {
          var done = GS.busy(confirmBtn, "激活入库中…");
          GS.api("POST", "/api/gnoth/v1/keys/redeem", { code: code }).then(function (r) {
            state.pendingRedeemCode = "";
            keyInp.value = "";
            updateLiveStatus();
            renderSuccessCard(r);
            loadHistory();
          }).catch(fail).finally(done);
        });
        actionsRow.append(
          confirmBtn,
          el("button", { type: "button", class: "btn", text: "取消", onclick: function () { previewHost.textContent = ""; } }),
        );
      } else {
        if (p.blockingCode === "DLC_MISSING_BASE_GAME" && p.missingBaseApp) {
          actionsRow.append(el("button", {
            type: "button", class: "btn btn-primary btn-sm",
            text: "查看主体游戏《" + p.missingBaseApp.title + "》",
            onclick: function () { openAppDetailModal(p.missingBaseApp.id, function () { runPreview(); }); },
          }));
        }
        actionsRow.append(el("button", { type: "button", class: "btn btn-sm", text: "重新输入", onclick: function () { previewHost.textContent = ""; keyInp.focus(); } }));
      }

      previewHost.append(el("div", { class: "gnoth-preview-card " + (p.canRedeem ? "is-ready" : "is-blocked") },
        el("div", { class: "gnoth-preview-head" },
          thumb,
          el("div", { style: "display:grid;gap:.35rem" },
            el("div", { class: "row" },
              el("strong", { style: "font-size:1.05rem", text: app ? app.title : "未知应用" }),
              badge(p.key.keyTypeLabel, p.key.keyType === "beta_override" ? "accent" : ""),
              p.key.maxUses > 1 ? badge("剩余名额 " + p.key.remainingUses + " / " + p.key.maxUses) : null,
            ),
            el("div", { class: "small muted", text: "密钥摘要：" + p.key.hint + (p.key.batchName ? " · 来源：" + p.key.batchName : "") + (p.key.expiresAt ? " · 有效期至 " + fmtDateTime(p.key.expiresAt) : "") }),
          ),
        ),
        itemsList,
        !p.canRedeem ? el("div", { class: "small", style: "color:var(--ui-danger);font-weight:500", text: p.blockingReason }) : null,
        actionsRow,
      ));
    }

    function renderSuccessCard(r) {
      previewHost.textContent = "";
      var names = (r.grantedApps || [r.app]).map(function (a) { return "《" + a.title + "》"; }).join("、");
      previewHost.append(el("div", { class: "gnoth-redeem-ok" },
        el("div", { class: "row" },
          icon("check"),
          el("strong", { style: "font-size:1.02rem", text: "兑换成功！" + names + " 已加入你的 Gnoth 游戏库" }),
        ),
        el("div", { class: "small muted", text: "凭证编号 #" + r.redemptionId + " · 已自动同步至你的 Gnoth 原生客户端与云端权益。" }),
        el("div", { class: "row" },
          el("a", { class: "btn btn-primary btn-sm", href: r.deepLinks.install, text: "在 Gnoth 中立即安装" }),
          el("button", { type: "button", class: "btn btn-sm", text: "查看我的游戏库", onclick: function () { switchTab("library"); } }),
          el("button", { type: "button", class: "btn btn-sm", text: "继续兑换下一个", onclick: function () { previewHost.textContent = ""; keyInp.focus(); } }),
        ),
      ));
    }

    function loadHistory() {
      GS.api("GET", "/api/gnoth/v1/keys/history").then(function (d) {
        historyHost.textContent = "";
        if (!d.history.length) {
          historyHost.append(el("span", { class: "small muted", text: "暂无 CD-Key 激活记录。" }));
          return;
        }
        d.history.forEach(function (h) {
          var names = (h.grantedApps && h.grantedApps.length ? h.grantedApps : (h.app ? [h.app] : []))
            .map(function (a) { return "《" + a.title + "》"; }).join("、") || "已删除应用";
          historyHost.append(el("div", { class: "gnoth-kv-row" },
            el("div", { class: "row" },
              el("code", { text: h.hint }),
              el("strong", { text: names }),
              badge(h.keyTypeLabel),
              h.revoked ? badge("已收回", "danger") : badge("有效", "success"),
            ),
            el("span", { class: "small muted", text: fmtDateTime(h.redeemedAt) }),
          ));
        });
      }).catch(fail);
    }

    checkBtn.addEventListener("click", runPreview);

    root.append(
      el("div", { class: "gnoth-card" },
        el("div", { class: "gnoth-card-head" },
          el("h2", { text: "CD-Key 游戏激活与兑换" }),
          el("span", { class: "small muted", text: "预览确认后再绑定，未拥有 DLC 本体或已拥有游戏均不消耗激活码" }),
        ),
        el("div", { class: "gnoth-account-pill" },
          el("span", null, "当前兑换目标账号：", el("strong", { text: "@" + state.me.username }), "（激活后永久绑定此账号）"),
          el("a", { class: "small", href: "/login?next=" + encodeURIComponent("/gnoth/redeem"), text: "切换账号" }),
        ),
        el("div", { class: "gnoth-key-input-row" }, keyInp, checkBtn),
        el("div", { class: "gnoth-key-hint-row" }, liveHint, liveBadge),
        previewHost,
      ),
      el("div", { class: "gnoth-card" },
        el("div", { class: "gnoth-card-head" },
          el("h3", { text: "我的激活码兑换记录" }),
          el("span", { class: "small muted", text: "仅展示脱敏摘要与入库凭证" }),
        ),
        el("div", { class: "gnoth-kv" }, historyHost),
      ),
    );

    updateLiveStatus();
    loadHistory();
    if (state.pendingRedeemCode) runPreview();
  }

  function openPlayerServicesModal(item) {
    Promise.all([
      GS.api("GET", "/api/gnoth/v1/apps/" + item.id + "/cloud"),
      GS.api("GET", "/api/gnoth/v1/apps/" + item.id + "/achievements"),
    ]).then(function (res) {
      var cloud = res[0];
      var ach = res[1];
      var dlg = el("dialog", { class: "ui-dialog ui gnoth-modal", "aria-label": item.title + " 玩家数据" });
      dlg.setAttribute("data-lenis-prevent", "");
      function close() { dlg.close(); dlg.remove(); }

      var slotsHost = el("div", { style: "display:grid;gap:.45rem" });
      if (!cloud.slots.length) {
        slotsHost.append(el("span", { class: "small muted", text: "暂无云存档文件（游戏运行或客户端同步后自动出现）。" }));
      } else {
        cloud.slots.forEach(function (s) {
          slotsHost.append(el("div", { class: "gnoth-kv-row" },
            el("code", { text: s.slot + " · rev " + s.revision + " · " + fmtBytes(s.sizeBytes) }),
            el("button", {
              type: "button", class: "btn btn-sm btn-danger", text: "删除",
              onclick: function () {
                GS.api("DELETE", "/api/gnoth/v1/apps/" + item.id + "/cloud/" + encodeURI(s.slot)).then(function () {
                  GS.toast("已删除槽位 " + s.slot);
                  close();
                  openPlayerServicesModal(item);
                }).catch(fail);
              },
            }),
          ));
        });
      }

      var achHost = el("div", { style: "display:grid;gap:.45rem" });
      if (!ach.achievements.length) {
        achHost.append(el("span", { class: "small muted", text: "该游戏暂未配置成就。" }));
      } else {
        ach.achievements.forEach(function (a) {
          achHost.append(el("div", { class: "gnoth-kv-row" },
            el("span", { text: (a.unlocked ? "🏆 " : "🔒 ") + a.name + "（" + a.description + "）" }),
            badge((a.unlocked ? "已解锁 · " : "") + "全服 " + a.globalUnlockPct + "%", a.unlocked ? "success" : ""),
          ));
        });
      }

      dlg.append(
        el("header", null, icon("layers"), el("span", { class: "grow", text: item.title + " · 云存档与成就" })),
        el("div", { class: "dialog-body", style: "display:grid;gap:.9rem;max-height:72dvh;overflow-y:auto" },
          el("div", { class: "gnoth-kv" },
            el("strong", { text: "云存档（已用 " + fmtBytes(cloud.usedBytes) + " / " + fmtBytes(cloud.quotaBytes) + "）" }),
            slotsHost,
          ),
          el("div", { class: "gnoth-kv" },
            el("strong", { text: "成就进度（" + ach.unlockedCount + " / " + ach.totalCount + "）" }),
            achHost,
          ),
        ),
        el("footer", null, el("button", { type: "button", class: "btn", text: "关闭", onclick: close })),
      );
      document.body.appendChild(dlg);
      dlg.addEventListener("cancel", function (e) { e.preventDefault(); close(); });
      dlg.showModal();
    }).catch(fail);
  }

  /* ---------- 3. 好友与实时在线状态 ---------- */
  function renderSocialTab() {
    if (!state.me) return requireLoginCard("登录管理 Gnoth 好友与在线状态");
    root.textContent = "";
    connectPresenceWs();

    var addInp = el("input", { type: "text", placeholder: "输入 GoutouStdio 用户名添加好友", style: "min-width:15rem" });
    var addBtn = el("button", { type: "button", class: "btn btn-sm btn-primary", text: "发送好友申请" });
    var stSel = el("select", { "aria-label": "我的在线状态" },
      el("option", { value: "online", text: "🟢 在线" }),
      el("option", { value: "away", text: "🟡 离开" }),
      el("option", { value: "busy", text: "🔴 请勿打扰" }),
    );
    if (state.wsPresence && ["online", "away", "busy"].indexOf(state.wsPresence.status) !== -1) {
      stSel.value = state.wsPresence.status;
    }
    stSel.addEventListener("change", function () {
      GS.api("PUT", "/api/gnoth/v1/presence", { status: stSel.value }).then(function (r) {
        state.wsPresence = r.presence;
        GS.toast("在线状态已更新");
      }).catch(fail);
    });

    var bodyHost = el("div", { style: "display:grid;gap:1rem" });
    root.append(
      el("div", { class: "gnoth-card" },
        el("div", { class: "gnoth-bar" },
          el("div", { class: "gnoth-bar-left" }, addInp, addBtn),
          el("div", { class: "gnoth-bar-right" }, el("span", { class: "small muted", text: "我的状态：" }), stSel),
        ),
      ),
      bodyHost,
    );

    function load() {
      GS.api("GET", "/api/gnoth/v1/friends").then(function (d) {
        bodyHost.textContent = "";
        if (d.incoming.length) {
          var inCard = el("div", { class: "gnoth-card" }, el("div", { class: "gnoth-card-head" }, el("h3", { text: "待处理的好友申请（" + d.incoming.length + "）" })));
          d.incoming.forEach(function (reqU) {
            inCard.append(el("div", { class: "gnoth-kv-row" },
              el("span", { text: reqU.displayName + " (@" + reqU.username + ")" }),
              el("div", { class: "row" },
                el("button", {
                  type: "button", class: "btn btn-sm btn-primary", text: "同意",
                  onclick: function () { GS.api("POST", "/api/gnoth/v1/friends/" + reqU.userId + "/accept", {}).then(function () { GS.toast("已成为好友"); load(); }).catch(fail); },
                }),
                el("button", {
                  type: "button", class: "btn btn-sm", text: "忽略",
                  onclick: function () { GS.api("DELETE", "/api/gnoth/v1/friends/" + reqU.userId).then(load).catch(fail); },
                }),
              ),
            ));
          });
          bodyHost.append(inCard);
        }

        var frCard = el("div", { class: "gnoth-card" },
          el("div", { class: "gnoth-card-head" },
            el("h3", { text: "我的好友（" + d.friends.length + "）" }),
            el("span", { class: "small muted", text: state.ws ? "WebSocket 实时同步中" : "HTTP 轮询模式" }),
          ),
        );
        if (!d.friends.length) {
          frCard.append(el("p", { class: "muted small", style: "margin:0", text: "还没有 Gnoth 好友，在上方输入用户名发起邀请吧。" }));
        } else {
          d.friends.forEach(function (f) {
            var p = f.presence || { status: "offline" };
            frCard.append(el("div", { class: "gnoth-kv-row" },
              el("div", { class: "row" },
                el("span", { class: "presence-dot is-" + (p.status || "offline") }),
                el("strong", { text: f.displayName }),
                el("span", { class: "small muted", text: "@" + f.username + " · " + presenceText(p) }),
              ),
              el("button", {
                type: "button", class: "btn btn-sm btn-danger", text: "移除",
                onclick: function () { GS.api("DELETE", "/api/gnoth/v1/friends/" + f.userId).then(load).catch(fail); },
              }),
            ));
          });
        }
        bodyHost.append(frCard);
      }).catch(fail);
    }

    addBtn.addEventListener("click", function () {
      var u = addInp.value.trim();
      if (!u) return GS.toast("请输入用户名");
      var done = GS.busy(addBtn, "发送中…");
      GS.api("POST", "/api/gnoth/v1/friends/request", { username: u }).then(function (r) {
        addInp.value = "";
        GS.toast(r.status === "accepted" ? "已互加为好友" : "好友申请已发送");
        load();
      }).catch(fail).finally(done);
    });
    load();
  }

  /* ---------- 4. Gnothworks 开发者发布台 ---------- */
  function renderDevTab() {
    if (!isAdmin()) return switchTab("store");
    root.textContent = "";

    var listHost = el("div", { class: "gnoth-rows" });
    var countEl = el("span", { class: "small muted", text: "加载中…" });
    root.append(
      el("div", { class: "gnoth-bar" },
        el("div", { class: "gnoth-bar-left" }, countEl),
        el("div", { class: "gnoth-bar-right" },
          el("button", { type: "button", class: "btn btn-primary", onclick: function () { openCreateAppModal(load); } }, icon("plus"), "新建游戏 / 应用"),
        ),
      ),
      listHost,
    );

    function load() {
      GS.api("GET", "/api/gnoth/v1/dev/apps").then(function (d) {
        state.devApps = d.apps || [];
        countEl.textContent = "共 " + state.devApps.length + " 个应用";
        listHost.textContent = "";
        if (!d.apps.length) {
          listHost.append(el("div", { class: "box" }, el("div", { class: "blankslate" },
            icon("code"),
            el("h3", { text: "还没有创建任何 Gnoth 应用" }),
            el("p", { text: "点击右上角「新建游戏 / 应用」即可拿到 AppID 与游戏服务端密钥（gnoth_sk_…）。" }),
          )));
          return;
        }
        d.apps.forEach(function (app) {
          var thumb = coverNode(app, "gnoth-row-thumb");
          listHost.append(el("div", { class: "gnoth-row" },
            thumb,
            el("div", { class: "gnoth-row-main" },
              el("div", { class: "row" }, el("strong", { text: app.title }), statusBadge(app.status)),
              el("span", { class: "small muted", text: "#" + app.id + " · " + app.slug + " · " + fmtPrice(app.effectivePriceCents, app.currency) + " · " + app.stats.owners + " 人拥有" + (app.reviewNote ? " · 审核备注：" + app.reviewNote : "") }),
            ),
            el("div", { class: "gnoth-row-acts" },
              el("div", { class: "row" },
                el("button", { type: "button", class: "btn btn-sm btn-primary", text: "管理", onclick: function () { openDevAppModal(app, load); } }),
                app.status === "draft" ? el("button", {
                  type: "button", class: "btn btn-sm", text: state.me.role === "admin" ? "直接上架" : "提交审核",
                  onclick: function () {
                    GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/submit", {}).then(function (r) {
                      GS.toast(r.app.status === "published" ? "已上架商店" : "已提交平台审核");
                      load();
                    }).catch(fail);
                  },
                }) : null,
              ),
            ),
          ));
        });
      }).catch(fail);
    }
    load();
  }

  function openCreateAppModal(onCreated) {
    var dlg = el("dialog", { class: "ui-dialog ui gnoth-modal", "aria-label": "新建 Gnoth 应用" });
    dlg.setAttribute("data-lenis-prevent", "");
    function close() { dlg.close(); dlg.remove(); }

    var titleI = el("input", { placeholder: "游戏名称（如：星海突围）", required: true });
    var slugI = el("input", { placeholder: "唯一英文标识（如：star-break）", required: true });
    var tagI = el("input", { placeholder: "一句话卖点简介" });
    var pubI = el("input", { placeholder: "发行商 / 工作室名称" });
    var priceI = el("input", { type: "number", min: "0", step: "0.01", value: "0", placeholder: "0 表示免费" });
    var genreI = el("input", { placeholder: "类型标签，逗号分隔（如：动作,科幻,独立）" });
    var descTa = el("textarea", { rows: "3", placeholder: "详细介绍游戏玩法与系统配置…" });
    var saveBtn = el("button", { type: "submit", class: "btn btn-primary", text: "创建应用" });

    var form = el("form", { style: "display:contents" },
      el("div", { class: "dialog-body", style: "display:grid;gap:.75rem" },
        el("div", { class: "gnoth-form-grid" },
          el("div", { class: "field" }, el("label", { text: "应用名称" }), titleI),
          el("div", { class: "field" }, el("label", { text: "Slug 标识" }), slugI),
        ),
        el("div", { class: "gnoth-form-grid" },
          el("div", { class: "field" }, el("label", { text: "发行商" }), pubI),
          el("div", { class: "field" }, el("label", { text: "售价（元，0 为免费）" }), priceI),
        ),
        el("div", { class: "field" }, el("label", { text: "一句话简介" }), tagI),
        el("div", { class: "field" }, el("label", { text: "类型标签" }), genreI),
        el("div", { class: "field" }, el("label", { text: "详细说明" }), descTa),
      ),
      el("footer", null, el("button", { type: "button", class: "btn", text: "取消", onclick: close }), saveBtn),
    );
    dlg.append(el("header", null, icon("plus"), el("span", { class: "grow", text: "新建 Gnoth 应用" })), form);
    document.body.appendChild(dlg);
    dlg.addEventListener("cancel", function (e) { e.preventDefault(); close(); });

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var done = GS.busy(saveBtn, "创建中…");
      var genres = genreI.value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
      GS.api("POST", "/api/gnoth/v1/dev/apps", {
        title: titleI.value.trim(),
        slug: slugI.value.trim().toLowerCase(),
        tagline: tagI.value.trim(),
        publisher: pubI.value.trim(),
        priceCents: Math.round((Number(priceI.value) || 0) * 100),
        genres: genres,
        description: descTa.value.trim(),
        platforms: ["windows", "linux"],
      }).then(function (r) {
        close();
        if (onCreated) onCreated();
        GS.dialog({
          title: "应用已创建",
          text: "AppID: " + r.app.id + "。游戏服务端密钥（用于验签 Session Ticket 与服务端解锁成就）：" + r.appSecret + "。之后在「发布台 → 管理 → 基本信息」里随时可以再次查看。",
          confirm: "复制密钥",
        }).then(function (ok) { if (ok) copyText(r.appSecret, "App Secret 已复制"); });
      }).catch(fail).finally(done);
    });
    dlg.showModal();
  }

  function openDevAppModal(app, onRefresh) {
    var dlg = el("dialog", { class: "ui-dialog ui gnoth-modal", "aria-label": "管理 " + app.title });
    dlg.setAttribute("data-lenis-prevent", "");
    function close() { dlg.close(); dlg.remove(); if (onRefresh) onRefresh(); }

    var body = el("div", { class: "dialog-body gnoth-modal-body" });
    var PANES = [["info", "基本信息"], ["builds", "版本分发"], ["keys", "激活码"], ["ach", "成就"]];
    var panes = {};
    var tabBar = el("div", { class: "gnoth-subtabs", role: "tablist" }, el("span", { class: "gnoth-subtabs-ink", "aria-hidden": "true" }));
    PANES.forEach(function (pn, idx) {
      panes[pn[0]] = el("div", { class: "gnoth-pane", role: "tabpanel", hidden: idx !== 0 });
      var b = el("button", { type: "button", role: "tab", class: "gnoth-subtab", "aria-selected": String(idx === 0), text: pn[1] });
      b.addEventListener("click", function () { showPane(pn[0], b); });
      tabBar.append(b);
      body.append(panes[pn[0]]);
    });
    function placeInk(btn, instant) {
      var ink = tabBar.querySelector(".gnoth-subtabs-ink");
      if (!btn || !ink) return;
      if (instant) ink.classList.add("no-anim");
      ink.style.width = btn.offsetWidth + "px";
      ink.style.transform = "translateX(" + btn.offsetLeft + "px)";
      if (instant) { void ink.offsetWidth; ink.classList.remove("no-anim"); }
    }
    function showPane(key, btn) {
      Array.prototype.forEach.call(tabBar.querySelectorAll(".gnoth-subtab"), function (t) { t.setAttribute("aria-selected", String(t === btn)); });
      Object.keys(panes).forEach(function (k) { panes[k].hidden = k !== key; });
      placeInk(btn);
    }

    // A. 上传封面 + 轮换密钥
    var coverInput = el("input", { type: "file", accept: "image/jpeg,image/png,image/webp", hidden: true });
    var coverBtn = el("button", { type: "button", class: "btn btn-sm", text: "上传封面图", onclick: function () { coverInput.click(); } });
    coverInput.addEventListener("change", function () {
      var f = coverInput.files && coverInput.files[0];
      if (!f) return;
      var done = GS.busy(coverBtn, "上传中…");
      readFileAsDataUrl(f).then(function (dataUrl) {
        return GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/media", { kind: "cover", imageData: dataUrl });
      }).then(function () { GS.toast("封面已更新"); }).catch(fail).finally(function () { done(); coverInput.value = ""; });
    });

    // App Secret：加密保存，随时可以再次查看
    var secretVal = null;
    var secretCode = el("code", { class: "gnoth-secret", text: (app.appSecretPrefix || "gnoth_sk_").replace(/…$/, "") + "••••••••••••••••" });
    var showBtn = el("button", { type: "button", class: "btn btn-sm", text: "显示" });
    var copyBtn = el("button", { type: "button", class: "btn btn-sm" }, icon("copy"), "复制");
    function fetchSecret() {
      if (secretVal) return Promise.resolve(secretVal);
      return GS.api("GET", "/api/gnoth/v1/dev/apps/" + app.id + "/secret").then(function (r) { secretVal = r.appSecret; return secretVal; });
    }
    showBtn.addEventListener("click", function () {
      if (secretCode.classList.contains("is-shown")) {
        secretCode.classList.remove("is-shown");
        secretCode.textContent = (app.appSecretPrefix || "gnoth_sk_").replace(/…$/, "") + "••••••••••••••••";
        showBtn.textContent = "显示";
        return;
      }
      fetchSecret().then(function (v) {
        secretCode.textContent = v;
        secretCode.classList.add("is-shown");
        showBtn.textContent = "隐藏";
      }).catch(fail);
    });
    copyBtn.addEventListener("click", function () {
      fetchSecret().then(function (v) { copyText(v, "App Secret 已复制"); }).catch(fail);
    });
    var rotBtn = el("button", {
      type: "button", class: "btn btn-sm btn-danger", text: "轮换",
      onclick: function () {
        GS.dialog({ title: "轮换 App Secret？", text: "旧密钥会立即失效，游戏服务端需要换成新密钥。", confirm: "轮换", danger: true }).then(function (ok) {
          if (!ok) return;
          return GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/secret/rotate", {}).then(function (r) {
            secretVal = r.appSecret;
            app.appSecretPrefix = r.appSecretPrefix;
            secretCode.textContent = r.appSecret;
            secretCode.classList.add("is-shown");
            showBtn.textContent = "隐藏";
            GS.toast("已换成新密钥");
          });
        }).catch(fail);
      },
    });
    panes.info.append(
      coverInput,
      el("dl", { class: "gnoth-facts" },
        el("dt", { text: "AppID" }), el("dd", null, el("code", { text: String(app.id) })),
        el("dt", { text: "标识" }), el("dd", null, el("code", { text: app.slug })),
        el("dt", { text: "状态" }), el("dd", null, statusBadge(app.status)),
        el("dt", { text: "售价" }), el("dd", { text: fmtPrice(app.effectivePriceCents, app.currency) }),
        el("dt", { text: "拥有人数" }), el("dd", { text: String(app.stats ? app.stats.owners : 0) }),
      ),
      el("div", { class: "gnoth-kv" },
        el("div", { class: "gnoth-kv-row" },
          el("strong", { text: "App Secret" }),
          el("span", { class: "small muted", text: "游戏服务端用它验签 Session Ticket、解锁成就" }),
        ),
        el("div", { class: "gnoth-secret-row" }, secretCode, el("div", { class: "row" }, showBtn, copyBtn, rotBtn)),
        app.appSecretRevealable === false ? el("span", { class: "small muted", text: "这个密钥是旧版本生成的，只存了哈希，无法再显示；轮换一次后就能随时查看。" }) : null,
      ),
      el("div", { class: "gnoth-kv-row" },
        el("span", { class: "small muted", text: "封面图建议 16:9，JPEG / PNG / WebP，6MB 以内" }),
        coverBtn,
      ),
    );

    // B. 单包构建上传
    var verI = el("input", { placeholder: "版本号（如 1.0.0）" });
    var platSel = el("select", null, ["windows", "linux", "macos", "android", "universal"].map(function (p) { return el("option", { value: p, text: p }); }));
    var chI = el("input", { value: "stable", placeholder: "通道（如 stable / beta）" });
    var execI = el("input", { placeholder: "启动路径（如 bin/game.exe）" });
    var pkgFileI = el("input", { type: "file" });
    var upBuildBtn = el("button", { type: "button", class: "btn btn-sm btn-primary", text: "上传构建并推送通道" });
    var buildsHost = el("div", { style: "display:grid;gap:.35rem" });

    function loadBuilds() {
      GS.api("GET", "/api/gnoth/v1/dev/apps/" + app.id + "/builds").then(function (d) {
        buildsHost.textContent = "";
        if (!d.builds.length) {
          buildsHost.append(el("span", { class: "small muted", text: "暂无构建记录（大包也可通过 Wharf 分块 API 推送）。" }));
          return;
        }
        d.builds.slice(0, 8).forEach(function (b) {
          buildsHost.append(el("div", { class: "gnoth-kv-row" },
            el("code", { text: "#" + b.id + " · " + b.platform + " · v" + b.version + " · " + fmtBytes(b.totalSize) + " (" + b.deliveryMode + ")" }),
            el("span", { class: "small muted", text: b.launchExec || "—" }),
          ));
        });
      }).catch(fail);
    }
    upBuildBtn.addEventListener("click", function () {
      var f = pkgFileI.files && pkgFileI.files[0];
      if (!f) return GS.toast("请选择构建压缩包/安装文件");
      if (!verI.value.trim()) return GS.toast("请填写版本号");
      var done = GS.busy(upBuildBtn, "上传构建中…");
      readFileAsDataUrl(f).then(function (dataUrl) {
        return GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/builds/upload", {
          version: verI.value.trim(),
          platform: platSel.value,
          channel: chI.value.trim() || "stable",
          launchExec: execI.value.trim(),
          fileName: f.name,
          fileBase64: dataUrl,
        });
      }).then(function (r) {
        GS.toast("已发布构建 #" + r.build.id + "（v" + r.build.version + "）");
        pkgFileI.value = "";
        loadBuilds();
      }).catch(fail).finally(done);
    });
    panes.builds.append(el("div", { class: "gnoth-kv" },
      el("strong", { text: "上传新版本" }),
      el("span", { class: "small muted", text: "支持 Range 断点续传；大型游戏可用 Wharf 分块 API 增量上传" }),
      el("div", { class: "gnoth-form-grid" }, verI, platSel, chI, execI),
      el("div", { class: "row" }, pkgFileI, upBuildBtn),
      buildsHost,
    ));

    // C. CD-Key 批次发行、查询与批量作废（Steamworks 风格）
    var batchNameI = el("input", { placeholder: "批次名称 / 渠道备注（如 媒体评测 / 首发众筹）" });
    var keyTypeSel = el("select", null, [
      el("option", { value: "standard", text: "正式发行码（仅已上架可兑换）" }),
      el("option", { value: "beta_override", text: "测试 / 媒体覆盖码（可未上架提前激活）" }),
      el("option", { value: "promo", text: "活动公码 / 多人码（支持自定义口令与多次领）" }),
      el("option", { value: "dev_comp", text: "开发者内部 / QA 码" }),
    ]);
    var keyCountI = el("input", { type: "number", min: "1", max: "200", value: "5", placeholder: "生成数量 (1-200)" });
    var expDaysI = el("input", { type: "number", min: "1", max: "3650", placeholder: "有效天数（留空永不过期）" });
    var customCodeI = el("input", { placeholder: "可选自定义口令（如 STAR-2026，避开 16 位）" });
    var maxUsesI = el("input", { type: "number", min: "1", max: "10000", value: "50", placeholder: "每码可用次数" });
    var promoRow = el("div", { class: "gnoth-form-grid", hidden: true }, customCodeI, maxUsesI);
    keyTypeSel.addEventListener("change", function () {
      promoRow.hidden = keyTypeSel.value !== "promo";
      keyCountI.disabled = keyTypeSel.value === "promo" && Boolean(customCodeI.value.trim());
    });
    customCodeI.addEventListener("input", function () {
      keyCountI.disabled = keyTypeSel.value === "promo" && Boolean(customCodeI.value.trim());
    });

    // 可选捆绑同开发者名下其他 DLC / 应用
    var siblingApps = (state.devApps || []).filter(function (x) { return x.id !== app.id; });
    var bundleChecks = [];
    var bundleWrap = null;
    if (siblingApps.length) {
      bundleWrap = el("div", { class: "row small", style: "flex-wrap:wrap;gap:.6rem" },
        el("span", { class: "muted", text: "可选捆绑附加作品：" }),
      );
      siblingApps.slice(0, 8).forEach(function (sub) {
        var cb = el("input", { type: "checkbox", value: String(sub.id) });
        bundleChecks.push(cb);
        bundleWrap.append(el("label", { class: "row", style: "gap:.25rem;cursor:pointer" }, cb, "#" + sub.id + " " + sub.title));
      });
    }

    var genKeyBtn = el("button", { type: "button", class: "btn btn-sm btn-primary", text: "签发 CD-Key 批次" });
    var keyExportHost = el("div");
    var keySummaryHost = el("div", { class: "row", style: "flex-wrap:wrap" });
    var batchesHost = el("div", { style: "display:grid;gap:.45rem" });
    var statusFilterSel = el("select", null, [
      el("option", { value: "", text: "全部状态" }),
      el("option", { value: "unused", text: "可用" }),
      el("option", { value: "redeemed", text: "已兑完" }),
      el("option", { value: "revoked", text: "已作废" }),
      el("option", { value: "expired", text: "已过期" }),
    ]);
    var keysHost = el("div", { style: "display:grid;gap:.35rem" });

    function loadKeys() {
      var qs = statusFilterSel.value ? ("?status=" + encodeURIComponent(statusFilterSel.value)) : "";
      GS.api("GET", "/api/gnoth/v1/dev/apps/" + app.id + "/keys" + qs).then(function (d) {
        keySummaryHost.textContent = "";
        var s = d.summary || {};
        keySummaryHost.append(
          badge("总发放 " + (s.total || 0)),
          badge("可用 " + (s.unused || 0), "accent"),
          badge("已兑完 " + (s.redeemed || 0), "success"),
          badge("累计兑换 " + (s.totalRedemptions || 0)),
          s.revoked ? badge("已作废 " + s.revoked, "danger") : "",
        );

        batchesHost.textContent = "";
        (d.batches || []).slice(0, 8).forEach(function (b) {
          var pct = b.capacityTotal > 0 ? Math.min(100, Math.round((b.usesTotal / b.capacityTotal) * 100)) : 0;
          var exportBtn = el("button", {
            type: "button", class: "btn btn-sm", text: "导出",
            onclick: function () { exportBatch("/api/gnoth/v1/dev/apps/" + app.id + "/keys/batches/" + b.id + "/export", keyExportHost); },
          });
          var revokeActs = b.status === "active" ? el("div", { class: "row" },
            exportBtn,
            el("button", {
              type: "button", class: "btn btn-sm", text: "作废（仅禁新用）",
              onclick: function () {
                var reason = window.prompt("作废批次 #" + b.id + " 的原因（已激活玩家保留游戏）：", "停止发放");
                if (reason === null) return;
                GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/keys/revoke", { batchId: b.id, revokeEntitlements: false, reason: reason }).then(function (r) {
                  GS.toast("已作废 " + r.revokedKeysCount + " 枚未用激活码");
                  loadKeys();
                }).catch(fail);
              },
            }),
            el("button", {
              type: "button", class: "btn btn-sm btn-danger", text: "追溯收回权限",
              onclick: function () {
                var reason = window.prompt("追溯作废批次 #" + b.id + "（同时收回通过本批激活码获得的库内权限，不影响正版购买）：", "内测结束 / 渠道泄露");
                if (reason === null) return;
                GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/keys/revoke", { batchId: b.id, revokeEntitlements: true, reason: reason }).then(function (r) {
                  GS.toast("已作废 " + r.revokedKeysCount + " 枚激活码，收回 " + r.revokedEntitlementsCount + " 项库权限");
                  loadKeys();
                }).catch(fail);
              },
            }),
          ) : el("div", { class: "row" }, exportBtn, badge("批次已作废" + (b.revokeReason ? "：" + b.revokeReason : ""), "danger"));

          batchesHost.append(el("div", { class: "gnoth-kv", style: "background:var(--pg-bg-raised)" },
            el("div", { class: "gnoth-kv-row" },
              el("div", { class: "row" },
                el("strong", { text: "#" + b.id + " " + b.name }),
                badge(b.keyTypeLabel),
                b.expired ? badge("已过期", "attention") : null,
                b.extraApps && b.extraApps.length ? badge("捆绑 +" + b.extraApps.length) : null,
              ),
              revokeActs,
            ),
            el("div", { class: "gnoth-key-progress" }, el("span", { style: "width:" + pct + "%" })),
            el("div", { class: "gnoth-kv-row small muted" },
              el("span", { text: "兑换进度：" + b.usesTotal + " / " + b.capacityTotal + "（共 " + b.totalCount + " 枚）" }),
              el("span", { text: b.expiresAt ? ("有效期至 " + fmtDateTime(b.expiresAt)) : "永久有效" }),
            ),
          ));
        });

        keysHost.textContent = "";
        if (!d.keys.length) {
          keysHost.append(el("span", { class: "small muted", text: "当前筛选条件下暂无激活码记录。" }));
          return;
        }
        d.keys.slice(0, 30).forEach(function (k) {
          var codeEl = el("code", { class: "gnoth-keycode", text: k.hint });
          var revealBtn = k.revealable ? el("button", {
            type: "button", class: "btn btn-sm btn-invisible", text: "显示",
            onclick: function () {
              if (codeEl.dataset.full) { copyText(codeEl.dataset.full, "已复制激活码"); return; }
              GS.api("GET", "/api/gnoth/v1/dev/apps/" + app.id + "/keys/" + k.id + "/code").then(function (r) {
                codeEl.textContent = r.code;
                codeEl.dataset.full = r.code;
                codeEl.classList.add("is-shown");
                revealBtn.textContent = "复制";
              }).catch(fail);
            },
          }) : null;
          keysHost.append(el("div", { class: "gnoth-kv-row gnoth-key-row" },
            el("div", { class: "row" },
              codeEl,
              revealBtn,
              badge(k.keyTypeLabel),
              k.batchName ? el("span", { class: "small muted", text: k.batchName }) : null,
            ),
            el("div", { class: "row" },
              k.maxUses > 1 ? el("span", { class: "small muted", text: k.usesCount + "/" + k.maxUses }) : null,
              k.redeemedBy ? el("span", { class: "small muted", text: "@" + k.redeemedBy }) : null,
              keyStatusBadge(k.status),
            ),
          ));
        });
      }).catch(fail);
    }

    statusFilterSel.addEventListener("change", loadKeys);
    genKeyBtn.addEventListener("click", function () {
      var payload = {
        batchName: batchNameI.value.trim(),
        keyType: keyTypeSel.value,
        count: Number(keyCountI.value) || 5,
      };
      if (expDaysI.value.trim()) payload.expiresInDays = Number(expDaysI.value);
      if (keyTypeSel.value === "promo") {
        if (customCodeI.value.trim()) payload.customCode = customCodeI.value.trim();
        payload.maxUses = Number(maxUsesI.value) || 50;
      }
      var extraIds = bundleChecks.filter(function (c) { return c.checked; }).map(function (c) { return Number(c.value); });
      if (extraIds.length) payload.extraAppIds = extraIds;

      var done = GS.busy(genKeyBtn, "签发中…");
      GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/keys", payload).then(function (r) {
        keyExportHost.textContent = "";
        keyExportHost.append(buildOneTimeExportBox(r, app.title));
        customCodeI.value = "";
        GS.toast("已生成 " + r.keys.length + " 枚 CD-Key（格式 XXXX-XXXX-XXXX-XXXX）");
        loadKeys();
      }).catch(fail).finally(done);
    });

    // 客服单码排障 + 按原码批量作废
    var lookupI = el("input", { placeholder: "粘贴原码（XXXX-XXXX-XXXX-XXXX）查询兑换人/状态" });
    var lookupBtn = el("button", { type: "button", class: "btn btn-sm", text: "查询状态" });
    var lookupOut = el("div");
    lookupBtn.addEventListener("click", function () {
      if (!lookupI.value.trim()) return GS.toast("请输入待查询的激活码");
      GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/keys/lookup", { code: lookupI.value.trim() })
        .then(function (d) { renderLookupResult(lookupOut, d); }).catch(fail);
    });

    var banTa = el("textarea", { rows: 3, placeholder: "每行粘贴一个待作废的 CD-Key（与 Steamworks 批量作废一致）" });
    var banReasonI = el("input", { placeholder: "作废原因（如 渠道泄露 / 退单欺诈）" });
    var banRetroCb = el("input", { type: "checkbox" });
    var banBtn = el("button", { type: "button", class: "btn btn-sm btn-danger", text: "批量作废以上密钥" });
    banBtn.addEventListener("click", function () {
      if (!banTa.value.trim()) return GS.toast("请粘贴至少一个激活码");
      var done = GS.busy(banBtn, "作废中…");
      GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/keys/revoke", {
        codes: banTa.value,
        reason: banReasonI.value.trim() || "批量作废",
        revokeEntitlements: banRetroCb.checked,
      }).then(function (r) {
        banTa.value = "";
        GS.toast("作废 " + r.revokedKeysCount + " 枚密钥" + (r.revokedEntitlementsCount ? "，收回 " + r.revokedEntitlementsCount + " 项权限" : "") + (r.unmatchedCodesCount ? "（" + r.unmatchedCodesCount + " 条未匹配）" : ""));
        loadKeys();
      }).catch(fail).finally(done);
    });

    panes.keys.append(el("div", { class: "gnoth-kv" },
      el("div", { class: "gnoth-kv-row" },
        el("strong", { text: "签发激活码" }),
        keySummaryHost,
      ),
      el("div", { class: "gnoth-form-grid" }, batchNameI, keyTypeSel, keyCountI, expDaysI),
      promoRow,
      bundleWrap,
      el("div", { class: "row" }, genKeyBtn),
      keyExportHost,
      batchesHost,
      el("details", { class: "gnoth-details" },
        el("summary", { text: "客服工具：单码状态查询 & 按原码列表批量作废" }),
        el("div", { style: "display:grid;gap:.65rem" },
          el("div", { class: "row" }, el("div", { class: "grow" }, lookupI), lookupBtn),
          lookupOut,
          banTa,
          el("div", { class: "row" },
            el("div", { class: "grow" }, banReasonI),
            el("label", { class: "row small", style: "gap:.3rem;cursor:pointer" }, banRetroCb, "追溯收回已兑换权限"),
            banBtn,
          ),
        ),
      ),
      el("div", { class: "gnoth-kv-row" },
        el("span", { class: "small muted", text: "激活码明细（点「显示」查看完整激活码）" }),
        statusFilterSel,
      ),
      keysHost,
    ));

    // D. 快速配置成就
    var achKeyI = el("input", { placeholder: "key（如 first_blood）" });
    var achNameI = el("input", { placeholder: "名称（如 初次通关）" });
    var achDescI = el("input", { placeholder: "描述" });
    var addAchBtn = el("button", { type: "button", class: "btn btn-sm", text: "保存示例成就" });
    addAchBtn.addEventListener("click", function () {
      if (!achKeyI.value.trim() || !achNameI.value.trim()) return GS.toast("请填写成就 key 与名称");
      GS.api("GET", "/api/gnoth/v1/apps/" + app.id + "/achievements").then(function (cur) {
        var list = (cur.achievements || []).map(function (a) {
          return { key: a.key, name: a.name, description: a.description, hidden: a.hidden, points: a.points };
        }).filter(function (a) { return a.key !== achKeyI.value.trim(); });
        list.push({ key: achKeyI.value.trim(), name: achNameI.value.trim(), description: achDescI.value.trim(), points: 20 });
        return GS.api("PUT", "/api/gnoth/v1/dev/apps/" + app.id + "/achievements", { achievements: list });
      }).then(function (r) {
        GS.toast("成就表已更新（共 " + r.count + " 项）");
        achKeyI.value = "";
        achNameI.value = "";
        achDescI.value = "";
      }).catch(fail);
    });
    panes.ach.append(el("div", { class: "gnoth-kv" },
      el("strong", { text: "添加或更新成就" }),
      el("div", { class: "gnoth-form-grid" }, achKeyI, achNameI),
      el("div", { class: "row" }, el("div", { class: "grow" }, achDescI), addAchBtn),
    ));

    dlg.append(
      el("header", null, icon("gear"), el("span", { class: "grow", text: app.title })),
      tabBar,
      body,
      el("footer", null, el("button", { type: "button", class: "btn btn-primary", text: "完成", onclick: close })),
    );
    document.body.appendChild(dlg);
    dlg.addEventListener("cancel", function (e) { e.preventDefault(); close(); });
    dlg.showModal();
    placeInk(tabBar.querySelector(".gnoth-subtab"), true);
    loadBuilds();
    loadKeys();
  }

  /* ---------- 5. 原生客户端对接信息 & 实时设备码演示 ---------- */
  function renderConnectTab() {
    root.textContent = "";
    var host = el("div", { style: "display:grid;gap:1rem" });
    root.append(host);

    GS.api("GET", "/.well-known/gnoth-configuration").then(function (cfg) {
      state.discovery = cfg;
      var rows = [
        ["自动发现端点", location.origin + "/.well-known/gnoth-configuration"],
        ["官方 Client ID（公共 PKCE）", cfg.oauth.official_client_id],
        ["Gnoth REST API 根路径", cfg.api_base],
        ["实时在线状态 WebSocket", cfg.ws_presence_url],
        ["OAuth 授权页（支持动态回环 & gnoth://）", cfg.oauth.authorization_endpoint],
        ["RFC 8628 设备码端点", cfg.oauth.device_authorization_endpoint],
        ["允许回调地址", cfg.oauth.redirect_uris.join(" , ")],
        ["支持 Scopes", cfg.oauth.scopes_supported.join(" ")],
      ];

      var qrHost = el("div");
      var testDevBtn = el("button", { type: "button", class: "btn btn-primary btn-sm", text: "测试发起设备码 / 扫码登录（RFC 8628）" });
      testDevBtn.addEventListener("click", function () {
        var done = GS.busy(testDevBtn, "申请中…");
        GS.api("POST", "/oauth/device_authorization", {
          client_id: cfg.oauth.official_client_id,
          scope: cfg.oauth.scopes_supported.join(" "),
        }).then(function (r) {
          qrHost.textContent = "";
          qrHost.append(el("div", { class: "gnoth-kv", style: "margin-top:.5rem" },
            el("div", { class: "gnoth-kv-row" },
              el("strong", { text: "设备确认码：" + r.user_code }),
              el("a", { class: "btn btn-sm btn-primary", href: r.verification_uri_complete, target: "_blank", rel: "noopener", text: "打开确认页授权 →" }),
            ),
            el("div", { class: "row" },
              el("img", { src: r.qr_svg_url, alt: "扫码登录二维码", style: "width:150px;height:150px;background:#fff;padding:6px;border-radius:8px" }),
              el("div", { class: "small muted", style: "display:grid;gap:.3rem" },
                el("span", { text: "1. Gnoth 原生客户端将此二维码和确认码展示给玩家。" }),
                el("span", { text: "2. 玩家扫码或在浏览器打开确认页，用 GoutouStdio 账号点击「允许登录」。" }),
                el("span", { text: "3. 客户端每 " + r.interval + " 秒轮询 /oauth/token 即可拿到 access_token 与 refresh_token。" }),
              ),
            ),
          ));
        }).catch(fail).finally(done);
      });

      host.append(
        el("div", { class: "gnoth-card" },
          el("div", { class: "gnoth-card-head" },
            el("h2", { text: "Gnoth 原生应用（Desktop / Mobile）对接参数" }),
            el("a", { class: "btn btn-sm", href: "/docs/gnoth", text: "阅读完整协议文档 →" }),
          ),
          el("div", { class: "gnoth-kv" },
            rows.map(function (kv) {
              return el("div", { class: "gnoth-kv-row" },
                el("span", { class: "muted", text: kv[0] }),
                el("div", { class: "row" },
                  el("code", { text: kv[1] }),
                  el("button", { type: "button", class: "btn btn-sm", text: "复制", onclick: function () { copyText(kv[1]); } }),
                ),
              );
            }),
          ),
        ),
        el("div", { class: "gnoth-card" },
          el("div", { class: "gnoth-card-head" },
            el("h3", { text: "扫码 / 设备码登录联调预览" }),
            testDevBtn,
          ),
          el("p", { class: "small muted", style: "margin:0", text: "适用于 Gnoth 桌面客户端、掌机或电视端：无需输入密码即可安全绑定 GoutouStdio 账号。" }),
          qrHost,
        ),
      );
    }).catch(fail);
  }

  /* ---------- 6. 平台审核与运维（仅管理员） ---------- */
  function renderAdminTab() {
    if (!state.me || state.me.role !== "admin") return switchTab("store");
    root.textContent = "";
    var host = el("div", { style: "display:grid;gap:1rem" });
    var lastAdminKeyExport = null;
    root.append(host);

    function load() {
      Promise.all([
        GS.api("GET", "/api/gnoth/v1/admin/overview"),
        GS.api("GET", "/api/gnoth/v1/admin/apps"),
        GS.api("GET", "/api/gnoth/v1/admin/keys"),
      ]).then(function (res) {
        host.textContent = "";
        var st = res[0].stats;
        var apps = res[1].apps;
        var adminKeys = res[2];
        state.devApps = apps;

        host.append(el("div", { class: "gnoth-kpi-grid" },
          kpiCard("已上架 / 总应用", st.appsPublished + " / " + st.appsTotal),
          kpiCard("待审核应用", String(st.appsPending)),
          kpiCard("CD-Key 发放 / 已兑换", (st.cdkeysTotal || 0) + " / " + (st.cdkeysRedeemed || 0)),
          kpiCard("实时在线 / 游戏中", st.onlineUsers + " / " + st.inGameUsers),
        ));

        // 管理员全站 CD-Key 发行台（支持任意应用新增、全站查询与批量作废）
        var admAppSel = el("select", null,
          apps.length
            ? apps.map(function (a) { return el("option", { value: String(a.id), text: "#" + a.id + " " + a.title + " (" + a.status + ")" }); })
            : [el("option", { value: "", text: "暂无应用（请先创建游戏）" })],
        );
        var admTypeSel = el("select", null, [
          el("option", { value: "standard", text: "正式发行码（需已上架）" }),
          el("option", { value: "beta_override", text: "测试 / 媒体覆盖码（可未上架激活）" }),
          el("option", { value: "promo", text: "活动公码 / 多人码" }),
          el("option", { value: "dev_comp", text: "官方 / 内部赠码" }),
        ]);
        var admBatchI = el("input", { placeholder: "批次名称（如 官方运营活动 / 补偿发放）" });
        var admCountI = el("input", { type: "number", min: "1", max: "200", value: "10", placeholder: "生成数量 (1-200)" });
        var admDaysI = el("input", { type: "number", min: "1", max: "3650", placeholder: "有效天数（留空永不过期）" });
        var admCustomI = el("input", { placeholder: "可选自定义活动口令（避开 16 位）" });
        var admMaxUsesI = el("input", { type: "number", min: "1", max: "10000", value: "100", placeholder: "每码可用次数" });
        var admPromoRow = el("div", { class: "gnoth-form-grid", hidden: true }, admCustomI, admMaxUsesI);
        admTypeSel.addEventListener("change", function () {
          admPromoRow.hidden = admTypeSel.value !== "promo";
          admCountI.disabled = admTypeSel.value === "promo" && Boolean(admCustomI.value.trim());
        });
        admCustomI.addEventListener("input", function () {
          admCountI.disabled = admTypeSel.value === "promo" && Boolean(admCustomI.value.trim());
        });

        var admGenBtn = el("button", { type: "button", class: "btn btn-primary btn-sm", text: "管理员签发 CD-Key", disabled: !apps.length });
        var admExportHost = el("div");
        if (lastAdminKeyExport) {
          admExportHost.append(buildOneTimeExportBox(lastAdminKeyExport, lastAdminKeyExport.app ? lastAdminKeyExport.app.title : "管理员签发"));
        }
        admGenBtn.addEventListener("click", function () {
          var targetId = Number(admAppSel.value);
          if (!targetId) return GS.toast("请先选择目标游戏或应用");
          var payload = {
            appId: targetId,
            batchName: admBatchI.value.trim() || "管理员签发",
            keyType: admTypeSel.value,
            count: Number(admCountI.value) || 10,
          };
          if (admDaysI.value.trim()) payload.expiresInDays = Number(admDaysI.value);
          if (admTypeSel.value === "promo") {
            if (admCustomI.value.trim()) payload.customCode = admCustomI.value.trim();
            payload.maxUses = Number(admMaxUsesI.value) || 100;
          }
          var done = GS.busy(admGenBtn, "签发中…");
          GS.api("POST", "/api/gnoth/v1/admin/keys", payload).then(function (r) {
            lastAdminKeyExport = r;
            GS.toast("已为《" + (r.app ? r.app.title : "#" + targetId) + "》生成 " + r.keys.length + " 枚 CD-Key");
            load();
          }).catch(fail).finally(done);
        });

        var admLookupI = el("input", { placeholder: "全站任意 CD-Key 客服查询（XXXX-XXXX-XXXX-XXXX 或活动口令）" });
        var admLookupBtn = el("button", { type: "button", class: "btn btn-sm", text: "全站查询" });
        var admLookupOut = el("div");
        admLookupBtn.addEventListener("click", function () {
          if (!admLookupI.value.trim()) return GS.toast("请输入激活码");
          GS.api("POST", "/api/gnoth/v1/admin/keys/lookup", { code: admLookupI.value.trim() })
            .then(function (d) { renderLookupResult(admLookupOut, d); }).catch(fail);
        });

        var admBatchesHost = el("div", { style: "display:grid;gap:.45rem" });
        if (!(adminKeys.batches || []).length) {
          admBatchesHost.append(el("span", { class: "small muted", text: "全站暂未签发 CD-Key 批次。" }));
        } else {
          adminKeys.batches.slice(0, 12).forEach(function (b) {
            var pct = b.capacityTotal > 0 ? Math.min(100, Math.round((b.usesTotal / b.capacityTotal) * 100)) : 0;
            admBatchesHost.append(el("div", { class: "gnoth-kv" },
              el("div", { class: "gnoth-kv-row" },
                el("div", { class: "row" },
                  el("strong", { text: "#" + b.id + " " + b.name }),
                  badge(b.appTitle),
                  badge(b.keyTypeLabel),
                  b.creatorUsername ? el("span", { class: "small muted", text: "by @" + b.creatorUsername }) : null,
                ),
                b.status === "active"
                  ? el("div", { class: "row" },
                    el("button", {
                      type: "button", class: "btn btn-sm", text: "导出",
                      onclick: function () { exportBatch("/api/gnoth/v1/admin/keys/batches/" + b.id + "/export", admExportHost); },
                    }),
                    el("button", {
                      type: "button", class: "btn btn-sm", text: "作废未用",
                      onclick: function () {
                        var reason = window.prompt("管理员作废原因：", "管理员停止发放");
                        if (reason === null) return;
                        GS.api("POST", "/api/gnoth/v1/admin/keys/revoke", { batchId: b.id, revokeEntitlements: false, reason: reason }).then(function (r) {
                          GS.toast("已作废 " + r.revokedKeysCount + " 枚未用激活码");
                          load();
                        }).catch(fail);
                      },
                    }),
                    el("button", {
                      type: "button", class: "btn btn-sm btn-danger", text: "追溯收回",
                      onclick: function () {
                        var reason = window.prompt("追溯作废原因（将同步收回通过该批激活码获得的库权限）：", "管理员追溯作废");
                        if (reason === null) return;
                        GS.api("POST", "/api/gnoth/v1/admin/keys/revoke", { batchId: b.id, revokeEntitlements: true, reason: reason }).then(function (r) {
                          GS.toast("已作废 " + r.revokedKeysCount + " 枚，收回 " + r.revokedEntitlementsCount + " 项权限");
                          load();
                        }).catch(fail);
                      },
                    }),
                  )
                  : badge("已作废" + (b.revokeReason ? "：" + b.revokeReason : ""), "danger"),
              ),
              el("div", { class: "gnoth-key-progress" }, el("span", { style: "width:" + pct + "%" })),
              el("div", { class: "gnoth-kv-row small muted" },
                el("span", { text: "兑换：" + b.usesTotal + " / " + b.capacityTotal + "（" + b.totalCount + " 枚）" }),
                el("span", { text: b.expiresAt ? ("有效期至 " + fmtDateTime(b.expiresAt)) : "永久有效" }),
              ),
            ));
          });
        }

        host.append(el("div", { class: "gnoth-card" },
          el("div", { class: "gnoth-card-head" },
            el("h3", { text: "管理员 CD-Key 发行台（全站任意游戏）" }),
            el("span", { class: "small muted", text: "格式 XXXX-XXXX-XXXX-XXXX · 仅存哈希 · 支持追溯作废" }),
          ),
          el("div", { class: "gnoth-form-grid" }, admAppSel, admTypeSel, admBatchI, admCountI),
          el("div", { class: "gnoth-form-grid" }, admDaysI, el("div", { class: "row" }, admGenBtn)),
          admPromoRow,
          admExportHost,
          el("div", { class: "row" }, el("div", { class: "grow" }, admLookupI), admLookupBtn),
          admLookupOut,
          admBatchesHost,
        ));

        var appCard = el("div", { class: "gnoth-card" },
          el("div", { class: "gnoth-card-head" }, el("h3", { text: "应用上架审核队列（共 " + apps.length + " 款）" })),
        );
        if (!apps.length) {
          appCard.append(el("p", { class: "small muted", style: "margin:0", text: "暂无应用记录。" }));
        } else {
          apps.forEach(function (a) {
            appCard.append(el("div", { class: "gnoth-kv-row" },
              el("div", { class: "row" },
                el("strong", { text: a.title }),
                badge("#" + a.id + " · " + a.slug),
                statusBadge(a.status),
                el("span", { class: "small muted", text: "开发者 @" + (a.developer ? a.developer.username : "?") }),
              ),
              el("div", { class: "row" },
                el("button", {
                  type: "button", class: "btn btn-sm", text: "管理 / CD-Key",
                  onclick: function () { openDevAppModal(a, load); },
                }),
                a.status !== "published" ? el("button", {
                  type: "button", class: "btn btn-sm btn-primary", text: "通过并上架",
                  onclick: function () {
                    GS.api("POST", "/api/gnoth/v1/admin/apps/" + a.id + "/review", { decision: "approve" }).then(function () {
                      GS.toast("已上架《" + a.title + "》");
                      load();
                    }).catch(fail);
                  },
                }) : null,
                a.status === "pending_review" ? el("button", {
                  type: "button", class: "btn btn-sm", text: "打回草稿",
                  onclick: function () {
                    var note = window.prompt("填写打回原因（可选）", "") || "";
                    GS.api("POST", "/api/gnoth/v1/admin/apps/" + a.id + "/review", { decision: "reject", note: note }).then(load).catch(fail);
                  },
                }) : null,
                a.status === "published" ? el("button", {
                  type: "button", class: "btn btn-sm btn-danger", text: "下架",
                  onclick: function () {
                    GS.api("POST", "/api/gnoth/v1/admin/apps/" + a.id + "/review", { decision: "suspend", note: "管理员下架" }).then(load).catch(fail);
                  },
                }) : null,
              ),
            ));
          });
        }
        host.append(appCard);
      }).catch(fail);
    }
    load();
  }

  function kpiCard(k, v) {
    return el("div", { class: "gnoth-kpi" }, el("span", { class: "k", text: k }), el("span", { class: "v", text: v }));
  }

  function renderActiveTab() {
    if (state.activeTab === "store") renderStoreTab();
    else if (state.activeTab === "library") renderLibraryTab();
    else if (state.activeTab === "redeem") renderRedeemTab();
    else if (state.activeTab === "social") renderSocialTab();
    else if (state.activeTab === "dev") renderDevTab();
    else if (state.activeTab === "connect") renderConnectTab();
    else if (state.activeTab === "admin") renderAdminTab();
  }

  GS.me().then(function (u) {
    state.me = u;
    if (adminNav) adminNav.hidden = !(u && u.role === "admin");
    if (u) connectPresenceWs();
    switchTab(parseInitialTab());
  });
})();
