// Three.js 场景：日光明亮的工业仓库、程序化材质、低模角色、第一人称武器与命中特效。
// 静态阴影只烘焙一次；地图材质合并为少量 draw call，兼顾集显。

import * as THREE from "./vendor/three.module.min.js";
import { MAP_BOXES, PLAYER, WEAPONS } from "./shared.js";

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;

const COLORS = {
  enemy: 0xc2623c,
  enemyDim: 0x8a4a2e,
  friendly: 0x3d7fc4,
  friendlyDim: 0x2c5479,
  gun: 0x5d6066,
  gunDark: 0x34373c,
  accent: 0xffb547,
  boot: 0x191c22,
};

const ENEMY_NAME_COLOR = "#ff8a5c";

const MAT_TILE = { concrete: 2.4, wall: 3.2, wood: 1.5, metal: 2.2 };

// 场景道具的装饰细节（只画不碰撞，凸出 ≤ 3 cm）：木箱的边框木条、集装箱 / 金属柜的竖向压筋、
// 角柱与上下框、立柱的底座与柱头。和地图本体走同一套按材质合并的网格，不增加 draw call，
// 碰撞盒（shared.js 的 MAP_BOXES）完全不变。
const PROP_CONTAINER = new Set([0x4a8f88, 0x9a5a3c]);
const PROP_PILLAR = 0x7f8995;
function propDetailBoxes(boxes) {
  const out = [];
  const add = (x, y, z, w, h, d, c, mat) => out.push({ x, y, z, w, h, d, c, mat, solid: true, detail: true });
  for (const b of boxes) {
    if (b.solid === false || !b.mat) continue;
    const top = b.y + b.h;
    if (b.mat === "wood" && b.w <= 3.2 && b.d <= 3.2) {
      // 木箱：四条竖边 + 上下各四条横边，像钉起来的框
      const f = Math.min(0.11, b.w * 0.08, b.h * 0.12);
      const e = 0.014;
      const c = tint(b.c, 0.78);
      const fx = b.w / 2 - f / 2 + e;
      const fz = b.d / 2 - f / 2 + e;
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(b.x + sx * fx, b.y, b.z + sz * fz, f, b.h, f, c, "wood");
      for (const yy of [b.y, top - f]) {
        for (const sz of [-1, 1]) add(b.x, yy, b.z + sz * fz, b.w - 2 * f + 0.004, f, f, c, "wood");
        for (const sx of [-1, 1]) add(b.x + sx * fx, yy, b.z, f, f, b.d - 2 * f + 0.004, c, "wood");
      }
      // 侧面中腰一条加强木条
      const mid = b.y + b.h / 2 - f * 0.4;
      for (const sz of [-1, 1]) add(b.x, mid, b.z + sz * (b.d / 2 + e / 2), b.w - 2 * f, f * 0.8, e * 1.4, c, "wood");
      for (const sx of [-1, 1]) add(b.x + sx * (b.w / 2 + e / 2), mid, b.z, e * 1.4, f * 0.8, b.d - 2 * f, c, "wood");
    } else if (PROP_CONTAINER.has(b.c) && b.h >= 1.2) {
      // 集装箱 / 金属柜：角柱、上下框、竖向压筋
      const cp = 0.13;
      const e = 0.02;
      const dark = tint(b.c, 0.72);
      const rib = tint(b.c, 0.9);
      const fx = b.w / 2 - cp / 2 + e;
      const fz = b.d / 2 - cp / 2 + e;
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(b.x + sx * fx, b.y, b.z + sz * fz, cp, b.h, cp, dark, "metal");
      for (const yy of [b.y, top - 0.1]) {
        for (const sz of [-1, 1]) add(b.x, yy, b.z + sz * (b.d / 2 + e / 2), b.w - 2 * cp + 0.004, 0.1, e * 2, dark, "metal");
        for (const sx of [-1, 1]) add(b.x + sx * (b.w / 2 + e / 2), yy, b.z, e * 2, 0.1, b.d - 2 * cp + 0.004, dark, "metal");
      }
      const ribH = b.h - 0.26;
      const step = 0.32;
      for (const [len, along] of [[b.w, "x"], [b.d, "z"]]) {
        const count = Math.max(1, Math.floor((len - 2 * cp) / step));
        const span = (count - 1) * step;
        for (let i = 0; i < count; i++) {
          const o = -span / 2 + i * step;
          for (const sgn of [-1, 1]) {
            if (along === "x") add(b.x + o, b.y + 0.13, b.z + sgn * (b.d / 2 + 0.008), 0.07, ribH, 0.03, rib, "metal");
            else add(b.x + sgn * (b.w / 2 + 0.008), b.y + 0.13, b.z + o, 0.03, ribH, 0.07, rib, "metal");
          }
        }
      }
    } else if (b.c === PROP_PILLAR && b.h > 3) {
      // 立柱：底座和柱头各加一圈
      const c = tint(b.c, 0.82);
      add(b.x, b.y, b.z, b.w + 0.1, 0.32, b.d + 0.1, c, "metal");
      add(b.x, b.y + 0.32, b.z, b.w + 0.05, 0.08, b.d + 0.05, c, "metal");
      add(b.x, top - 0.3, b.z, b.w + 0.08, 0.3, b.d + 0.08, c, "metal");
    }
  }
  return out;
}

// ---------------- 开阔场地（只改画面，碰撞和服务器判定不变） ----------------
// 四周 7 米高的围墙在碰撞里仍然存在，但画面上换成 1.2 米矮墙 + 铁丝网围栏：
// 能看穿出去，射击判定和走位一点没变。围栏外是集装箱堆场、仓库、龙门吊、树和远山，
// 远景全部合并成少量网格、不投影，远山不受雾影响、直接烘成灰蓝色（"假纵深"的常见做法）。
const FENCE_IN = 21.0; // 围墙碰撞盒内侧面
const PARAPET_H = 1.2;
const FENCE_TOP = 7.0;

function isPerimeterWall(b) {
  return b.mat === "wall" && b.h >= 6 && (Math.abs(b.x) >= 21 || Math.abs(b.z) >= 21);
}

function perimeterDetailBoxes(boxes) {
  const out = [];
  const add = (x, y, z, w, h, d, c, mat, solid = true) => out.push({ x, y, z, w, h, d, c, mat, solid });
  const post = 0x6c757d;
  const cap = 0x8e9396;
  const stops = [-21.4, -15.5, -10, -5, 0, 5, 10, 15.5, 21.4];
  for (const sgn of [-1, 1]) {
    // 矮墙压顶
    add(0, PARAPET_H, sgn * 21.5, 44.2, 0.1, 1.16, cap, "concrete");
    add(sgn * 21.5, PARAPET_H, 0, 1.16, 0.1, 44.2, cap, "concrete");
    // 围栏立柱：贴着矮墙外沿，承接原来挂在墙上的管道、灯带和顶部桁架
    const pc = FENCE_IN + 0.12;
    for (const t of stops) {
      add(t, PARAPET_H, sgn * pc, 0.16, FENCE_TOP - PARAPET_H + 0.2, 0.16, post, "metal");
      add(sgn * pc, PARAPET_H, t, 0.16, FENCE_TOP - PARAPET_H + 0.2, 0.16, post, "metal");
    }
    // 顶部和中部横杆
    for (const y of [FENCE_TOP - 0.05, 3.9]) {
      add(0, y, sgn * pc, 43, 0.07, 0.07, post, "metal");
      add(sgn * pc, y, 0, 0.07, 0.07, 43, post, "metal");
    }
    // 管道、侧桁架和围栏之间的托架
    for (const t of stops.slice(1, -1)) {
      add(t, 4.66, sgn * 20.95, 0.08, 0.1, 0.12, post, "metal");
      add(sgn * 20.95, 4.66, t, 0.12, 0.1, 0.08, post, "metal");
      add(sgn * 20.85, 6.46, t, 0.32, 0.14, 0.1, post, "metal");
    }
    // 横跨场地的桁架（z = 0, ±10）两端落在立柱上
    for (const z of [-10, 0, 10]) add(sgn * 20.95, 6.3, z, 0.14, 0.12, 0.4, post, "metal");
  }
  // 立柱顶上加灯头，像露天堆场的照明杆
  for (const b of boxes) {
    if (b.c !== PROP_PILLAR || b.h <= 3) continue;
    const top = b.y + b.h;
    add(b.x, top, b.z, 0.22, 0.9, 0.22, 0x6f7883, "metal");
    add(b.x, top + 0.9, b.z, 1.3, 0.16, 0.56, 0x59616b, "metal");
    add(b.x, top + 0.86, b.z, 1.1, 0.04, 0.4, 0xfff0c8, null, false);
  }
  return out;
}

// 围栏外的大件：集装箱堆、仓库、龙门吊。和地图其余部分合并在同样的 4 个材质网格里，
// 不增加 draw call。
function outskirtsBoxes() {
  const out = [];
  const add = (x, y, z, w, h, d, c, mat, solid = true) => out.push({ x, y, z, w, h, d, c, mat, solid });
  const rnd = mulberry(4242);
  const boxColors = [0x4a8f88, 0x9a5a3c, 0x3f6e9e, 0xb8923a, 0x7d3b3b, 0x5d7f3e, 0x8a8f93];
  const container = (x, z, rotX, levels) => {
    for (let k = 0; k < levels; k++) {
      const c = boxColors[Math.floor(rnd() * boxColors.length)];
      const w = rotX ? 6.1 : 2.44;
      const d = rotX ? 2.44 : 6.1;
      const y = k * 2.6;
      add(x, y, z, w, 2.59, d, c, "metal");
      // 两端深色门框，远看就是集装箱
      const dark = tint(c, 0.62);
      if (rotX) {
        add(x - 3.04, y + 0.05, z, 0.06, 2.49, 2.3, dark, "metal");
        add(x + 3.04, y + 0.05, z, 0.06, 2.49, 2.3, dark, "metal");
      } else {
        add(x, y + 0.05, z - 3.04, 2.3, 2.49, 0.06, dark, "metal");
        add(x, y + 0.05, z + 3.04, 2.3, 2.49, 0.06, dark, "metal");
      }
    }
  };
  // 北侧集装箱堆场（两排），南侧零散几堆
  for (let i = 0; i < 7; i++) container(-19 + i * 6.4, 31, true, 1 + Math.floor(rnd() * 3));
  for (let i = 0; i < 6; i++) container(-15 + i * 6.4, 37.5, true, 2 + Math.floor(rnd() * 2));
  for (let i = 0; i < 4; i++) container(-34 + i * 2.7, -36 - (i % 2) * 1.5, false, 1 + Math.floor(rnd() * 2));
  for (let i = 0; i < 3; i++) container(22 + i * 6.4, -33, true, 1 + Math.floor(rnd() * 2));

  // 龙门吊横跨北侧堆场
  const crane = 0xd9a23a;
  const craneD = tint(crane, 0.75);
  for (const x of [-26, 22]) {
    for (const z of [28, 41]) add(x, 0, z, 0.9, 17, 0.9, crane, "metal");
    add(x, 0.4, 34.5, 0.7, 0.7, 13.9, craneD, "metal");
    add(x, 8, 34.5, 0.5, 0.5, 13.9, craneD, "metal");
  }
  for (const z of [28, 41]) add(-2, 17, z, 49.5, 1.3, 1.1, crane, "metal");
  add(4, 15.2, 34.5, 2.6, 1.8, 14, craneD, "metal");
  add(4, 11.3, 34.5, 0.1, 3.9, 0.1, 0x2a2e33, "metal");

  // 仓库：墙体 + 深色屋檐 + 卷帘门 + 一排高窗
  const shed = (x, z, w, h, d, c, doorSide) => {
    add(x, 0, z, w, h, d, c, "wall");
    add(x, h, z, w + 0.8, 0.5, d + 0.8, 0x5b6168, "metal");
    add(x, h + 0.5, z, w * 0.6, 1.2, d * 0.9, 0x666d75, "metal");
    const door = 0x6f767c;
    const win = 0x37414c;
    const doors = Math.max(1, Math.floor((doorSide === "x" ? d : w) / 9));
    for (let i = 0; i < doors; i++) {
      const o = (i - (doors - 1) / 2) * 8;
      if (doorSide === "x") {
        const fx = x + Math.sign(-x) * (w / 2 + 0.04);
        add(fx, 0, z + o, 0.1, 4.6, 4.2, door, "metal");
        add(fx, h * 0.72, z + o, 0.1, 0.9, 5.6, win, "metal");
      } else {
        const fz = z + Math.sign(-z) * (d / 2 + 0.04);
        add(x + o, 0, fz, 4.2, 4.6, 0.1, door, "metal");
        add(x + o, h * 0.72, fz, 5.6, 0.9, 0.1, win, "metal");
      }
    }
  };
  shed(-46, -4, 18, 10, 30, 0xb9b2a5, "x");
  shed(47, 6, 16, 12, 26, 0x9fa9ad, "x");
  shed(4, -50, 30, 9, 16, 0xc2b8a3, "z");
  shed(-40, 44, 20, 8, 14, 0xa8a39a, "z");
  shed(42, 42, 14, 14, 14, 0x8f9aa1, "z");
  // 路边灯杆
  for (const [x, z] of [[-30.6, 22], [30.6, -22], [-30.6, -22], [30.6, 22], [0, -30.6], [-8, 23.2]]) {
    add(x, 0, z, 0.24, 9, 0.24, 0x6c737a, "metal");
    add(x, 9, z, 1.4, 0.18, 0.5, 0x59616b, "metal");
  }
  return out;
}

