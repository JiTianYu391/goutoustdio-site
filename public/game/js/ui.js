// DOM HUD / 菜单 / 房间 / 结算面板。所有用户名字都通过 textContent 写入。

export class UI {
  constructor() {
    const $ = (id) => document.getElementById(id);
    this.$ = $;
    this.el = {
      boot: $("boot"),
      bootStatus: $("boot-status"),
      bootRetry: $("boot-retry"),
      menu: $("menu"),
      nameInput: $("name-input"),
      joinForm: $("join-form"),
      joinCode: $("join-code"),
      room: $("room"),
      roomCode: $("room-code"),
      roomStatus: $("room-status"),
      roomSeats: $("room-seats"),
      roomCountdown: $("room-countdown"),
      hud: $("hud"),
      minimap: $("minimap"),
      scope: $("scope"),
      adsDot: $("ads-dot"),
      damageDir: $("damage-dir"),
      damageNumbers: $("damage-numbers"),
      scoreYou: $("score-you"),
      scoreThem: $("score-them"),
      nameYou: $("name-you"),
      nameThem: $("name-them"),
      scoreTarget: $("score-target"),
      scoreFillYou: $("score-fill-you"),
      scoreFillThem: $("score-fill-them"),
      pingLabel: $("ping-label"),
      qualityLabel: $("quality-label"),
      killfeed: $("killfeed"),
      crosshair: $("crosshair"),
      hitmarker: $("hitmarker"),
      hpValue: $("hp-value"),
      hpFill: $("hp-fill"),
      weaponName: $("weapon-name"),
      ammoMag: $("ammo-mag"),
      ammoReserve: $("ammo-reserve"),
      ammoFill: $("ammo-fill"),
      reloadLabel: $("reload-label"),
      centerStatus: $("center-status"),
      damageFlash: $("damage-flash"),
      lowHp: $("low-hp"),
      scoreboard: $("scoreboard"),
      scoreboardRows: $("scoreboard-rows"),
      scoreboardTarget: $("scoreboard-target"),
      hintBar: $("hint-bar"),
      overlay: $("overlay"),
      overlayPanel: $("overlay-panel"),
      overlayEyebrow: $("overlay-eyebrow"),
      overlayTitle: $("overlay-title"),
      overlayText: $("overlay-text"),
      overlayScore: $("overlay-score"),
      overlayStats: $("overlay-stats"),
      overlayReward: $("overlay-reward"),
      victory: $("victory"),
      victoryEyebrow: $("victory-eyebrow"),
      victoryTitle: $("victory-title"),
      victorySub: $("victory-sub"),
      overlayPrimary: $("btn-overlay-primary"),
      overlaySecondary: $("btn-overlay-secondary"),
      toastStack: $("toast-stack"),
      menuButtons: [ $("btn-quick"), $("btn-create"), $("btn-practice") ],
      weaponSlots: Array.from(document.querySelectorAll("#weapon-slots [data-slot]")),
      menuFoot: $("menu-foot"),
      abilities: $("abilities"),
      shieldValue: $("shield-value"),
      shieldFill: $("shield-fill"),
      shieldEdge: $("shield-edge"),
      scanMarker: $("scan-marker"),
      abAlert: $("ab-alert"),
    };
    // 技能栏每格的元素只查一次
    this.abSlots = new Map();
    for (const btn of this.el.abilities?.querySelectorAll(".ab") || []) {
      this.abSlots.set(btn.dataset.id, {
        btn,
        cd: btn.querySelector(".ab-cd"),
        ch: btn.querySelector(".ab-ch"),
      });
    }
    // HUD 写入缓存：快照 30Hz、渲染每帧都会调用 setter，值没变就不碰 DOM，
    // 避免无谓的样式重算 / 重排（移动端和集显上很明显）。
    this._cache = Object.create(null);
    this.touchMode = false;
    this._revealTimers = [];
    this.reducedMotion = !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    this.centerTimer = 0;
    this.damageTimer = 0;
    this.hitTimer = 0;
    this.settings = { sens: 1, fov: 82, quality: "auto", volume: 0.6, assist: "standard" };
    this.onSetting = null;
    this._bindSettings();
  }

