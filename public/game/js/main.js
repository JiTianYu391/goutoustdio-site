// 游戏入口：菜单、匹配、预测、快照回放、插值、HUD 与音效。

import { Net } from "./net.js";
import { Input } from "./input.js";
import { TouchControls, prefersTouch } from "./touch.js";
import { GameAudio } from "./audio.js";
import { GameWorld } from "./world.js";
import { UI } from "./ui.js";
import { Minimap } from "./minimap.js";
import { Shop } from "./shop.js";
import { COSMETIC_BY_ID } from "./cosmetics.js";
import {
  TICK_DT,
  SNAPSHOT_DT,
  WEAPONS,
  KEY,
  PLAYER,
  stepPlayer,
  currentSpread,
  shotDirection,
  shotSeed,
  raycastMap,
  raycastPlayer,
  eyePosition,
  clamp,
  lerpAngle,
  wrapAngle,
  timeReached,
  nextSpray,
  TIME_EPS,
} from "./shared.js";
import {
  ABILITIES,
  ABILITY_ORDER,
  abilityIdFromIndex,
  abilityBlockReason,
  activateAbility,
  tickAbilities,
  resetAbilities,
  applyServerAbilities,
  abilityHudState,
  startDash,
  fireInterval,
  consumesAmmo,
} from "./abilities.js";

const ABILITY_SOUNDS = {
  dash: "abilityDash",
  rewind: "abilityRewind",
  scan: "abilityScan",
  overdrive: "abilityOverdrive",
};

const SETTINGS_KEY = "gs_settings_v1";
const NAME_KEY = "gs_name_v1";
const SESSION_KEY = "gs_session_v1";

const DEFAULT_SETTINGS = { sens: 1, fov: 82, quality: "auto", volume: 0.6, assist: "standard" };

const AIM_ASSIST = {
  weak: { cone: 6 * Math.PI / 180, pull: 0.45, slow: 0.14, maxDist: 70, fullDist: 18, falloff: 55 },
  standard: { cone: 8.5 * Math.PI / 180, pull: 0.72, slow: 0.24, maxDist: 80, fullDist: 22, falloff: 60 },
  strong: { cone: 11 * Math.PI / 180, pull: 0.95, slow: 0.36, maxDist: 90, fullDist: 28, falloff: 65 },
};

function loadSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    return { ...DEFAULT_SETTINGS, ...raw };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
}

function loadName() {
  try {
    return (localStorage.getItem(NAME_KEY) || "").slice(0, 12);
  } catch {
    return "";
  }
}

function saveName(name) {
  try { localStorage.setItem(NAME_KEY, name); } catch { /* ignore */ }
}

function safeSession() {
  try { return sessionStorage.getItem(SESSION_KEY) || null; } catch { return null; }
}

function saveSession(id) {
  try {
    if (id) sessionStorage.setItem(SESSION_KEY, id);
    else sessionStorage.removeItem(SESSION_KEY);
  } catch { /* ignore */ }
}

function cloneAmmo(ammo) {
  const src = ammo || {};
  return {
    rifle: { mag: src.rifle?.mag ?? WEAPONS.rifle.mag, reserve: src.rifle?.reserve ?? WEAPONS.rifle.reserve },
    pistol: { mag: src.pistol?.mag ?? WEAPONS.pistol.mag, reserve: src.pistol?.reserve ?? WEAPONS.pistol.reserve },
    sniper: { mag: src.sniper?.mag ?? WEAPONS.sniper.mag, reserve: src.sniper?.reserve ?? WEAPONS.sniper.reserve },
  };
}

function qualityText(q) {
  return q === "high" ? "高画质" : q === "low" ? "性能优先" : "自动画质";
}

class Game {
  constructor() {
    this.canvas = document.getElementById("scene");
    this.ui = new UI();
    this.minimap = new Minimap(document.getElementById("minimap"));
    this.net = new Net();
    this.audio = new GameAudio();
    this.input = new Input(this.canvas);
    this.touch = new TouchControls(document.getElementById("touch-ui"), this.input, {
      slots: document.getElementById("weapon-slots"),
      abilities: document.getElementById("abilities"),
      onPause: () => this._touchPause(),
    });
    this.touchMode = false;
    this.world = null;

    this.settings = loadSettings();
    this.assistMode = this.settings.assist || "standard";
    this.assistActive = false;
    this.assistSlow = 1;
    this.name = loadName() || `玩家${Math.floor(10 + Math.random() * 90)}`;
    this.sessionId = safeSession();
    this.lastSentName = "";

    this.mode = "boot";
    this.gameState = "idle";
    this.roomInfo = null;
    this.mySlot = 0;
    this.names = { you: "你", them: "对手" };
    this.local = null;
    this.visual = { x: 0, y: 0, z: 0 };
    this.history = [];
    this.seq = 0;
    this.localTime = 0;
    this.accumulator = 0;
    this.remoteView = null;
    this.buf = [];
    this.remoteRenderSt = NaN;
    this.stSamples = [];
    this.stOffset = NaN;
    this.jitterPeak = 0;
    this.clockOffset = 0;
    // 按服务器模拟时间(st)插值：时钟基准取最近 2s 内“到得最快”的那一包，抖动越大插值延迟越大
    this.stSamples = [];
    this.stOffset = NaN;
    this.jitterPeak = 0;
    this.jitterEma = 0;
    this.interpDelay = 0.1;
    this.offsetReady = false;
    this.lastSnapshot = null;
    this.lastSnapshotAt = 0;
    this.lastLocalShotAt = -10;
    this.lastLocalSwitchAt = -10;
    this.lastHudAt = 0;
    this.lastHudSig = "";
    this.lastBeep = -1;
    this.persistentCenter = null;
    this.transientUntil = 0;
    this.footstepAcc = 0;
    this.remoteStepAt = 0;
    this.resultsOpen = false;
    this.endedShown = false;
    this.scoreboardVisible = false;
    this.minimapAcc = 0;
    this.enemyVisible = false;
    this.enemyRevealUntil = 0;
    this.lastKnownEnemy = null;
    this.scanUntil = 0;
    this.lastAimFactor = 1;
    this.lastScopeState = null;
    this.lastCrosshairOn = null;
    this.paused = true;
    this.fallbackControl = false;
    this.reconnectTimer = 0;
    this.reconnectAttempts = 0;
    this.reconnecting = false;
    this.connecting = false;
    this.fatal = false;
    this.autoJoinCode = new URLSearchParams(location.search).get("room");
    this.lastFrame = performance.now() / 1000;
    this.resumeDeadline = 0;
    this.matchStats = { shots: 0, hits: 0, heads: 0, dmg: 0 };
    this._endTimers = [];
    this._endSkip = null;
    this.endFx = null;

    this._frame = this._frame.bind(this);
    this._bind();
    this._initWorld();
    this.account = null;
    this.lastReward = null;
    this.seatMeta = [null, null];
    // GoutouStdio 账号 + 金币商店：和 WebSocket 同源，浏览器自动带上登录 cookie
    this.shop = new Shop({
      toast: (m) => this.ui.toast(m, 2600),
      onAccount: (user) => this._onAccount(user),
      onLoadout: (lo, changed) => this._applyLoadout(lo, changed),
    });
    this.shop.load();
    this._bindNet();
    this._startLoop();
    this._connect();
  }

  _bind() {
    this.ui.setSettings(this.settings);
    this.ui.onSettingChange((key, value) => {
      this.settings[key] = value;
      saveSettings(this.settings);
      if (key === "sens") this.input.setSensitivity(value);
      if (key === "fov") this.world?.setFov(value);
      if (key === "volume") this.audio.setVolume(value);
      if (key === "quality") {
        this.world?.setQuality(value);
        this.ui.setQualityLabel(qualityText(value));
      }
      if (key === "assist") {
        this.assistMode = value;
        this._resetAssist();
      }
    });
    this.input.setSensitivity(this.settings.sens);
    this.audio.setVolume(this.settings.volume);

    this.ui.setName(this.name);
    this.ui.onRetry(() => this._connect());
    this.ui.setQualityLabel(qualityText(this.settings.quality));

    const onMenu = (id, fn) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("click", () => {
        this.audio.init();
        this.audio.ui();
        fn();
      });
    };
    onMenu("btn-quick", () => this._menuAction("quick"));
    onMenu("btn-create", () => this._menuAction("create"));
    onMenu("btn-practice", () => this._menuAction("practice"));
    onMenu("btn-copy-link", () => {
      if (!this.roomInfo?.code) return;
      this.ui.copy(`${location.origin}/game?room=${this.roomInfo.code}`);
    });
    onMenu("btn-cancel-room", () => {
      this.net.send({ t: "leave" });
      this._resetToMenu();
    });

    const joinForm = document.getElementById("join-form");
    joinForm.addEventListener("submit", (e) => {
      e.preventDefault();
      this.audio.init();
      const code = (document.getElementById("join-code").value || "").trim().toUpperCase();
      if (code.length < 4) {
        this.ui.toast("请输入正确的房间码");
        return;
      }
      this._join(code);
    });

    const nameInput = document.getElementById("name-input");
    nameInput.addEventListener("change", () => {
      this._syncName();
    });
    nameInput.addEventListener("blur", () => this._syncName());