// 地面、树：一个顶点色网格（受雾影响，不投影、不接收阴影）。
function outskirtsParts() {
  const parts = [];
  const rnd = mulberry(777);
  parts.push({ t: "box", s: [250, 0.1, 250], p: [0, -0.08, 0], c: 0x7b7a72, ao: 1 });
  // 道路：围着场地一圈的沥青，加几条斑马线 / 车道线
  const road = 0x55585c;
  const line = 0xd8cfae;
  for (const sgn of [-1, 1]) {
    parts.push({ t: "box", s: [70, 0.1, 7], p: [0, -0.07, sgn * 26.5], c: road, ao: 1 });
    parts.push({ t: "box", s: [7, 0.1, 70], p: [sgn * 26.5, -0.07, 0], c: road, ao: 1 });
    for (let i = -6; i <= 6; i++) {
      parts.push({ t: "box", s: [2.2, 0.1, 0.18], p: [i * 5, -0.065, sgn * 26.5], c: line, ao: 1 });
      parts.push({ t: "box", s: [0.18, 0.1, 2.2], p: [sgn * 26.5, -0.065, i * 5], c: line, ao: 1 });
    }
  }
  // 草地斑块
  const grass = [0x6f8748, 0x7d9150, 0x667d44];
  for (let i = 0; i < 16; i++) {
    const a = rnd() * Math.PI * 2;
    const r = 40 + rnd() * 60;
    parts.push({ t: "cyl", n: 7, s: [14 + rnd() * 18, 0.1, 10 + rnd() * 14], p: [Math.cos(a) * r, -0.072, Math.sin(a) * r], r: [0, rnd() * 3, 0], c: grass[i % 3], ao: 1, flat: true });
  }
  // 树：树干 + 两层锥形树冠（低多边形）
  const leaf = [0x4d6b3c, 0x5a7a42, 0x466238, 0x63813f];
  const tree = (x, z, sc) => {
    parts.push({ t: "cyl", n: 5, s: [0.32 * sc, 2.2 * sc, 0.32 * sc], p: [x, 1.1 * sc, z], c: 0x6b4f35, ao: 0.7, flat: true });
    const c = leaf[Math.floor(rnd() * leaf.length)];
    parts.push({ t: "cyl", n: 7, top: [0.05], s: [3.2 * sc, 3.6 * sc, 3.2 * sc], p: [x, 3.6 * sc, z], r: [0, rnd() * 2, 0], c, ao: 0.62, flat: true });
    parts.push({ t: "cyl", n: 7, top: [0.05], s: [2.3 * sc, 2.8 * sc, 2.3 * sc], p: [x, 5.4 * sc, z], r: [0, rnd() * 2, 0], c: tint(c, 1.12), ao: 0.7, flat: true });
  };
  const clusters = [[-38, 24, 6], [40, -44, 7], [-20, -46, 5], [60, -22, 6], [-62, 18, 6], [16, 58, 7], [-60, -36, 6], [64, 30, 5]];
  for (const [cx, cz, n] of clusters) {
    for (let i = 0; i < n; i++) tree(cx + (rnd() - 0.5) * 14, cz + (rnd() - 0.5) * 14, 0.85 + rnd() * 0.6);
  }
  return parts;
}

// 远山：两圈低多边形山，颜色直接烘成带雾的灰蓝色，材质关掉雾，远景层次靠颜色而不是距离。
function mountainParts() {
  const parts = [];
  const rnd = mulberry(31337);
  const rings = [
    { r: 104, n: 22, h: [16, 32], w: [26, 44], c: [0x8ea3b3, 0x97aaba, 0x879cad] },
    { r: 96, n: 16, h: [7, 15], w: [22, 34], c: [0x7f9584, 0x86998a, 0x7a8f86] },
  ];
  for (const ring of rings) {
    for (let i = 0; i < ring.n; i++) {
      const a = (i / ring.n) * Math.PI * 2 + rnd() * 0.18;
      const h = ring.h[0] + rnd() * (ring.h[1] - ring.h[0]);
      const w = ring.w[0] + rnd() * (ring.w[1] - ring.w[0]);
      parts.push({
        t: "cyl",
        n: 6,
        top: [0.04 + rnd() * 0.12],
        s: [w, h, w * 0.7],
        p: [Math.cos(a) * ring.r, h / 2 - 0.5, Math.sin(a) * ring.r],
        r: [0, -a + rnd(), 0],
        c: ring.c[i % ring.c.length],
        ao: 0.82,
        flat: true,
      });
    }
  }
  return parts;
}

// 铁丝网：菱形网格的透明贴图。远处 mipmap 平均后自然变成半透明的一层灰，
// 不会像 alphaTest 那样整块变实或整块消失。
function fenceTexture() {
  const tex = canvasTexture(128, (g, s) => {
    g.clearRect(0, 0, s, s);
    g.strokeStyle = "rgba(196,204,210,0.95)";
    g.lineWidth = 5;
    g.beginPath();
    g.moveTo(0, s / 2);
    g.lineTo(s / 2, 0);
    g.lineTo(s, s / 2);
    g.lineTo(s / 2, s);
    g.closePath();
    g.stroke();
    g.strokeStyle = "rgba(120,128,134,0.6)";
    g.lineWidth = 1.5;
    g.stroke();
  });
  return tex;
}

function lambert(color, extra = {}) {
  return new THREE.MeshLambertMaterial({ color, ...extra });
}
function basic(color, extra = {}) {
  return new THREE.MeshBasicMaterial({ color, ...extra });
}

// 低模部件库：把一组部件烘成一个带顶点色的 BufferGeometry（一组部件 = 一次 draw call）。
// 思路与常见的浏览器低模射击游戏一致：draw call 才是集显的瓶颈，三角形在几千个量级几乎免费，
// 所以把细节都烘进同一个网格的几何与顶点色里，运行时不加材质、不加贴图、不加网格。
//
// part 公共字段：{ t, s:[w,h,d], p:[x,y,z], r:[rx,ry,rz], c:hex, ao, top, bot }
//   t   "box"（默认）| "cyl" | "sph"；s 是包围盒尺寸（米），p 是中心，r 是欧拉角
//   ao  底部压暗系数（伪环境光遮蔽，沿部件自身高度渐变），默认 0.8
//   box: b = 倒角宽度，0 为直角；top/bot = 上 / 下端 [sx, sz] 收窄（梯形躯干、枪托）
//   cyl: n 边数；axis "y"（默认）/"x"/"z" 为长轴；top/bot[0] = 轴正 / 负方向那端的半径缩放；
//        rot 起始角（八角护木让平面朝上）；flat = 硬边法线；open = 不封口
//   sph: n 经向段数，rows 纬向段数；cut 0..1 只保留上面这部分（头盔穹顶、护肩）
// 倒角盒按面给硬法线；柱 / 球默认圆滑法线，仍是低面数的风格化外形。
// 低画质（DETAIL = 0）时段数约减半、倒角取消，外形不变。
let DETAIL = 1;
function seg(n, min) {
  return DETAIL ? n : Math.max(min, Math.ceil(n * 0.55));
}

const _fc = new THREE.Vector3();
const _fn = new THREE.Vector3();
const _ft = new THREE.Vector3();
const _fb = new THREE.Vector3();
// 凸多边形（点无序）按外法线逆时针排序后扇形三角化，推入 out（扁平坐标数组）。
// 只用于以原点为中心的凸体，面心方向即外法线方向。
function emitConvex(pts, out) {
  _fc.set(0, 0, 0);
  for (const q of pts) _fc.x += q[0], _fc.y += q[1], _fc.z += q[2];
  _fc.multiplyScalar(1 / pts.length);
  _fn.copy(_fc).normalize();
  _ft.set(Math.abs(_fn.x) < 0.9 ? 1 : 0, Math.abs(_fn.x) < 0.9 ? 0 : 1, 0).cross(_fn).normalize();
  _fb.crossVectors(_fn, _ft);
  const ang = (q) => Math.atan2(
    (q[0] - _fc.x) * _fb.x + (q[1] - _fc.y) * _fb.y + (q[2] - _fc.z) * _fb.z,
    (q[0] - _fc.x) * _ft.x + (q[1] - _fc.y) * _ft.y + (q[2] - _fc.z) * _ft.z
  );
  const sorted = pts.map((q) => [ang(q), q]).sort((a, b) => a[0] - b[0]).map((e) => e[1]);
  for (let i = 1; i < sorted.length - 1; i++) {
    out.push(...sorted[0], ...sorted[i], ...sorted[i + 1]);
  }
}

// 倒角长方体：6 个主面 + 12 条棱的斜面 + 8 个角三角，44 个三角形（直角盒 12 个）。
function chamferBox(w, h, d, b) {
  const hx = w / 2, hy = h / 2, hz = d / 2;
  b = Math.min(b, hx * 0.45, hy * 0.45, hz * 0.45);
  const out = [];
  const S = [-1, 1];
  if (b <= 1e-5) {
    for (let a = 0; a < 3; a++) for (const s of S) {
      const pts = [];
      for (const u of S) for (const v of S) {
        const sg = [0, 0, 0];
        sg[a] = s; sg[(a + 1) % 3] = u; sg[(a + 2) % 3] = v;
        pts.push([sg[0] * hx, sg[1] * hy, sg[2] * hz]);
      }
      emitConvex(pts, out);
    }
    return out;
  }
  // 每个角在三个轴向上各有一个点：P(sg, a) 落在 a 轴那一面上
  const P = (sg, a) => [
    sg[0] * (a === 0 ? hx : hx - b),
    sg[1] * (a === 1 ? hy : hy - b),
    sg[2] * (a === 2 ? hz : hz - b),
  ];
  for (let a = 0; a < 3; a++) for (const s of S) {
    const pts = [];
    for (const u of S) for (const v of S) {
      const sg = [0, 0, 0];
      sg[a] = s; sg[(a + 1) % 3] = u; sg[(a + 2) % 3] = v;
      pts.push(P(sg, a));
    }
    emitConvex(pts, out);
  }
  for (let a = 0; a < 3; a++) {
    const a1 = (a + 1) % 3, a2 = (a + 2) % 3;
    for (const s1 of S) for (const s2 of S) {
      const pts = [];
      for (const s of S) {
        const sg = [0, 0, 0];
        sg[a] = s; sg[a1] = s1; sg[a2] = s2;
        pts.push(P(sg, a1), P(sg, a2));
      }
      emitConvex(pts, out);
    }
  }
  for (const sx of S) for (const sy of S) for (const sz of S) {
    const sg = [sx, sy, sz];
    emitConvex([P(sg, 0), P(sg, 1), P(sg, 2)], out);
  }
  return out;
}

// 圆柱 / 椭球：用 three 自带几何体生成，再按部件尺寸缩放（applyMatrix4 会正确变换法线）。
function roundGeometry(part) {
  let g;
  if (part.t === "cyl") {
    const rt = 0.5 * (part.top ? part.top[0] : 1);
    const rb = 0.5 * (part.bot ? part.bot[0] : 1);
    g = new THREE.CylinderGeometry(rt, rb, 1, seg(part.n || 8, 5), 1, !!part.open, part.rot || 0);
    if (part.axis === "z") g.rotateX(Math.PI / 2);
    else if (part.axis === "x") g.rotateZ(-Math.PI / 2);
  } else {
    const cut = part.cut ?? 1;
    g = new THREE.SphereGeometry(0.5, seg(part.n || 10, 6), seg(part.rows || 7, 4), 0, Math.PI * 2, 0, Math.PI * cut);
  }
  g.scale(part.s[0], part.s[1], part.s[2]);
  const flat = g.toNonIndexed();
  g.dispose();
  return flat;
}

