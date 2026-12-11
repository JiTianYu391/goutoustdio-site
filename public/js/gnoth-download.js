/* Gnoth 客户端下载页
   - 识别访客系统，把主按钮换成对应的安装包，并默认选中对应的系统页签；
   - 系统页签：滑动指示块 + View Transitions 切换（浏览器不支持就直接切）；
   - 兼容旧链接：/gnoth/redeem?code=… 和付款完成跳回来时，提示用客户端打开；
   - 入场与滚动动画用站点已加载的 GSAP + ScrollTrigger，只动 transform / opacity；
     系统设置了“减少动态效果”或库没加载上时，页面保持静态完整。 */
(function () {
  "use strict";
  var VERSION = "0.1.0";
  var TAG = "gnoth-v" + VERSION;
  var BASE = "https://github.com/JiTianYu391/goutoustdio-site/releases/download/" + TAG + "/";
  // 发布工作流会把各平台安装包复制成下面这些固定文件名
  var ASSETS = {
    "windows-setup": { file: "Gnoth-windows-x64-setup.exe", label: "下载 Windows 版", meta: "64 位 · .exe", icon: "#i-win" },
    "windows-msi": { file: "Gnoth-windows-x64.msi" },
    "macos-dmg": { file: "Gnoth-macos-universal.dmg", label: "下载 macOS 版", meta: "Apple 芯片与 Intel 通用 · .dmg", icon: "#i-apple" },
    "linux-deb": { file: "Gnoth-linux-amd64.deb", label: "下载 Linux 版", meta: "x86_64 · .deb", icon: "#i-linux" },
    "linux-appimage": { file: "Gnoth-linux-amd64.AppImage" },
  };
  var STEPS = {
    windows: "运行下载好的 Gnoth-windows-x64-setup.exe，按提示完成安装。",
    macos: "打开 .dmg，把 Gnoth 拖进「应用程序」文件夹。第一次打开被拦住时，到「系统设置 › 隐私与安全性」里点「仍要打开」。",
    linux: "在终端运行 sudo apt install ./Gnoth-linux-amd64.deb，或给 AppImage 加上可执行权限后直接运行。",
  };
  var $ = function (id) { return document.getElementById(id); };
  var $$ = function (sel, ctx) { return Array.prototype.slice.call((ctx || document).querySelectorAll(sel)); };

  function detectOS() {
    var uad = navigator.userAgentData;
    var p = ((uad && uad.platform) || navigator.platform || "").toLowerCase();
    var ua = navigator.userAgent.toLowerCase();
    if (/android|iphone|ipad|ipod/.test(ua)) return "mobile";
    if (p.indexOf("win") !== -1 || ua.indexOf("windows") !== -1) return "windows";
    if (p.indexOf("mac") !== -1 || ua.indexOf("mac os") !== -1) return "macos";
    if (p.indexOf("linux") !== -1 || ua.indexOf("linux") !== -1 || ua.indexOf("x11") !== -1) return "linux";
    return "";
  }

  /* ---------- 下载地址与主按钮 ---------- */
  $("gd-version").textContent = VERSION;
  $("gd-release-link").href = "https://github.com/JiTianYu391/goutoustdio-site/releases/tag/" + TAG;
  $$("[data-asset]").forEach(function (a) {
    var info = ASSETS[a.getAttribute("data-asset")];
    if (!info) return;
    a.href = BASE + info.file;
    a.setAttribute("download", info.file);
  });

  var os = detectOS();
  var primaryKey = { windows: "windows-setup", macos: "macos-dmg", linux: "linux-deb" }[os];
  if (primaryKey) {
    var info = ASSETS[primaryKey];
    var primary = $("gd-primary");
    primary.href = BASE + info.file;
    primary.setAttribute("download", info.file);
    $("gd-primary-label").textContent = info.label;
    $("gd-primary-meta").textContent = "v" + VERSION + " · " + info.meta;
    $("gd-primary-icon").setAttribute("href", info.icon);
    $("gd-step-install").textContent = STEPS[os];
  } else if (os === "mobile") {
    $("gd-primary-label").textContent = "查看电脑版下载";
    $("gd-fine").textContent = "客户端目前只有电脑版，可以把这个页面发到电脑上打开";
  }

  /* ---------- 系统页签 ---------- */
  var dl = $("gd-dl");
  var seg = dl.querySelector(".gd-seg");
  var pill = $("gd-seg-pill");
  var tabs = $$("[role=tab]", seg);
  var panels = $$("[role=tabpanel]", dl);
  var current = "";

  function movePill(instant) {
    var tab = tabs.find(function (t) { return t.dataset.os === current; });
    if (!tab) return;
    if (instant) pill.classList.add("no-anim");
    pill.style.width = tab.offsetWidth + "px";
    pill.style.transform = "translateX(" + tab.offsetLeft + "px)";
    pill.style.opacity = "1";
    if (instant) { void pill.offsetWidth; pill.classList.remove("no-anim"); }
  }
  function applyTab(name) {
    current = name;
    tabs.forEach(function (t) {
      var on = t.dataset.os === name;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
    panels.forEach(function (p) { p.hidden = p.dataset.os !== name; });
  }
  function selectTab(name, focus) {
    if (name === current) return;
    var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (document.startViewTransition && !reduce) {
      current = name;
      movePill(false);
      // 只让安装包面板参与过渡，整页不做淡入淡出
      var html = document.documentElement;
      html.classList.add("gd-vt");
      var vt = document.startViewTransition(function () { applyTab(name); });
      vt.finished.finally(function () { html.classList.remove("gd-vt"); if (window.ScrollTrigger) window.ScrollTrigger.refresh(); });
    } else {
      applyTab(name);
      movePill(false);
      if (window.ScrollTrigger) window.ScrollTrigger.refresh();
    }
    if (focus) tabs.find(function (t) { return t.dataset.os === name; }).focus();
  }
  dl.classList.add("is-tabs");
  applyTab({ windows: 1, macos: 1, linux: 1 }[os] ? os : "windows");
  seg.classList.add("is-ready");
  movePill(true);
  window.addEventListener("resize", function () { movePill(true); });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { movePill(true); });
  tabs.forEach(function (t, i) {
    t.addEventListener("click", function () { selectTab(t.dataset.os); });
    t.addEventListener("keydown", function (e) {
      var d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      selectTab(tabs[(i + d + tabs.length) % tabs.length].dataset.os, true);
    });
  });

  /* ---------- 旧链接：兑换码、付款完成 ---------- */
  var params = new URLSearchParams(location.search);
  var notice = $("gd-notice");
  var code = (params.get("code") || "").trim().toUpperCase();
  function link(href, text) {
    var a = document.createElement("a");
    a.href = href;
    a.textContent = text;
    return a;
  }
  if (/^[A-Z0-9-]{4,40}$/.test(code)) {
    notice.append("Gnoth 网页版已经下线，激活码 " + code + " 请在客户端里兑换。已经装好客户端的话，可以");
    notice.append(link("gnoth://redeem?code=" + encodeURIComponent(code), "在客户端中打开"));
    notice.append("。");
    notice.hidden = false;
  } else if (params.get("paid") === "1") {
    notice.append("付款完成。回到 Gnoth 客户端，游戏会出现在游戏库里，也可以");
    notice.append(link("gnoth://library", "直接打开游戏库"));
    notice.append("。");
    notice.hidden = false;
  }

  /* ---------- 管理员：显示游戏管理台入口 ---------- */
  if (window.GS && GS.me) {
    GS.me().then(function (u) { if (u && u.role === "admin") $("gd-admin").hidden = false; }).catch(function () {});
  }

  /* ---------- 动画 ---------- */
  var hero = $("gd-hero");
  var gsap = window.gsap;
  var ST = window.ScrollTrigger;
  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!gsap || !ST || reduceMotion) { hero.classList.add("gd-in"); return; }
  gsap.registerPlugin(ST);

  function splitLines(el) {
    var groups = [[]];
    Array.prototype.slice.call(el.childNodes).forEach(function (n) {
      if (n.nodeName === "BR") groups.push([]); else groups[groups.length - 1].push(n);
    });
    el.textContent = "";
    return groups.map(function (nodes) {
      var mask = document.createElement("span");
      var line = document.createElement("span");
      mask.className = "pg-line-mask";
      mask.style.display = "block";
      line.style.display = "inline-block";
      nodes.forEach(function (n) { line.appendChild(n); });
      mask.appendChild(line);
      el.appendChild(mask);
      return line;
    });
  }

  // 首屏：图标弹出 + 光泽划过，标题逐行从遮罩里升起，其余依次浮现，最后产品窗口升起
  var title = $("gd-title");
  var lines = splitLines(title);
  var icon = hero.querySelector(".gd-appicon");
  var intro = $$("[data-intro]", hero).filter(function (n) { return n !== icon; });
  var shot = $("gd-shot");
  var tl = gsap.timeline({ defaults: { ease: "expo.out", duration: 1.1 } });
  tl.from(icon, { scale: 0.6, y: 20, autoAlpha: 0, duration: 1.2, ease: "back.out(1.7)" }, 0)
    .fromTo(icon.querySelector(".gd-appicon-sheen"), { xPercent: -70 }, { xPercent: 70, duration: 1.4, ease: "power2.inOut" }, 0.35)
    .from(lines, { yPercent: 110, rotation: 2, stagger: 0.12, duration: 1.2 }, 0.12)
    .from(intro, { y: 18, autoAlpha: 0, stagger: 0.07, duration: 0.9 }, 0.3)
    .from(shot, { y: 80, autoAlpha: 0, duration: 1.5 }, 0.45);
  hero.classList.add("gd-in");

  // 产品窗口：往下滚时从后仰转正、轻微放大（Linear / Raycast 首屏的做法）
  gsap.fromTo(shot, { rotationX: 22, scale: 0.92 }, {
    rotationX: 0, scale: 1, ease: "none",
    scrollTrigger: { trigger: shot, start: "top 92%", end: "top 25%", scrub: 0.6 }
  });
  // 窗口里的下载进度条循环跑，不在视口里时暂停
  var bar = $("gd-bar"), barN = $("gd-bar-n"), prog = { v: 0.68 };
  var barTween = gsap.to(prog, {
    v: 1, duration: 6, ease: "none", repeat: -1, repeatDelay: 1.2, paused: true,
    onUpdate: function () { bar.style.transform = "scaleX(" + prog.v + ")"; barN.textContent = Math.round(prog.v * 100); },
    onRepeat: function () { prog.v = 0.12; }
  });
  ST.create({ trigger: shot, start: "top bottom", end: "bottom top", onToggle: function (s) { if (s.isActive) barTween.play(); else barTween.pause(); } });

  // 各小节标题与内容：进入视口时依次浮现
  function reveal(targets, from, opts) {
    if (!targets.length) return;
    opts = opts || {};
    gsap.set(targets, Object.assign({ autoAlpha: 0 }, from));
    ST.batch(targets, {
      start: opts.start || "top 88%",
      once: true,
      onEnter: function (batch) {
        gsap.to(batch, { autoAlpha: 1, x: 0, y: 0, scale: 1, duration: 1, stagger: opts.stagger || 0.08, ease: "expo.out", overwrite: true, clearProps: "transform,opacity,visibility" });
      }
    });
  }
  reveal($$(".gd-head > *"), { y: 28 }, { stagger: 0.08 });
  reveal($$(".gd-feat"), { y: 36 }, { stagger: 0.07 });
  reveal($$(".gd-seg, .gd-panels, .gd-all"), { y: 30 }, { stagger: 0.1 });
  reveal($$(".gd-steps > li"), { y: 30 }, { stagger: 0.14 });
  reveal($$(".gd-faq details"), { y: 20 }, { stagger: 0.05 });

  // 功能图标进入时轻轻弹一下
  ST.batch($$(".gd-feat .icon"), {
    start: "top 88%", once: true,
    onEnter: function (b) { gsap.fromTo(b, { scale: 0.4, rotation: -25 }, { scale: 1, rotation: 0, duration: 0.9, stagger: 0.07, delay: 0.15, ease: "back.out(2.4)", clearProps: "transform" }); }
  });

  // 三步：进度线随滚动画出来
  var steps = $("gd-steps");
  gsap.fromTo(steps, { "--gd-progress": 0 }, {
    "--gd-progress": 1, ease: "none",
    scrollTrigger: { trigger: steps, start: "top 85%", end: "bottom 60%", scrub: 0.5 }
  });

  window.addEventListener("load", function () { ST.refresh(); movePill(true); });
})();
