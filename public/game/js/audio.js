// 纯 WebAudio 合成音效：不依赖任何外部音频资源。

export class GameAudio {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.volume = 0.6;
    this.noiseBuffer = null;
    this.ready = false;
    this.reverbIn = null;
    this.amb = null;
    this.ambientLevel = 0;
    this.lastShell = 0;
  }

  init() {
    if (this.ready) {
      if (this.ctx?.state === "suspended") this.ctx.resume();
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.knee.value = 18;
      comp.ratio.value = 5;
      comp.attack.value = 0.003;
      comp.release.value = 0.25;
      this.master.connect(comp);
      comp.connect(this.ctx.destination);
      this.noiseBuffer = this._makeNoise(1.2);
      this._buildReverb();
      this.ready = true;
      if (this.ctx.state === "suspended") this.ctx.resume();
      if (this.ambientLevel > 0) this.setAmbient(this.ambientLevel);
    } catch (err) {
      console.warn("[audio] init failed", err);
    }
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, Number(v) || 0));
    if (this.master) this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
  }

  _makeNoise(seconds) {
    const rate = this.ctx.sampleRate;
    const len = Math.max(1, Math.floor(rate * seconds));
    const buf = this.ctx.createBuffer(1, len, rate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    return buf;
  }

  _pan(value) {
    const pan = Math.max(-1, Math.min(1, value || 0));
    if (!this.ctx.createStereoPanner) return null;
    const node = this.ctx.createStereoPanner();
    node.pan.value = pan;
    return node;
  }

  _out(pan, bus = null) {
    const dest = bus || this.master;
    const p = this._pan(pan);
    if (p) {
      p.connect(dest);
      return p;
    }
    return dest;
  }

  // 空间混响：用指数衰减的噪声生成脉冲响应（reverbGen 的做法），越往后越暗，
  // 模拟仓库外开阔场地的回声尾巴。只建一次，所有音效按比例送一点进来。
  _buildReverb() {
    if (!this.ctx.createConvolver) return;
    try {
      const rate = this.ctx.sampleRate;
      const seconds = 1.7;
      const pre = Math.floor(rate * 0.012);
      const len = Math.floor(rate * seconds);
      const ir = this.ctx.createBuffer(2, len, rate);
      for (let c = 0; c < 2; c++) {
        const d = ir.getChannelData(c);
        let lp = 0;
        for (let i = pre; i < len; i++) {
          const k = (i - pre) / (len - pre);
          const env = Math.pow(1 - k, 3.2) * Math.exp(-k * 2.2);
          const a = 0.85 - k * 0.72;
          lp += a * ((Math.random() * 2 - 1) - lp);
          d[i] = lp * env;
        }
      }
      const conv = this.ctx.createConvolver();
      conv.buffer = ir;
      this.reverbIn = this.ctx.createGain();
      this.reverbIn.gain.value = 1;
      const wet = this.ctx.createGain();
      wet.gain.value = 0.55;
      this.reverbIn.connect(conv);
      conv.connect(wet);
      wet.connect(this.master);
    } catch (err) {
      this.reverbIn = null;
    }
  }

  // 把一个声源接到输出：可选低通（远处的声音发闷）、声像、混响送量。
  _route(node, { pan = 0, lp = 0, wet = 0, bus = null } = {}) {
    let head = node;
    if (lp && lp < 18000) {
      const f = this.ctx.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.value = lp;
      f.Q.value = 0.5;
      head.connect(f);
      head = f;
    }
    head.connect(this._out(pan, bus));
    if (wet > 0 && this.reverbIn) {
      const send = this.ctx.createGain();
      send.gain.value = wet;
      head.connect(send);
      send.connect(this.reverbIn);
    }
  }

  _noise({ dur = 0.1, gain = 0.2, freq = 900, q = 0.8, type = "bandpass", pan = 0, delay = 0, playbackRate = 1, lp = 0, wet = 0, bus = null, attack = 0.004 }) {
    if (!this.ready) return;
    const t = this.ctx.currentTime + delay;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.playbackRate.value = playbackRate;
    const filter = this.ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = freq;
    filter.Q.value = q;
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter);
    filter.connect(env);
    this._route(env, { pan, lp, wet, bus });
    src.start(t, Math.random() * 0.4, dur + 0.02);
    src.stop(t + dur + 0.05);
  }

  _tone({ freq = 440, to = freq, dur = 0.1, gain = 0.1, type = "sine", pan = 0, delay = 0, lp = 0, wet = 0, bus = null }) {
    if (!this.ready) return;
    const t = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(1, freq), t);
    if (to !== freq) osc.frequency.exponentialRampToValueAtTime(Math.max(1, to), t + dur);
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(env);
    this._route(env, { pan, lp, wet, bus });
    osc.start(t);
    osc.stop(t + dur + 0.04);
  }

  // dist 越远：高频被空气吃掉（低通更低）、混响占比更大、整体更弱，
  // 还会多一声延迟的回声，听起来像从场地另一头传来。
  shot(weapon, { pan = 0, gain = 1, dist = 0 } = {}) {
    if (!this.ready) return;
    const far = Math.max(0, Math.min(1, dist / 55));
    const lp = dist > 1 ? 16000 * Math.pow(0.12, far) : 0;
    const wet = 0.12 + far * 0.55;
    const o = { pan, lp, wet };
    if (weapon === "sniper") {
      const g = gain * 1.15;
      this._noise({ ...o, dur: 0.3, gain: 0.44 * g, freq: 520, q: 0.6 });
      this._noise({ ...o, dur: 0.1, gain: 0.25 * g, freq: 1800, q: 0.7, delay: 0.005 });
      this._tone({ ...o, freq: 120, to: 34, dur: 0.32, gain: 0.42 * g, type: "triangle" });
      this._tone({ ...o, freq: 58, to: 28, dur: 0.4, gain: 0.26 * g, type: "sine" });
      this._noise({ ...o, dur: 0.5, gain: 0.1 * g, freq: 900, q: 0.4, type: "lowpass", delay: 0.12 });
      this._echo(0.42, g * 0.16, pan, 700);
      return;
    }
    const rifle = weapon !== "pistol";
    const g = gain * (rifle ? 0.9 : 0.7);
    this._noise({ ...o, dur: rifle ? 0.16 : 0.11, gain: 0.34 * g, freq: rifle ? 780 : 1500, q: 0.7 });
    this._noise({ ...o, dur: 0.06, gain: 0.2 * g, freq: rifle ? 2600 : 3800, q: 0.6, delay: 0.004 });
    this._tone({ ...o, freq: rifle ? 150 : 220, to: rifle ? 52 : 90, dur: 0.13, gain: 0.32 * g, type: "triangle" });
    this._tone({ ...o, freq: rifle ? 70 : 110, to: 38, dur: 0.1, gain: 0.18 * g, type: "sine" });
    if (far > 0.25 || Math.random() < 0.35) this._echo(0.28 + far * 0.2, g * (0.05 + far * 0.06), -pan * 0.6, 900);
  }

  // 远处建筑弹回来的一声闷响（slapback），给开阔场地一点纵深。
  _echo(delay, gain, pan, freq) {
    this._noise({ dur: 0.22, gain, freq, q: 0.5, type: "lowpass", pan, delay, wet: 0.5, attack: 0.02 });
  }

  // 子弹从耳边掠过：带通噪声快速下扫 + 一声短促的"啪"。
  whiz(pan = 0, gain = 0.12) {
    if (!this.ready) return;
    const t = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const f = this.ctx.createBiquadFilter();
    f.type = "bandpass";
    f.Q.value = 3.5;
    f.frequency.setValueAtTime(5200, t);
    f.frequency.exponentialRampToValueAtTime(900, t + 0.2);
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.exponentialRampToValueAtTime(gain, t + 0.05);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    src.connect(f);
    f.connect(env);
    this._route(env, { pan, wet: 0.08 });
    src.start(t, Math.random() * 0.5, 0.26);
    src.stop(t + 0.3);
    this._tone({ freq: 2400, to: 700, dur: 0.03, gain: gain * 0.35, type: "sawtooth", pan });
  }

  // 弹壳落地的叮当声：几个不成谐波的高频分量，弹跳两三下，越来越轻。
  shells(weapon = "rifle") {
    if (!this.ready) return;
    const now = this.ctx.currentTime;
    if (now - this.lastShell < 0.06) return;
    this.lastShell = now;
    const base = weapon === "sniper" ? 2700 : weapon === "pistol" ? 4300 : 3600;
    const start = 0.32 + Math.random() * 0.12;
    const bounces = 2 + Math.floor(Math.random() * 2);
    let d = start;
    for (let i = 0; i < bounces; i++) {
      const g = 0.03 / (i + 1);
      const f = base * (0.9 + Math.random() * 0.25);
      this._tone({ freq: f, dur: 0.07, gain: g, type: "sine", pan: 0.35, delay: d, wet: 0.1 });
      this._tone({ freq: f * 1.53, dur: 0.05, gain: g * 0.55, type: "sine", pan: 0.35, delay: d, wet: 0.1 });
      d += 0.1 / (i + 1) + Math.random() * 0.03;
    }
    if (weapon === "sniper") {
      this._noise({ dur: 0.05, gain: 0.1, freq: 1700, q: 2.2, delay: 0.5 });
      this._tone({ freq: 380, to: 300, dur: 0.05, gain: 0.05, type: "square", delay: 0.52 });
      this._noise({ dur: 0.05, gain: 0.11, freq: 2300, q: 2.2, delay: 0.72 });
    }
  }

  jump() {
    this._noise({ dur: 0.08, gain: 0.05, freq: 1300, q: 0.9 });
    this._noise({ dur: 0.07, gain: 0.05, freq: 300, q: 0.7, type: "lowpass" });
  }

  // 落地：低频"咚"一下，再带一点碎石声；跳得越高越重。
  land(gain = 0.12) {
    this._noise({ dur: 0.14, gain, freq: 240, q: 0.7, type: "lowpass" });
    this._tone({ freq: 95, to: 42, dur: 0.12, gain: gain * 0.9, type: "sine" });
    this._noise({ dur: 0.09, gain: gain * 0.35, freq: 2400, q: 1.2, delay: 0.01 });
  }

  impact(pan = 0) {
    this._noise({ dur: 0.05, gain: 0.09, freq: 2400, q: 1.4, pan });
  }

  hit(head = false) {
    this._tone({ freq: head ? 1900 : 1350, to: head ? 1600 : 1200, dur: 0.05, gain: 0.12, type: "square" });
    if (head) this._tone({ freq: 2600, to: 2200, dur: 0.04, gain: 0.06, delay: 0.02, type: "sine" });
  }

  hurt() {
    this._noise({ dur: 0.22, gain: 0.16, freq: 320, q: 0.6, pan: 0, type: "lowpass" });
    this._tone({ freq: 95, to: 55, dur: 0.28, gain: 0.22, type: "triangle" });
    this._tone({ freq: 1400, to: 800, dur: 0.12, gain: 0.03, type: "sawtooth" });
  }

  death() {
    this._tone({ freq: 420, to: 90, dur: 0.9, gain: 0.14, type: "sawtooth" });
    this._noise({ dur: 0.7, gain: 0.14, freq: 500, q: 0.5, type: "lowpass" });
  }

  kill() {
    this._tone({ freq: 880, dur: 0.09, gain: 0.09, type: "sine" });
    this._tone({ freq: 1320, dur: 0.14, gain: 0.08, type: "sine", delay: 0.07 });
  }

  win() {
    this._tone({ freq: 523, dur: 0.16, gain: 0.1 });
    this._tone({ freq: 659, dur: 0.16, gain: 0.1, delay: 0.13 });
    this._tone({ freq: 784, dur: 0.3, gain: 0.11, delay: 0.26 });
  }

  lose() {
    this._tone({ freq: 392, dur: 0.2, gain: 0.1 });
    this._tone({ freq: 311, dur: 0.2, gain: 0.1, delay: 0.16 });
    this._tone({ freq: 233, dur: 0.4, gain: 0.1, delay: 0.32 });
  }

  reloadStart() {
    this._noise({ dur: 0.045, gain: 0.12, freq: 1900, q: 2, type: "bandpass" });
    this._tone({ freq: 320, to: 240, dur: 0.05, gain: 0.06, type: "square", delay: 0.08 });
  }

  reloadEnd() {
    this._noise({ dur: 0.05, gain: 0.13, freq: 2400, q: 2 });
    this._tone({ freq: 520, to: 420, dur: 0.06, gain: 0.06, type: "square", delay: 0.03 });
  }

  empty() {
    this._noise({ dur: 0.03, gain: 0.1, freq: 3200, q: 3 });
  }

  switchWeapon() {
    this._noise({ dur: 0.04, gain: 0.08, freq: 1400, q: 2 });
    this._tone({ freq: 260, to: 380, dur: 0.05, gain: 0.04, type: "square", delay: 0.03 });
  }

  // 脚步：鞋跟的闷响 + 鞋底碾碎石的沙沙声，每步音高都稍微不同，避免机械重复。
  footstep(pan = 0, gain = 0.1) {
    const v = 0.85 + Math.random() * 0.3;
    this._noise({ dur: 0.055, gain: gain * v, freq: 300 + Math.random() * 160, q: 1.1, type: "lowpass", pan });
    this._noise({ dur: 0.05 + Math.random() * 0.03, gain: gain * 0.32 * v, freq: 1700 + Math.random() * 1200, q: 1.3, pan, delay: 0.012 });
  }

  // ---------------- 环境音 ----------------
  // level：0 = 关，菜单里约 0.5，对局 1。全部实时合成：
  //  - 风：两路循环噪声，低通截止和音量缓慢随机漂移（像一阵阵的风）
  //  - 远处低频轰鸣：城市/港口的底噪
  //  - 偶尔的鸟叫、远处金属碰撞、远处车辆经过
  setAmbient(level = 1) {
    this.ambientLevel = Math.max(0, Math.min(1, level));
    if (!this.ready) return;
    if (!this.amb && this.ambientLevel > 0) this._startAmbient();
    if (this.amb) this.amb.out.gain.setTargetAtTime(this.ambientLevel, this.ctx.currentTime, 1.2);
  }

  _startAmbient() {
    const ctx = this.ctx;
    const out = ctx.createGain();
    out.gain.value = 0.0001;
    out.connect(this.master);
    const loop = this._makeNoise(4);
    const layer = (type, freq, q, gain, pan) => {
      const src = ctx.createBufferSource();
      src.buffer = loop;
      src.loop = true;
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.frequency.value = freq;
      f.Q.value = q;
      const g = ctx.createGain();
      g.gain.value = gain;
      src.connect(f);
      f.connect(g);
      g.connect(this._out(pan, out));
      src.start(0, Math.random() * 3.5);
      return { f, g, base: freq, gain };
    };
    const wind = [
      layer("lowpass", 420, 0.6, 0.22, -0.55),
      layer("lowpass", 560, 0.6, 0.2, 0.55),
      layer("bandpass", 1300, 1.6, 0.07, 0.1),
    ];
    layer("lowpass", 95, 0.7, 0.25, 0);
    this.amb = { out, wind, next: { gust: 0, bird: 2 + Math.random() * 4, clank: 6 + Math.random() * 8, pass: 14 + Math.random() * 14 }, t0: ctx.currentTime };
    this.amb.timer = setInterval(() => this._ambientTick(), 400);
  }

  _ambientTick() {
    if (!this.amb || !this.ready || this.ctx.state !== "running") return;
    if (typeof document !== "undefined" && document.hidden) return;
    const now = this.ctx.currentTime - this.amb.t0;
    const n = this.amb.next;
    const ctxNow = this.ctx.currentTime;
    if (now >= n.gust) {
      const strength = Math.random();
      for (const w of this.amb.wind) {
        w.f.frequency.setTargetAtTime(w.base * (0.6 + strength * 1.1), ctxNow, 1.4);
        w.g.gain.setTargetAtTime(w.gain * (0.45 + strength * 1.1), ctxNow, 1.6);
      }
      n.gust = now + 2.5 + Math.random() * 4;
    }
    if (this.ambientLevel <= 0.05) return;
    const bus = this.amb.out;
    if (now >= n.bird) {
      this._bird(bus);
      n.bird = now + (Math.random() < 0.3 ? 0.6 + Math.random() : 4 + Math.random() * 9);
    }
    if (now >= n.clank) {
      this._clank(bus);
      n.clank = now + 9 + Math.random() * 16;
    }
    if (now >= n.pass) {
      this._pass(bus);
      n.pass = now + 22 + Math.random() * 30;
    }
  }

  _bird(bus) {
    const pan = Math.random() * 1.8 - 0.9;
    const base = 2500 + Math.random() * 1700;
    const notes = 2 + Math.floor(Math.random() * 4);
    const up = Math.random() < 0.6;
    let d = 0;
    for (let i = 0; i < notes; i++) {
      const f = base * (0.95 + Math.random() * 0.12);
      this._tone({ freq: up ? f : f * 1.3, to: up ? f * 1.35 : f * 0.92, dur: 0.05 + Math.random() * 0.05, gain: 0.03, pan, delay: d, wet: 0.3, bus });
      d += 0.08 + Math.random() * 0.07;
    }
  }

  _clank(bus) {
    const pan = Math.random() * 1.6 - 0.8;
    const base = 170 + Math.random() * 160;
    const ratios = [1, 2.76, 5.4, 8.93];
    ratios.forEach((r, i) => {
      this._tone({ freq: base * r, dur: 0.9 - i * 0.15, gain: 0.035 / (i + 1), pan, lp: 2600, wet: 0.7, bus });
    });
    if (Math.random() < 0.5) {
      ratios.slice(0, 2).forEach((r, i) => {
        this._tone({ freq: base * 1.06 * r, dur: 0.6, gain: 0.022 / (i + 1), pan, lp: 2600, wet: 0.7, bus, delay: 0.32 });
      });
    }
  }

  // 远处有车开过：低通噪声慢慢变响再变弱，声像从一边移到另一边。
  _pass(bus) {
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const dur = 6 + Math.random() * 4;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = 220;
    f.Q.value = 0.9;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3, t + dur * 0.5);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    let dest = bus;
    if (ctx.createStereoPanner) {
      const p = ctx.createStereoPanner();
      const dir = Math.random() < 0.5 ? -1 : 1;
      p.pan.setValueAtTime(-0.8 * dir, t);
      p.pan.linearRampToValueAtTime(0.8 * dir, t + dur);
      p.connect(bus);
      dest = p;
    }
    g.connect(dest);
    src.start(t);
    src.stop(t + dur + 0.1);
  }

  beep(high = false) {
    this._tone({ freq: high ? 1040 : 780, dur: 0.07, gain: 0.06, type: "sine" });
  }

  // ---- 技能音效（全部程序合成，没有音频文件）----
  // pan / gain / dist 用于对手施放：远处更闷更小
  abilityDash({ pan = 0, gain = 1, dist = 0 } = {}) {
    const lp = dist > 0 ? Math.max(900, 9000 - dist * 160) : 0;
    const wet = Math.min(0.5, dist * 0.012);
    this._noise({ dur: 0.22, gain: 0.16 * gain, freq: 1800, q: 0.6, pan, playbackRate: 1.6, lp, wet, attack: 0.02 });
    this._noise({ dur: 0.16, gain: 0.08 * gain, freq: 420, q: 0.7, type: "lowpass", pan, lp, wet });
    this._tone({ freq: 520, to: 180, dur: 0.18, gain: 0.03 * gain, type: "triangle", pan, lp, wet });
  }

  // 回溯：倒放感的下行滑音 + 嘶嘶声
  abilityRewind({ pan = 0, gain = 1, dist = 0 } = {}) {
    const lp = dist > 0 ? Math.max(900, 9000 - dist * 160) : 0;
    const wet = Math.min(0.5, 0.2 + dist * 0.012);
    this._tone({ freq: 1320, to: 330, dur: 0.34, gain: 0.045 * gain, type: "triangle", pan, lp, wet });
    this._tone({ freq: 990, to: 247, dur: 0.3, gain: 0.03 * gain, type: "sine", pan, delay: 0.06, lp, wet });
    this._noise({ dur: 0.32, gain: 0.05 * gain, freq: 3000, q: 1.4, pan, lp, wet, attack: 0.12, playbackRate: 0.7 });
  }

  // 侦测：雷达“嘀——”两声
  abilityScan({ pan = 0, gain = 1, dist = 0 } = {}) {
    const lp = dist > 0 ? Math.max(900, 9000 - dist * 160) : 0;
    const wet = Math.min(0.5, 0.25 + dist * 0.012);
    this._tone({ freq: 1180, dur: 0.12, gain: 0.04 * gain, type: "sine", pan, lp, wet });
    this._tone({ freq: 1180, to: 1600, dur: 0.22, gain: 0.035 * gain, type: "sine", pan, delay: 0.16, lp, wet });
  }

  // 自己被侦测：低沉的警报
  scanned() {
    this._tone({ freq: 330, dur: 0.14, gain: 0.05, type: "square", lp: 1800 });
    this._tone({ freq: 330, dur: 0.14, gain: 0.05, type: "square", delay: 0.2, lp: 1800 });
  }

  // 大招·超载：低频上扬 + 电流声
  abilityOverdrive({ pan = 0, gain = 1, dist = 0 } = {}) {
    const lp = dist > 0 ? Math.max(900, 9000 - dist * 160) : 0;
    const wet = Math.min(0.5, 0.15 + dist * 0.012);
    this._tone({ freq: 80, to: 260, dur: 0.55, gain: 0.09 * gain, type: "sawtooth", pan, lp: lp || 1600, wet });
    this._tone({ freq: 440, to: 880, dur: 0.4, gain: 0.03 * gain, type: "square", pan, delay: 0.1, lp: lp || 3000, wet });
    this._noise({ dur: 0.5, gain: 0.06 * gain, freq: 2200, q: 2, pan, lp, wet, attack: 0.05 });
  }

  // 对手开大：全图提示，不受距离影响
  enemyUlt() {
    this._tone({ freq: 220, to: 160, dur: 0.5, gain: 0.07, type: "sawtooth", lp: 1400, wet: 0.2 });
    this._tone({ freq: 660, to: 480, dur: 0.45, gain: 0.03, type: "square", delay: 0.05, lp: 2600, wet: 0.2 });
  }

  // 大招充满
  ultReady() {
    this._tone({ freq: 660, to: 990, dur: 0.16, gain: 0.04, type: "triangle" });
    this._tone({ freq: 990, to: 1320, dur: 0.22, gain: 0.035, type: "triangle", delay: 0.13 });
  }

  // 护盾挡下子弹：清脆的“叮”，让双方都能听出打在护盾上
  shieldHit(pan = 0, gain = 1) {
    this._tone({ freq: 1500, to: 1100, dur: 0.09, gain: 0.05 * gain, type: "square", pan, lp: 4200 });
    this._noise({ dur: 0.06, gain: 0.05 * gain, freq: 3600, q: 3, pan });
  }

  shieldBreak() {
    this._noise({ dur: 0.3, gain: 0.1, freq: 2600, q: 0.8, playbackRate: 0.8 });
    this._tone({ freq: 900, to: 220, dur: 0.28, gain: 0.04, type: "triangle" });
  }

  abilityReady() {
    this._tone({ freq: 880, to: 1175, dur: 0.1, gain: 0.025, type: "sine" });
  }

  abilityDenied() {
    this._tone({ freq: 220, to: 180, dur: 0.07, gain: 0.04, type: "square", lp: 1600 });
  }

  spawn() {
    this._tone({ freq: 300, to: 620, dur: 0.18, gain: 0.06, type: "sine" });
  }

  ui() {
    this._tone({ freq: 640, to: 740, dur: 0.035, gain: 0.035, type: "triangle" });
  }
}