  _bindSettings() {
    const pairs = {
      sens: ["set-sens", "set-sens-2"],
      fov: ["set-fov", "set-fov-2"],
      quality: ["set-quality", "set-quality-2"],
      volume: ["set-volume", "set-volume-2"],
      assist: ["set-assist", "set-assist-2"],
    };
    this._settingsPairs = pairs;
    for (const [key, ids] of Object.entries(pairs)) {
      for (const id of ids) {
        const el = this.$(id);
        if (!el) continue;
        const handler = () => {
          const value = (key === "quality" || key === "assist") ? el.value : Number(el.value);
          this._applySetting(key, value);
          if (this.onSetting) this.onSetting(key, this.settings[key]);
        };
        el.addEventListener("input", handler);
        el.addEventListener("change", handler);
      }
    }
  }

  _applySetting(key, value) {
    this.settings[key] = value;
    for (const id of this._settingsPairs[key] || []) {
      const el = this.$(id);
      if (!el) continue;
      if (String(el.value) !== String(value)) el.value = value;
    }
  }

  setSettings(values) {
    for (const key of ["sens", "fov", "quality", "volume", "assist"]) {
      if (values[key] !== undefined) this._applySetting(key, values[key]);
    }
  }

  onSettingChange(fn) {
    this.onSetting = fn;
  }

  // ---------- 屏幕 ----------
  showBoot(message) {
    this.el.boot.classList.remove("hidden");
    this.el.menu.classList.add("hidden");
    this.el.room.classList.add("hidden");
    this.el.bootRetry.classList.add("hidden");
    if (message) this.el.bootStatus.textContent = message;
  }

  bootError(message) {
    this.el.boot.classList.remove("hidden");
    this.el.menu.classList.add("hidden");
    this.el.room.classList.add("hidden");
    this.el.bootStatus.textContent = message;
    this.el.bootRetry.classList.remove("hidden");
  }

  onRetry(fn) {
    this.el.bootRetry.addEventListener("click", fn);
  }

  hideBoot() {
    this.el.boot.classList.add("hidden");
    this.el.menu.classList.add("hidden");
  }

  showMenu() {
    this.el.boot.classList.add("hidden");
    this.el.room.classList.add("hidden");
    this.el.menu.classList.remove("hidden");
    this.hideHud();
    this.hideOverlay();
    this._clearKillfeed();
  }

  showRoom(info) {
    this.el.boot.classList.add("hidden");
    this.el.menu.classList.add("hidden");
    this.el.room.classList.remove("hidden");
    this.hideHud();
    this.hideOverlay();
    this.setRoom(info);
  }

  hideRoom() {
    this.el.room.classList.add("hidden");
  }

