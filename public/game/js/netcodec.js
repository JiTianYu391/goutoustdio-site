// 快照增量编码：服务器和浏览器共用（不依赖浏览器或 Node 专有 API）。
//
// 参考的成熟做法：
// - Quake 3 / Source 的增量快照（delta snapshot）：每个快照只发和“基准快照”相比变了的字段，
//   不变的字段一个字节都不发。UDP 上基准要用客户端确认过的那一份；WebSocket 是可靠、有序的 TCP，
//   所以直接用“上一份发给这个客户端的快照”当基准，客户端按顺序打补丁即可。
// - Glenn Fiedler《Snapshot Compression》：增量是数量级上的收益，静止物体几乎零成本。
// - 每条增量带上序号 n 和基准序号 b；客户端发现对不上（丢了状态、重连）就请求 resync，
//   服务器下一帧发完整的关键帧（k:1）。
//
// 补丁格式（JSON）：
//   基本类型      → 直接是新值
//   对象          → { 变了的键: 子补丁, "-": [删掉的键] }
//   等长数组      → { "$": { 下标: 子补丁 } }
//   类型变了 / 数组长度变了 → { "=": 新值 }

const DEL = "-";
const ARR = "$";
const SET = "=";

function isObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** 返回 next 相对 prev 的补丁；完全相同返回 undefined。 */
export function diff(prev, next) {
  if (prev === next) return undefined;
  if (Array.isArray(next)) {
    if (Array.isArray(prev) && prev.length === next.length) {
      let out = null;
      for (let i = 0; i < next.length; i++) {
        const d = diff(prev[i], next[i]);
        if (d !== undefined) (out ||= {})[i] = d;
      }
      return out ? { [ARR]: out } : undefined;
    }
    return { [SET]: next };
  }
  if (isObj(next)) {
    if (!isObj(prev)) return { [SET]: next };
    let out = null;
    for (const k in next) {
      const v = next[k];
      if (v === undefined) continue;
      const d = diff(prev[k], v);
      if (d !== undefined) (out ||= {})[k] = d;
    }
    for (const k in prev) {
      if (prev[k] !== undefined && (!(k in next) || next[k] === undefined)) {
        out ||= {};
        (out[DEL] ||= []).push(k);
      }
    }
    return out || undefined;
  }
  if (typeof next === "number" && Number.isNaN(next) && Number.isNaN(prev)) return undefined;
  return next;
}

/** 把补丁打到 prev 上，返回新值（写时复制：prev 和其中没变的部分原样保留，不被修改）。 */
export function applyPatch(prev, patch) {
  if (!isObj(patch)) return patch;
  if (SET in patch) return patch[SET];
  if (ARR in patch) {
    const out = Array.isArray(prev) ? prev.slice() : [];
    const items = patch[ARR];
    for (const k in items) out[k] = applyPatch(out[k], items[k]);
    return out;
  }
  const out = isObj(prev) ? { ...prev } : {};
  for (const k in patch) {
    if (k === DEL) continue;
    out[k] = applyPatch(out[k], patch[k]);
  }
  if (Array.isArray(patch[DEL])) for (const k of patch[DEL]) delete out[k];
  return out;
}

function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (isObj(v)) {
    const out = {};
    for (const k in v) out[k] = clone(v[k]);
    return out;
  }
  return v;
}

const SEQ_WRAP = 1_000_000_000;

/**
 * 服务器端：每个连接一个。encode() 传入这一帧的完整状态（必须是新建的对象，之后不能再改），
 * 返回要发出去的消息。reset() 后下一帧发关键帧。
 */
export class SnapshotEncoder {
  constructor() {
    this.base = null;
    this.seq = 0;
  }

  reset() {
    this.base = null;
  }

  encode(state, extra = {}) {
    const prevSeq = this.seq;
    this.seq = this.seq >= SEQ_WRAP ? 1 : this.seq + 1;
    const msg = { t: "snap", n: this.seq };
    if (!this.base) {
      msg.k = 1;
      msg.d = state;
    } else {
      msg.b = prevSeq;
      const d = diff(this.base, state);
      if (d !== undefined) msg.d = d;
    }
    Object.assign(msg, extra);
    this.base = state;
    return msg;
  }
}

/**
 * 客户端：把 "snap" 消息还原成旧版完整快照的样子（t:"snapshot"，players / you / events 等字段不变），
 * 游戏逻辑不用关心编码。基准对不上时返回 null，调用方应发 { t: "resync" }。
 */
export class SnapshotDecoder {
  constructor() {
    this.reset();
  }

  reset() {
    this.state = null;
    this.n = 0;
  }

  decode(msg) {
    if (msg.k) {
      this.state = msg.d;
    } else {
      if (!this.state || msg.b !== this.n) {
        this.state = null;
        this.n = 0;
        return null;
      }
      if (msg.d !== undefined) this.state = applyPatch(this.state, msg.d);
    }
    this.n = msg.n;
    return expandSnapshot(this.state, msg);
  }
}

/** 逻辑状态 + 消息头 → 旧版快照对象（深拷贝，调用方随便改都不影响解码器）。 */
export function expandSnapshot(state, msg) {
  const players = clone(state.players || []);
  const extra = state.you || {};
  const mine = players.find((p) => p && p.slot === extra.slot);
  const you = { ...(mine ? clone(mine) : {}), ...clone(extra) };
  return {
    t: "snapshot",
    now: msg.now,
    st: msg.st,
    state: state.state,
    countdown: state.countdown,
    score: clone(state.score),
    target: state.target,
    winner: state.winner ?? null,
    reason: state.reason ?? null,
    players,
    you,
    events: Array.isArray(msg.ev) ? msg.ev : [],
  };
}
