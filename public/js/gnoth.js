/* GoutouStdio Gnoth 平台供给门户 & Gnothworks 开发者控制台 */
(function () {
  "use strict";

  var el = GS.el, icon = GS.icon;
  var root = document.getElementById("gnoth-root");
  var adminNav = document.getElementById("gnoth-admin-nav");
  var navBtns = Array.prototype.slice.call(document.querySelectorAll(".gnoth-nav-item[data-tab]"));
  var VALID_TABS = ["store", "library", "social", "dev", "connect", "admin"];

  var state = {
    me: null,
    activeTab: "store",
    discovery: null,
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

  function parseInitialTab() {
    var h = location.hash.replace(/^#/, "").trim();
    if (VALID_TABS.indexOf(h) !== -1) return h;
    var seg = location.pathname.replace(/^\/gnoth\/?/, "").split("/")[0];
    if (VALID_TABS.indexOf(seg) !== -1) return seg;
    return "store";
  }

  function switchTab(tab) {
    if (VALID_TABS.indexOf(tab) === -1) tab = "store";
    if (tab === "admin" && (!state.me || state.me.role !== "admin")) tab = "store";
    state.activeTab = tab;
    navBtns.forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.tab === tab)); });
    history.replaceState(null, "", "/gnoth#" + tab);
    renderActiveTab();
  }
  navBtns.forEach(function (b) {
    b.addEventListener("click", function () { switchTab(b.dataset.tab); });
  });

  function requireLoginCard(title, desc) {
    root.textContent = "";
    root.append(el("div", { class: "box" }, el("div", { class: "blankslate" },
      icon("shield"),
      el("h3", { text: title || "需要登录 GoutouStdio 账号" }),
      el("p", { text: desc || "Gnoth 平台直接使用 GoutouStdio 统一账号体系。请先登录以管理游戏库、好友或发布游戏。" }),
      el("a", { class: "btn btn-primary", href: "/login?next=" + encodeURIComponent("/gnoth#" + state.activeTab), text: "立即登录 →" }),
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

  /* ---------- 1. 商店目录 ---------- */
  function renderStoreTab() {
    root.textContent = "";
    var qInp = el("input", { type: "search", placeholder: "搜索游戏名称、开发商或标签…", style: "min-width:14rem" });
    var platSel = el("select", { "aria-label": "按平台筛选" },
      el("option", { value: "", text: "全部平台" }),
      ["windows", "linux", "macos", "android"].map(function (p) { return el("option", { value: p, text: p.toUpperCase() }); }),
    );
    var sortSel = el("select", { "aria-label": "排序方式" },
      el("option", { value: "featured", text: "综合推荐" }),
      el("option", { value: "newest", text: "最新发布" }),
      el("option", { value: "popular", text: "最多拥有" }),
      el("option", { value: "rating", text: "好评最高" }),
      el("option", { value: "price_asc", text: "价格最低" }),
    );
    var freeChk = el("input", { type: "checkbox" });
    var grid = el("div", { class: "gnoth-store-grid" });

    root.append(
      el("div", { class: "gnoth-bar" },
        el("div", { class: "gnoth-bar-left" }, qInp, platSel, sortSel, el("label", { class: "row small muted" }, freeChk, "仅免费")),
        el("div", { class: "gnoth-bar-right" },
          el("button", { type: "button", class: "btn btn-sm", text: "发布我的游戏 →", onclick: function () { switchTab("dev"); } }),
        ),
      ),
      grid,
    );

    function load() {
      var qs = ["sort=" + encodeURIComponent(sortSel.value)];
      if (qInp.value.trim()) qs.push("q=" + encodeURIComponent(qInp.value.trim()));
      if (platSel.value) qs.push("platform=" + encodeURIComponent(platSel.value));
      if (freeChk.checked) qs.push("freeOnly=1");
      GS.api("GET", "/api/gnoth/v1/store/apps?" + qs.join("&")).then(function (d) {
        grid.textContent = "";
        if (!d.apps.length) {
          grid.append(el("div", { class: "box", style: "grid-column:1/-1" }, el("div", { class: "blankslate" },
            icon("window"),
            el("h3", { text: "商店暂无匹配的游戏" }),
            el("p", { text: "前往「开发者发布台」创建并上架第一款接入 Gnoth 的游戏，原生客户端即可立即拉取与下载。" }),
            el("button", { type: "button", class: "btn btn-primary", text: "前往开发者发布台", onclick: function () { switchTab("dev"); } }),
          )));
          return;
        }
        d.apps.forEach(function (app) {
          var cover = el("div", { class: "gnoth-cover" },
            app.coverUrl
              ? el("img", { src: app.coverUrl, alt: app.title })
              : el("span", { class: "gnoth-cover-fallback", text: app.title.slice(0, 2).toUpperCase() }),
          );
          var priceNode = el("div", { class: "gnoth-price" },
            app.discountPct > 0 && app.priceCents > 0 ? badge("-" + app.discountPct + "%", "success") : null,
            app.discountPct > 0 && app.priceCents > 0 ? el("del", { text: fmtPrice(app.priceCents, app.currency) }) : null,
            el("span", { text: fmtPrice(app.effectivePriceCents, app.currency) }),
          );
          var card = el("article", { class: "gnoth-app-card" },
            cover,
            el("div", { class: "gnoth-app-body" },
              el("div", { style: "display:grid;gap:.35rem" },
                el("div", { class: "gnoth-card-head" },
                  el("h3", { class: "gnoth-app-title", text: app.title }),
                  app.owned ? badge("已在库中", "success") : null,
                ),
                el("p", { class: "gnoth-app-tagline", text: app.tagline || app.description || "暂无简介" }),
                el("div", { class: "gnoth-tags" },
                  app.platforms.map(function (p) { return badge(p.toUpperCase()); }),
                  app.stats.positivePct !== null ? badge("好评 " + app.stats.positivePct + "%", "accent") : null,
                ),
              ),
              el("div", { class: "gnoth-app-foot" },
                priceNode,
                el("button", { type: "button", class: "btn btn-sm btn-primary", text: "详情 / 获取", onclick: function () { openAppDetailModal(app.id, load); } }),
              ),
            ),
          );
          grid.append(card);
        });
      }).catch(fail);
    }

    var timer = 0;
    qInp.addEventListener("input", function () { clearTimeout(timer); timer = setTimeout(load, 220); });
    platSel.addEventListener("change", load);
    sortSel.addEventListener("change", load);
    freeChk.addEventListener("change", load);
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

    var keyInp = el("input", { type: "text", placeholder: "输入激活码（如 GNOTH-XXXX-XXXX-XXXX）", style: "min-width:17rem" });
    var redeemBtn = el("button", { type: "button", class: "btn btn-primary btn-sm", text: "兑换激活码" });
    var listHost = el("div", { style: "display:grid;gap:.85rem" });

    root.append(
      el("div", { class: "gnoth-card" },
        el("div", { class: "gnoth-card-head" },
          el("h3", { text: "激活产品（CD-Key）" }),
          el("span", { class: "small muted", text: "兑换后自动同步至 Gnoth 原生客户端" }),
        ),
        el("div", { class: "row" }, keyInp, redeemBtn),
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
            el("p", { text: "去商店领取免费游戏、购买作品或输入上方 CD-Key 激活入库。" }),
            el("button", { type: "button", class: "btn btn-primary", text: "浏览商店", onclick: function () { switchTab("store"); } }),
          )));
          return;
        }
        d.library.forEach(function (item) {
          listHost.append(el("div", { class: "gnoth-card" },
            el("div", { class: "gnoth-card-head" },
              el("div", { class: "row" },
                el("strong", { text: item.title }),
                badge("#" + item.id),
                badge("来源：" + item.entitlement.source),
              ),
              el("div", { class: "row" },
                el("a", { class: "btn btn-sm btn-primary", href: item.deepLinks.run, text: "在 Gnoth 中启动" }),
                el("button", { type: "button", class: "btn btn-sm", text: "云存档 & 成就", onclick: function () { openPlayerServicesModal(item); } }),
              ),
            ),
            el("div", { class: "row small muted" },
              el("span", { text: "游玩时长：" + fmtPlaytime(item.entitlement.playtimeSeconds) }),
              el("span", { text: "· 成就：" + item.achievementsSummary.unlocked + " / " + item.achievementsSummary.total }),
              el("span", { text: "· 云存档槽位：" + item.cloudSaveCount }),
            ),
          ));
        });
      }).catch(fail);
    }

    redeemBtn.addEventListener("click", function () {
      var code = keyInp.value.trim();
      if (!code) return GS.toast("请输入激活码");
      var done = GS.busy(redeemBtn, "兑换中…");
      GS.api("POST", "/api/gnoth/v1/keys/redeem", { code: code }).then(function (r) {
        keyInp.value = "";
        GS.toast("兑换成功！《" + r.app.title + "》已入库");
        load();
      }).catch(fail).finally(done);
    });

    load();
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
    if (!state.me) return requireLoginCard("登录进入 Gnothworks 开发者发布台", "任何 GoutouStdio 账号都可创建游戏、上传构建包、管理通道与成就，并提交上架审核。");
    root.textContent = "";

    var listHost = el("div", { style: "display:grid;gap:.85rem" });
    root.append(
      el("div", { class: "gnoth-bar" },
        el("div", { class: "gnoth-bar-left" }, el("span", { class: "small muted", text: "管理你的 Gnoth 游戏、版本构建、分块分发、成就与激活码" })),
        el("div", { class: "gnoth-bar-right" },
          el("button", { type: "button", class: "btn btn-primary", onclick: function () { openCreateAppModal(load); } }, icon("plus"), "新建游戏 / 应用"),
        ),
      ),
      listHost,
    );

    function load() {
      GS.api("GET", "/api/gnoth/v1/dev/apps").then(function (d) {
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
          listHost.append(el("div", { class: "gnoth-card" },
            el("div", { class: "gnoth-card-head" },
              el("div", { class: "row" },
                el("strong", { text: app.title }),
                badge("#" + app.id + " · " + app.slug),
                statusBadge(app.status),
                badge(fmtPrice(app.effectivePriceCents, app.currency)),
              ),
              el("div", { class: "row" },
                el("button", { type: "button", class: "btn btn-sm btn-primary", text: "管理版本 / 成就 / Key", onclick: function () { openDevAppModal(app, load); } }),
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
            el("div", { class: "small muted", text: "通道数：" + app.channels.length + " · 拥有人数：" + app.stats.owners + " · 密钥前缀：" + (app.appSecretPrefix || "—") + (app.reviewNote ? " · 审核备注：" + app.reviewNote : "") }),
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
          title: "应用创建成功 · 请妥善保存 App Secret",
          text: "AppID: " + r.app.id + " | 游戏服务端密钥（仅显示这一次，用于验签 Session Ticket 与服务端解锁成就）：" + r.appSecret,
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

    var body = el("div", { class: "dialog-body", style: "display:grid;gap:1rem;max-height:76dvh;overflow-y:auto" });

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

    var rotBtn = el("button", {
      type: "button", class: "btn btn-sm", text: "轮换 App Secret",
      onclick: function () {
        GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/secret/rotate", {}).then(function (r) {
          copyText(r.appSecret, "新密钥已生成并复制：" + r.appSecretPrefix);
        }).catch(fail);
      },
    });
    body.append(el("div", { class: "gnoth-kv" },
      coverInput,
      el("div", { class: "gnoth-kv-row" },
        el("strong", { text: "AppID #" + app.id + " · " + app.slug }),
        el("div", { class: "row" }, coverBtn, rotBtn),
      ),
    ));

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
    body.append(el("div", { class: "gnoth-kv" },
      el("strong", { text: "版本分发与通道（支持 Range 断点续传 & Wharf 分块 API）" }),
      el("div", { class: "gnoth-form-grid" }, verI, platSel, chI, execI),
      el("div", { class: "row" }, pkgFileI, upBuildBtn),
      buildsHost,
    ));

    // C. CD-Key 批量生成
    var keyCountI = el("input", { type: "number", min: "1", max: "50", value: "5", style: "width:5.5rem" });
    var genKeyBtn = el("button", { type: "button", class: "btn btn-sm", text: "生成 CD-Key" });
    var keysHost = el("div", { style: "display:grid;gap:.35rem" });
    function loadKeys() {
      GS.api("GET", "/api/gnoth/v1/dev/apps/" + app.id + "/keys").then(function (d) {
        keysHost.textContent = "";
        if (!d.keys.length) {
          keysHost.append(el("span", { class: "small muted", text: "暂未生成激活码。" }));
          return;
        }
        d.keys.slice(0, 10).forEach(function (k) {
          keysHost.append(el("div", { class: "gnoth-kv-row" },
            el("code", { text: k.hint }),
            badge(k.redeemed ? "已兑换 @" + k.redeemedBy : "未兑换", k.redeemed ? "success" : ""),
          ));
        });
      }).catch(fail);
    }
    genKeyBtn.addEventListener("click", function () {
      var done = GS.busy(genKeyBtn, "生成中…");
      GS.api("POST", "/api/gnoth/v1/dev/apps/" + app.id + "/keys", { count: Number(keyCountI.value) || 5 }).then(function (r) {
        copyText(r.keys.join("\n"), "已生成 " + r.keys.length + " 个 CD-Key 并复制到剪贴板");
        loadKeys();
      }).catch(fail).finally(done);
    });
    body.append(el("div", { class: "gnoth-kv" },
      el("div", { class: "gnoth-kv-row" },
        el("strong", { text: "CD-Key 激活码管理" }),
        el("div", { class: "row" }, keyCountI, genKeyBtn),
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
    body.append(el("div", { class: "gnoth-kv" },
      el("strong", { text: "成就配置（Steamworks Achievements）" }),
      el("div", { class: "gnoth-form-grid" }, achKeyI, achNameI),
      el("div", { class: "row" }, el("div", { class: "grow" }, achDescI), addAchBtn),
    ));

    dlg.append(
      el("header", null, icon("gear"), el("span", { class: "grow", text: "管理应用：" + app.title })),
      body,
      el("footer", null, el("button", { type: "button", class: "btn btn-primary", text: "完成", onclick: close })),
    );
    document.body.appendChild(dlg);
    dlg.addEventListener("cancel", function (e) { e.preventDefault(); close(); });
    dlg.showModal();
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
    root.append(host);

    function load() {
      Promise.all([
        GS.api("GET", "/api/gnoth/v1/admin/overview"),
        GS.api("GET", "/api/gnoth/v1/admin/apps"),
      ]).then(function (res) {
        host.textContent = "";
        var st = res[0].stats;
        var apps = res[1].apps;

        host.append(el("div", { class: "gnoth-kpi-grid" },
          kpiCard("已上架 / 总应用", st.appsPublished + " / " + st.appsTotal),
          kpiCard("待审核应用", String(st.appsPending)),
          kpiCard("构建 / 去重分块", st.buildsTotal + " / " + st.chunksTotal),
          kpiCard("实时在线 / 游戏中", st.onlineUsers + " / " + st.inGameUsers),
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