  setRoom(info) {
    if (!info) return;
    this.el.roomCode.textContent = info.code || "-----";
    const humans = (info.seats || []).filter((s) => s && !s.bot).length;
    let status = "正在准备房间…";
    if (info.state === "countdown") status = "对手已就位，准备开始";
    else if (info.state === "live") status = "对局进行中";
    else if (info.state === "ended") status = "对局已结束";
    else if (info.practice) status = "单人练习 · 机器人陪练";
    else if (humans >= 2) status = "双方已就位";
    else if (humans === 1) status = "等待对手加入…";
    this.el.roomStatus.textContent = status;

    this.el.roomSeats.replaceChildren();
    for (let i = 0; i < 2; i++) {
      const seat = (info.seats || [])[i];
      const card = document.createElement("div");
      const isYou = info.youSlot === i;
      card.className = "seat" + (isYou ? " you" : "") + (!seat ? " empty" : "");
      const name = document.createElement("span");
      name.className = "seat-name";
      name.textContent = seat ? seat.name : "等待加入";
      if (seat?.account) {
        const v = document.createElement("span");
        v.className = "sb-verified";
        v.title = "GoutouStdio 账号";
        v.textContent = "✓";
        name.appendChild(v);
      }
      if (seat?.title) {
        const t = document.createElement("span");
        t.className = "sb-title";
        t.textContent = seat.title;
        name.appendChild(t);
      }
      const tag = document.createElement("span");
      tag.className = "seat-tag";
      if (!seat) tag.textContent = "空位";
      else if (seat.bot) tag.textContent = "机器人";
      else if (seat.connected === false) tag.textContent = "断线重连中…";
      else tag.textContent = isYou ? "你 · 已就位" : "已就位";
      if (seat && seat.connected !== false && !seat.bot) tag.classList.add("seat-ready");
      card.appendChild(name);
      card.appendChild(tag);
      this.el.roomSeats.appendChild(card);
      if (i === 0) {
        const vs = document.createElement("div");
        vs.className = "vs";
        vs.textContent = "VS";
        this.el.roomSeats.appendChild(vs);
      }
    }

    if (info.state === "countdown") {
      const n = Math.max(0, Math.ceil(info.countdown || 0));
      this.el.roomCountdown.textContent = `${n} 秒后进入战场`;
    } else if (info.state === "waiting") {
      this.el.roomCountdown.textContent = info.practice ? "" : "把房间码发给对手";
    } else {
      this.el.roomCountdown.textContent = "";
    }
  }

  // ---------- HUD ----------
  showHud() {
    this.el.hud.classList.remove("hidden");
    this.el.hud.setAttribute("aria-hidden", "false");
  }

  hideHud() {
    this.el.hud.classList.add("hidden");
    this.el.hud.setAttribute("aria-hidden", "true");
    this._cache = Object.create(null);
    this.el.scope.classList.remove("on", "assist");
    this.el.adsDot.classList.remove("on", "assist");
    this.el.crosshair.classList.remove("assist");
    this.el.damageDir.classList.remove("on");
    this.el.damageNumbers.replaceChildren();
    this.el.scoreboard.classList.add("hidden");
    this.el.centerStatus.classList.remove("on", "big", "danger");
    this.el.lowHp.classList.remove("on");
    this.el.damageFlash.classList.remove("on");
  }

  _changed(key, value) {
    if (this._cache[key] === value) return false;
    this._cache[key] = value;
    return true;
  }

  setTouchMode(on) {
    this.touchMode = !!on;
    this._cache.ammo = undefined;
    if (this.el.hintBar) {
      this.el.hintBar.textContent = on
        ? "左侧拖动移动 · 右侧滑动转视角 · 开火键可边按边瞄"
        : "WASD 移动 · 左键开火 · 右键开镜 · R 换弹 · 1/2/3 换枪 · Ctrl 蹲 · Space 跳 · Tab 计分板";
    }
    if (this.el.menuFoot) {
      this.el.menuFoot.textContent = on
        ? "已切换为触屏操作 · 建议横屏 + 全屏 · 好友各开一个窗口即可对局"
        : "键鼠或触屏均可 · 推荐 Chrome / Edge · 好友各开一个窗口即可对局";
    }
  }

  setScore(score, mySlot, names, target) {
    const a = score?.[mySlot] || 0;
    const b = score?.[1 - mySlot] || 0;
    if (!this._changed("score", `${a}|${b}|${names?.you}|${names?.them}|${target}`)) return;
    this.el.scoreYou.textContent = a;
    this.el.scoreThem.textContent = b;
    this.el.nameYou.textContent = names?.you || "你";
    this.el.nameThem.textContent = names?.them || "对手";
    this.el.scoreTarget.textContent = target || 10;
    this.el.scoreboardTarget.textContent = target || 10;
    const max = Math.max(1, target || 10);
    this.el.scoreFillYou.style.width = `${Math.min(100, (a / max) * 100)}%`;
    this.el.scoreFillThem.style.width = `${Math.min(100, (b / max) * 100)}%`;
  }