    window.addEventListener("pointerdown", () => this.audio.init(), { once: true });
    // 触屏 / 键鼠自动切换：开局前最后一次用什么点的就按什么模式来（二合一笔记本也能用）。
    this._setTouchMode(prefersTouch());
    window.addEventListener("pointerdown", (e) => {
      if (this.mode === "game" && !this.paused) return;
      if (e.pointerType === "touch" && !this.touchMode) this._setTouchMode(true);
      else if (e.pointerType === "mouse" && this.touchMode) this._setTouchMode(false);
    }, true);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && this.touchMode) this._touchPause();
    });
    this.input.onLockChange = (locked) => this._onLockChange(locked);
    this.input.onLockError = () => this._onLockError();

    window.addEventListener("beforeunload", () => {
      saveSettings(this.settings);
      saveName(this.name);
    });

    document.addEventListener("keydown", (e) => {
      if (e.code === "Tab" && this.mode === "game" && !this.resultsOpen && this.input.enabled) {
        this.ui.showScoreboard(true);
        this._renderScoreboard();
      }
    }, true);
    document.addEventListener("keyup", (e) => {
      if (e.code === "Tab") this.ui.showScoreboard(false);
    }, true);
  }

  _initWorld() {
    try {
      this.world = new GameWorld(this.canvas);
      this.world.setFov(this.settings.fov);
      this.world.setQuality(this.settings.quality);
      this.world.setMode("menu");
      this.audio.setAmbient(0.45);
      this.ui.setQualityLabel(qualityText(this.settings.quality));
    } catch (err) {
      console.error(err);
      this.fatal = true;
      this.ui.bootError("无法创建 WebGL 场景。请开启浏览器硬件加速，或换用 Chrome / Edge / Firefox 再试。");
    }
  }

  _bindNet() {
    this.net.on("welcome", (msg) => this._onWelcome(msg));
    this.net.on("room", (msg) => this._onRoom(msg));
    this.net.on("start", (msg) => this._onStart(msg));
    this.net.on("live", () => {
      if (this.gameState !== "live") this.gameState = "live";
    });
    this.net.on("snapshot", (msg) => this._onSnapshot(msg));
    this.net.on("ended", (msg) => this._onEnded(msg));
    // 对局结算（服务器发金币）：先记下，结算面板出现时一起展示
    this.net.on("reward", (msg) => {
      this.lastReward = msg;
      this.shop.applyReward(msg);
      if (this.resultsOpen) this.ui.setReward(this._rewardText(msg));
    });
    this.net.on("loadout", (msg) => { if (msg.loadout) this._applyLoadout(msg.loadout, false); });
    this.net.on("toast", (msg) => {
      if (msg.message) this.ui.toast(msg.message, 3800);
    });
    this.net.on("left", () => this._resetToMenu());
    this.net.on("error", (msg) => {
      this.ui.toast(msg.message || "操作失败");
      this.ui.setOnline(this.net.isOpen());
    });
    this.net.on("rtt", (rtt) => this.ui.setPing(rtt, this.jitterEma));
    this.net.on("fatal", (msg) => {
      this.fatal = true;
      this.ui.bootError(msg.message || "客户端版本不匹配，请刷新页面");
    });
    this.net.on("close", () => this._onClose());
  }

  async _connect() {
    if (this.fatal || this.connecting) return;
    this.connecting = true;
    this.ui.showBoot("正在连接游戏服务器…");
    try {
      await this.net.connect({ name: this.name, session: this.sessionId });
    } catch (err) {
      console.error(err);
      this.ui.bootError("无法连接游戏服务器。请检查网络，或稍后重试。");
      this.ui.setOnline(false);
    } finally {
      this.connecting = false;
    }
  }

  _onWelcome(msg) {
    this.sessionId = msg.id;
    saveSession(msg.id);
    if (msg.name) this.name = msg.name;
    this.lastSentName = msg.name || this.name;
    this.ui.setName(this.name);
    // 握手结果是身份的最终依据（服务器按 cookie 认人）；名字输入框随之锁定
    this.ui.setNameLocked(!!msg.account, msg.name || "");
    if (msg.loadout) this._applyLoadout(msg.loadout, false);
    this.ui.setOnline(true);
    this.audio.init();
    if (msg.resumed) {
      this.mode = "boot";
      this.ui.showBoot("正在恢复对局…");
      clearTimeout(this.resumeDeadline);
      this.resumeDeadline = setTimeout(() => {
        if (this.mode === "boot") this._resetToMenu();
      }, 2600);
    } else {
      this._resetToMenu();
      if (this.autoJoinCode) {
        const code = this.autoJoinCode;
        this.autoJoinCode = null;
        this.ui.setJoinCode(code);
        this._join(code);
      }
    }
  }

  _onClose() {
    this.ui.setOnline(false);
    const inMatch = this.mode === "game" || this.mode === "room";
    this.input.enabled = false;
    this.paused = true;
    if (inMatch) {
      this.ui.showOverlay({
        eyebrow: "CONNECTION LOST",
        title: "连接中断",
        text: "正在尝试重新连接。服务器会为你保留席位约 15 秒。",
        dismissible: false,
      });
    } else {
      this.ui.toast("与服务器断开连接，正在重连…", 4200);
    }
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.reconnecting) return;
    this.reconnecting = true;
    this.reconnectAttempts = 0;
    clearTimeout(this.reconnectTimer);
    const attempt = async () => {
      if (this.net.isOpen()) {
        this.reconnecting = false;
        return;
      }
      this.reconnectAttempts++;
      try {
        await this.net.connect({ name: this.name, session: this.sessionId });
        this.reconnecting = false;
        this.ui.setOnline(true);
      } catch {
        if (this.reconnectAttempts >= 12) {
          this.reconnecting = false;
          if (this.mode === "game" || this.mode === "room") {
            this.ui.showOverlay({
              eyebrow: "OFFLINE",
              title: "无法连接",
              text: "服务器暂时没有响应。你可以返回大厅稍后再试。",
              primary: { label: "返回大厅", onClick: () => this._resetToMenu() },
              dismissible: false,
            });
          } else {
            this.ui.toast("仍然无法连接服务器，请刷新页面重试", 5000);
          }
          return;
        }
        this.reconnectTimer = setTimeout(attempt, 900 + Math.min(2500, this.reconnectAttempts * 220));
      }
    };
    attempt();
  }

  _onAccount(user) {
    this.account = user;
    this.ui.setNameLocked(!!user, user ? (user.displayName || user.username) : "");
    if (user) this.ui.setName((user.displayName || user.username).slice(0, 12));
  }

  _applyLoadout(lo, changed) {
    if (!lo) return;
    const ch = COSMETIC_BY_ID.get(lo.crosshair);
    this.ui.setCrosshairColor(ch?.color || "#ffffff");
    this.world?.setWeaponSkin(COSMETIC_BY_ID.get(lo.skin) || null);
    if (changed && this.net.isOpen()) this.net.send({ t: "loadout" });
  }

  _rewardText(r) {
    if (!r) return "";
    if (r.tooShort) return "对局太短（不足 45 秒），本局不发金币";
    const parts = (r.breakdown || []).filter((b) => b.coins).map((b) => `${b.label} +${b.coins}`).join(" · ");
    if (r.capped && !r.coins) return "今日对局金币已达上限，明天再来";
    return `+${r.coins} 金币${parts ? "（" + parts + "）" : ""}${r.capped ? " · 已达今日上限" : ""} · 余额 ${r.balance}`;
  }

  _syncName() {
    if (this.account) return; // 账号玩家用账号昵称
    const raw = this.ui.getName();
    const name = (raw || "玩家").slice(0, 12);
    this.name = name;
    saveName(name);
    if (this.net.isOpen() && name !== this.lastSentName) {
      this.lastSentName = name;
      this.net.send({ t: "name", name });
    }
  }

  _menuAction(kind) {
    if (!this.net.isOpen()) {
      this.ui.toast("正在重新连接服务器…");
      this._connect();
      return;
    }
    this._syncName();
    this.audio.init();
    if (kind === "quick") {
      this.ui.toast("正在匹配对手…", 1800);
      this.net.send({ t: "quick" });
    } else if (kind === "practice") {
      this.net.send({ t: "create", practice: true });
    } else {
      this.net.send({ t: "create" });
    }
  }

  _join(code) {
    if (!this.net.isOpen()) {
      this.ui.toast("尚未连接服务器");
      return;
    }
    this._syncName();
    this.net.send({ t: "join", code });
    try { history.replaceState(null, "", location.pathname); } catch { /* ignore */ }
  }

  _onRoom(msg) {
    clearTimeout(this.resumeDeadline);
    this.roomInfo = msg;
    this.mySlot = msg.youSlot ?? this.mySlot ?? 0;
    this._updateNames(msg);
    for (const seat of msg.seats || []) {
      if (!seat) continue;
      this.seatMeta[seat.slot] = { title: seat.title || "", account: !!seat.account };
      if (seat.slot !== this.mySlot) this.world?.setRemoteOutfit(seat.slot, COSMETIC_BY_ID.get(seat.outfit) || null);
    }
    if (msg.state === "waiting") {
      this._clearEndSequence();
      this.mode = "room";
      this.gameState = "waiting";
      this.world?.setMode("menu");
      this.audio.setAmbient(0.45);
      this.ui.showRoom(msg);
      this.input.enabled = false;
      this.paused = true;
      this.fallbackControl = false;
      this.resultsOpen = false;
      this.endedShown = false;
      this.ui.setScope(false, false);
      this.lastScopeState = null;
      this._resetAssist();
      if (document.pointerLockElement) document.exitPointerLock();
      return;
    }
    if (msg.state === "countdown" || msg.state === "live") {
      const entered = this._ensureGameView(false);
      if (entered) {
        this.ui.hideRoom();
        this.ui.showHud();
        if (!this.input.locked && !this.resultsOpen) this._showLockPrompt();
      }
      this.ui.setScore(msg.score, this.mySlot, this.names, msg.target);
      return;
    }
    if (msg.state === "ended") {
      this._ensureGameView(true);
    }
  }

  _ensureGameView(silent = false) {
    if (this.mode === "game") return false;
    this.mode = "game";
    this.gameState = this.gameState === "idle" ? "countdown" : this.gameState;
    this.world?.setMode("game");
    this.audio.setAmbient(1);
    this.world?.setLocalSlot(this.mySlot);
    this.ui.hideBoot();
    this.ui.hideRoom();
    this.ui.showHud();
    if (!silent) this.ui.hideOverlay();
    this.input.enabled = false;
    this.paused = true;
    this.audio.init();
    return true;
  }

  _onStart(msg) {
    this._clearEndSequence();
    this.lastReward = null;
    this.matchStats = { shots: 0, hits: 0, heads: 0, dmg: 0 };
    this._ensureGameView(true);
    this.gameState = "countdown";
    this.resultsOpen = false;
    this.endedShown = false;
    this.local = null;
    this.history = [];
    this.buf = [];
    this.remoteRenderSt = NaN;
    this.stSamples = [];
    this.stOffset = NaN;
    this.jitterPeak = 0;
    this.seq = 0;
    this.localTime = 0;
    this.accumulator = 0;
    this.remoteView = null;
    this.lastBeep = -1;
    this.persistentCenter = null;
    this.transientUntil = 0;
    this._resetAssist();
    this.ui.hideRoom();
    this.ui.showHud();
    this.ui.hideOverlay();
    this.ui.clearCenter();
    this.ui.showScoreboard(false);
    const primary = this.ui.el.overlayPrimary;
    if (primary) {
      primary.disabled = false;
      primary.textContent = "进入战斗";
    }
    this.world?.setMode("game");
    this.audio.setAmbient(1);
    this.world?.setLocalSlot(this.mySlot);
    this.world?.primeView(this.input.view.yaw, this.input.view.pitch);
    this._showLockPrompt();
    this.audio.init();
    this.audio.beep(true);
  }

  _showLockPrompt() {
    if (this.resultsOpen) return;
    if (this.fallbackControl) {
      this.ui.hideOverlay();
      this.paused = false;
      this.input.enabled = this.mode === "game";
      return;
    }
    if (this.input.locked) {
      this.ui.hideOverlay();
      this.paused = false;
      this.input.enabled = this.mode === "game";
      return;
    }
    this.paused = true;
    this.input.enabled = false;
    const live = this.gameState === "live";
    const touchText = live
      ? "对局还在继续。点按钮回到战斗：左侧摇杆移动，右侧滑动瞄准，右上角可暂停。"
      : "倒计时结束后开打。左侧任意处按下出现摇杆，右侧滑动转视角，开火键按住连发。建议横屏。";
    this.ui.showOverlay({
      eyebrow: live ? "RESUME MATCH" : "DEPLOY",
      title: live ? "回到战斗" : "准备进入战斗",
      text: this.touchMode ? touchText : live
        ? "对局还在继续。点击按钮锁定鼠标回到战斗，按 Esc 可以再次释放鼠标。"
        : "点击按钮锁定鼠标。倒计时结束后开打，按 Esc 可释放鼠标并暂停操作。",
      primary: { label: "进入战斗", onClick: () => this._tryLock() },
      secondary: { label: "退出对局", onClick: () => this._leaveMatch() },
    });
  }

  _setTouchMode(on) {
    this.touchMode = !!on;
    document.body.classList.toggle("touch-mode", this.touchMode);
    this.ui.setTouchMode(this.touchMode);
  }

  // 触屏没有指针锁定：点“进入战斗”直接交出控制权，顺手请求全屏 + 横屏锁定（不支持就忽略）。
  _enterTouch() {
    if (this.mode !== "game" || this.resultsOpen) return;
    this._requestFullscreen();
    this.fallbackControl = true;
    this.ui.hideOverlay();
    this.paused = false;
    this.input.enabled = this.gameState !== "ended";
  }

  _requestFullscreen() {
    const el = document.documentElement;
    if (document.fullscreenElement || document.webkitFullscreenElement) return;
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!req) return;
    const lock = () => {
      try {
        const p = screen.orientation?.lock?.("landscape");
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch { /* iOS / 桌面不支持方向锁定 */ }
    };
    try {
      const p = req.call(el, { navigationUI: "hide" });
      if (p && typeof p.then === "function") p.then(lock, () => {});
      else lock();
    } catch { /* ignore */ }
  }

  _touchPause() {
    if (!this.touchMode || this.mode !== "game" || this.resultsOpen || this.paused) return;
    if (this.gameState !== "live" && this.gameState !== "countdown") return;
    this.fallbackControl = false;
    this.input.enabled = false;
    this.input.clear();
    this.paused = true;
    this.ui.showOverlay({
      eyebrow: "TACTICAL PAUSE",
      title: "已暂停",
      text: "操作已暂停，对局仍在继续。点继续回到战斗。",
      primary: { label: "继续游戏", onClick: () => this._tryLock() },
      secondary: { label: "退出对局", onClick: () => this._leaveMatch() },
    });
  }

  _tryLock() {
    this.audio.init();
    if (this.touchMode) {
      this._enterTouch();
      return;
    }
    this.input.requestLock();
    clearTimeout(this.lockFallbackTimer);
    this.lockFallbackTimer = setTimeout(() => {
      if (this.input.locked || this.mode !== "game" || this.resultsOpen) return;
      this.fallbackControl = true;
      this.ui.hideOverlay();
      this.paused = false;
      this.input.enabled = true;
      if (!this.fallbackToastShown) {
        this.fallbackToastShown = true;
        this.ui.toast("当前浏览器无法锁定鼠标：按住左键拖动视角，点击开火", 5200);
      }
    }, 520);
  }

  _onLockChange(locked) {
    if (locked) {
      this.fallbackControl = false;
      this.ui.hideOverlay();
      this.paused = false;
      this.input.enabled = this.mode === "game" && this.gameState !== "ended";
      return;
    }
    this.fallbackControl = false;
    this.input.enabled = false;
    this.input.clear();
    if (this.mode !== "game" || this.resultsOpen) return;
    if (this.gameState !== "live" && this.gameState !== "countdown") return;
    this.paused = true;
    this.ui.showOverlay({
      eyebrow: "TACTICAL PAUSE",
      title: "已暂停",
      text: "鼠标已解锁，对局仍在继续。点击继续回到战斗。",
      primary: { label: "继续游戏", onClick: () => this._tryLock() },
      secondary: { label: "退出对局", onClick: () => this._leaveMatch() },
    });
  }

  _onLockError() {
    if (this.mode !== "game" || this.resultsOpen) return;
    this.fallbackControl = true;
    this.ui.hideOverlay();
    this.paused = false;
    this.input.enabled = true;
    if (!this.fallbackToastShown) {
      this.fallbackToastShown = true;
      this.ui.toast("鼠标锁定不可用：按住左键拖动视角，点击开火", 5200);
    }
  }

  _canControl() {
    return this.mode === "game" && !this.resultsOpen && !this.paused &&
      (this.input.locked || this.fallbackControl);
  }

  _updateNames(msg) {
    for (const seat of msg.seats || []) {
      if (!seat) continue;
      if (seat.slot === this.mySlot) this.names.you = "你";
      else this.names.them = seat.name;
    }
    if (!(msg.seats || []).some((s) => s && s.slot !== this.mySlot)) this.names.them = "对手";
  }

  _updateNamesFromPlayers(players) {
    for (const p of players || []) {
      if (p.slot === this.mySlot) this.names.you = "你";
      else this.names.them = p.name;
    }
  }

  _initLocalFromServer(you) {
    this.input.view.yaw = you.yaw || 0;
    this.input.view.pitch = you.pitch || 0;
    this.local = {
      x: you.x,
      y: you.y,
      z: you.z,
      vx: you.vx || 0,
      vy: you.vy || 0,
      vz: you.vz || 0,
      yaw: this.input.view.yaw,
      pitch: this.input.view.pitch,
      crouch: !!you.crouch,
      aiming: false,
      onGround: you.onGround !== false,
      speed: you.speed || 0,
      jumpHeld: false,
      alive: you.alive !== false,
      hp: you.hp ?? 100,
      weapon: you.weapon || "rifle",
      ammo: cloneAmmo(you.ammo),
      reloadLeft: you.reload || 0,
      readyAt: 0,
      nextFireAt: 0,
      lastShotAt: -10,
      spray: 0,
      kills: you.kills || 0,
      deaths: you.deaths || 0,
      slot: you.slot,
      ab: null,
      fx: null,
    };
    resetAbilities(this.local);
    this.abPending = Object.create(null);
    this._syncAbilities(you, true);
    this.visual = { x: you.x, y: you.y, z: you.z };
    this.history = [];
    this.seq = you.ack || 0;
    this.accumulator = 0;
    this.world?.setWeapon(this.local.weapon);
    this.world?.primeView(this.input.view.yaw, this.input.view.pitch);
  }

  _snapLocalFromServer(you, resetView = true) {
    if (!this.local) {
      this._initLocalFromServer(you);
      return;
    }
    this.local.x = you.x;
    this.local.y = you.y;
    this.local.z = you.z;
    this.local.vx = you.vx || 0;
    this.local.vy = you.vy || 0;
    this.local.vz = you.vz || 0;
    this.local.crouch = !!you.crouch;
    this.local.aiming = false;
    this.local.onGround = you.onGround !== false;
    this.local.alive = you.alive !== false;
    this.local.hp = you.hp ?? 100;
    this.local.weapon = you.weapon || this.local.weapon;
    this.local.ammo = cloneAmmo(you.ammo);
    this.local.reloadLeft = you.reload || 0;
    this.local.kills = you.kills || 0;
    this.local.deaths = you.deaths || 0;
    this.local.spray = 0;
    this.local.jumpHeld = false;
    this.local.readyAt = this.localTime + 0.4;
    this.local.nextFireAt = this.localTime + 0.4;
    this.local.lastShotAt = -10;
    resetAbilities(this.local);
    this.abPending = Object.create(null);
    this._syncAbilities(you, true);
    if (resetView) {
      this.input.view.yaw = you.yaw || 0;
      this.input.view.pitch = you.pitch || 0;
      this.local.yaw = this.input.view.yaw;
      this.local.pitch = this.input.view.pitch;
      this.world?.primeView(this.input.view.yaw, this.input.view.pitch);
    }
    this.visual = { x: you.x, y: you.y, z: you.z };
    this.history = [];
    this.accumulator = 0;
    this.world?.setWeapon(this.local.weapon);
    this.world?.setReload(this.local.reloadLeft);
  }

  _syncLocalPosition(you) {
    if (!this.local) return;
    this.local.x = you.x;
    this.local.y = you.y;
    this.local.z = you.z;
    this.local.vx = 0;
    this.local.vy = 0;
    this.local.vz = 0;
    this.local.onGround = you.onGround !== false;
    this.local.crouch = !!you.crouch;
    this.local.alive = you.alive !== false;
    this.local.hp = you.hp ?? 100;
    this.visual = { x: you.x, y: you.y, z: you.z };
    this.local.ammo = cloneAmmo(you.ammo);
    this.local.weapon = you.weapon || this.local.weapon;
    this.world?.setWeapon(this.local.weapon);
  }

  _syncVitals(you) {
    if (!this.local) return;
    this.local.hp = you.hp ?? this.local.hp;
    this.local.kills = you.kills ?? this.local.kills;
    this.local.deaths = you.deaths ?? this.local.deaths;
    this.local.alive = you.alive !== false;
    const nowPerf = performance.now() / 1000;
    if (you.weapon && you.weapon !== this.local.weapon && nowPerf - this.lastLocalSwitchAt > 0.45) {
      this.local.weapon = you.weapon;
      this.local.reloadLeft = 0;
      this.local.spray = 0;
      this.world?.setWeapon(you.weapon);
    }
    this._syncWeaponState(you);
    this._syncAbilities(you);
    this.world?.setReload(this.local.reloadLeft);
  }

  // 弹药 / 换弹对账：快照里的数值是服务器处理完第 ack 帧输入后的状态，和本地“第 ack 帧之后”的预测比，
  // 只把差值补到现在（和位置对账一个道理）。旧版拿服务器的旧数值直接压本地：换弹刚结束时，
  // 路上的旧快照还说弹匣是 0，本地弹匣被清零，于是按住开火要干等 0.4 秒以上，服务器那边却照样在开枪。
  _syncWeaponState(you) {
    if (you.alive === false) return; // 死了服务器会清掉换弹，重生时整套状态重来
    const ack = you.ack | 0;
    const h = ack > 0 ? this.history.find((e) => e.seq === ack) : null;
    if (!h?.weapon) {
      // 没有那一帧的记录（刚重生 / 刚开局）：直接用服务器的
      if (you.ammo) {
        for (const id of ["rifle", "pistol", "sniper"]) {
          const srv = you.ammo[id];
          const mine = this.local.ammo[id];
          if (srv && mine && (this.history.length === 0 || ack >= this.seq)) {
            mine.mag = srv.mag;
            mine.reserve = srv.reserve;
          }
        }
      }
      if (you.reload > 0.05 && ack >= this.seq) this.local.reloadLeft = Math.max(this.local.reloadLeft, you.reload);
      return;
    }
    if (you.ammo) {
      for (const id of ["rifle", "pistol", "sniper"]) {
        const srv = you.ammo[id];
        const mine = this.local.ammo[id];
        const then = h.weapon.ammo[id];
        if (!srv || !mine || !then) continue;
        const dMag = srv.mag - then[0];
        const dRes = srv.reserve - then[1];
        if (!dMag && !dRes) continue;
        mine.mag = Math.max(0, Math.min((WEAPONS[id] || WEAPONS.rifle).mag, mine.mag + dMag));
        mine.reserve = Math.max(0, mine.reserve + dRes);
        for (const e of this.history) {
          // 包括 ack 这一帧自己：同一个 ack 的下一份快照不会再补一次
          if (e.seq < ack || !e.weapon) continue;
          e.weapon.ammo[id][0] += dMag;
          e.weapon.ammo[id][1] += dRes;
        }
      }
    }
    // 换弹：服务器在那一帧还剩多少 vs 本地预测那一帧还剩多少，差超过半帧才修正（快照里只保留两位小数）
    const srvLeft = you.reload > 0 ? you.reload : 0;
    const diff = srvLeft - h.weapon.reload;
    if (Math.abs(diff) > TICK_DT * 0.5) {
      this.local.reloadLeft = Math.max(0, this.local.reloadLeft + diff);
      for (const e of this.history) if (e.seq >= ack && e.weapon) e.weapon.reload = Math.max(0, e.weapon.reload + diff);
    }
  }

  _weaponForHistory() {
    const a = this.local.ammo;
    return {
      ammo: {
        rifle: [a.rifle.mag, a.rifle.reserve],
        pistol: [a.pistol.mag, a.pistol.reserve],
        sniper: [a.sniper.mag, a.sniper.reserve],
      },
      reload: Math.max(0, this.local.reloadLeft || 0),
    };
  }

  _snapLocalForHistory() {
    return {
      x: this.local.x,
      y: this.local.y,
      z: this.local.z,
      vy: this.local.vy,
      onGround: this.local.onGround,
      crouch: this.local.crouch,
    };
  }

  // 技能状态对账：服务器为准。本地刚预测施放、服务器还没确认（ack 没到那一帧）的技能先不覆盖，
  // 否则冷却图标会“亮一下又暗”。大招充能、超载和护盾也一样。
  _syncAbilities(you, force = false) {
    if (!this.local) return;
    const ack = you.ack | 0;
    const pending = this.abPending || (this.abPending = Object.create(null));
    applyServerAbilities(this.local, you.ab, (id) => !force && (pending[id] || 0) > ack);
    for (const id of ABILITY_ORDER) if ((pending[id] || 0) <= ack) pending[id] = 0;
    const fx = this.local.fx;
    const sfx = you.fx || {};
    const odPending = !force && (pending.overdrive || 0) > ack;
    if (!odPending) {
      const before = this.local.ult || 0;
      this.local.ult = Math.max(0, Number(you.ult) || 0);
      if (force) this.ultCueShown = this.local.ult >= 100;
      else if (before < 100 && this.local.ult >= 100) this._onUltReady();
      const od = Math.max(0, Number(sfx.od) || 0);
      // 服务器的剩余时间比本地慢一个往返，只在差得多时才纠正，避免图标抖
      if (!(od > 0)) fx.od = 0;
      else if (Math.abs(fx.od - od) > 0.3) fx.od = od;
      fx.shieldHp = Math.max(0, sfx.sh || 0);
      fx.shield = fx.shieldHp > 0 ? Math.max(fx.shield, fx.od, 0.5) : 0;
    }
  }

  // 用服务器快照里的冲刺状态（对应 ack 那一帧之后）恢复本地冲刺，再回放之后的输入
  _restoreDash(you) {
    const fx = this.local.fx;
    if (!fx) return;
    if (Array.isArray(you.dash)) {
      fx.dash = Number(you.dash[0]) || 0;
      fx.dashX = Number(you.dash[1]) || 0;
      fx.dashZ = Number(you.dash[2]) || 0;
    } else {
      fx.dash = 0;
    }
    fx.dashEnding = false;
  }

  _reconcile(you) {
    if (!this.local || !this.local.alive || !you.alive) return;
    const ack = you.ack | 0;
    const idx = this.history.findIndex((h) => h.seq === ack);
    if (idx >= 0) {
      const h = this.history[idx];
      const err = Math.hypot(you.x - h.after.x, you.y - h.after.y, you.z - h.after.z);
      if (err > 0.06) {
        this.local.x = you.x;
        this.local.y = you.y;
        this.local.z = you.z;
        this.local.vx = you.vx || 0;
        this.local.vy = you.vy || 0;
        this.local.vz = you.vz || 0;
        this.local.onGround = you.onGround !== false;
        this.local.crouch = !!you.crouch;
        this._restoreDash(you);
        for (const h2 of this.history.slice(idx + 1)) {
          this._replayFrame(h2.frame);
          h2.after = this._snapLocalForHistory();
        }
        this.local.yaw = this.input.view.yaw;
        this.local.pitch = this.input.view.pitch;
        const vd = Math.hypot(this.visual.x - this.local.x, this.visual.y - this.local.y, this.visual.z - this.local.z);
        if (vd > 0.8) this.visual = { x: this.local.x, y: this.local.y, z: this.local.z };
      }
      this.history = this.history.slice(idx + 1);
    } else if (ack > 0) {
      const rest = this.history.filter((h) => h.seq > ack);
      const err = Math.hypot(you.x - this.local.x, you.y - this.local.y, you.z - this.local.z);
      if (err > 0.7) {
        this.local.x = you.x;
        this.local.y = you.y;
        this.local.z = you.z;
        this.local.vx = you.vx || 0;
        this.local.vy = you.vy || 0;
        this.local.vz = you.vz || 0;
        this.local.onGround = you.onGround !== false;
        this.local.crouch = !!you.crouch;
        this._restoreDash(you);
        for (const h2 of rest) {
          this._replayFrame(h2.frame);
          h2.after = this._snapLocalForHistory();
        }
        this.local.yaw = this.input.view.yaw;
        this.local.pitch = this.input.view.pitch;
        this.visual = { x: this.local.x, y: this.local.y, z: this.local.z };
      }
      this.history = rest;
    }
  }

  _replayFrame(frame) {
    if (!frame) return;
    if (frame.slot === 1 || frame.slot === 2 || frame.slot === 3) {
      const id = frame.slot === 1 ? "rifle" : frame.slot === 2 ? "pistol" : "sniper";
      if (id !== this.local.weapon) this.local.weapon = id;
    }
    // 本地预测放过冲刺的帧：回放时按记录的方向重新开始冲刺
    if (frame.dash) startDash(this.local, frame.dash[0], frame.dash[1]);
    stepPlayer(this.local, { keys: frame.keys, yaw: frame.yaw, pitch: frame.pitch, aim: frame.aim }, TICK_DT);
  }

  _onSnapshot(msg) {
    if (!msg?.you) return;
    clearTimeout(this.resumeDeadline);
    const prevState = this.gameState;
    this.gameState = msg.state;
    this.mySlot = msg.you.slot ?? this.mySlot;
    this._updateNamesFromPlayers(msg.players);
    this.roomInfo = this.roomInfo || {};
    this.roomInfo.state = msg.state;
    this.roomInfo.score = msg.score;
    this.roomInfo.target = msg.target;
    this.roomInfo.seats = (msg.players || []).map((p) => ({
      slot: p.slot, name: p.name, bot: p.bot, connected: p.connected, kills: p.kills, deaths: p.deaths,
    }));
    if (this.mode !== "game" && msg.state !== "waiting") {
      const entered = this._ensureGameView(true);
      if (entered) {
        this.ui.showHud();
        if ((msg.state === "countdown" || msg.state === "live") && !this.resultsOpen) {
          this._showLockPrompt();
        }
      }
    }
    const now = performance.now() / 1000;
    this.lastSnapshot = msg;
    this.lastSnapshotAt = now;
    this.buf.push({ recv: now, now: msg.now || now, st: Number(msg.st), players: msg.players || [], you: msg.you });
    if (this.buf.length > 30) this.buf.shift();
    if (!this.offsetReady) {
      this.clockOffset = now - (msg.now || now);
      this.offsetReady = true;
    } else {
      const sample = now - (msg.now || now);
      this.clockOffset = this.clockOffset * 0.985 + sample * 0.015;
    }
    const st = Number(msg.st);
    if (Number.isFinite(st)) {
      const sample = now - st;
      this.stSamples.push(sample);
      if (this.stSamples.length > 60) this.stSamples.shift();
      let min = Infinity;
      for (const v of this.stSamples) if (v < min) min = v;
      this.stOffset = min;
      const jit = sample - min;
      this.jitterEma = this.jitterEma * 0.92 + jit * 0.08;
      this.jitterPeak = Math.max(jit, this.jitterPeak * 0.985);
      // 自适应插值延迟（参考 Source 的 cl_interp_ratio 与 Unity Netcode 的抖动缓冲）：
      // 至少 1.5 个快照间隔，再加上近期最大抖动；变大要快（防卡顿），变小要慢（防时间回跳）
      const want = clamp(SNAPSHOT_DT * 1.5 + this.jitterPeak, 0.06, 0.3);
      this.interpDelay += (want - this.interpDelay) * (want > this.interpDelay ? 0.3 : 0.02);
    }

    const you = msg.you;
    if (msg.state === "countdown") {
      if (!this.local) this._initLocalFromServer(you);
      else this._syncLocalPosition(you);
      this._syncVitals(you);
      const sec = Math.max(0, Math.ceil(msg.countdown || 0));
      if (sec !== this.lastBeep) {
        this.lastBeep = sec;
        if (sec > 0) this.audio.beep(sec <= 1);
      }
      this.persistentCenter = "countdown";
      this.ui.center(`${sec} 秒后开始`, { big: true });
      this.input.enabled = this._canControl();
    } else if (msg.state === "live") {
      if (!this.local) this._initLocalFromServer(you);
      if (prevState === "countdown") {
        this._snapLocalFromServer(you, false);
        this.persistentCenter = null;
        this.ui.center("开始！", { big: true, duration: 800 });
        this.audio.beep(true);
      }
      const wasAlive = this.local.alive;
      if (you.alive && !wasAlive) {
        this._snapLocalFromServer(you, true);
        this.audio.spawn();
        this.persistentCenter = null;
        this.ui.clearCenter();
      }
      if (!you.alive && wasAlive) {
        this.local.alive = false;
        this.local.x = you.x;
        this.local.y = you.y;
        this.local.z = you.z;
        this.local.reloadLeft = 0;
        this.local.spray = 0;
        this.visual = { x: you.x, y: you.y, z: you.z };
        this.world?.setReload(0);
      }
      this._syncVitals(you);
      if (you.alive) this._reconcile(you);
      this.input.enabled = this._canControl();
      if (you.alive) {
        if (this.persistentCenter === "death" || this.persistentCenter === "countdown") {
          this.persistentCenter = null;
          this.ui.clearCenter();
        }
      } else if (now >= this.transientUntil) {
        if (this.persistentCenter !== "death") this.persistentCenter = "death";
        this.ui.center(`重生中 ${Math.max(0, msg.you.respawn || 0).toFixed(1)}s`, { danger: true });
      }
    } else if (msg.state === "ended") {
      this.local && (this.local.alive = false);
      if (now >= this.transientUntil) this.ui.clearCenter();
    }

    this.ui.setScore(msg.score, this.mySlot, this.names, msg.target);
    this.ui.setHealth(you.alive ? you.hp : 0);
    this.ui.setPing(this.net.rtt, this.jitterEma);
    this._handleEvents(msg.events || []);
    this._updateAmmoHud(true);
    if (this.scoreboardVisible) this._renderScoreboard();

    if (msg.state === "ended" && !this.endedShown) {
      this._onEnded({ winner: msg.winner, reason: msg.reason, score: msg.score });
    }
  }

  // 结束演出（三段式，参考射击游戏常见做法）：
  // ① 最后一杀慢镜头 + 压暗停顿 ~0.9s，HUD 淡出、击杀反馈留在画面上
  // ② 胜/负大横幅展开 ~2.3s（点一下可跳过）
  // ③ 结算面板上滑，比分与战绩逐项滚动，按钮最后才可点，防止连点误触
  _onEnded(msg) {
    if (this.endedShown) return;
    this.endedShown = true;
    this.resultsOpen = true;
    this.gameState = "ended";
    this.paused = true;
    this.fallbackControl = false;
    this.input.enabled = false;
    this.input.clear();
    this.ui.showScoreboard(false);
    this.ui.setScope(false, false);
    this.lastScopeState = null;
    this.lastCrosshairOn = null;
    this.world?.setAiming(false, this.local?.weapon);
    this.input.setAimFactor(1);
    this._resetAssist();
    this._clearEndSequence();

    const win = msg.winner === this.mySlot;
    const score = msg.score || [0, 0];
    const mine = score[this.mySlot] || 0;
    const theirs = score[1 - this.mySlot] || 0;
    const left = msg.reason === "left";
    const target = this.lastSnapshot?.target || 10;
    const me = (this.lastSnapshot?.players || []).find((p) => p.slot === this.mySlot);
    const st = this.matchStats || { shots: 0, hits: 0, heads: 0, dmg: 0 };
    const result = {
      win,
      score: [mine, theirs],
      reason: left ? "对手离开了对局。" : `先到 ${target} 杀，对局结束。`,
      stats: [
        { label: "击杀", value: me?.kills ?? mine },
        { label: "死亡", value: me?.deaths ?? 0 },
        { label: "爆头", value: st.heads },
        { label: "伤害", value: st.dmg },
        { label: "命中率", value: st.shots ? Math.round((st.hits / st.shots) * 100) : 0, suffix: "%" },
      ],
    };

    const beat = left ? 0.25 : 0.9;
    this.endFx = { start: performance.now() / 1000, beat };
    document.body.classList.add("match-ending");
    document.body.classList.toggle("match-lost", !win);
    const later = (sec, fn) => this._endTimers.push(setTimeout(fn, sec * 1000));
    later(beat, () => {
      this.ui.clearCenter();
      this.persistentCenter = null;
      this.ui.showVictory({
        win,
        eyebrow: left ? "OPPONENT LEFT" : win ? "MATCH WON" : "MATCH LOST",
        title: win ? "胜利" : "败北",
        sub: win
          ? (left ? "对手撤离，仓库归你了" : `仓库已拿下 · ${mine} : ${theirs}`)
          : `差一点 · ${mine} : ${theirs}`,
      });
      this.audio.init();
      if (win) this.audio.win();
      else this.audio.lose();
      // 横幅出现后才允许跳过，避免最后一枪的点击直接把演出跳掉
      this._endSkip = (e) => {
        if (e.type === "keydown" && e.code !== "Space" && e.code !== "Enter" && e.code !== "Escape") return;
        this._showResults(result);
      };
      window.addEventListener("pointerdown", this._endSkip, true);
      window.addEventListener("keydown", this._endSkip, true);
    });
    later(beat + 2.3, () => this._showResults(result));
  }

  _showResults(result) {
    if (!this.resultsOpen || this.mode !== "game") return;
    this._clearEndSequence(false);
    this.ui.hideVictory(true);
    if (document.pointerLockElement) document.exitPointerLock();
    this.ui.showOverlay({
      eyebrow: "MATCH COMPLETE",
      title: result.win ? "胜利" : "失败",
      text: result.reason,
      score: result.score,
      stats: result.stats,
      reveal: true,
      kind: result.win ? "win" : "lose",
      primary: { label: "再来一局", onClick: () => this._rematch() },
      secondary: { label: "返回大厅", onClick: () => this._leaveMatch() },
      dismissible: false,
      reward: this.account
        ? (this.lastReward ? this._rewardText(this.lastReward) : "正在结算金币…")
        : "登录 GoutouStdio 账号后，对局可以赚金币换外观",
    });
  }

  // 清掉结束演出的定时器 / 跳过监听；full=true 时连横幅和压暗一起撤掉（开新局 / 回大厅）
  _clearEndSequence(full = true) {
    for (const t of this._endTimers || []) clearTimeout(t);
    this._endTimers = [];
    if (this._endSkip) {
      window.removeEventListener("pointerdown", this._endSkip, true);
      window.removeEventListener("keydown", this._endSkip, true);
      this._endSkip = null;
    }
    this.endFx = null;
    document.body.classList.remove("match-ending", "match-lost");
    if (full) this.ui.hideVictory(false);
  }

  _rematch() {
    if (!this.net.isOpen()) {
      this.ui.toast("连接已断开，无法开始新对局");
      return;
    }
    this.audio.ui();
    this.net.send({ t: "rematch" });
    const btn = this.ui.el.overlayPrimary;
    if (btn) {
      btn.textContent = "等待开始…";
      btn.disabled = true;
    }
    this.ui.toast("已请求再来一局，等待服务器开始…", 2400);
  }

  _leaveMatch() {
    this.audio.ui();
    if (this.net.isOpen()) this.net.send({ t: "leave" });
    this._resetToMenu();
  }

  _resetToMenu() {
    clearTimeout(this.resumeDeadline);
    this._clearEndSequence();
    if (document.pointerLockElement) document.exitPointerLock();
    this.mode = "menu";
    this.gameState = "idle";
    this.resultsOpen = false;
    this.endedShown = false;
    this.roomInfo = null;
    this.local = null;
    this.remoteView = null;
    this.history = [];
    this.buf = [];
    this.remoteRenderSt = NaN;
    this.stSamples = [];
    this.stOffset = NaN;
    this.jitterPeak = 0;
    this.offsetReady = false;
    this.seq = 0;
    this.accumulator = 0;
    this.persistentCenter = null;
    this.transientUntil = 0;
    this.scoreboardVisible = false;
    this.fallbackControl = false;
    this.input.enabled = false;
    this.paused = true;
    this.lastAimFactor = 1;
    this.lastScopeState = null;
    this.lastCrosshairOn = null;
    this.enemyVisible = false;
    this.enemyRevealUntil = 0;
    this.lastKnownEnemy = null;
    this.scanUntil = 0;
    this.ui.setScanMarker?.(null);
    this.input.clear();
    this.input.setAimFactor(1);
    this._resetAssist();
    this.ui.setScope(false, false);
    this.world?.setMode("menu");
    this.audio.setAmbient(0.45);
    this.ui.showMenu();
    this.ui.setOnline(this.net.isOpen());
    this.ui.setJoinCode("");
    if (this.autoJoinCode) {
      const code = this.autoJoinCode;
      this.autoJoinCode = null;
      this.ui.setJoinCode(code);
      this._join(code);
    }
  }

  _handleEvents(events) {
    const my = this.mySlot;
    for (const ev of events) {
      if (!ev) continue;
      if (ev.type === "shot") {
        if (ev.by === my) continue;
        const from = ev.from || [0, 0, 0];
        const dx = from[0] - this.visual.x;
        const dz = from[2] - this.visual.z;
        const dist = Math.hypot(dx, dz);
        const rightX = Math.cos(this.input.view.yaw);
        const rightZ = -Math.sin(this.input.view.yaw);
        const pan = dist > 0.1 ? clamp((dx * rightX + dz * rightZ) / dist, -1, 1) * 0.8 : 0;
        const gain = clamp(0.9 - dist / 60, 0.15, 0.8);
        this.audio.shot(ev.weapon, { pan, gain, dist });
        this._bulletWhiz(from, ev.to, rightX, rightZ);
        this.enemyRevealUntil = performance.now() / 1000 + 2.4;
        this.lastKnownEnemy = { x: from[0], z: from[2] };
        this.world?.remoteShot(
          { x: from[0], y: from[1], z: from[2] },
          { x: ev.to?.[0] ?? 0, y: ev.to?.[1] ?? 0, z: ev.to?.[2] ?? 0 },
          ev.weapon
        );
      } else if (ev.type === "ability") {
        this._onAbilityEvent(ev, my);
      } else if (ev.type === "ult_ready") {
        if (ev.by === my) this._onUltReady();
      } else if (ev.type === "hit") {
        if (ev.absorbed > 0) this._onShieldHit(ev, my);
        if (ev.by === my) {
          const head = ev.part === "head";
          if (this.matchStats) {
            this.matchStats.hits++;
            this.matchStats.dmg += ev.dmg || 0;
            if (head) this.matchStats.heads++;
          }
          this.ui.hitmarker(head);
          this.audio.hit(head);
          this.ui.damageNumber(ev.dmg, head);
          if (ev.at) {
            this.world?.impact(
              { x: ev.at[0], y: ev.at[1], z: ev.at[2] },
              { big: head, friendly: true }
            );
          }
        }
        if (ev.target === my) {
          this.ui.setHealth(ev.hp);
          if (this.local) this.local.hp = ev.hp;
          this.ui.damage();
          this.audio.hurt();
          this.world?.addShake(0.55);
          const rv = this.remoteView;
          const from = ev.from;
          if (this.local && (from || rv)) {
            const ox = from ? from[0] : rv.x;
            const oz = from ? from[2] : rv.z;
            const dx = ox - this.local.x;
            const dz = oz - this.local.z;
            const yaw = this.input.view.yaw;
            const fx = -Math.sin(yaw);
            const fz = -Math.cos(yaw);
            const rx = Math.cos(yaw);
            const rz = -Math.sin(yaw);
            const angle = Math.atan2(dx * rx + dz * rz, dx * fx + dz * fz) * 180 / Math.PI;
            this.ui.damageDirection(angle);
          }
        }
      } else if (ev.type === "kill") {
        const killer = this._nameFor(ev.by);
        const victim = this._nameFor(ev.target);
        const involves = ev.by === my || ev.target === my;
        this.ui.addKillFeed({ killer, victim, head: ev.part === "head", involvesMe: involves });
        if (ev.by === my) {
          this.ui.hitmarker(ev.part === "head", true);
          this.audio.kill();
          this.transientUntil = performance.now() / 1000 + 0.9;
          this.persistentCenter = null;
          this.ui.center(`击杀 ${victim}`, { big: true, duration: 900 });
        }
        if (ev.target === my) {
          this.audio.death();
          this.world?.addShake(0.8);
        }
      } else if (ev.type === "reload") {
        if (ev.by !== my) {
          this.audio.reloadStart();
        }
      } else if (ev.type === "reloaded") {
        if (ev.by !== my) this.audio.reloadEnd();
      } else if (ev.type === "switch") {
        if (ev.by !== my) this.audio.switchWeapon();
      } else if (ev.type === "respawn") {
        if (ev.slot === my) this.audio.spawn();
      }
    }
  }

  _nameFor(slot) {
    if (slot === this.mySlot) return "你";
    const p = this.lastSnapshot?.players?.find((x) => x.slot === slot);
    return p?.name || "对手";
  }

  _resetAssist() {
    this.assistActive = false;
    this.input.setAssistSlow(1);
    this.ui.setAssist(false, !!this.world?.scoped);
  }

  _applyAimAssist(now, dt) {
    const preset = AIM_ASSIST[this.assistMode];
    const local = this.local;
    const remote = this.remoteView;
    const engaging = this.input.aimHeld || this.input.fireHeld;
    if (!preset || !local || !local.alive || !remote || !remote.alive || !engaging ||
        !this._canControl() || this.gameState !== "live") {
      if (this.assistActive) this._resetAssist();
      else this.input.setAssistSlow(1);
      return;
    }
    const eye = eyePosition(local);
    const tx = remote.x;
    const ty = remote.y + (remote.crouch ? 0.92 : 1.26);
    const tz = remote.z;
    const dx = tx - eye.x;
    const dy = ty - eye.y;
    const dz = tz - eye.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.8 || dist > preset.maxDist) {
      this._resetAssist();
      return;
    }
    const nx = dx / dist;
    const ny = dy / dist;
    const nz = dz / dist;
    const wall = raycastMap(eye.x, eye.y, eye.z, nx, ny, nz, dist);
    if (wall < dist - 0.22) {
      this._resetAssist();
      return;
    }

    const view = this.input.view;
    const targetYaw = Math.atan2(-dx, -dz);
    const targetPitch = Math.atan2(dy, Math.hypot(dx, dz));
    const dYaw = wrapAngle(targetYaw - view.yaw);
    const dPitch = targetPitch - view.pitch;
    const err = Math.hypot(dYaw * Math.cos(view.pitch), dPitch);
    if (err > preset.cone) {
      this._resetAssist();
      return;
    }

    const prox = 1 - err / preset.cone;
    const distFactor = clamp(1 - Math.max(0, dist - preset.fullDist) / preset.falloff, 0.3, 1);
    const engage = this.input.aimHeld ? 1 : 0.55;
    const strength = preset.pull * prox * distFactor * engage;
    const k = Math.min(0.5, Math.max(0, strength * dt * 22));
    if (err > 1e-4 && k > 0) {
      view.yaw = wrapAngle(view.yaw + dYaw * k);
      view.pitch = clamp(view.pitch + dPitch * k, -1.52, 1.52);
    }
    const slow = 1 - preset.slow * prox * distFactor * (this.input.aimHeld ? 1 : 0.5);
    this.input.setAssistSlow(slow);
    if (!this.assistActive) {
      this.assistActive = true;
      this.ui.setAssist(true, !!this.world?.scoped);
    }
  }

  _step() {
    if (!this.local || !this.local.alive) return;
    const weapon = WEAPONS[this.local.weapon] || WEAPONS.rifle;
    const frame = this.input.sample(weapon.auto);
    frame.seq = ++this.seq;
    // 视角量化到 1e-4 弧度（≈0.006°，看不出来）：发出去的 JSON 短一半，且本地预测与服务器用的是同一个值
    frame.yaw = Math.round(frame.yaw * 1e4) / 1e4;
    frame.pitch = Math.round(frame.pitch * 1e4) / 1e4;
    this.localTime += TICK_DT;

    // 和服务器 applyInput 同序：先结算到点的换弹，再切枪 / 换弹 / 技能 / 移动 / 开火
    if (this.local.reloadLeft > 0) {
      this.local.reloadLeft -= TICK_DT;
      if (this.local.reloadLeft <= TIME_EPS) {
        this.local.reloadLeft = 0;
        this._localFinishReload();
      }
    }
    if (frame.slot) this._localSwitch(frame.slot);
    if (frame.reload) this._localStartReload();
    // 和服务器同序：先推进冷却，再处理本帧按下的技能
    this._tickLocalAbilities();
    if (frame.ab) frame.ab = this._localAbility(frame);

    stepPlayer(this.local, { keys: frame.keys, yaw: frame.yaw, pitch: frame.pitch, aim: frame.aim }, TICK_DT);
    this.local.yaw = frame.yaw;
    this.local.pitch = frame.pitch;

    if (frame.fire) this._localFire(frame);

    this.history.push({ seq: frame.seq, frame, after: this._snapLocalForHistory(), weapon: this._weaponForHistory() });
    if (this.history.length > 150) this.history.shift();

    // 输入每秒 30 条：只带非零字段（服务器把缺省当作 0 / false），每条从 ~130 字节降到 ~50 字节
    const msg = { t: "input", seq: frame.seq, yaw: frame.yaw, pitch: frame.pitch };
    if (frame.keys) msg.keys = frame.keys;
    if (frame.fire) msg.fire = 1;
    if (frame.reload) msg.reload = 1;
    if (frame.aim) msg.aim = 1;
    if (frame.slot) msg.slot = frame.slot;
    if (frame.ab) msg.ab = frame.ab;
    if (frame.fire && Number.isFinite(this.remoteRenderSt)) msg.rt = +this.remoteRenderSt.toFixed(4);
    this.net.send(msg);
  }

  // 本地预测施放技能：能放就立刻放（冲刺立刻位移、冷却图标立刻转），并把技能发给服务器；
  // 本地判断放不了就只给“放不了”的反馈，不发给服务器。返回要发送的技能序号（0 = 不发）。
  _localAbility(frame) {
    const id = abilityIdFromIndex(frame.ab);
    if (!id) return 0;
    const reason = abilityBlockReason(this.local, id);
    if (reason) {
      if (reason !== "lockout") {
        this.ui.pulseAbility(id, "denied");
        this.audio.abilityDenied();
        if (reason === "charging") this._toastOnce("ab-ult", `大招还没充满（${Math.floor(this.local.ult || 0)}%）`);
        else if (reason === "trail") this._toastOnce("ab-trail", "刚回溯过，稍等再用");
      }
      return 0;
    }
    const ev = activateAbility(this.local, id, { keys: frame.keys, yaw: frame.yaw });
    if (!ev) return 0;
    this.abPending[id] = frame.seq;
    this.lastLocalAbilityAt = this.lastLocalAbilityAt || Object.create(null);
    this.lastLocalAbilityAt[id] = performance.now() / 1000;
    if (id === "dash") {
      frame.dash = [this.local.fx.dashX, this.local.fx.dashZ];
      this.audio.abilityDash();
      this.world?.addShake(0.12);
      this.world?.dashKick?.();
    } else if (id === "rewind") {
      this.audio.abilityRewind();
    } else if (id === "scan") {
      this.audio.abilityScan();
    } else if (id === "overdrive") {
      this.audio.abilityOverdrive();
      this.ultCueShown = false;
      this.world?.addShake(0.18);
    }
    this.ui.pulseAbility(id, "flash");
    return ABILITIES[id].index;
  }

  _tickLocalAbilities() {
    // 客户端只推进计时（冷却、护盾 / 回血剩余时间），生命值以服务器为准
    const events = tickAbilities(this.local, TICK_DT, false);
    for (const e of events) {
      if (e.startsWith("ready:")) this.audio.abilityReady();
    }
  }

  _soundSpot(pos) {
    const dx = pos.x - this.visual.x;
    const dz = pos.z - this.visual.z;
    const dist = Math.hypot(dx, dz);
    const rightX = Math.cos(this.input.view.yaw);
    const rightZ = -Math.sin(this.input.view.yaw);
    const pan = dist > 0.1 ? clamp((dx * rightX + dz * rightZ) / dist, -1, 1) * 0.8 : 0;
    return { pan, dist, gain: clamp(1 - dist / 55, 0.15, 0.9) };
  }

  _onAbilityEvent(ev, my) {
    const sound = ABILITY_SOUNDS[ev.id];
    if (!sound) return;
    const now = performance.now() / 1000;
    if (ev.by === my) {
      // 本地预测过的已经播过音效；服务器替我们放出的（比如本地状态还没同步）才补播
      const at = this.lastLocalAbilityAt?.[ev.id] || -10;
      if (now - at > 1.5) this.audio[sound]();
      if (ev.id === "rewind" && ev.from && ev.to) {
        // 自己回溯：起点和终点各冒一团烟，位置由对账拉回（服务器为准）
        this.world?.spawnSmoke({ x: ev.from[0], y: ev.from[1] + 0.2, z: ev.from[2] }, false);
        this.world?.spawnSmoke({ x: ev.to[0], y: ev.to[1] + 0.2, z: ev.to[2] }, false);
        this.world?.dashKick?.();
      } else if (ev.id === "scan") {
        if (ev.hit) {
          this.scanUntil = now + (ev.reveal || 4);
          this.ui.toast("侦测到对手位置", 1800);
        } else {
          this._toastOnce("scan-miss", "侦测范围内没有对手");
        }
      }
      return;
    }
    const rv = this.remoteView;
    const spot = rv ? this._soundSpot(rv) : { gain: 0.5 };
    if (ev.id === "overdrive") {
      // 敌人开大：全图都能听见，并给出明确提示（参考英雄射击游戏的大招语音提示）
      this.audio.enemyUlt();
      this.ui.alert?.("对手开启超载！", "danger", 2.2);
      return;
    }
    if (ev.id === "scan") {
      if (ev.target === my && ev.hit) {
        this.audio.scanned();
        this.ui.alert?.("你被侦测了", "warn", Math.min(3, ev.reveal || 3));
      }
      return;
    }
    this.audio[sound](spot);
    if (ev.id === "dash" && rv) {
      this.world?.spawnSmoke({ x: rv.x, y: rv.y + 0.15, z: rv.z }, false);
    } else if (ev.id === "rewind" && ev.from && ev.to) {
      this.world?.spawnSmoke({ x: ev.from[0], y: ev.from[1] + 0.2, z: ev.from[2] }, false);
      this.world?.spawnSmoke({ x: ev.to[0], y: ev.to[1] + 0.2, z: ev.to[2] }, false);
    }
  }

  _onUltReady() {
    if (this.ultCueShown) return;
    this.ultCueShown = true;
    this.audio.ultReady();
    this.ui.pulseAbility("overdrive", "flash");
    this._toastOnce("ult-ready", "大招就绪，按 X 超载");
  }

  // 侦测命中后：几秒内把对手位置投到屏幕上（穿墙标记）并在小地图上实时显示。
  // 只是一个 DOM 元素的 transform，不加 draw call。
  _updateScanMarker(now, remote) {
    if (!(this.scanUntil > now) || !remote || remote.alive === false || !this.local?.alive) {
      if (this.scanMarkerOn) {
        this.scanMarkerOn = false;
        this.ui.setScanMarker?.(null);
      }
      return;
    }
    if (this.lastKnownEnemy) {
      this.lastKnownEnemy.x = remote.x;
      this.lastKnownEnemy.z = remote.z;
    } else {
      this.lastKnownEnemy = { x: remote.x, z: remote.z };
    }
    this.enemyRevealUntil = Math.max(this.enemyRevealUntil, now + 0.6);
    const pt = this.world?.projectToScreen?.(remote.x, remote.y + 1.1, remote.z);
    this.scanMarkerOn = true;
    this.ui.setScanMarker?.(pt && pt.front ? pt : null, Math.min(1, this.scanUntil - now));
  }

  _onShieldHit(ev, my) {
    if (ev.target === my) {
      if (this.local?.fx) {
        this.local.fx.shieldHp = Math.max(0, ev.sh || 0);
        if (this.local.fx.shieldHp <= 0) this.local.fx.shield = 0;
      }
      if (!(ev.sh > 0)) this.audio.shieldBreak();
      else this.audio.shieldHit(0, 0.8);
    } else if (ev.by === my) {
      const rv = this.remoteView;
      const spot = rv ? this._soundSpot(rv) : { pan: 0, gain: 0.6 };
      this.audio.shieldHit(spot.pan, Math.max(0.5, spot.gain));
    }
  }

  _toastOnce(key, message) {
    const now = performance.now() / 1000;
    this.toastAt = this.toastAt || Object.create(null);
    if (now - (this.toastAt[key] || -10) < 3) return;
    this.toastAt[key] = now;
    this.ui.toast?.(message);
  }

  _updateAbilityHud() {
    if (!this.local) return;
    const fx = this.local.fx || {};
    const states = this.abHudStates || (this.abHudStates = Object.create(null));
    for (const id of ABILITY_ORDER) {
      const st = abilityHudState(this.local, id);
      st.active = (id === "dash" && fx.dash > 0) || (id === "overdrive" && fx.od > 0);
      if (st.active && id === "overdrive") st.frac = Math.min(1, fx.od / ABILITIES.overdrive.duration);
      states[id] = st;
    }
    this.ui.setAbilities(states);
    const shield = this.local.alive && fx.shield > 0 ? fx.shieldHp : 0;
    this.ui.setShield(shield);
    this.ui.setBuffEdge(!this.local.alive ? "" : fx.od > 0 ? "overdrive" : shield > 0 ? "shield" : "");
  }

  _localSwitch(slot) {
    const id = slot === 1 ? "rifle" : slot === 2 ? "pistol" : "sniper";
    if (id === this.local.weapon) return;
    this.local.weapon = id;
    this.local.reloadLeft = 0;
    this.local.spray = 0;
    this.local.readyAt = this.localTime + 0.35;
    this.local.nextFireAt = Math.max(this.local.nextFireAt, this.local.readyAt);
    this.lastLocalSwitchAt = performance.now() / 1000;
    this.world?.setWeapon(id);
    this.audio.switchWeapon();
  }

  _localStartReload() {
    if (this.local.reloadLeft > 0) return;
    if (!timeReached(this.localTime, this.local.readyAt)) return;
    const w = WEAPONS[this.local.weapon];
    const ammo = this.local.ammo[this.local.weapon];
    if (!ammo || ammo.mag >= w.mag || ammo.reserve <= 0) return;
    this.local.reloadLeft = w.reload;
    this.local.spray = 0;
    this.audio.reloadStart();
  }

  _localFinishReload() {
    const w = WEAPONS[this.local.weapon];
    const ammo = this.local.ammo[this.local.weapon];
    if (!ammo) return;
    const take = Math.min(w.mag - ammo.mag, ammo.reserve);
    ammo.mag += take;
    ammo.reserve -= take;
    this.audio.reloadEnd();
  }

  _localFire(frame) {
    if (!this.local?.alive) return;
    const seq = frame.seq;
    const w = WEAPONS[this.local.weapon] || WEAPONS.rifle;
    // 计时判断和服务器用同一套（带容差，见 shared.js timeReached），开不开这一枪两边才一致
    if (!timeReached(this.localTime, this.local.readyAt)) return;
    if (this.local.reloadLeft > 0) return;
    const ammo = this.local.ammo[this.local.weapon];
    if (!ammo) return;
    if (ammo.mag <= 0) {
      this.audio.empty();
      this._localStartReload();
      return;
    }
    if (!timeReached(this.localTime, this.local.nextFireAt)) return;

    if (consumesAmmo(this.local)) ammo.mag--;
    this.local.nextFireAt = this.localTime + fireInterval(this.local, w);
    this.lastLocalShotAt = performance.now() / 1000;
    this.local.spray = nextSpray(this.local.spray, this.localTime, this.local.lastShotAt ?? -10);
    this.local.lastShotAt = this.localTime;

    const spread = currentSpread(this.local, this.local.weapon, this.local.spray);
    const seed = shotSeed(this.mySlot, seq, this.local.spray);
    // 用发给服务器的那组（量化过的）视角算弹道，和服务器逐位一致
    const dir = shotDirection(frame.yaw, frame.pitch, spread, seed);
    const eye = eyePosition(this.local);
    let endT = Math.min(raycastMap(eye.x, eye.y, eye.z, dir.x, dir.y, dir.z, w.range), w.range);
    let hitRemote = false;
    if (this.remoteView?.alive) {
      const hit = raycastPlayer(eye.x, eye.y, eye.z, dir.x, dir.y, dir.z, this.remoteView, endT);
      if (hit) {
        endT = hit.t;
        hitRemote = true;
      }
    }
    const end = {
      x: eye.x + dir.x * endT,
      y: eye.y + dir.y * endT,
      z: eye.z + dir.z * endT,
    };
    this.world?.localShot(end, this.local.weapon);
    if (this.matchStats) this.matchStats.shots++;
    if (!hitRemote && endT < w.range - 0.05) {
      this.world?.impact(end, { decal: true, friendly: true });
    } else if (hitRemote) {
      this.world?.impact(end, { friendly: true });
    }
    this.audio.shot(this.local.weapon, { pan: 0, gain: 1 });
    this.audio.shells(this.local.weapon);

    const kick = w.kick * (this.local.crouch ? 0.8 : 1);
    this.input.view.pitch = clamp(this.input.view.pitch + kick, -1.52, 1.52);
    this.input.view.yaw += (Math.random() - 0.5) * w.kickYaw;
    this.world?.addPunch(kick * 1.3);
  }

  _updateAmmoHud(force = false) {
    if (!this.local) return;
    const w = WEAPONS[this.local.weapon] || WEAPONS.rifle;
    const ammo = this.local.ammo[this.local.weapon] || { mag: 0, reserve: 0 };
    const reload = Math.max(0, this.local.reloadLeft || 0);
    const sig = `${w.id}|${ammo.mag}|${ammo.reserve}|${reload.toFixed(1)}`;
    if (!force && sig === this.lastHudSig) return;
    this.lastHudSig = sig;
    this.ui.setAmmo({ weapon: w, mag: ammo.mag, reserve: ammo.reserve, magSize: w.mag, reload });
    this.world?.setReload(reload);
  }

  _renderScoreboard() {
    if (!this.lastSnapshot) return;
    this.ui.setScoreboard(this.lastSnapshot.players || [], this.mySlot, this.lastSnapshot.target, this.names, this.seatMeta);
  }

  _sampleRemote(now) {
    if (!this.buf.length) return null;
    if (Number.isFinite(this.stOffset) && Number.isFinite(this.buf[this.buf.length - 1].st)) {
      return this._sampleRemoteSt(now);
    }
    const remoteSlot = 1 - this.mySlot;
    const latest = this.buf[this.buf.length - 1];
    const target = now - this.clockOffset - 0.1;
    let a = null;
    let b = null;
    for (let i = this.buf.length - 1; i >= 0; i--) {
      const snap = this.buf[i];
      if (snap.now <= target) {
        a = snap;
        b = this.buf[i + 1] || snap;
        break;
      }
    }
    if (!a) {
      a = this.buf[0];
      b = a;
    }
    const pa = a.players.find((p) => p.slot === remoteSlot);
    const pb = b.players.find((p) => p.slot === remoteSlot);
    const p0 = pa || pb;
    const p1 = pb || pa;
    if (!p0 || !p1) return null;
    const span = Math.max(0.001, (b.now - a.now));
    const t = Math.max(0, Math.min(1, (target - a.now) / span));
    // 记下画面里敌人对应的服务器模拟时间，开火时上报给服务器做精确延迟补偿。
    if (Number.isFinite(a.st) && Number.isFinite(b.st)) this.remoteRenderSt = a.st + (b.st - a.st) * t;
    let x = p0.x + (p1.x - p0.x) * t;
    let y = p0.y + (p1.y - p0.y) * t;
    let z = p0.z + (p1.z - p0.z) * t;
    if (Math.hypot(p1.x - p0.x, p1.z - p0.z) > 5) {
      x = p1.x;
      y = p1.y;
      z = p1.z;
    }
    const yaw = lerpAngle(p0.yaw, p1.yaw, t);
    const pitch = p0.pitch + (p1.pitch - p0.pitch) * t;
    return {
      slot: remoteSlot,
      name: p1.name,
      x, y, z,
      yaw,
      pitch,
      crouch: !!p1.crouch,
      aiming: !!p1.aiming,
      alive: p1.alive !== false,
      speed: p1.alive ? (p1.speed || 0) : 0,
      onGround: p1.onGround !== false,
      shield: p1.alive && p1.fx ? (p1.fx.sh || 0) : 0,
      od: p1.alive && p1.fx ? (p1.fx.od || 0) : 0,
    };
  }

  // 按服务器模拟时间插值：快照里的位置和 st 一一对应，服务器卡顿后补发的帧也能还原轨迹；
  // 偶发晚到最多外推 60ms（按快照里的速度），再晚就停在最新位置，绝不来回跳。
  _sampleRemoteSt(now) {
    const remoteSlot = 1 - this.mySlot;
    const buf = this.buf;
    const latest = buf[buf.length - 1];
    let renderSt = now - this.stOffset - this.interpDelay;
    let a = null;
    let b = null;
    let extra = 0;
    if (renderSt >= latest.st) {
      a = b = latest;
      extra = Math.min(0.06, renderSt - latest.st);
      renderSt = latest.st + extra;
    } else {
      for (let i = buf.length - 1; i >= 0; i--) {
        if (buf[i].st <= renderSt) {
          a = buf[i];
          b = buf[i + 1] || buf[i];
          break;
        }
      }
      if (!a) {
        a = b = buf[0];
        renderSt = a.st;
      }
    }
    const pa = a.players.find((p) => p.slot === remoteSlot);
    const pb = b.players.find((p) => p.slot === remoteSlot);
    const p0 = pa || pb;
    const p1 = pb || pa;
    if (!p0 || !p1) return null;
    const span = b.st - a.st;
    const t = span > 1e-6 ? clamp((renderSt - a.st) / span, 0, 1) : 1;
    let x = p0.x + (p1.x - p0.x) * t;
    let y = p0.y + (p1.y - p0.y) * t;
    let z = p0.z + (p1.z - p0.z) * t;
    if (Math.hypot(p1.x - p0.x, p1.z - p0.z) > 3 || p0.alive !== p1.alive) {
      x = p1.x;
      y = p1.y;
      z = p1.z;
    } else if (extra > 0 && p1.alive) {
      x += (p1.vx || 0) * extra;
      z += (p1.vz || 0) * extra;
    }
    this.remoteRenderSt = renderSt;
    return {
      slot: remoteSlot,
      name: p1.name,
      x, y, z,
      yaw: lerpAngle(p0.yaw, p1.yaw, t),
      pitch: p0.pitch + (p1.pitch - p0.pitch) * t,
      crouch: !!p1.crouch,
      aiming: !!p1.aiming,
      alive: p1.alive !== false,
      speed: p1.alive ? (p1.speed || 0) : 0,
      onGround: p1.onGround !== false,
    };
  }

  _startLoop() {
    requestAnimationFrame(this._frame);
  }

  _frame(tsMs) {
    requestAnimationFrame(this._frame);
    const now = tsMs / 1000;
    let dt = now - this.lastFrame;
    this.lastFrame = now;
    if (!Number.isFinite(dt) || dt < 0) dt = 0;
    dt = Math.min(dt, 0.05);
    // 结束演出的慢镜头：停顿阶段画面时间 ×0.3，之后约 0.8s 内恢复正常（只影响画面，不影响网络）
    let wdt = dt;
    if (this.endFx) {
      const t = now - this.endFx.start;
      wdt = dt * (t < this.endFx.beat ? 0.3 : Math.min(1, 0.3 + (t - this.endFx.beat) * 0.9));
    }

    this.world?.update(wdt);

    if (this.mode === "game") {
      let remote = null;
      if (this.local) {
        remote = this._sampleRemote(now);
        this.remoteView = remote;
        if (this.gameState === "live") this._applyAimAssist(now, dt);
      }
      if (this.gameState === "live" && this.local?.alive) {
        this.accumulator += dt;
        let steps = 0;
        while (this.accumulator >= TICK_DT && steps < 5) {
          this._step();
          this.accumulator -= TICK_DT;
          steps++;
        }
      } else {
        this.accumulator = 0;
        if (this.gameState !== "live") this._resetAssist();
      }

      if (this.local) {
        const dx = this.local.x - this.visual.x;
        const dy = this.local.y - this.visual.y;
        const dz = this.local.z - this.visual.z;
        if (Math.hypot(dx, dy, dz) > 4) {
          this.visual.x = this.local.x;
          this.visual.y = this.local.y;
          this.visual.z = this.local.z;
        } else {
          const k = 1 - Math.exp(-24 * dt);
          this.visual.x += dx * k;
          this.visual.y += dy * k;
          this.visual.z += dz * k;
        }
        const weaponId = this.local.weapon || "rifle";
        const aiming = this._canControl() && this.input.aimHeld && this.local.alive;
        this.world?.setAiming(aiming, weaponId);
        const aimFactor = aiming ? (weaponId === "sniper" ? 0.38 : 0.72) : 1;
        if (aimFactor !== this.lastAimFactor) {
          this.lastAimFactor = aimFactor;
          this.input.setAimFactor(aimFactor);
        }
        this.world?.setRemote(remote, wdt);
        this.world?.updateCamera(this.visual, this.input.view, this.local, wdt);
        this._updateScanMarker(now, remote);
        this.world?.setReload(this.local.reloadLeft || 0);
        const scoped = !!this.world?.scoped && aiming;
        const adsDot = aiming && weaponId !== "sniper";
        const scopeState = `${scoped}|${adsDot}`;
        if (scopeState !== this.lastScopeState) {
          this.lastScopeState = scopeState;
          this.ui.setScope(scoped, adsDot);
        }
        if (this.assistActive) this.ui.setAssist(true, scoped);
        const spread = currentSpread(this.local, this.local.weapon, this.local.spray);
        this.ui.setCrosshair(spread);
        const crosshairOn = this.local.alive && !aiming;
        if (crosshairOn !== this.lastCrosshairOn) {
          this.lastCrosshairOn = crosshairOn;
          this.ui.el.crosshair.style.opacity = crosshairOn ? "1" : "0";
        }
        this.minimapAcc += dt;
        if (this.minimapAcc >= 0.09) {
          this.minimapAcc = 0;
          this._updateMinimap(now, remote);
        }
        this._footsteps(dt, remote);
      }
    }

    this._updateAmmoHud();
    this._updateAbilityHud();
    if (this.touchMode) this.touch.sync();
    if (this.input.scoreHeld && this.mode === "game" && this.gameState === "live" && !this.resultsOpen) {
      if (!this.scoreboardVisible) {
        this.scoreboardVisible = true;
        this.ui.showScoreboard(true);
      }
      this._renderScoreboard();
    } else if (this.scoreboardVisible) {
      this.scoreboardVisible = false;
      this.ui.showScoreboard(false);
    }

    this.world?.render();
  }

  _updateMinimap(now, remote) {
    if (!this.local) return;
    let visible = false;
    if (this.gameState === "live" && remote && remote.alive) {
      const eye = eyePosition(this.local);
      const re = eyePosition(remote);
      const dx = re.x - eye.x;
      const dy = re.y - eye.y;
      const dz = re.z - eye.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 0.2 && dist < 95) {
        const hit = raycastMap(eye.x, eye.y, eye.z, dx / dist, dy / dist, dz / dist, dist);
        const los = hit >= dist - 0.2;
        const fx = -Math.sin(this.input.view.yaw);
        const fz = -Math.cos(this.input.view.yaw);
        const horiz = Math.hypot(dx, dz) || 1;
        const dot = (dx * fx + dz * fz) / horiz;
        visible = los && dot > 0.38;
      }
      if (visible) {
        this.lastKnownEnemy = { x: remote.x, z: remote.z };
        this.enemyRevealUntil = Math.max(this.enemyRevealUntil, now + 0.5);
      }
    }
    this.enemyVisible = visible;
    const revealed = this.enemyRevealUntil > now ? Math.min(1, (this.enemyRevealUntil - now) / 2.4) : 0;
    this.minimap.update(
      { x: this.local.x, z: this.local.z, yaw: this.input.view.yaw, alive: this.local.alive },
      remote ? { x: remote.x, z: remote.z, alive: remote.alive } : null,
      { visible, revealed, lastKnown: this.lastKnownEnemy },
      0.09
    );
  }

  // 敌人的子弹从身边擦过时播放"嗖"一声：算自己眼睛到弹道线段的最近距离，
  // 0.5~3 米之间且最近点不在弹道终点（终点在身上说明是命中，有受伤音效）。
  _bulletWhiz(from, to, rightX, rightZ) {
    if (!this.local?.alive || !to) return;
    const eye = eyePosition(this.local);
    const ax = from[0], ay = from[1], az = from[2];
    const bx = to[0] - ax, by = to[1] - ay, bz = to[2] - az;
    const len2 = bx * bx + by * by + bz * bz;
    if (len2 < 1) return;
    const t = ((eye.x - ax) * bx + (eye.y - ay) * by + (eye.z - az) * bz) / len2;
    if (t <= 0.05 || t >= 0.97) return;
    const px = ax + bx * t - eye.x;
    const py = ay + by * t - eye.y;
    const pz = az + bz * t - eye.z;
    const d = Math.hypot(px, py, pz);
    if (d < 0.5 || d > 3) return;
    const pan = clamp((px * rightX + pz * rightZ) / d, -1, 1) * 0.85;
    this.audio.whiz(pan, clamp(0.16 - d * 0.04, 0.04, 0.14));
  }

  _footsteps(dt, remote) {
    if (!this.local?.alive) return;
    const speed = this.local.speed || 0;
    const ground = !!this.local.onGround;
    if (this.wasOnGround !== undefined && !this.paused) {
      if (this.wasOnGround && !ground && (this.local.vy || 0) > 1) {
        this.audio.jump();
        this.airTime = 0;
      } else if (!this.wasOnGround && ground && (this.airTime || 0) > 0.22) {
        this.audio.land(clamp(0.05 + this.airTime * 0.12, 0.06, 0.16));
      }
    }
    this.airTime = ground ? 0 : (this.airTime || 0) + dt;
    this.wasOnGround = ground;
    if (this.local.onGround && speed > 1.6 && !this.paused) {
      this.footstepAcc += dt * speed;
      const threshold = this.local.crouch ? 3.4 : 2.15;
      if (this.footstepAcc > threshold) {
        this.footstepAcc = 0;
        this.audio.footstep(0, this.local.crouch ? 0.025 : 0.07);
      }
    } else {
      this.footstepAcc = Math.max(0, this.footstepAcc - dt * 2);
    }

    if (remote && remote.alive && remote.speed > 2.2 && remote.onGround) {
      const now = performance.now() / 1000;
      if (now - this.remoteStepAt > 0.34) {
        this.remoteStepAt = now;
        const dx = remote.x - this.visual.x;
        const dz = remote.z - this.visual.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 18) {
          const rightX = Math.cos(this.input.view.yaw);
          const rightZ = -Math.sin(this.input.view.yaw);
          const pan = clamp((dx * rightX + dz * rightZ) / Math.max(0.2, dist), -1, 1);
          this.audio.footstep(pan, clamp(0.14 - dist / 180, 0.01, 0.12));
        }
      }
    }
  }
}

const game = new Game();
window.__gs = game;