const _pm = new THREE.Matrix4();
const _pq = new THREE.Quaternion();
const _pe = new THREE.Euler();
const _pv = new THREE.Vector3();
const _ps = new THREE.Vector3(1, 1, 1);
const _pn = new THREE.Matrix3();
const _pc = new THREE.Color();
const _ta = new THREE.Vector3();
const _tb = new THREE.Vector3();
const _tc = new THREE.Vector3();
function partsGeometry(parts) {
  const pos = [];
  const nor = [];
  const col = [];
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (const part of parts) {
    const t = part.t || "box";
    const h = part.s[1];
    let lp;
    let ln = null;
    if (t === "box") {
      lp = chamferBox(part.s[0], h, part.s[2], DETAIL ? part.b || 0 : 0);
      const top = part.top || null;
      const bot = part.bot || null;
      if (top || bot) {
        for (let i = 0; i < lp.length; i += 3) {
          const k = lp[i + 1] > 0 ? top : bot;
          if (!k) continue;
          lp[i] *= k[0];
          lp[i + 2] *= k[1];
        }
      }
    } else {
      const g = roundGeometry(part);
      lp = g.attributes.position.array;
      if (!part.flat) ln = g.attributes.normal.array;
      g.dispose();
    }
    const r = part.r || [0, 0, 0];
    _pe.set(r[0], r[1], r[2]);
    _pq.setFromEuler(_pe);
    _pv.set(part.p[0], part.p[1], part.p[2]);
    _pm.compose(_pv, _pq, _ps);
    _pn.getNormalMatrix(_pm);
    _pc.setHex(part.c);
    const ao = part.ao ?? 0.8;
    const base = pos.length;
    for (let i = 0; i < lp.length; i += 3) {
      const tt = clamp01((lp[i + 1] + h / 2) / h);
      const shade = ao + (1 - ao) * tt;
      v.set(lp[i], lp[i + 1], lp[i + 2]).applyMatrix4(_pm);
      pos.push(v.x, v.y, v.z);
      if (ln) {
        n.set(ln[i], ln[i + 1], ln[i + 2]).applyMatrix3(_pn).normalize();
        nor.push(n.x, n.y, n.z);
      }
      col.push(_pc.r * shade, _pc.g * shade, _pc.b * shade);
    }
    if (!ln) {
      // 硬边：每个三角形一个面法线
      for (let i = base; i < pos.length; i += 9) {
        _ta.set(pos[i], pos[i + 1], pos[i + 2]);
        _tb.set(pos[i + 3], pos[i + 4], pos[i + 5]).sub(_ta);
        _tc.set(pos[i + 6], pos[i + 7], pos[i + 8]).sub(_ta);
        n.crossVectors(_tb, _tc).normalize();
        nor.push(n.x, n.y, n.z, n.x, n.y, n.z, n.x, n.y, n.z);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  geo.computeBoundingSphere();
  return geo;
}

// 颜色明度缩放（建模配色用）
function tint(hex, k) {
  const r = Math.min(255, Math.round(((hex >> 16) & 255) * k));
  const g = Math.min(255, Math.round(((hex >> 8) & 255) * k));
  const b = Math.min(255, Math.round((hex & 255) * k));
  return (r << 16) | (g << 8) | b;
}

function mulberry(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function canvasTexture(size, draw, { flipY = true } = {}) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const g = canvas.getContext("2d");
  draw(g, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.flipY = flipY;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

function concreteTexture() {
  return canvasTexture(512, (g, s) => {
    const rnd = mulberry(11);
    g.fillStyle = "#dedfdc";
    g.fillRect(0, 0, s, s);
    for (let i = 0; i < 46; i++) {
      const x = rnd() * s;
      const y = rnd() * s;
      const r = 20 + rnd() * 90;
      const grad = g.createRadialGradient(x, y, 0, x, y, r);
      const dark = rnd() < 0.5;
      grad.addColorStop(0, dark ? "rgba(90,94,98,0.05)" : "rgba(255,255,255,0.05)");
      grad.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = grad;
      g.fillRect(x - r, y - r, r * 2, r * 2);
    }
    for (let i = 0; i < 5200; i++) {
      const a = 0.025 + rnd() * 0.09;
      g.fillStyle = rnd() < 0.55 ? `rgba(70,74,80,${a})` : `rgba(255,255,255,${a})`;
      g.fillRect(rnd() * s, rnd() * s, 1 + rnd() * 2, 1 + rnd() * 2);
    }
    g.strokeStyle = "rgba(88,92,97,0.4)";
    g.lineWidth = 2;
    g.beginPath();
    for (const p of [0.5, s / 2 + 0.5]) {
      g.moveTo(p, 0); g.lineTo(p, s);
      g.moveTo(0, p); g.lineTo(s, p);
    }
    g.stroke();
    g.strokeStyle = "rgba(255,255,255,0.35)";
    g.lineWidth = 1;
    g.beginPath();
    for (const p of [3.5, s / 2 + 3.5]) {
      g.moveTo(p, 0); g.lineTo(p, s);
      g.moveTo(0, p); g.lineTo(s, p);
    }
    g.stroke();
    for (let i = 0; i < 16; i++) {
      const ox = rnd() * s;
      const oy = rnd() * s;
      const or = 12 + rnd() * 34;
      const oil = g.createRadialGradient(ox, oy, 0, ox, oy, or);
      oil.addColorStop(0, `rgba(52,54,56,${0.05 + rnd() * 0.07})`);
      oil.addColorStop(1, "rgba(52,54,56,0)");
      g.fillStyle = oil;
      g.fillRect(ox - or, oy - or, or * 2, or * 2);
    }
    for (let i = 0; i < 12; i++) {
      g.strokeStyle = `rgba(82,86,90,${0.06 + rnd() * 0.09})`;
      g.lineWidth = 5 + rnd() * 16;
      g.lineCap = "round";
      g.beginPath();
      g.moveTo(rnd() * s, rnd() * s);
      g.lineTo(rnd() * s, rnd() * s);
      g.stroke();
    }
    for (let i = 0; i < 8; i++) {
      g.strokeStyle = `rgba(95,98,102,${0.12 + rnd() * 0.15})`;
      g.lineWidth = 1;
      let x = rnd() * s;
      let y = rnd() * s;
      g.beginPath();
      g.moveTo(x, y);
      for (let j = 0; j < 5; j++) {
        x += (rnd() - 0.5) * 46;
        y += (rnd() - 0.5) * 46;
        g.lineTo(x, y);
      }
      g.stroke();
    }
  });
}

function wallTexture() {
  return canvasTexture(512, (g, s) => {
    const rnd = mulberry(23);
    g.fillStyle = "#d6d8d6";
    g.fillRect(0, 0, s, s);
    for (let i = 0; i < 26; i++) {
      const x = rnd() * s;
      const y = rnd() * s;
      const r = 30 + rnd() * 110;
      const grad = g.createRadialGradient(x, y, 0, x, y, r);
      grad.addColorStop(0, rnd() < 0.6 ? "rgba(95,100,104,0.05)" : "rgba(255,255,255,0.06)");
      grad.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = grad;
      g.fillRect(x - r, y - r, r * 2, r * 2);
    }
    for (let i = 0; i < 3600; i++) {
      g.fillStyle = rnd() < 0.5 ? `rgba(80,84,88,${0.02 + rnd() * 0.06})` : `rgba(255,255,255,${0.02 + rnd() * 0.05})`;
      g.fillRect(rnd() * s, rnd() * s, 1 + rnd() * 2, 1 + rnd() * 2);
    }
    g.strokeStyle = "rgba(92,96,100,0.45)";
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(0, 1); g.lineTo(s, 1);
    g.moveTo(0, s / 2); g.lineTo(s, s / 2);
    g.moveTo(1, 0); g.lineTo(1, s);
    g.moveTo(s / 2, 0); g.lineTo(s / 2, s);
    g.stroke();
    g.strokeStyle = "rgba(255,255,255,0.4)";
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, 4); g.lineTo(s, 4);
    g.moveTo(4, 0); g.lineTo(4, s);
    g.moveTo(0, s / 2 + 4); g.lineTo(s, s / 2 + 4);
    g.stroke();
    for (let i = 0; i < 36; i++) {
      const x = (i % 4) * (s / 4) + 12;
      const y = Math.floor(i / 4) * (s / 2) + (i % 2 ? s / 2 - 16 : 16);
      g.fillStyle = "rgba(85,89,93,0.55)";
      g.beginPath();
      g.arc(x, y, 2.2, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = "rgba(255,255,255,0.35)";
      g.fillRect(x - 1, y - 3, 1, 2);
    }
    for (let i = 0; i < 4; i++) {
      const x = rnd() * s;
      const y = s * 0.55 + rnd() * s * 0.4;
      const grad = g.createLinearGradient(x, y - 90, x, y + 20);
      grad.addColorStop(0, "rgba(96,92,86,0)");
      grad.addColorStop(1, "rgba(96,92,86,0.12)");
      g.fillStyle = grad;
      g.fillRect(x - 8, y - 90, 16, 110);
    }
  });
}

function woodTexture() {
  return canvasTexture(512, (g, s) => {
    const rnd = mulberry(37);
    g.fillStyle = "#dfd2bb";
    g.fillRect(0, 0, s, s);
    for (let p = 0; p < 4; p++) {
      const x = p * (s / 4);
      g.fillStyle = `rgba(255,255,255,${0.03 + rnd() * 0.05})`;
      g.fillRect(x + 2, 0, s / 4 - 4, s);
      g.strokeStyle = "rgba(96,76,52,0.5)";
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(x + 1, 0); g.lineTo(x + 1, s);
      g.stroke();
      g.strokeStyle = "rgba(255,255,255,0.3)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(x + 5, 0); g.lineTo(x + 5, s);
      g.stroke();
      for (let i = 0; i < 20; i++) {
        const gx = x + 8 + rnd() * (s / 4 - 16);
        g.strokeStyle = `rgba(112,88,58,${0.05 + rnd() * 0.12})`;
        g.lineWidth = 1 + rnd() * 1.5;
        g.beginPath();
        let y = rnd() * s;
        g.moveTo(gx, y);
        for (let j = 0; j < 6; j++) {
          y += 12 + rnd() * 18;
          g.lineTo(gx + (rnd() - 0.5) * 5, y);
        }
        g.stroke();
      }
      for (let k = 0; k < 2; k++) {
        const x2 = x + s / 8 + (rnd() - 0.5) * 10;
        const y2 = rnd() * s;
        g.fillStyle = "rgba(80,60,38,0.4)";
        g.beginPath();
        g.ellipse(x2, y2, 4 + rnd() * 5, 2 + rnd() * 3, rnd(), 0, Math.PI * 2);
        g.fill();
      }
      for (const ny of [12, s - 14]) {
        g.fillStyle = "rgba(58,52,46,0.6)";
        g.beginPath();
        g.arc(x + 10, ny, 2, 0, Math.PI * 2);
        g.arc(x + s / 4 - 10, ny, 2, 0, Math.PI * 2);
        g.fill();
      }
    }
    g.strokeStyle = "rgba(95,74,50,0.45)";
    g.lineWidth = 3;
    for (const y of [0.5, s / 2, s - 1]) {
      g.beginPath();
      g.moveTo(0, y); g.lineTo(s, y);
      g.stroke();
    }
  });
}

function metalTexture() {
  return canvasTexture(512, (g, s) => {
    const rnd = mulberry(53);
    g.fillStyle = "#d2d6dc";
    g.fillRect(0, 0, s, s);
    for (let i = 0; i < 2200; i++) {
      const x = rnd() * s;
      const y = rnd() * s;
      g.fillStyle = rnd() < 0.5 ? `rgba(80,86,94,${0.02 + rnd() * 0.05})` : `rgba(255,255,255,${0.02 + rnd() * 0.07})`;
      g.fillRect(x, y, 0.6 + rnd() * 1.4, 5 + rnd() * 26);
    }
    for (let y = 0; y < s; y += 64) {
      g.strokeStyle = "rgba(92,98,106,0.32)";
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(0, y + 0.5); g.lineTo(s, y + 0.5);
      g.stroke();
      g.strokeStyle = "rgba(255,255,255,0.4)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0, y + 4.5); g.lineTo(s, y + 4.5);
      g.stroke();
    }
    for (let i = 0; i < 40; i++) {
      const x = (i % 10) * (s / 10) + 10;
      const y = Math.floor(i / 10) * (s / 4) + 8;
      g.fillStyle = "rgba(88,94,102,0.5)";
      g.beginPath();
      g.arc(x, y, 2.4, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = "rgba(255,255,255,0.45)";
      g.fillRect(x - 1, y - 3, 1, 2);
    }
    for (let i = 0; i < 10; i++) {
      const x = rnd() * s;
      const y = rnd() * s;
      const r = 8 + rnd() * 30;
      const grad = g.createRadialGradient(x, y, 0, x, y, r);
      grad.addColorStop(0, "rgba(116,92,62,0.12)");
      grad.addColorStop(1, "rgba(116,92,62,0)");
      g.fillStyle = grad;
      g.fillRect(x - r, y - r, r * 2, r * 2);
    }
    for (let i = 0; i < 24; i++) {
      g.strokeStyle = `rgba(90,96,104,${0.08 + rnd() * 0.12})`;
      g.lineWidth = 1;
      g.beginPath();
      const x = rnd() * s;
      const y = rnd() * s;
      g.moveTo(x, y);
      g.lineTo(x + (rnd() - 0.5) * 70, y + (rnd() - 0.5) * 20);
      g.stroke();
    }
  });
}

function skyTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 512;
  const g = canvas.getContext("2d");
  const grad = g.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0, "#2d5d99");
  grad.addColorStop(0.28, "#5f93c6");
  grad.addColorStop(0.46, "#a8cbe4");
  grad.addColorStop(0.54, "#e7e3d4");
  grad.addColorStop(0.6, "#d6c7ac");
  grad.addColorStop(0.72, "#a8a49c");
  grad.addColorStop(1, "#8a949c");
  g.fillStyle = grad;
  g.fillRect(0, 0, 1024, 512);

  const rnd = mulberry(97);
  for (let i = 0; i < 34; i++) {
    const x = rnd() * 1024;
    const y = 30 + rnd() * 235;
    const rx = 48 + rnd() * 155;
    const ry = 12 + rnd() * 38;
    const soft = g.createRadialGradient(x, y, 0, x, y, rx);
    soft.addColorStop(0, `rgba(255,255,255,${0.1 + rnd() * 0.17})`);
    soft.addColorStop(0.55, `rgba(246,248,250,${0.05 + rnd() * 0.09})`);
    soft.addColorStop(1, "rgba(255,255,255,0)");
    g.save();
    g.translate(x, y);
    g.scale(1, ry / rx);
    g.translate(-x, -y);
    g.fillStyle = soft;
    g.fillRect(x - rx, y - rx, rx * 2, rx * 2);
    g.restore();
  }
  for (let i = 0; i < 12; i++) {
    const x = rnd() * 1024;
    const y = 178 + rnd() * 82;
    const rx = 70 + rnd() * 150;
    const ry = 10 + rnd() * 24;
    const soft = g.createRadialGradient(x, y, 0, x, y, rx);
    soft.addColorStop(0, `rgba(255,255,255,${0.14 + rnd() * 0.2})`);
    soft.addColorStop(0.55, `rgba(238,244,248,${0.07 + rnd() * 0.1})`);
    soft.addColorStop(1, "rgba(255,255,255,0)");
    g.save();
    g.translate(x, y);
    g.scale(1, ry / rx);
    g.translate(-x, -y);
    g.fillStyle = soft;
    g.fillRect(x - rx, y - rx, rx * 2, rx * 2);
    g.restore();
  }
  for (let i = 0; i < 10; i++) {
    const cx = rnd() * 1024;
    const cy = 150 + rnd() * 95;
    const puffs = 4 + Math.floor(rnd() * 3);
    for (let j = 0; j < puffs; j++) {
      const x = cx + (rnd() - 0.5) * 170;
      const y = cy + (rnd() - 0.5) * 34;
      const r = 26 + rnd() * 64;
      const puff = g.createRadialGradient(x, y - 4, 0, x, y, r);
      puff.addColorStop(0, "rgba(255,255,255,0.5)");
      puff.addColorStop(0.5, "rgba(245,248,250,0.28)");
      puff.addColorStop(1, "rgba(225,232,240,0)");
      g.fillStyle = puff;
      g.beginPath();
      g.ellipse(x, y, r, r * 0.46, rnd() * 0.3, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = "rgba(140,155,172,0.07)";
    g.beginPath();
    g.ellipse(cx, cy + 18, 95, 16, 0, 0, Math.PI * 2);
    g.fill();
  }
  const haze = g.createLinearGradient(0, 240, 0, 300);
  haze.addColorStop(0, "rgba(255,244,222,0)");
  haze.addColorStop(0.5, "rgba(255,244,222,0.16)");
  haze.addColorStop(1, "rgba(255,244,222,0)");
  g.fillStyle = haze;
  g.fillRect(0, 240, 1024, 60);
  const sun = g.createRadialGradient(735, 186, 0, 735, 186, 170);
  sun.addColorStop(0, "rgba(255,252,236,0.98)");
  sun.addColorStop(0.06, "rgba(255,248,220,0.9)");
  sun.addColorStop(0.2, "rgba(255,232,180,0.35)");
  sun.addColorStop(0.55, "rgba(255,220,160,0.1)");
  sun.addColorStop(1, "rgba(255,220,160,0)");
  g.fillStyle = sun;
  g.fillRect(500, 0, 470, 400);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  return tex;
}

function nameTexture(name, color) {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 128;
  const g = canvas.getContext("2d");
  g.clearRect(0, 0, 512, 128);
  g.font = "600 42px system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif";
  const text = String(name || "玩家").slice(0, 12);
  const tw = Math.min(430, g.measureText(text).width + 56);
  g.fillStyle = "rgba(8, 12, 18, 0.78)";
  roundRect(g, (512 - tw) / 2, 30, tw, 70, 18);
  g.fill();
  g.strokeStyle = color;
  g.globalAlpha = 0.65;
  g.lineWidth = 2;
  g.stroke();
  g.globalAlpha = 1;
  g.fillStyle = color;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(text, 256, 66);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  return tex;
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

function flashTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  const g = canvas.getContext("2d");
  g.clearRect(0, 0, 128, 128);
  const grad = g.createRadialGradient(64, 64, 2, 64, 64, 62);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.18, "rgba(255,244,205,0.98)");
  grad.addColorStop(0.45, "rgba(255,196,110,0.5)");
  grad.addColorStop(1, "rgba(255,150,60,0)");
  g.fillStyle = grad;
  g.beginPath();
  g.arc(64, 64, 62, 0, Math.PI * 2);
  g.fill();
  g.globalCompositeOperation = "lighter";
  g.fillStyle = "rgba(255,255,255,0.95)";
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2 + 0.35;
    g.save();
    g.translate(64, 64);
    g.rotate(a);
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(58, 3);
    g.lineTo(58, -3);
    g.closePath();
    g.fill();
    g.restore();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

function sparkTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const g = canvas.getContext("2d");
  g.clearRect(0, 0, 64, 64);
  const grad = g.createRadialGradient(32, 32, 1, 32, 32, 30);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.3, "rgba(255,240,190,0.9)");
  grad.addColorStop(0.65, "rgba(255,170,90,0.3)");
  grad.addColorStop(1, "rgba(255,130,50,0)");
  g.fillStyle = grad;
  g.beginPath();
  g.arc(32, 32, 30, 0, Math.PI * 2);
  g.fill();
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

function smokeTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const g = canvas.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 2, 32, 32, 31);
  grad.addColorStop(0, "rgba(230,232,236,0.55)");
  grad.addColorStop(0.5, "rgba(205,210,216,0.22)");
  grad.addColorStop(1, "rgba(190,196,204,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

function holeTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const g = canvas.getContext("2d");
  g.clearRect(0, 0, 64, 64);
  const ring = g.createRadialGradient(32, 32, 2, 32, 32, 16);
  ring.addColorStop(0, "rgba(12,12,12,0.95)");
  ring.addColorStop(0.55, "rgba(26,26,26,0.85)");
  ring.addColorStop(0.75, "rgba(150,150,146,0.35)");
  ring.addColorStop(1, "rgba(200,200,196,0)");
  g.fillStyle = ring;
  g.beginPath();
  g.arc(32, 32, 16, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = "rgba(40,40,38,0.45)";
  g.lineWidth = 1;
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + Math.random();
    g.beginPath();
    g.moveTo(32 + Math.cos(a) * 9, 32 + Math.sin(a) * 9);
    g.lineTo(32 + Math.cos(a) * (14 + Math.random() * 6), 32 + Math.sin(a) * (14 + Math.random() * 6));
    g.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

function blobTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 96;
  canvas.height = 96;
  const g = canvas.getContext("2d");
  const grad = g.createRadialGradient(48, 48, 0, 48, 48, 46);
  grad.addColorStop(0, "rgba(0,0,0,0.55)");
  grad.addColorStop(0.55, "rgba(0,0,0,0.32)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 96, 96);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

export class GameWorld {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      depth: true,
      stencil: false,
      powerPreference: "high-performance",
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.autoClear = false;
    this.renderer.setClearColor(0x9ab4cd, 1);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x9ab4cd);
    this.scene.fog = new THREE.Fog(0xb4c7d8, 42, 168);

    this.camera = new THREE.PerspectiveCamera(82, 16 / 9, 0.045, 180);
    this.camera.rotation.order = "YXZ";

    this.vmScene = new THREE.Scene();
    this.vmCamera = new THREE.PerspectiveCamera(64, 16 / 9, 0.01, 6);

    this.mode = "menu";
    this.localSlot = 0;
    this.gameTime = 0;
    this.menuTime = 0;
    this.eyeHeight = PLAYER.eye;
    this.crouchMix = 0;
    this.punchPitch = 0;
    this.punchYaw = 0;
    this.shake = 0;
    this.deathMix = 0;
    this.localAlive = true;
    this.lastViewYaw = 0;
    this.lastViewPitch = 0;
    this.swayX = 0;
    this.swayY = 0;
    this.bobPhase = 0;
    this.weaponKick = 0;
    this.vmFlashTime = 0;
    this.switchAnim = 0;
    this.qualityMode = "auto";
    this.resScale = 1;
    this.adaptTimer = 0;
    this.adaptFrames = 0;
    this.remoteSlot = -1;
    this.remoteModel = null;
    this.weaponId = "rifle";
    this.fov = 82;
    this.fovCurrent = 82;
    this.adsTarget = 0;
    this.adsMix = 0;
    this.aimWeapon = "rifle";
    this.scoped = false;
    this.decals = [];
    this.smoke = [];
    this.skyTime = 0;

    this._buildLights();
    this._buildSky();
    this._buildTextures();
    this._buildMap();
    this._buildSoldiers();
    this._buildViewmodel();
    this._buildEffects();
    this._bindResize();
    this.resize();
    this.setMode("menu");
    this.renderer.shadowMap.needsUpdate = true;
  }

  _buildLights() {
    const hemi = new THREE.HemisphereLight(0xc4dcff, 0x6b5a48, 1.35);
    this.scene.add(hemi);

    const sun = new THREE.DirectionalLight(0xfff0d6, 3.25);
    sun.position.set(26, 38, 18);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.left = -32;
    sun.shadow.camera.right = 32;
    sun.shadow.camera.top = 32;
    sun.shadow.camera.bottom = -32;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 110;
    sun.shadow.bias = -0.0005;
    sun.shadow.normalBias = 0.035;
    sun.target.position.set(0, 0, 0);
    this.scene.add(sun.target);
    this.scene.add(sun);
    this.sun = sun;

    const fill = new THREE.DirectionalLight(0xa9c8ff, 0.55);
    fill.position.set(-18, 14, -12);
    this.scene.add(fill);
    // 原来的第三盏弱方向光（0.3）并进环境光：每个像素少算一盏灯，观感几乎一致。
    this.scene.add(new THREE.AmbientLight(0x9a948a, 0.4));

    this.vmScene.add(new THREE.HemisphereLight(0xe9f2ff, 0x2a2e38, 2.2));
    const vmKey = new THREE.DirectionalLight(0xfff2df, 3.0);
    vmKey.position.set(1.2, 2.2, 1.4);
    this.vmScene.add(vmKey);
    const vmRim = new THREE.DirectionalLight(0xd2e0f2, 1.4);
    vmRim.position.set(-2, 0.6, -1);
    this.vmScene.add(vmRim);
    // 原第三盏正面补光折进环境光，武器模型每像素少一盏方向光。
    this.vmScene.add(new THREE.AmbientLight(0xc8c0b2, 0.95));
  }

  _buildSky() {
    const geo = new THREE.SphereGeometry(110, 32, 20);
    const mat = new THREE.MeshBasicMaterial({
      map: skyTexture(),
      side: THREE.BackSide,
      fog: false,
      depthWrite: false,
    });
    this.sky = new THREE.Mesh(geo, mat);
    this.sky.renderOrder = -2;
    this.sky.frustumCulled = false;
    this.scene.add(this.sky);
  }

  _buildTextures() {
    const maxAniso = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());
    this.surfaces = {
      concrete: { tex: concreteTexture(), tile: MAT_TILE.concrete },
      wall: { tex: wallTexture(), tile: MAT_TILE.wall },
      wood: { tex: woodTexture(), tile: MAT_TILE.wood },
      metal: { tex: metalTexture(), tile: MAT_TILE.metal },
    };
    for (const s of Object.values(this.surfaces)) {
      s.tex.anisotropy = maxAniso;
    }
    this.flashTex = flashTexture();
    this.sparkTex = sparkTexture();
    this.smokeTex = smokeTexture();
    this.holeTex = holeTexture();
    this.blobTex = blobTexture();
  }

  _buildMap() {
    const faceDefs = [
      { n: [0, 0, 1], v: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]], shade: 0.95, u: "w", vv: "h" },
      { n: [0, 0, -1], v: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]], shade: 0.8, u: "w", vv: "h" },
      { n: [1, 0, 0], v: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]], shade: 0.9, u: "d", vv: "h" },
      { n: [-1, 0, 0], v: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]], shade: 0.84, u: "d", vv: "h" },
      { n: [0, 1, 0], v: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]], shade: 1.08, u: "w", vv: "d" },
      { n: [0, -1, 0], v: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]], shade: 0.55, u: "w", vv: "d" },
    ];
    const tri = [0, 1, 2, 0, 2, 3];
    const groups = {};
    for (const k of Object.keys(this.surfaces)) {
      groups[k] = { pos: [], nor: [], uv: [], col: [] };
    }
    const glow = { pos: [], nor: [], col: [] };
    const baseColor = new THREE.Color();

    // 碰撞盒 + 只画不碰撞的道具细节
    const renderBoxes = [
      ...MAP_BOXES.map((b) => (isPerimeterWall(b) ? { ...b, h: PARAPET_H } : b)),
      ...propDetailBoxes(MAP_BOXES),
      ...perimeterDetailBoxes(MAP_BOXES),
      ...outskirtsBoxes(),
    ];
    for (const b of renderBoxes) {
      const isGlow = b.solid === false || !b.mat;
      const g = isGlow ? glow : groups[b.mat];
      baseColor.setHex(b.c, THREE.SRGBColorSpace);
      const jitter = 0.96 + ((Math.abs(Math.imul(Math.round(b.x * 29 + b.z * 17 + b.y * 7), 2654435761)) % 11) / 120);
      const cx = b.x;
      const cy = b.y + b.h / 2;
      const cz = b.z;
      const hx = b.w / 2;
      const hy = b.h / 2;
      const hz = b.d / 2;
      const tile = isGlow ? 1 : this.surfaces[b.mat].tile;
      for (const f of faceDefs) {
        const shade = f.shade * jitter * (isGlow ? 1.3 : 1);
        const r = baseColor.r * shade;
        const gg = baseColor.g * shade;
        const bb = baseColor.b * shade;
        const verts = f.v.map((v) => [cx + v[0] * hx, cy + v[1] * hy, cz + v[2] * hz]);
        const uSize = (f.u === "w" ? b.w : b.d) / tile;
        const vSize = (f.vv === "h" ? b.h : b.d) / tile;
        const uvs = [[0, 0], [uSize, 0], [uSize, vSize], [0, vSize]];
        // 侧面按高度烘一条竖向渐变：贴地的底边压暗，模拟墙脚/箱底的接触阴影（伪 AO），
        // 顶点数不变，运行时零开销。
        const side = !isGlow && f.n[1] === 0;
        const footAo = b.y < 0.05 ? 0.7 : 0.86;
        for (let k = 0; k < 6; k++) {
          const idx = tri[k];
          const p = verts[idx];
          let ao = 1;
          if (side) ao = p[1] <= b.y + 1e-4 ? footAo : Math.min(1.06, 0.96 + b.h * 0.02);
          g.pos.push(p[0], p[1], p[2]);
          g.nor.push(f.n[0], f.n[1], f.n[2]);
          g.col.push(r * ao, gg * ao, bb * ao);
          if (!isGlow) g.uv.push(uvs[idx][0], uvs[idx][1]);
        }
      }
    }

    this.mapMeshes = [];
    for (const [key, grp] of Object.entries(groups)) {
      if (!grp.pos.length) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(grp.pos, 3));
      geo.setAttribute("normal", new THREE.Float32BufferAttribute(grp.nor, 3));
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(grp.uv, 2));
      geo.setAttribute("color", new THREE.Float32BufferAttribute(grp.col, 3));
      geo.computeBoundingSphere();
      const mat = new THREE.MeshLambertMaterial({
        map: this.surfaces[key].tex,
        vertexColors: true,
        flatShading: true,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      this.mapMeshes.push(mesh);
    }

    const glowGeo = new THREE.BufferGeometry();
    glowGeo.setAttribute("position", new THREE.Float32BufferAttribute(glow.pos, 3));
    glowGeo.setAttribute("normal", new THREE.Float32BufferAttribute(glow.nor, 3));
    glowGeo.setAttribute("color", new THREE.Float32BufferAttribute(glow.col, 3));
    glowGeo.computeBoundingSphere();
    this.glowMesh = new THREE.Mesh(glowGeo, new THREE.MeshBasicMaterial({ vertexColors: true }));
    this.glowMesh.frustumCulled = false;
    this.scene.add(this.glowMesh);

    this._buildOutskirts();
  }

  _buildOutskirts() {
    // 铁丝网：四面各一张竖直面片，合成一个网格、一次 draw call
    const fenceTex = fenceTexture();
    fenceTex.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());
    const cell = 0.42;
    const span = 44;
    const h = FENCE_TOP - PARAPET_H;
    const pos = [];
    const uv = [];
    const quad = (ax, az, bx, bz) => {
      const p = [[ax, PARAPET_H, az], [bx, PARAPET_H, bz], [bx, FENCE_TOP, bz], [ax, FENCE_TOP, az]];
      const u = [[0, 0], [span / cell, 0], [span / cell, h / cell], [0, h / cell]];
      for (const k of [0, 1, 2, 0, 2, 3]) {
        pos.push(...p[k]);
        uv.push(...u[k]);
      }
    };
    const f = FENCE_IN + 0.02;
    quad(-22, -f, 22, -f);
    quad(22, f, -22, f);
    quad(-f, 22, -f, -22);
    quad(f, -22, f, 22);
    const fenceGeo = new THREE.BufferGeometry();
    fenceGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    fenceGeo.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
    fenceGeo.computeVertexNormals();
    this.fenceMesh = new THREE.Mesh(
      fenceGeo,
      new THREE.MeshLambertMaterial({
        map: fenceTex,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        alphaTest: 0.03,
      })
    );
    this.fenceMesh.renderOrder = 1;
    this.fenceMesh.frustumCulled = false;
    this.scene.add(this.fenceMesh);

    // 地面 + 道路 + 草地 + 树：一个网格
    this.outskirtsMesh = new THREE.Mesh(
      partsGeometry(outskirtsParts()),
      new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true })
    );
    this.outskirtsMesh.frustumCulled = false;
    this.scene.add(this.outskirtsMesh);

    // 远山：不受雾、不受光，颜色已烘好
    this.mountainMesh = new THREE.Mesh(
      partsGeometry(mountainParts()),
      new THREE.MeshBasicMaterial({ vertexColors: true, fog: false })
    );
    this.mountainMesh.frustumCulled = false;
    this.mountainMesh.renderOrder = -1;
    this.scene.add(this.mountainMesh);
  }

  _makeSoldier(pal, nameColor) {
    // 每个刚体部件合并成一个顶点色网格：身体 1 + 发光件 1 + 四肢 4 + 枪 1 = 7 次 draw call。
    // 外形用倒角盒 + 多边形柱 + 低段数椭球拼：圆头盔、护肩、圆柱四肢、护膝护肘、圆枪管与瞄具，
    // 不再是纯方块；整人约 2.4k 三角形（低画质约 1.4k），draw call 与旧版相同。
    const { suit, vest, skin, boot, gun, gunDark, accent } = pal;
    const suitD = tint(suit, 0.8);
    const vestD = tint(vest, 0.74);
    const mat = this.soldierMat;
    const glowMat = this.soldierGlowMat;

    const group = new THREE.Group();
    const body = new THREE.Group();
    group.add(body);

    const solid = [
      // 胯部、腰带、腰包、枪套
      { s: [0.42, 0.2, 0.25], p: [0, 0.87, 0], c: suitD, ao: 0.68, b: 0.04 },
      { s: [0.47, 0.07, 0.29], p: [0, 0.95, 0], c: boot, ao: 0.9, b: 0.018 },
      { s: [0.08, 0.05, 0.02], p: [0, 0.95, -0.15], c: gunDark, ao: 1, b: 0.008 },
      { s: [0.1, 0.1, 0.07], p: [-0.18, 0.93, -0.14], c: vestD, b: 0.018 },
      { s: [0.07, 0.17, 0.11], p: [0.255, 0.86, 0.02], c: boot, ao: 0.75, b: 0.02 },
      // 躯干与防弹背心
      { s: [0.5, 0.46, 0.27], p: [0, 1.14, 0], c: suit, bot: [0.84, 0.9], ao: 0.7, b: 0.05 },
      { s: [0.55, 0.36, 0.33], p: [0, 1.18, 0], c: vest, top: [0.94, 0.94], ao: 0.68, b: 0.04 },
      // 弹匣包（带盖）
      ...[-0.15, 0, 0.15].flatMap((x) => [
        { s: [0.12, 0.12, 0.055], p: [x, 1.075, -0.19], c: vestD, b: 0.016 },
        { s: [0.128, 0.03, 0.066], p: [x, 1.14, -0.193], c: vest, ao: 1, b: 0.008 },
      ]),
      // 背包、顶部睡袋卷、电台天线
      { s: [0.32, 0.3, 0.11], p: [0, 1.17, 0.21], c: vestD, ao: 0.62, b: 0.03 },
      { t: "cyl", axis: "x", n: 8, s: [0.3, 0.085, 0.085], p: [0, 1.345, 0.2], c: suitD, ao: 0.85 },
      { t: "cyl", n: 5, s: [0.018, 0.26, 0.018], p: [0.11, 1.46, 0.22], c: gunDark, top: [0.5], ao: 1 },
      // 护肩：半椭球
      { t: "sph", n: 8, rows: 5, cut: 0.5, s: [0.21, 0.17, 0.25], p: [-0.31, 1.335, 0], c: vest, ao: 0.85 },
      { t: "sph", n: 8, rows: 5, cut: 0.5, s: [0.21, 0.17, 0.25], p: [0.31, 1.335, 0], c: vest, ao: 0.85 },
      // 脖子、头、头盔（穹顶 + 帽檐 + 夜视仪支架 + 侧导轨）、耳罩
      { t: "cyl", n: 8, s: [0.14, 0.1, 0.14], p: [0, 1.41, 0], c: tint(skin, 0.75), top: [0.9] },
      { t: "sph", n: 10, rows: 8, s: [0.23, 0.27, 0.25], p: [0, 1.56, 0], c: skin, ao: 0.72 },
      { t: "sph", n: 12, rows: 6, cut: 0.5, s: [0.34, 0.34, 0.36], p: [0, 1.638, 0.005], c: suit, ao: 0.8 },
      { t: "cyl", n: 12, s: [0.352, 0.04, 0.372], p: [0, 1.648, 0.005], c: suitD, top: [0.97], ao: 1 },
      { s: [0.075, 0.05, 0.045], p: [0, 1.73, -0.165], r: [-0.4, 0, 0], c: gunDark, ao: 1, b: 0.01 },
      { s: [0.02, 0.026, 0.12], p: [-0.16, 1.672, 0.01], c: gunDark, ao: 1 },
      { s: [0.02, 0.026, 0.12], p: [0.16, 1.672, 0.01], c: gunDark, ao: 1 },
      { t: "cyl", axis: "x", n: 10, s: [0.05, 0.115, 0.115], p: [-0.142, 1.57, 0.01], c: boot },
      { t: "cyl", axis: "x", n: 10, s: [0.05, 0.115, 0.115], p: [0.142, 1.57, 0.01], c: boot },
    ];
    body.add(new THREE.Mesh(partsGeometry(solid), mat));
    body.add(new THREE.Mesh(partsGeometry([
      { s: [0.565, 0.035, 0.345], p: [0, 1.33, 0], c: accent, ao: 1 },
      { s: [0.21, 0.06, 0.03], p: [0, 1.585, -0.13], c: accent, ao: 1, b: 0.012 },
      { s: [0.012, 0.045, 0.1], p: [-0.416, 1.36, 0], c: accent, ao: 1 },
      { s: [0.012, 0.045, 0.1], p: [0.416, 1.36, 0], c: accent, ao: 1 },
      { t: "sph", n: 6, rows: 4, s: [0.03, 0.03, 0.03], p: [0, 1.805, 0.07], c: accent, ao: 1 },
    ]), glowMat));

    const legs = [];
    for (const side of [-1, 1]) {
      const pivot = new THREE.Group();
      pivot.position.set(side * 0.15, 0.82, 0);
      pivot.add(new THREE.Mesh(partsGeometry([
        { t: "cyl", n: 8, s: [0.19, 0.42, 0.215], p: [0, -0.2, 0], c: suit, bot: [0.84], ao: 0.82 },
        { s: [0.045, 0.13, 0.11], p: [side * 0.1, -0.2, -0.01], c: vestD, b: 0.012 },
        { t: "sph", n: 8, rows: 6, s: [0.14, 0.15, 0.065], p: [0, -0.44, -0.088], c: vest, ao: 0.85 },
        { t: "cyl", n: 8, s: [0.155, 0.36, 0.17], p: [0, -0.6, 0], c: suitD, bot: [0.86], ao: 0.78 },
        { t: "cyl", n: 8, s: [0.16, 0.1, 0.17], p: [0, -0.7, 0], c: boot, ao: 0.85 },
        { s: [0.17, 0.12, 0.28], p: [0, -0.765, -0.035], c: boot, ao: 0.75, b: 0.035 },
        { s: [0.176, 0.03, 0.29], p: [0, -0.81, -0.035], c: tint(boot, 0.6), ao: 1, b: 0.008 },
      ]), mat));
      body.add(pivot);
      legs.push(pivot);
    }

    // 手臂朝 -Z（前方）抬起：旧模型 rotation.x 取负值，手臂其实伸在身后。
    const arms = [];
    for (const side of [-1, 1]) {
      const len = side < 0 ? 0.54 : 0.42;
      const fore = len - 0.22;
      const pivot = new THREE.Group();
      pivot.position.set(side * 0.36, 1.34, 0);
      pivot.add(new THREE.Mesh(partsGeometry([
        { t: "cyl", n: 8, s: [0.145, 0.27, 0.155], p: [0, -0.11, 0], c: suit, bot: [0.88], ao: 0.85 },
        { t: "sph", n: 8, rows: 5, s: [0.11, 0.1, 0.07], p: [0, -0.25, 0.058], c: vest, ao: 0.9 },
        { t: "cyl", n: 8, s: [0.125, fore, 0.135], p: [0, -0.24 - fore / 2, 0], c: suitD, bot: [0.84], ao: 0.85 },
        { s: [0.11, 0.11, 0.125], p: [0, -len - 0.03, 0], c: boot, ao: 0.9, b: 0.03 },
      ]), mat));
      body.add(pivot);
      arms.push(pivot);
    }

    const gunGroup = new THREE.Group();
    gunGroup.position.set(0.16, 1.24, -0.34);
    gunGroup.add(new THREE.Mesh(partsGeometry([
      { s: [0.075, 0.09, 0.34], p: [0, 0, -0.02], c: gun, ao: 0.8, b: 0.012 },
      { t: "cyl", axis: "z", n: 8, rot: Math.PI / 8, flat: true, s: [0.078, 0.078, 0.25], p: [0, 0.005, -0.32], c: gunDark, ao: 0.85 },
      { t: "cyl", axis: "z", n: 8, s: [0.03, 0.03, 0.2], p: [0, 0.015, -0.52], c: gunDark, ao: 1 },
      { t: "cyl", axis: "z", n: 8, s: [0.048, 0.048, 0.06], p: [0, 0.015, -0.6], c: gun, ao: 1 },
      { t: "cyl", axis: "z", n: 8, s: [0.036, 0.036, 0.12], p: [0, 0.015, 0.13], c: gunDark, ao: 1 },
      { s: [0.055, 0.1, 0.2], p: [0, -0.02, 0.26], c: gunDark, bot: [1, 0.8], b: 0.012 },
      { s: [0.045, 0.12, 0.065], p: [0, -0.1, 0.08], r: [-0.3, 0, 0], c: gunDark, b: 0.01 },
      { s: [0.05, 0.17, 0.08], p: [0, -0.12, -0.08], r: [0.2, 0, 0], c: gunDark, ao: 0.7, b: 0.01 },
      { s: [0.035, 0.025, 0.09], p: [0, 0.055, -0.04], c: gunDark, ao: 1 },
      { t: "cyl", axis: "z", n: 10, s: [0.048, 0.048, 0.1], p: [0, 0.088, -0.04], c: gunDark, ao: 1 },
      { s: [0.012, 0.04, 0.014], p: [0, 0.055, -0.42], c: gunDark, ao: 1 },
    ]), mat));
    body.add(gunGroup);

    arms[0].rotation.set(1.32, 0, 0.7);
    arms[1].rotation.set(0.98, 0, -0.5);

    const flash = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.flashTex,
      color: 0xffd9a0,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }));
    flash.position.set(0, 0.02, -0.66);
    flash.scale.set(0.5, 0.5, 1);
    flash.visible = false;
    gunGroup.add(flash);

    const gunTip = new THREE.Object3D();
    gunTip.position.set(0, 0.015, -0.63);
    gunGroup.add(gunTip);

    const blob = new THREE.Mesh(
      new THREE.PlaneGeometry(1.5, 1.5),
      new THREE.MeshBasicMaterial({
        map: this.blobTex,
        transparent: true,
        opacity: 0.6,
        depthWrite: false,
      })
    );
    blob.rotation.x = -Math.PI / 2;
    blob.position.y = 0.025;
    group.add(blob);

    const nameSprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: nameTexture("玩家", nameColor),
      transparent: true,
      depthWrite: false,
      depthTest: true,
    }));
    nameSprite.position.set(0, 2.12, 0);
    nameSprite.scale.set(1.75, 0.44, 1);
    group.add(nameSprite);

    return {
      group,
      body,
      legs,
      arms,
      gunGroup,
      gunTip,
      flash,
      flashTime: 0,
      nameSprite,
      name: "",
      walkPhase: 0,
      fall: 0,
      crouch: 0,
    };
  }

  _soldierPalette(outfit) {
    return {
      suit: outfit?.suit ?? COLORS.enemyDim,
      vest: outfit?.vest ?? 0x5a3a26,
      skin: 0x3a332c,
      boot: COLORS.boot,
      gun: 0x4a4c50,
      gunDark: 0x2e3034,
      accent: 0xff7a4a,
    };
  }

  _buildSoldiers() {
    // 1v1 中远端玩家永远是对手：两个槽位都用敌方配色，避免坐 1 号位时看到“友军蓝”的敌人。
    // 对手买了作战服时按他的配色重建（名牌仍是敌方橙色，敌我一眼可辨）。
    this.soldierMat = lambert(0xffffff, { vertexColors: true });
    this.soldierGlowMat = basic(0xffffff, { vertexColors: true });
    this.models = [null, null];
    this.outfitIds = [null, null];
    this.outfits = [null, null];
    for (let slot = 0; slot < 2; slot++) {
      const m = this._makeSoldier(this._soldierPalette(null), ENEMY_NAME_COLOR);
      m.group.visible = false;
      this.scene.add(m.group);
      this.models[slot] = m;
    }
  }

  _disposeGroup(group) {
    group.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.isSprite && o.material) o.material.dispose();
    });
  }

  /** 对手的作战服；outfit 为目录项（含 suit / vest），null = 默认 */
  setRemoteOutfit(slot, outfit) {
    const id = outfit?.id || null;
    if (slot < 0 || slot > 1 || this.outfitIds[slot] === id) return;
    this.outfitIds[slot] = id;
    this.outfits[slot] = outfit || null;
    this._rebuildSoldier(slot);
  }

  _rebuildSoldier(slot) {
    const old = this.models[slot];
    const m = this._makeSoldier(this._soldierPalette(this.outfits[slot]), ENEMY_NAME_COLOR);
    if (old) {
      m.group.visible = old.group.visible;
      m.group.position.copy(old.group.position);
      m.group.rotation.copy(old.group.rotation);
      m.name = "";
      this.scene.remove(old.group);
      old.nameSprite?.material?.map?.dispose();
      this._disposeGroup(old.group);
    }
    this.scene.add(m.group);
    this.models[slot] = m;
    if (this.remoteSlot === slot) this.remoteModel = m;
  }

  /** 低画质用更少段数的角色 / 枪模（外形相同），切换画质时重建 */
  _applyModelDetail() {
    const detail = this.qualityMode === "low" ? 0 : 1;
    if (detail === DETAIL) return;
    DETAIL = detail;
    for (let slot = 0; slot < 2; slot++) this._rebuildSoldier(slot);
    if (this.vmGroup) this._rebuildViewmodel();
  }

  /** 武器涂装：重建第一人称枪模（3 个合并网格，开销很小） */
  setWeaponSkin(skin) {
    const id = skin?.id || null;
    if ((this.weaponSkin?.id || null) === id) return;
    this.weaponSkin = skin || null;
    if (!this.vmGroup) return;
    this._rebuildViewmodel();
  }

  _rebuildViewmodel() {
    const old = this.vmGroup;
    const pos = old.position.clone(), rot = old.rotation.clone(), visible = old.visible;
    this.vmScene.remove(old);
    // 枪模材质每次构建都是新建的（不像士兵材质是共享的），一起释放
    old.traverse((o) => { if (o.material && !o.isSprite) o.material.dispose?.(); });
    this._disposeGroup(old);
    this._buildViewmodel();
    this.vmGroup.position.copy(pos);
    this.vmGroup.rotation.copy(rot);
    this.vmGroup.visible = visible;
    for (const [key, group] of Object.entries(this.weaponGroups)) group.visible = key === (this.weaponId || "rifle");
  }

  _buildViewmodel() {
    // 每把枪 = 1 个实体网格 + 1 个发光网格：圆枪管、八角护木、圆筒红点镜和狙击镜（带喇叭口物镜、
    // 镜环、旋钮）、倒角机匣、圆柱袖子和手指，全部烘进同一网格的几何与顶点色，draw call 不变。
    // 武器涂装（金币商店）：只换枪身 / 深色件 / 发光件三种颜色，几何不变
    const skin = this.weaponSkin || {};
    const GUN = skin.gun ?? COLORS.gun;
    const DARK = skin.dark ?? COLORS.gunDark;
    const RAIL = 0x26282c;
    const SLEEVE = 0x4d5242;
    const GLOVE = 0x2a2926;
    const ACC = skin.acc ?? COLORS.accent;
    const LENS = 0x3f6650;
    const vmMat = lambert(0xffffff, { vertexColors: true });
    const vmGlow = basic(0xffffff, { vertexColors: true });

    // B = 盒子（extra 里可带 b 倒角 / top / bot / ao），C = 沿 Z 轴的圆柱（枪管、瞄具、护木）
    const B = (w, h, d, c, x, y, z, rx = 0, ry = 0, rz = 0, extra = null) => ({
      s: [w, h, d], p: [x, y, z], r: [rx, ry, rz], c, ...(extra || {}),
    });
    const C = (dia, len, c, x, y, z, extra = null) => ({
      t: "cyl", axis: "z", n: 10, s: [dia, dia, len], p: [x, y, z], c, ...(extra || {}),
    });
    // 袖子：沿 Z 的十边柱；手套：倒角盒 + 圆柱手指
    const S = (w, h, d, x, y, z, rx, ry, rz) => ({
      t: "cyl", axis: "z", n: 10, s: [w, h, d], p: [x, y, z], r: [rx, ry, rz], c: SLEEVE, bot: [0.9], ao: 0.7,
    });
    const build = (solid, glow) => {
      const g = new THREE.Group();
      g.add(new THREE.Mesh(partsGeometry(solid), vmMat));
      if (glow.length) g.add(new THREE.Mesh(partsGeometry(glow), vmGlow));
      return g;
    };
    const addFlash = (parent, x, y, z, size) => {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: this.flashTex,
        color: 0xfff0c0,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }));
      sprite.position.set(x, y, z);
      sprite.scale.set(size, size, 1);
      sprite.visible = false;
      parent.add(sprite);
      return sprite;
    };
    const F = { ao: 1 };
    const bv = (b, more = null) => ({ b, ...(more || {}) });

    // ---------- 步枪 ----------
    const rifle = [
      // 上 / 下机匣、抛壳窗盖、顶部导轨
      B(0.08, 0.055, 0.44, GUN, 0, 0.025, -0.06, 0, 0, 0, bv(0.008, { ao: 0.85 })),
      B(0.07, 0.05, 0.3, tint(GUN, 0.9), 0, -0.025, 0.02, 0, 0, 0, bv(0.008)),
      B(0.004, 0.022, 0.07, RAIL, 0.042, 0.025, -0.02, 0, 0, 0, F),
      B(0.04, 0.012, 0.4, RAIL, 0, 0.058, -0.12, 0, 0, 0, F),
      // 八角护木（平面朝上）+ 两侧散热槽
      C(0.08, 0.3, DARK, 0, 0.008, -0.42, { n: 8, rot: Math.PI / 8, flat: true, ao: 0.75 }),
      // 枪管、导气箍、准星、制退器
      C(0.03, 0.24, DARK, 0, 0.018, -0.68, F),
      B(0.04, 0.045, 0.03, DARK, 0, 0.03, -0.6, 0, 0, 0, bv(0.006)),
      B(0.012, 0.05, 0.014, DARK, 0, 0.065, -0.6, 0, 0, 0, F),
      C(0.048, 0.07, GUN, 0, 0.018, -0.83, { ao: 0.9 }),
      C(0.054, 0.012, RAIL, 0, 0.018, -0.808, F),
      B(0.056, 0.012, 0.016, RAIL, 0, 0.018, -0.845, 0, 0, 0, F),
      // 缓冲管、枪托、托底板
      C(0.036, 0.12, DARK, 0, 0.01, 0.2, F),
      B(0.058, 0.1, 0.18, GUN, 0, -0.01, 0.3, 0, 0, 0, bv(0.012, { bot: [1, 0.85] })),
      B(0.062, 0.106, 0.02, RAIL, 0, -0.01, 0.395, 0, 0, 0, bv(0.006, F)),
      // 弹匣 + 底板（略带弧度：两段）
      B(0.05, 0.09, 0.085, DARK, 0, -0.075, 0.015, -0.1, 0, 0, bv(0.01, { ao: 0.75 })),
      B(0.05, 0.08, 0.085, DARK, 0, -0.145, 0.03, -0.3, 0, 0, bv(0.01, { ao: 0.7 })),
      B(0.056, 0.02, 0.092, RAIL, 0, -0.188, 0.047, -0.3, 0, 0, bv(0.005, F)),
      // 扳机护圈、扳机、握把
      B(0.012, 0.012, 0.07, DARK, 0, -0.058, 0.11, 0, 0, 0, F),
      B(0.006, 0.03, 0.008, RAIL, 0, -0.045, 0.1, 0, 0, 0, F),
      B(0.052, 0.13, 0.075, DARK, 0, -0.09, 0.18, 0.2, 0, 0, bv(0.014, { ao: 0.75 })),
      // 红点镜：底座 + 圆筒 + 后照门
      B(0.04, 0.018, 0.08, DARK, 0, 0.073, -0.08, 0, 0, 0, F),
      C(0.05, 0.1, DARK, 0, 0.106, -0.08, { n: 12, ao: 0.85 }),
      B(0.03, 0.025, 0.015, DARK, 0, 0.075, 0.08, 0, 0, 0, bv(0.004, F)),
      // 手臂与手套
      S(0.16, 0.13, 0.3, 0.11, -0.22, 0.12, 0.3, -0.5, 0.5),
      S(0.13, 0.12, 0.22, -0.12, -0.18, -0.26, 0.1, 0.55, -0.45),
      B(0.07, 0.08, 0.1, GLOVE, 0, -0.08, 0.15, 0.2, 0, 0, bv(0.02)),
      C(0.02, 0.06, GLOVE, 0.025, -0.045, 0.1, { n: 6, ...F }),
      B(0.07, 0.08, 0.1, GLOVE, 0, -0.055, -0.28, 0.1, 0, 0, bv(0.02)),
      { t: "cyl", axis: "x", n: 8, s: [0.084, 0.032, 0.07], p: [0, -0.02, -0.3], c: tint(GLOVE, 1.18), ao: 1 },
    ];
    for (let i = 0; i < 6; i++) rifle.push(B(0.046, 0.008, 0.014, RAIL, 0, 0.067, -0.29 + i * 0.065, 0, 0, 0, F));
    for (const z of [-0.34, -0.42, -0.5]) {
      for (const sx of [-1, 1]) rifle.push(B(0.006, 0.02, 0.045, RAIL, sx * 0.037, 0.008, z, 0, 0, 0, F));
    }
    this.rifleGroup = build(rifle, [
      B(0.004, 0.008, 0.16, ACC, -0.0415, 0.035, -0.1, 0, 0, 0, F),
      C(0.04, 0.004, LENS, 0, 0.106, -0.131, { n: 12, ...F }),
      C(0.04, 0.004, LENS, 0, 0.106, -0.029, { n: 12, ...F }),
    ]);
    this.vmFlashes = {};
    this.vmFlashes.rifle = addFlash(this.rifleGroup, 0, 0.02, -0.92, 0.34);

    // ---------- 手枪 ----------
    const pistol = [
      B(0.062, 0.058, 0.3, GUN, 0, 0.032, -0.1, 0, 0, 0, bv(0.01, { ao: 0.85 })),
      B(0.004, 0.02, 0.06, RAIL, 0.032, 0.04, -0.12, 0, 0, 0, F),
      B(0.054, 0.038, 0.24, DARK, 0, -0.013, -0.12, 0, 0, 0, bv(0.008, { ao: 0.85 })),
      C(0.028, 0.03, RAIL, 0, 0.03, -0.255, F),
      C(0.014, 0.006, 0x101114, 0, 0.03, -0.272, { n: 8, ...F }),
      B(0.04, 0.012, 0.06, RAIL, 0, -0.035, -0.2, 0, 0, 0, F),
      B(0.05, 0.16, 0.085, DARK, 0, -0.1, 0.02, -0.2, 0, 0, bv(0.016, { ao: 0.7 })),
      B(0.054, 0.1, 0.06, RAIL, 0, -0.1, 0.02, -0.2, 0, 0, bv(0.01, F)),
      B(0.054, 0.018, 0.09, RAIL, 0, -0.178, 0.036, -0.2, 0, 0, bv(0.006, F)),
      { t: "cyl", axis: "x", n: 8, s: [0.054, 0.024, 0.024], p: [0, -0.045, -0.06], c: DARK, open: true, ...F },
      B(0.005, 0.025, 0.008, RAIL, 0, -0.04, -0.045, 0, 0, 0, F),
      B(0.04, 0.016, 0.016, DARK, 0, 0.069, 0.035, 0, 0, 0, F),
      B(0.01, 0.016, 0.012, DARK, 0, 0.069, -0.235, 0, 0, 0, F),
      B(0.012, 0.022, 0.03, DARK, 0, 0.03, 0.06, 0, 0, 0, bv(0.004, F)),
      S(0.14, 0.12, 0.24, 0.09, -0.2, 0.1, 0.3, -0.5, 0.5),
      S(0.12, 0.11, 0.2, -0.1, -0.17, -0.05, 0.1, 0.55, -0.45),
      B(0.065, 0.075, 0.09, GLOVE, 0, -0.08, 0.03, 0, 0, 0, bv(0.02)),
      { t: "cyl", axis: "x", n: 8, s: [0.075, 0.05, 0.06], p: [0, -0.1, 0.0], c: tint(GLOVE, 1.18) },
      C(0.02, 0.05, GLOVE, 0.026, -0.03, -0.04, { n: 6, ...F }),
    ];
    for (const z of [0.0, 0.016, 0.032]) pistol.push(B(0.065, 0.04, 0.006, RAIL, 0, 0.036, z, 0, 0, 0, F));
    this.pistolGroup = build(pistol, [
      { t: "sph", n: 6, rows: 4, s: [0.008, 0.008, 0.004], p: [-0.012, 0.07, 0.044], c: ACC, ...F },
      { t: "sph", n: 6, rows: 4, s: [0.008, 0.008, 0.004], p: [0.012, 0.07, 0.044], c: ACC, ...F },
      { t: "sph", n: 6, rows: 4, s: [0.008, 0.008, 0.004], p: [0, 0.072, -0.242], c: ACC, ...F },
      B(0.003, 0.006, 0.12, ACC, -0.0325, 0.032, -0.12, 0, 0, 0, F),
    ]);
    this.vmFlashes.pistol = addFlash(this.pistolGroup, 0, 0.02, -0.36, 0.28);

    // ---------- 狙击枪 ----------
    this.sniperGroup = build([
      // 枪身、枪托、托腮板
      B(0.075, 0.09, 0.72, GUN, 0, 0, -0.1, 0, 0, 0, bv(0.014, { ao: 0.8 })),
      B(0.06, 0.085, 0.3, GUN, 0, -0.005, 0.34, 0, 0, 0, bv(0.014, { bot: [1, 0.85] })),
      B(0.064, 0.09, 0.02, RAIL, 0, -0.005, 0.5, 0, 0, 0, bv(0.006, F)),
      B(0.05, 0.035, 0.18, tint(GUN, 1.1), 0, 0.06, 0.3, 0, 0, 0, bv(0.012, { ao: 0.9 })),
      // 锥形枪管 + 制退器
      C(0.03, 0.72, DARK, 0, 0.015, -0.78, { top: [1.15], bot: [0.85], ...F }),
      C(0.05, 0.1, GUN, 0, 0.015, -1.17, { ao: 0.9 }),
      B(0.058, 0.016, 0.02, RAIL, 0, 0.015, -1.15, 0, 0, 0, F),
      B(0.058, 0.016, 0.02, RAIL, 0, 0.015, -1.19, 0, 0, 0, F),
      // 瞄准镜：底座、主镜筒、物镜喇叭口、目镜、镜环、调节旋钮
      B(0.045, 0.06, 0.18, DARK, 0, 0.09, -0.2, 0, 0, 0, bv(0.008)),
      C(0.05, 0.38, DARK, 0, 0.135, -0.26, { n: 12, ao: 0.9 }),
      C(0.074, 0.1, DARK, 0, 0.135, -0.47, { n: 12, top: [0.68], ao: 0.85 }),
      C(0.064, 0.07, DARK, 0, 0.135, -0.05, { n: 12, bot: [0.8], ao: 0.85 }),
      C(0.06, 0.026, RAIL, 0, 0.135, -0.34, { n: 12, ...F }),
      C(0.06, 0.026, RAIL, 0, 0.135, -0.17, { n: 12, ...F }),
      { t: "cyl", n: 10, s: [0.034, 0.03, 0.034], p: [0, 0.172, -0.26], c: RAIL, ao: 1 },
      { t: "cyl", axis: "x", n: 10, s: [0.03, 0.034, 0.034], p: [0.04, 0.135, -0.26], c: RAIL, ao: 1 },
      // 握把、拉机柄（圆杆 + 球头）
      B(0.055, 0.1, 0.1, DARK, 0, -0.09, 0.06, -0.16, 0, 0, bv(0.014)),
      B(0.05, 0.045, 0.09, DARK, 0.06, 0.02, 0.06, 0, 0, 0, bv(0.01)),
      { t: "cyl", axis: "x", n: 8, s: [0.07, 0.018, 0.018], p: [0.08, 0.03, 0.08], c: DARK, ao: 1 },
      { t: "sph", n: 8, rows: 6, s: [0.036, 0.036, 0.036], p: [0.118, 0.026, 0.08], c: RAIL, ao: 1 },
      // 弹匣、扳机、收起的两脚架
      B(0.05, 0.12, 0.07, DARK, 0, -0.09, -0.12, 0, 0, 0, bv(0.01, { ao: 0.7 })),
      B(0.012, 0.012, 0.08, DARK, 0, -0.058, 0.0, 0, 0, 0, F),
      C(0.014, 0.24, RAIL, -0.022, -0.055, -0.5, { n: 6, ...F }),
      C(0.014, 0.24, RAIL, 0.022, -0.055, -0.5, { n: 6, ...F }),
      B(0.06, 0.02, 0.03, RAIL, 0, -0.05, -0.37, 0, 0, 0, bv(0.005, F)),
      // 手臂与手套
      S(0.16, 0.13, 0.3, 0.11, -0.22, 0.14, 0.3, -0.5, 0.5),
      S(0.13, 0.12, 0.22, -0.12, -0.18, -0.32, 0.1, 0.55, -0.45),
      B(0.07, 0.08, 0.1, GLOVE, 0, -0.08, 0.16, 0.2, 0, 0, bv(0.02)),
      B(0.07, 0.08, 0.1, GLOVE, 0, -0.055, -0.34, 0.1, 0, 0, bv(0.02)),
      { t: "cyl", axis: "x", n: 8, s: [0.086, 0.032, 0.07], p: [0, -0.03, -0.35], c: tint(GLOVE, 1.18), ao: 1 },
    ], [
      C(0.064, 0.004, LENS, 0, 0.135, -0.522, { n: 12, ...F }),
      C(0.056, 0.004, LENS, 0, 0.135, -0.014, { n: 12, ...F }),
      B(0.003, 0.008, 0.3, ACC, -0.039, 0.02, -0.1, 0, 0, 0, F),
    ]);
    this.vmFlashes.sniper = addFlash(this.sniperGroup, 0, 0.015, -1.25, 0.55);

    this.weaponGroups = {
      rifle: this.rifleGroup,
      pistol: this.pistolGroup,
      sniper: this.sniperGroup,
    };
    this.vmGroup = new THREE.Group();
    this.vmGroup.add(this.rifleGroup);
    this.vmGroup.add(this.pistolGroup);
    this.vmGroup.add(this.sniperGroup);
    this.pistolGroup.visible = false;
    this.sniperGroup.visible = false;
    this.vmGroup.position.set(0.27, -0.26, -0.55);
    this.vmGroup.scale.setScalar(0.9);
    this.vmScene.add(this.vmGroup);
  }

  _buildEffects() {
    // 对手开护盾时的护罩：一个 80 面的二十面体细分球，平时隐藏（不占 draw call），开盾时只多 1 次 draw call
    this.shieldBubble = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.62, 1),
      new THREE.MeshBasicMaterial({
        color: 0x7fd0ff,
        transparent: true,
        opacity: 0.16,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      })
    );
    this.shieldBubble.scale.set(1, 1.55, 1);
    this.shieldBubble.visible = false;
    this.shieldBubble.frustumCulled = false;
    this.scene.add(this.shieldBubble);
    this.shieldPhase = 0;

    const tracerGeo = new THREE.BoxGeometry(1, 1, 1);
    this.tracerPool = [];
    for (let i = 0; i < 18; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffe3a3,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(tracerGeo, mat);
      mesh.visible = false;
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      this.tracerPool.push({ mesh, mat, life: 0, max: 0.1, base: 0.03 });
    }

    this.sparkPool = [];
    for (let i = 0; i < 72; i++) {
      const mat = new THREE.SpriteMaterial({
        map: this.sparkTex,
        color: 0xffffff,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.visible = false;
      this.scene.add(sprite);
      this.sparkPool.push({ sprite, mat, life: 0, max: 0.2, vx: 0, vy: 0, vz: 0, grav: 3 });
    }

    this.smokePool = [];
    for (let i = 0; i < 14; i++) {
      const mat = new THREE.SpriteMaterial({
        map: this.smokeTex,
        color: 0xd8dbdf,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.visible = false;
      this.scene.add(sprite);
      this.smokePool.push({ sprite, mat, life: 0, max: 0.7, vx: 0, vy: 0, vz: 0 });
    }

    this.holePool = [];
    for (let i = 0; i < 26; i++) {
      const mat = new THREE.SpriteMaterial({
        map: this.holeTex,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.visible = false;
      this.scene.add(sprite);
      this.holePool.push({ sprite, mat, life: 0, max: 9 });
    }
  }

  _bindResize() {
    this._onResize = () => this.resize();
    window.addEventListener("resize", this._onResize);
    if (typeof ResizeObserver !== "undefined") {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(this.canvas);
    }
  }

  resize() {
    const w = Math.max(1, this.canvas.clientWidth || window.innerWidth);
    const h = Math.max(1, this.canvas.clientHeight || window.innerHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.vmCamera.aspect = w / h;
    this.vmCamera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  _pixelRatio() {
    const dpr = window.devicePixelRatio || 1;
    if (this.qualityMode === "high") return Math.min(1.75, dpr);
    if (this.qualityMode === "low") return 0.65;
    return Math.max(0.5, Math.min(1.5, dpr) * this.resScale);
  }

  applyResolution() {
    this.renderer.setPixelRatio(this._pixelRatio());
    this.resize();
  }

  setQuality(mode) {
    this.qualityMode = ["high", "low", "auto"].includes(mode) ? mode : "auto";
    this.resScale = 1;
    this._applyModelDetail();
    this.applyResolution();
    return this.qualityMode;
  }

  setFov(fov) {
    this.fov = Math.max(60, Math.min(110, Number(fov) || 82));
    if (this.adsMix < 0.2) {
      this.fovCurrent = this.fov;
      this.camera.fov = this.fov;
      this.camera.updateProjectionMatrix();
    }
  }

  setAiming(aiming, weaponId) {
    this.adsTarget = aiming ? 1 : 0;
    this.aimWeapon = weaponId || this.weaponId;
  }

  setMode(mode) {
    this.mode = mode;
    if (mode === "menu") {
      this.vmGroup.visible = false;
      for (const m of this.models) if (m) m.group.visible = false;
      if (this.shieldBubble) this.shieldBubble.visible = false;
      this.remoteModel = null;
      this.remoteSlot = -1;
      this.adsMix = 0;
      this.adsTarget = 0;
      this.scoped = false;
    } else {
      this.vmGroup.visible = true;
      this.menuTime = 0;
      this.eyeHeight = PLAYER.eye;
      this.crouchMix = 0;
      this.deathMix = 0;
      this.punchPitch = 0;
      this.punchYaw = 0;
      this.shake = 0;
      this.swayX = 0;
      this.swayY = 0;
      this.bobPhase = 0;
      this.weaponKick = 0;
      this.switchAnim = 0;
      this.reloadLeft = 0;
      this.lastViewYaw = 0;
      this.lastViewPitch = 0;
      this.adsMix = 0;
      this.adsTarget = 0;
      this.scoped = false;
      this.vmGroup.position.set(0.27, -0.26, -0.55);
      this.vmGroup.rotation.set(0, 0, 0);
      this.fovCurrent = this.fov;
      this.camera.fov = this.fov;
      this.camera.updateProjectionMatrix();
    }
  }

  primeView(yaw, pitch) {
    this.lastViewYaw = yaw;
    this.lastViewPitch = pitch;
  }

  setLocalSlot(slot) {
    this.localSlot = slot;
    for (let i = 0; i < 2; i++) {
      if (this.models[i]) this.models[i].group.visible = false;
    }
    this.remoteSlot = -1;
    this.remoteModel = null;
  }

  setWeapon(id) {
    if (!WEAPONS[id] || id === this.weaponId) return;
    this.weaponId = id;
    for (const [key, group] of Object.entries(this.weaponGroups)) {
      group.visible = key === id;
    }
    this.switchAnim = 0.22;
    this.weaponKick = Math.max(this.weaponKick, 0.35);
  }

  setReload(left) {
    this.reloadLeft = Math.max(0, left || 0);
  }

  setRemote(remote, dt = 0.016) {
    if (!remote) {
      if (this.shieldBubble) this.shieldBubble.visible = false;
      if (this.remoteModel) this.remoteModel.group.visible = false;
      this.remoteModel = null;
      this.remoteSlot = -1;
      return;
    }
    const slot = remote.slot;
    if (slot === this.localSlot) return;
    if (this.remoteSlot !== slot) {
      if (this.remoteModel) this.remoteModel.group.visible = false;
      this.remoteSlot = slot;
      this.remoteModel = this.models[slot] || null;
      if (this.remoteModel) this.remoteModel.group.visible = true;
    }
    const model = this.remoteModel;
    if (!model) return;
    model.group.visible = true;

    const crouchTarget = remote.crouch ? 1 : 0;
    model.crouch += (crouchTarget - model.crouch) * Math.min(1, dt * 12);
    model.group.scale.y = 1 - 0.3 * model.crouch;

    const fallTarget = remote.alive ? 0 : 1;
    model.fall += (fallTarget - model.fall) * Math.min(1, dt * (remote.alive ? 9 : 5));
    model.body.rotation.x = -model.fall * Math.PI * 0.48;
    model.group.position.set(remote.x, remote.y + model.fall * 0.32, remote.z);
    model.group.rotation.y = remote.yaw;
    model.nameSprite.visible = remote.alive !== false;

    if (remote.name && model.name !== remote.name) {
      model.name = remote.name;
      model.nameSprite.material.map?.dispose();
      model.nameSprite.material.map = nameTexture(remote.name, ENEMY_NAME_COLOR);
      model.nameSprite.material.needsUpdate = true;
    }

    const speed = Math.max(0, Math.min(8, remote.speed || 0));
    const amt = (remote.onGround === false ? 0.35 : 1) * Math.min(1, speed / 5);
    model.walkPhase += dt * (3.4 + speed * 1.6);
    const swing = Math.sin(model.walkPhase) * 0.6 * amt;
    model.legs[0].rotation.x = swing;
    model.legs[1].rotation.x = -swing;
    const aimLift = remote.aiming ? 0.14 : 0;
    model.arms[0].rotation.x = 1.32 - swing * 0.25 + aimLift;
    model.arms[1].rotation.x = 0.98 - swing * 0.18 + aimLift;
    model.gunGroup.position.y = 1.24 + (remote.aiming ? 0.045 : 0);
    model.body.position.y = Math.abs(Math.sin(model.walkPhase * 2)) * 0.025 * amt;

    if (model.flashTime > 0) {
      model.flashTime -= dt;
      if (model.flashTime <= 0) model.flash.visible = false;
    }

    const bubble = this.shieldBubble;
    if (bubble) {
      const on = remote.alive !== false && remote.shield > 0;
      bubble.visible = on;
      if (on) {
        this.shieldPhase += dt * 4;
        bubble.position.set(remote.x, remote.y + (remote.crouch ? 0.62 : 0.92), remote.z);
        bubble.scale.y = remote.crouch ? 1.05 : 1.55;
        bubble.rotation.y += dt * 0.8;
        // 超载时护罩变橙色（只改材质颜色，不加物体）
        const hex = remote.od > 0 ? 0xff8a2a : 0x7fd0ff;
        if (bubble.userData.hex !== hex) {
          bubble.userData.hex = hex;
          bubble.material.color.setHex(hex);
        }
        // 护盾越少越淡，让开枪的一方能看出快打破了
        bubble.material.opacity = (0.07 + 0.11 * Math.min(1, remote.shield / 50)) * (0.85 + 0.15 * Math.sin(this.shieldPhase));
      }
    }
  }

  // 世界坐标投到屏幕像素（侦测标记用）。复用一个向量，不产生垃圾。在身后或屏幕外时夹到屏幕边缘。
  projectToScreen(x, y, z) {
    const v = this._projV || (this._projV = new THREE.Vector3());
    const out = this._projOut || (this._projOut = { x: 0, y: 0, front: false });
    v.set(x, y, z).project(this.camera);
    const el = this.renderer.domElement;
    const w = el.clientWidth || window.innerWidth;
    const h = el.clientHeight || window.innerHeight;
    // 身后的点投影会镜像，翻回来；屏幕外的点夹到边缘，玩家能看出大致方向
    const behind = v.z > 1;
    out.x = (Math.max(-0.95, Math.min(0.95, behind ? -v.x : v.x)) * 0.5 + 0.5) * w;
    out.y = (Math.max(-0.92, Math.min(0.92, behind ? v.y : -v.y)) * 0.5 + 0.5) * h;
    out.front = true;
    return out;
  }

  // 自己冲刺时视野瞬间拉宽一点再回弹（updateCamera 每帧会平滑回目标 FOV，不额外开销）
  dashKick() {
    this.fovCurrent = Math.min(120, this.fovCurrent + 7);
  }

  flashRemote() {
    const model = this.remoteModel;
    if (!model) return;
    model.flash.visible = true;
    model.flash.material.rotation = Math.random() * Math.PI * 2;
    model.flash.scale.setScalar(0.45 + Math.random() * 0.15);
    model.flashTime = 0.06;
  }

  remoteGunPos(out = new THREE.Vector3()) {
    const model = this.remoteModel;
    if (!model) return null;
    model.gunTip.getWorldPosition(out);
    return out;
  }

  localMuzzle(weaponId = this.weaponId, out = new THREE.Vector3()) {
    this.camera.updateMatrixWorld();
    const z = weaponId === "sniper" ? -1.38 : weaponId === "pistol" ? -0.72 : -1.24;
    out.set(0.27, -0.21, z);
    return out.applyMatrix4(this.camera.matrixWorld);
  }

  addTracer(from, to, friendly = true, weaponId = "rifle") {
    const t = this.tracerPool.find((p) => p.life <= 0) || this.tracerPool[0];
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const len = Math.hypot(dx, dy, dz);
    if (len < 0.01) return;
    const dir = new THREE.Vector3(dx / len, dy / len, dz / len);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
    t.mesh.position.set((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2);
    t.mesh.quaternion.copy(q);
    t.base = weaponId === "sniper" ? 0.05 : weaponId === "pistol" ? 0.022 : 0.03;
    t.mesh.scale.set(t.base, t.base, len);
    t.mesh.visible = true;
    t.mat.color.setHex(weaponId === "sniper" ? 0xfff4dc : friendly ? 0xffe3a3 : 0xff9a6a);
    t.mat.opacity = 0.85;
    t.life = 0.1;
    t.max = 0.1;
  }

  localShot(end, weaponId = this.weaponId) {
    const from = this.localMuzzle(weaponId, new THREE.Vector3());
    this.addTracer(from, end, true, weaponId);
    const flash = this.vmFlashes[weaponId];
    if (flash) {
      flash.visible = true;
      flash.material.rotation = Math.random() * Math.PI * 2;
      const s = weaponId === "sniper" ? 0.62 : weaponId === "pistol" ? 0.28 : 0.38;
      flash.scale.set(s, s, 1);
    }
    this.vmFlashTime = 0.055;
    this.weaponKick = Math.min(1.7, this.weaponKick + (weaponId === "sniper" ? 1.2 : 0.6));
    this.spawnSmoke(from, true);
  }

  remoteShot(from, to, weaponId = "rifle") {
    const tip = this.remoteGunPos(new THREE.Vector3());
    const start = tip ? { x: tip.x, y: tip.y, z: tip.z } : from;
    this.addTracer(start, to, false, weaponId);
    this.flashRemote();
    this.spawnSmoke(start, false);
  }

  spawnSmoke(point, local) {
    const s = this.smokePool.find((p) => p.life <= 0) || this.smokePool[0];
    s.sprite.position.set(point.x, point.y, point.z);
    s.sprite.visible = true;
    s.mat.opacity = local ? 0.3 : 0.22;
    s.life = 0.6;
    s.max = 0.6;
    s.vx = (Math.random() - 0.5) * 0.35;
    s.vy = 0.35 + Math.random() * 0.3;
    s.vz = (Math.random() - 0.5) * 0.35;
    const sc = local ? 0.18 : 0.15;
    s.sprite.scale.set(sc, sc, 1);
  }

  impact(point, { friendly = true, decal = false, big = false } = {}) {
    const cam = this.camera.position;
    let dx = cam.x - point.x;
    let dy = cam.y - point.y;
    let dz = cam.z - point.z;
    const dl = Math.hypot(dx, dy, dz) || 1;
    dx /= dl;
    dy /= dl;
    dz /= dl;
    const n = big ? 14 : 9;
    for (let i = 0; i < n; i++) {
      const s = this.sparkPool.find((p) => p.life <= 0) || this.sparkPool[0];
      s.sprite.position.set(point.x, point.y, point.z);
      s.sprite.visible = true;
      const speed = (big ? 1.4 : 0.9) + Math.random() * (big ? 2.6 : 1.7);
      const spread = 0.9;
      s.vx = (dx + (Math.random() - 0.5) * spread) * speed;
      s.vy = (dy + (Math.random() - 0.5) * spread + 0.45) * speed;
      s.vz = (dz + (Math.random() - 0.5) * spread) * speed;
      s.grav = 3.2;
      s.life = 0.14 + Math.random() * (big ? 0.28 : 0.18);
      s.max = s.life;
      s.mat.color.setHex(big ? 0xffd278 : friendly ? 0xffdca8 : 0xffb27a);
      s.mat.opacity = 1;
      const sc = (big ? 0.1 : 0.06) + Math.random() * (big ? 0.1 : 0.06);
      s.sprite.scale.set(sc, sc, 1);
    }
    const flash = this.sparkPool.find((p) => p.life <= 0) || this.sparkPool[0];
    flash.sprite.position.set(point.x, point.y, point.z);
    flash.sprite.visible = true;
    flash.vx = flash.vy = flash.vz = 0;
    flash.grav = 0;
    flash.life = 0.07;
    flash.max = 0.07;
    flash.mat.color.setHex(big ? 0xffe2a0 : 0xffd28a);
    flash.mat.opacity = 1;
    flash.sprite.scale.set(big ? 0.34 : 0.22, big ? 0.34 : 0.22, 1);

    // 打在铁丝网上（矮墙以上、贴着围墙内侧）只有火花，不留弹孔贴花
    if (decal && point.y > PARAPET_H + 0.05 && Math.max(Math.abs(point.x), Math.abs(point.z)) > FENCE_IN - 0.06) decal = false;
    if (decal) {
      const d = this.holePool.find((p) => p.life <= 0) || this.holePool[0];
      d.sprite.position.set(point.x + dx * 0.02, point.y + dy * 0.02, point.z + dz * 0.02);
      d.sprite.visible = true;
      d.mat.opacity = 0.85;
      const sc = 0.09 + Math.random() * 0.035;
      d.sprite.scale.set(sc, sc, 1);
      d.sprite.material.rotation = Math.random() * Math.PI * 2;
      d.life = 9;
      d.max = 9;
    }
  }

  addPunch(amount) {
    this.punchPitch = Math.min(0.14, this.punchPitch + amount);
    this.punchYaw += (Math.random() - 0.5) * amount * 0.55;
  }

  addShake(amount) {
    this.shake = Math.min(1, this.shake + amount);
  }

  updateCamera(pos, view, state, dt) {
    if (this.mode !== "game") return;
    const weapon = WEAPONS[this.aimWeapon] || WEAPONS[this.weaponId] || WEAPONS.rifle;
    const wasAlive = state.alive !== false;
    this.adsTarget = wasAlive ? this.adsTarget : 0;
    this.adsMix += (this.adsTarget - this.adsMix) * Math.min(1, dt * 13);
    this.scoped = this.aimWeapon === "sniper" && this.adsMix > 0.62;
    this.vmGroup.visible = wasAlive && !this.scoped;

    const targetFov = this.fov + ((weapon.adsFov || this.fov) - this.fov) * this.adsMix;
    this.fovCurrent += (targetFov - this.fovCurrent) * Math.min(1, dt * 11);
    if (Math.abs(this.camera.fov - this.fovCurrent) > 0.02) {
      this.camera.fov = this.fovCurrent;
      this.camera.updateProjectionMatrix();
    }

    const targetEye = state.crouch ? PLAYER.crouchEye : PLAYER.eye;
    this.eyeHeight += (targetEye - this.eyeHeight) * Math.min(1, dt * 13);
    this.crouchMix += ((state.crouch ? 1 : 0) - this.crouchMix) * Math.min(1, dt * 12);

    const aliveTarget = state.alive ? 0 : 1;
    this.deathMix += (aliveTarget - this.deathMix) * Math.min(1, dt * 7);
    this.deathFall += (aliveTarget - this.deathFall) * Math.min(1, dt * 5);

    this.punchPitch *= Math.exp(-11 * dt);
    this.punchYaw *= Math.exp(-9 * dt);
    this.shake *= Math.exp(-7 * dt);

    const shakeX = (Math.random() - 0.5) * this.shake * 0.022;
    const shakeY = (Math.random() - 0.5) * this.shake * 0.018;
    const eye = this.eyeHeight - this.deathMix * (this.eyeHeight - 0.34);
    this.camera.position.set(pos.x + shakeX, pos.y + eye + shakeY, pos.z);
    this.camera.rotation.set(
      // 镜头 = 子弹方向：后坐力上跳只作用在枪模上。旧版把 punch 加在镜头上而子弹不含它，
      // 连射时准星比实际弹道高 ~0.02rad（20m 外约 0.4m），准星压着敌人子弹却打在脚下。
      view.pitch,
      view.yaw,
      -this.deathMix * 0.55 + (Math.random() - 0.5) * this.shake * 0.012
    );
    this.camera.updateMatrixWorld();

    if (this.vmGroup.visible) {
      const yawDelta = view.yaw - this.lastViewYaw;
      const pitchDelta = view.pitch - this.lastViewPitch;
      this.lastViewYaw = view.yaw;
      this.lastViewPitch = view.pitch;
      const aim = this.adsMix;
      const swayTX = Math.max(-0.035, Math.min(0.035, -yawDelta * 0.9)) * (1 - aim * 0.82);
      const swayTY = Math.max(-0.03, Math.min(0.03, -pitchDelta * 0.7)) * (1 - aim * 0.82);
      const k = Math.min(1, dt * 14);
      this.swayX += (swayTX - this.swayX) * k;
      this.swayY += (swayTY - this.swayY) * k;

      const speed = Math.min(7, state.speed || 0);
      const grounded = state.onGround !== false;
      this.bobPhase += dt * (1.6 + speed * 2.6);
      const bobAmt = (grounded ? Math.min(1, speed / 5) : 0.15) * (1 - aim * 0.85);
      const bobX = Math.sin(this.bobPhase) * 0.012 * bobAmt;
      const bobY = Math.abs(Math.cos(this.bobPhase)) * 0.01 * bobAmt;

      this.weaponKick *= Math.exp(-13 * dt);
      this.vmFlashTime -= dt;
      if (this.vmFlashTime <= 0) {
        for (const f of Object.values(this.vmFlashes)) f.visible = false;
      }

      const wp = WEAPONS[this.weaponId] || WEAPONS.rifle;
      const reload = Math.max(0, this.reloadLeft || 0);
      const rp = reload > 0 ? Math.min(1, reload / wp.reload) : 0;
      const dip = Math.sin(rp * Math.PI);
      const switchDip = this.switchAnim > 0 ? this.switchAnim : 0;
      this.switchAnim = Math.max(0, this.switchAnim - dt);
      const kick = this.weaponKick;

      const baseX = 0.27;
      const baseY = -0.26;
      const baseZ = -0.55;
      const adsX = this.weaponId === "sniper" ? 0.0 : 0.02;
      const adsY = this.weaponId === "sniper" ? -0.1 : -0.205;
      const adsZ = -0.5;
      this.vmGroup.position.set(
        lerp(baseX, adsX, aim) + this.swayX + bobX,
        lerp(baseY, adsY, aim) + this.swayY + bobY - dip * 0.26 - switchDip * 0.35,
        lerp(baseZ, adsZ, aim) + kick * 0.07
      );
      this.vmGroup.rotation.set(
        -dip * 0.55 + kick * 0.08 + this.punchPitch * 1.6 - switchDip * 0.7,
        -this.swayX * 2.2 * (1 - aim * 0.6),
        dip * 0.35 + this.swayY * 1.4
      );
    }
  }

  updateEffects(dt) {
    for (const t of this.tracerPool) {
      if (t.life <= 0) continue;
      t.life -= dt;
      const a = Math.max(0, t.life / t.max);
      t.mat.opacity = a * 0.85;
      t.mesh.scale.x = t.base * (0.7 + a * 0.3);
      t.mesh.scale.y = t.base * (0.7 + a * 0.3);
      if (t.life <= 0) t.mesh.visible = false;
    }
    for (const s of this.sparkPool) {
      if (s.life <= 0) continue;
      s.life -= dt;
      const a = Math.max(0, s.life / s.max);
      s.mat.opacity = a;
      s.vy -= s.grav * dt;
      s.sprite.position.x += s.vx * dt;
      s.sprite.position.y += s.vy * dt;
      s.sprite.position.z += s.vz * dt;
      if (s.life <= 0) s.sprite.visible = false;
    }
    for (const s of this.smokePool) {
      if (s.life <= 0) continue;
      s.life -= dt;
      const a = Math.max(0, s.life / s.max);
      s.mat.opacity = a * 0.28;
      s.sprite.position.x += s.vx * dt;
      s.sprite.position.y += s.vy * dt;
      s.sprite.position.z += s.vz * dt;
      s.vx *= 1 - 2 * dt;
      s.vz *= 1 - 2 * dt;
      const sc = s.sprite.scale.x + dt * 0.35;
      s.sprite.scale.set(sc, sc, 1);
      if (s.life <= 0) s.sprite.visible = false;
    }
    for (const d of this.holePool) {
      if (d.life <= 0) continue;
      d.life -= dt;
      if (d.life < 1) d.mat.opacity = Math.max(0, d.life) * 0.85;
      if (d.life <= 0) d.sprite.visible = false;
    }
  }

  update(dt) {
    this.gameTime += dt;
    if (this.mode === "menu") {
      this.menuTime += dt;
      const a = this.menuTime * 0.055 + 0.6;
      const h = 9.6 + Math.sin(this.menuTime * 0.16) * 0.55;
      this.camera.position.set(Math.sin(a) * 15.5, h, Math.cos(a) * 15.5);
      this.camera.lookAt(0, 1.2, 0);
      this.camera.rotation.z = Math.sin(this.menuTime * 0.11) * 0.012;
      this.camera.updateMatrixWorld();
      this.vmGroup.visible = false;
    }
    this.updateEffects(dt);

    if (this.mode === "game" && this.qualityMode === "auto") {
      this.adaptTimer += dt;
      this.adaptFrames++;
      if (this.adaptFrames >= 20) {
        const avg = this.adaptTimer / this.adaptFrames;
        let changed = false;
        if (avg > 1 / 42 && this.resScale > 0.55) {
          this.resScale = Math.max(0.55, this.resScale - 0.1);
          changed = true;
        } else if (avg < 1 / 58 && this.resScale < 1) {
          this.resScale = Math.min(1, this.resScale + 0.05);
          changed = true;
        }
        if (changed) this.applyResolution();
        this.adaptTimer = 0;
        this.adaptFrames = 0;
      }
    }
  }

  render() {
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    if (this.mode === "game" && this.vmGroup.visible) {
      this.renderer.clearDepth();
      this.renderer.render(this.vmScene, this.vmCamera);
    }
  }

  drawCalls() {
    return this.renderer.info?.render?.calls || 0;
  }
}