  setHealth(hp) {
    const v = Math.max(0, Math.round(hp || 0));
    if (!this._changed("hp", v)) return;
    this.el.hpValue.textContent = v;
    this.el.hpFill.style.width = `${Math.min(100, v)}%`;
    this.el.hpFill.classList.toggle("low", v <= 30);
    this.el.hpValue.classList.toggle("low", v <= 30);
    this.el.lowHp.classList.toggle("on", v > 0 && v <= 30);
  }

  /**
   * 技能栏。states: { id: { ready, charges, max, left, frac, active } }。
   * 每帧都会调用，按 0.1 秒精度比对缓存，冷却中每格每秒最多改 10 次 DOM。
   */
  setAbilities(states) {
    for (const [id, slot] of this.abSlots) {
      const st = states[id];
      if (!st) continue;
      const b = slot.btn;
      if (st.ultimate) {
        // 大招：环形显示充能百分比；开启后显示剩余时间
        const sig = `u|${st.percent}|${st.ready ? 1 : 0}|${st.active ? st.frac.toFixed(2) : ""}`;
        if (!this._changed(`ab:${id}`, sig)) continue;
        b.classList.toggle("ready", st.ready);
        b.classList.toggle("active", !!st.active);
        b.classList.toggle("empty", !st.ready && !st.active);
        b.style.setProperty("--p", st.frac.toFixed(3));
        slot.cd.textContent = st.ready || st.active ? "" : `${st.percent}%`;
        continue;
      }
      const cooling = st.left > 0;
      const sig = `${st.charges}|${cooling ? st.left.toFixed(1) : ""}|${st.active ? 1 : 0}`;
      if (!this._changed(`ab:${id}`, sig)) continue;
      b.classList.toggle("cooling", cooling && !st.ready);
      b.classList.toggle("recharging", cooling && st.ready);
      b.classList.toggle("empty", !st.ready);
      b.classList.toggle("ready", st.ready && !st.active);
      b.classList.toggle("active", !!st.active);
      b.style.setProperty("--p", cooling ? st.frac.toFixed(3) : "1");
      slot.cd.textContent = cooling && !st.ready ? Math.ceil(st.left).toString() : "";
      slot.ch.textContent = st.max > 1 ? String(st.charges) : "";
    }
  }

  /** 侦测命中时的穿墙标记。pt = {x, y}（屏幕像素）或 null 隐藏。 */
  setScanMarker(pt, alpha = 1) {
    const el = this.el.scanMarker;
    if (!el) return;
    if (!pt) {
      if (this._changed("scanMarker", "")) el.classList.remove("on");
      return;
    }
    if (this._changed("scanMarker", "on")) el.classList.add("on");
    el.style.transform = `translate3d(${pt.x.toFixed(1)}px, ${pt.y.toFixed(1)}px, 0)`;
    el.style.opacity = alpha >= 1 ? "" : alpha.toFixed(2);
  }

  /** 技能相关的醒目提示（敌人开大、被侦测）。kind = "warn" / "danger" */
  alert(text, kind = "warn", seconds = 2) {
    const el = this.el.abAlert;
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("danger", kind === "danger");
    el.classList.add("on");
    clearTimeout(this._alertTimer);
    this._alertTimer = setTimeout(() => el.classList.remove("on"), Math.max(0.5, seconds) * 1000);
  }

  /** 技能按键反馈：kind = "flash"（放出）/ "denied"（冷却中按了） */
  pulseAbility(id, kind = "flash") {
    const slot = this.abSlots.get(id);
    if (!slot) return;
    const b = slot.btn;
    b.classList.remove("flash", "denied");
    // 强制重启动画：读一次布局属性。只在按键时发生，不在每帧里。
    void b.offsetWidth;
    b.classList.add(kind);
  }

