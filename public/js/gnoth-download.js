/* Gnoth 客户端下载页：识别访客系统，把主按钮换成对应的安装包 */
(function () {
  "use strict";
  var VERSION = "0.1.0";
  var TAG = "gnoth-v" + VERSION;
  var BASE = "https://github.com/JiTianYu391/goutoustdio-site/releases/download/" + TAG + "/";
  // 发布工作流会把各平台安装包复制成下面这些固定文件名
  var ASSETS = {
    "windows-setup": { file: "Gnoth-windows-x64-setup.exe", label: "下载 Windows 版", meta: "64 位安装程序 · .exe", icon: "#i-win" },
    "windows-msi": { file: "Gnoth-windows-x64.msi" },
    "macos-dmg": { file: "Gnoth-macos-universal.dmg", label: "下载 macOS 版", meta: "Apple 芯片与 Intel 通用 · .dmg", icon: "#i-apple" },
    "linux-deb": { file: "Gnoth-linux-amd64.deb", label: "下载 Linux 版", meta: "x86_64 · .deb 安装包", icon: "#i-linux" },
    "linux-appimage": { file: "Gnoth-linux-amd64.AppImage" },
  };
  var STEPS = {
    windows: "运行下载好的 Gnoth-windows-x64-setup.exe，按提示完成安装。",
    macos: "打开 .dmg，把 Gnoth 拖进「应用程序」文件夹。第一次打开被拦住时，到「系统设置 › 隐私与安全性」里点「仍要打开」。",
    linux: "在终端运行 sudo apt install ./Gnoth-linux-amd64.deb，或给 AppImage 加上可执行权限后直接运行。",
  };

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

  var ver = document.getElementById("gd-version");
  if (ver) ver.textContent = VERSION;
  var rel = document.getElementById("gd-release-link");
  if (rel) rel.href = "https://github.com/JiTianYu391/goutoustdio-site/releases/tag/" + TAG;

  Array.prototype.forEach.call(document.querySelectorAll("[data-asset]"), function (a) {
    var info = ASSETS[a.getAttribute("data-asset")];
    if (!info) return;
    a.href = BASE + info.file;
    a.setAttribute("download", info.file);
  });

  var os = detectOS();
  var primaryKey = { windows: "windows-setup", macos: "macos-dmg", linux: "linux-deb" }[os];
  var primary = document.getElementById("gd-primary");
  if (primaryKey && primary) {
    var info = ASSETS[primaryKey];
    primary.href = BASE + info.file;
    primary.setAttribute("download", info.file);
    document.getElementById("gd-primary-label").textContent = info.label;
    document.getElementById("gd-primary-meta").textContent = info.meta + " · v" + VERSION;
    document.getElementById("gd-primary-icon").setAttribute("href", info.icon);
    var card = document.querySelector('.gd-plat[data-os="' + os + '"]');
    if (card) card.classList.add("is-current");
    var step = document.getElementById("gd-step-install");
    if (step) step.textContent = STEPS[os];
  } else if (os === "mobile") {
    var fine = document.getElementById("gd-fine");
    if (fine) fine.textContent = "客户端目前只有电脑版。可以先把这个页面发到电脑上，手机上继续用网页版。";
    document.getElementById("gd-primary-meta").textContent = "Windows · macOS · Linux";
  }
})();