  setShield(value) {
    const v = Math.max(0, Math.round(value || 0));
    if (!this._changed("shield", v)) return;
    if (this.el.shieldValue) this.el.shieldValue.textContent = v > 0 ? `+${v}` : "";
    if (this.el.shieldFill) this.el.shieldFill.style.width = `${Math.min(100, v)}%`;
  }

  /** 屏幕边缘提示：mode = "overdrive" / "shield" / "" */
  setBuffEdge(mode) {
    if (!this._changed("buffEdge", mode)) return;
    const el = this.el.shieldEdge;
    if (!el) return;
    el.classList.toggle("on", mode === "shield");
    el.classList.toggle("overdrive", mode === "overdrive");
  }

  setAmmo({ weapon, mag, reserve, magSize, reload }) {
    const sig = `${weapon?.id}|${mag | 0}|${reserve | 0}|${(reload || 0).toFixed(1)}`;
    if (!this._changed("ammo", sig)) return;
    const slot = weapon?.slot || 1;
    for (const el of this.el.weaponSlots) el.classList.toggle("on", Number(el.dataset.slot) === slot);
    const rKey = this.touchMode ? "点换弹" : "R 换弹";
    this.el.weaponName.textContent = weapon?.name || "AR-15";
    this.el.ammoMag.textContent = Math.max(0, mag | 0);
    this.el.ammoReserve.textContent = Math.max(0, reserve | 0);
    const size = Math.max(1, magSize || 30);
    this.el.ammoFill.style.width = `${Math.min(100, ((mag | 0) / size) * 100)}%`;
    if (reload > 0) {
      this.el.reloadLabel.textContent = `换弹中 ${reload.toFixed(1)}s`;
      this.el.reloadLabel.className = "reload-label on";
    } else if ((mag | 0) <= 0) {
      this.el.reloadLabel.textContent = `弹匣已空 · ${rKey}`;
      this.el.reloadLabel.className = "reload-label warn";
    } else if ((mag | 0) <= 5) {
      this.el.reloadLabel.textContent = rKey;
      this.el.reloadLabel.className = "reload-label warn";
    } else {
      this.el.reloadLabel.className = "reload-label";
      this.el.reloadLabel.textContent = rKey;
    }
  }

  setCrosshair(spread) {
    const gap = Math.max(3, Math.min(42, 4 + (spread || 0) * 820));
    // 每帧调用：只有变化超过半像素才写 CSS 变量，静止时不触发样式重算。
    const q = Math.round(gap * 2) / 2;
    if (!this._changed("gap", q)) return;
    this.el.crosshair.style.setProperty("--gap", `${q}px`);
  }

  hitmarker(head, kill = false) {
    const el = this.el.hitmarker;
    el.classList.remove("show", "head", "kill");
    // 强制重排以便连续命中也能重播动画
    void el.offsetWidth;
    el.classList.add("show");
    if (head) el.classList.add("head");
    if (kill) el.classList.add("kill");
    clearTimeout(this.hitTimer);
    this.hitTimer = setTimeout(() => el.classList.remove("show", "head", "kill"), 260);
  }

  setScope(scopeOn, adsOn) {
    this.el.scope.classList.toggle("on", !!scopeOn);
    this.el.adsDot.classList.toggle("on", !!adsOn);
  }

  setAssist(active, scoped = false) {
    if (!this._changed("assist", `${!!active}|${!!scoped}`)) return;
    this.el.crosshair.classList.toggle("assist", !!active && !scoped);
    this.el.adsDot.classList.toggle("assist", !!active && !scoped);
    this.el.scope.classList.toggle("assist", !!active && scoped);
  }

  damageDirection(angleDeg) {
    const el = this.el.damageDir;
    el.style.setProperty("--a", `${Math.round(angleDeg)}deg`);
    el.classList.add("on");
    clearTimeout(this.damageDirTimer);
    this.damageDirTimer = setTimeout(() => el.classList.remove("on"), 820);
  }

  damageNumber(dmg, head = false, kill = false) {
    const el = document.createElement("div");
    el.className = "dmg-num" + (head ? " head" : "") + (kill ? " kill" : "");
    el.textContent = `${Math.round(dmg)}`;
    el.style.marginLeft = `${(Math.random() - 0.5) * 96}px`;
    el.style.marginTop = `${(Math.random() - 0.5) * 26}px`;
    this.el.damageNumbers.appendChild(el);
    setTimeout(() => el.remove(), 950);
  }

  addKillFeed({ killer, victim, head, involvesMe }) {
    const item = document.createElement("div");
    item.className = "feed-item" + (involvesMe ? " involves" : "");
    const k = document.createElement("b");
    k.className = "killer";
    k.textContent = killer || "？";
    const verb = document.createElement("span");
    verb.textContent = "击杀";
    const v = document.createElement("b");
    v.className = "victim";
    v.textContent = victim || "？";
    item.appendChild(k);
    item.appendChild(verb);
    item.appendChild(v);
    if (head) {
      const hs = document.createElement("span");
      hs.className = "hs";
      hs.textContent = "爆头";
      item.appendChild(hs);
    }
    this.el.killfeed.appendChild(item);
    while (this.el.killfeed.children.length > 5) this.el.killfeed.firstChild.remove();
    setTimeout(() => {
      item.style.opacity = "0";
      item.style.transition = "opacity 240ms ease";
      setTimeout(() => item.remove(), 260);
    }, 5200);
  }

  _clearKillfeed() {
    this.el.killfeed.replaceChildren();
  }

  center(text, { big = false, danger = false, duration = 0 } = {}) {
    const el = this.el.centerStatus;
    el.textContent = text || "";
    el.classList.toggle("on", !!text);
    el.classList.toggle("big", !!big);
    el.classList.toggle("danger", !!danger);
    clearTimeout(this.centerTimer);
    if (text && duration > 0) {
      this.centerTimer = setTimeout(() => this.clearCenter(), duration);
    }
  }

  clearCenter() {
    this.el.centerStatus.classList.remove("on", "big", "danger");
  }

  damage() {
    const el = this.el.damageFlash;
    el.classList.add("on");
    clearTimeout(this.damageTimer);
    this.damageTimer = setTimeout(() => el.classList.remove("on"), 130);
  }

  // 延迟 + 快照抖动（类似 Source 的 net_graph）：抖动大说明服务器卡或网络不稳
  setPing(rtt, jitter = 0) {
    const ms = Math.max(0, Math.round((rtt || 0) * 1000));
    const jm = Math.max(0, Math.round((jitter || 0) * 1000));
    if (!this._changed("ping", `${ms}|${jm}`)) return;
    this.el.pingLabel.textContent = jm >= 3 ? `${ms} ms ±${jm}` : `${ms} ms`;
    this.el.pingLabel.title = "延迟 ± 服务器快照抖动";
    this.el.pingLabel.style.color = ms < 80 ? "#a8d08d" : ms < 160 ? "#f2c14e" : "#ff6b57";
  }

  setQualityLabel(text) {
    this.el.qualityLabel.textContent = text || "自动";
  }

  setScoreboard(players, mySlot, target, names, meta = []) {
    const wrap = this.el.scoreboardRows;
    wrap.replaceChildren();
    for (const p of players || []) {
      if (!p) continue;
      const row = document.createElement("div");
      row.className = "sb-row" + (p.slot === mySlot ? " you" : " them");
      const name = document.createElement("span");
      name.className = "sb-name";
      const dot = document.createElement("i");
      dot.className = "dot";
      name.appendChild(dot);
      const label = document.createElement("span");
      label.textContent = p.slot === mySlot ? `${p.name}（你）` : p.name;
      name.appendChild(label);
      const m = meta[p.slot];
      if (m?.account) {
        const v = document.createElement("span");
        v.className = "sb-verified";
        v.title = "GoutouStdio 账号";
        v.textContent = "✓";
        name.appendChild(v);
      }
      if (m?.title) {
        const t = document.createElement("span");
        t.className = "sb-title";
        t.textContent = m.title;
        name.appendChild(t);
      }
      if (p.bot) {
        const bot = document.createElement("span");
        bot.className = "sb-bot";
        bot.textContent = "BOT";
        name.appendChild(bot);
      }
      if (p.connected === false) {
        const off = document.createElement("span");
        off.className = "sb-bot";
        off.textContent = "离线";
        name.appendChild(off);
      }
      const k = document.createElement("span");
      k.textContent = p.kills ?? 0;
      const d = document.createElement("span");
      d.textContent = p.deaths ?? 0;
      const ping = document.createElement("span");
      ping.textContent = p.slot === mySlot ? "本机" : "-";
      row.append(name, k, d, ping);
      wrap.appendChild(row);
    }
    this.el.scoreboardTarget.textContent = target || 10;
    if (names?.you) {
      // 名字已经包含在 players 里，这里不需要额外处理
    }
  }

  showScoreboard(on) {
    this.el.scoreboard.classList.toggle("hidden", !on);
  }

  // ---------- 覆盖层 ----------
  // ---------- 胜负横幅 ----------
  showVictory({ win, eyebrow, title, sub }) {
    const el = this.el.victory;
    if (!el) return;
    this.el.victoryEyebrow.textContent = eyebrow || "";
    this.el.victoryTitle.textContent = title || "";
    this.el.victorySub.textContent = sub || "";
    el.className = `victory ${win ? "win" : "lose"}`;
    void el.offsetWidth; // 重新触发入场动画
    el.classList.add("on");
  }

  hideVictory(animated = true) {
    const el = this.el.victory;
    if (!el || el.classList.contains("hidden")) return;
    if (!animated || this.reducedMotion) {
      el.className = "victory hidden";
      return;
    }
    el.classList.add("out");
    setTimeout(() => { if (el.classList.contains("out")) el.className = "victory hidden"; }, 360);
  }

  _clearReveal() {
    for (const t of this._revealTimers) clearTimeout(t);
    this._revealTimers = [];
  }

  // 数字从 0 滚到目标值（ease-out），减弱动态效果时直接显示
  _countUp(el, to, { suffix = "", delay = 0, dur = 650 } = {}) {
    const target = Math.max(0, Math.round(Number(to) || 0));
    if (this.reducedMotion || target === 0) {
      el.textContent = `${target}${suffix}`;
      return;
    }
    el.textContent = `0${suffix}`;
    this._revealTimers.push(setTimeout(() => {
      const t0 = performance.now();
      const tick = (now) => {
        const k = Math.min(1, (now - t0) / dur);
        const e = 1 - Math.pow(1 - k, 3);
        el.textContent = `${Math.round(target * e)}${suffix}`;
        if (k < 1 && el.isConnected) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, delay));
  }

  showOverlay({ eyebrow = "", title = "", text = "", score = null, stats = null, reveal = false, primary = null, secondary = null, kind = "", dismissible = true, reward = "" } = {}) {
    this.setReward(reward);
    const { overlay, overlayPanel, overlayEyebrow, overlayTitle, overlayText, overlayScore, overlayStats } = this.el;
    this._clearReveal();
    overlay.classList.remove("hidden");
    overlay.classList.toggle("reveal", !!reveal && !this.reducedMotion);
    overlay.classList.toggle("ready", !reveal || this.reducedMotion);
    if (reveal && !this.reducedMotion) {
      void overlay.offsetWidth;
      this._revealTimers.push(setTimeout(() => overlay.classList.add("ready"), 1100));
    }
    overlayPanel.className = "overlay-panel" + (kind ? ` ${kind}` : "");
    overlayEyebrow.textContent = eyebrow || "TACTICAL";
    overlayTitle.textContent = title || "";
    overlayText.textContent = text || "";
    if (score) {
      overlayScore.classList.remove("hidden");
      overlayScore.replaceChildren();
      const a = document.createElement("span");
      a.className = "you";
      const sep = document.createElement("em");
      sep.textContent = ":";
      const b = document.createElement("span");
      b.className = "them";
      overlayScore.append(a, sep, b);
      if (reveal) {
        this._countUp(a, score[0], { delay: 320, dur: 700 });
        this._countUp(b, score[1], { delay: 320, dur: 700 });
      } else {
        a.textContent = score[0];
        b.textContent = score[1];
      }
    } else {
      overlayScore.classList.add("hidden");
    }
    if (overlayStats) {
      overlayStats.replaceChildren();
      overlayStats.classList.toggle("hidden", !stats?.length);
      (stats || []).forEach((item, i) => {
        const cell = document.createElement("div");
        cell.style.setProperty("--i", i);
        const v = document.createElement("b");
        const l = document.createElement("span");
        l.textContent = item.label;
        cell.append(v, l);
        overlayStats.append(cell);
        if (reveal) this._countUp(v, item.value, { suffix: item.suffix || "", delay: 480 + i * 80, dur: 600 });
        else v.textContent = `${item.value}${item.suffix || ""}`;
      });
    }
    const primaryBtn = this.el.overlayPrimary;
    const secondaryBtn = this.el.overlaySecondary;
    if (primary) {
      primaryBtn.classList.remove("hidden");
      primaryBtn.textContent = primary.label || "确定";
      primaryBtn.onclick = primary.onClick || null;
    } else {
      primaryBtn.classList.add("hidden");
    }
    if (secondary) {
      secondaryBtn.classList.remove("hidden");
      secondaryBtn.textContent = secondary.label || "取消";
      secondaryBtn.onclick = secondary.onClick || null;
    } else {
      secondaryBtn.classList.add("hidden");
    }
    if (!dismissible) overlay.classList.add("is-locked");
    else overlay.classList.remove("is-locked");
  }

  hideOverlay() {
    this._clearReveal();
    this.el.overlay.classList.remove("reveal");
    this.el.overlay.classList.add("hidden");
  }

  // ---------- 通用 ----------
  toast(message, ms = 2800) {
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = message;
    this.el.toastStack.appendChild(el);
    while (this.el.toastStack.children.length > 4) this.el.toastStack.firstChild.remove();
    setTimeout(() => {
      el.classList.add("out");
      setTimeout(() => el.remove(), 260);
    }, ms);
  }

  setName(name) {
    this.el.nameInput.value = name || "";
  }

  /** 登录玩家的代号就是账号昵称，输入框只读 */
  setNameLocked(locked, name) {
    const inp = this.el.nameInput;
    if (!inp) return;
    inp.readOnly = !!locked;
    inp.classList.toggle("locked", !!locked);
    inp.title = locked ? "已登录 GoutouStdio 账号，代号使用账号昵称" : "";
    if (locked && name) inp.value = name;
  }

  /** 结算面板里的金币一行 */
  setReward(text) {
    const el = this.el.overlayReward;
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("hidden", !text);
  }

  setCrosshairColor(color) {
    this.el.crosshair?.style.setProperty("--ch-color", color || "#ffffff");
  }

  getName() {
    return (this.el.nameInput.value || "").trim().slice(0, 12);
  }

  setOnline(online) {
    for (const btn of this.el.menuButtons) {
      if (btn) btn.disabled = !online;
    }
    this.el.joinForm.querySelector("button").disabled = !online;
    this.el.qualityLabel.textContent = online ? this.el.qualityLabel.textContent : "离线";
  }

  setJoinCode(code) {
    this.el.joinCode.value = (code || "").toUpperCase();
  }

  async copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      this.toast("已复制到剪贴板");
      return true;
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        this.toast("已复制到剪贴板");
        return true;
      } catch {
        this.toast("复制失败，请手动选择文本");
        return false;
      } finally {
        ta.remove();
      }
    }
  }
}
