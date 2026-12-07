// Gnoth 玩家服务（Steamworks 风格）：云存档（乐观锁冲突检测）、成就系统、玩家统计与排行榜、游玩时长心跳
import fs from "node:fs";
import path from "node:path";
import express, { Router } from "express";
import { db, GNOTH_STORAGE_DIR } from "../db.js";
import { getUser, str } from "../util.js";
import {
  canAccessAppContent, getActiveEntitlement, requireAppManager, requireGnothUser,
  resolveApp, sha256, verifyAppSecret,
} from "./auth.js";
import { notifyUser, setUserPresence } from "./presence.js";

const MAX_SAVE_FILE_BYTES = 10 * 1024 * 1024;  // 单存档槽位上限 10MB
const MAX_SAVE_APP_QUOTA = 50 * 1024 * 1024;   // 单用户单游戏云存档配额 50MB
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function normalizeSlot(raw) {
  const joined = Array.isArray(raw) ? raw.join("/") : str(raw);
  const clean = joined.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
  if (!clean || clean.length > 120 || clean.includes("\0")) return "";
  const segs = clean.split("/").filter(Boolean);
  if (!segs.length || segs.some((s) => s === "." || s === ".." || !/^[A-Za-z0-9._-]+$/.test(s))) return "";
  return segs.join("/");
}

function saveDiskPath(userId, appId, fileName) {
  const root = path.resolve(GNOTH_STORAGE_DIR, "saves", `u_${userId}`, `app_${appId}`);
  const full = path.resolve(root, fileName);
  if (!full.startsWith(root + path.sep)) return null;
  return { root, full };
}

function resolveActorForPlayerApi(req, app, requiredScope) {
  const appKey = req.get("x-gnoth-app-key");
  if (appKey) {
    if (!verifyAppSecret(app, appKey)) return { error: "X-Gnoth-App-Key 无效", status: 401 };
    const uid = Number(req.body?.userId || req.query.userId || req.body?.sub);
    if (!uid) return { error: "服务端调用需提供 userId", status: 400 };
    const u = getUser(uid);
    if (!u || u.banned) return { error: "目标用户不存在", status: 404 };
    return { user: u, viaServer: true };
  }
  if (req.gnothAuthError) return { error: "access_token 无效或已过期", status: 401 };
  if (!req.gnothAuth?.user) return { error: "未登录", status: 401 };
  if (requiredScope && req.gnothAuth.via === "bearer" && !req.gnothAuth.scopes.has(requiredScope)) {
    return { error: `令牌缺少权限 scope：${requiredScope}`, status: 403 };
  }
  return { user: req.gnothAuth.user, viaServer: false };
}

export function createPlayerRouter() {
  const r = Router();

  // ================= 云存档（Cloud Saves + 乐观锁冲突检测） =================
  r.get("/apps/:appId/cloud", requireGnothUser("gnoth.cloud"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const uid = req.gnothAuth.user.id;
    if (!canAccessAppContent(req.gnothAuth.user, app)) {
      return res.status(403).json({ error: "尚未拥有该应用" });
    }
    const rows = db.prepare("SELECT * FROM gnoth_cloud_saves WHERE user_id=? AND app_id=? ORDER BY updated_at DESC")
      .all(uid, app.id);
    const usedBytes = rows.reduce((s, x) => s + x.size_bytes, 0);
    res.json({
      appId: app.id,
      quotaBytes: MAX_SAVE_APP_QUOTA,
      usedBytes,
      slots: rows.map((x) => ({
        slot: x.slot,
        sizeBytes: x.size_bytes,
        sha256: x.sha256,
        revision: x.revision,
        updatedAt: x.updated_at,
      })),
    });
  });

  r.get("/apps/:appId/cloud/*slot", requireGnothUser("gnoth.cloud"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const uid = req.gnothAuth.user.id;
    if (!canAccessAppContent(req.gnothAuth.user, app)) return res.status(403).json({ error: "尚未拥有该应用" });
    const slot = normalizeSlot(req.params.slot);
    if (!slot) return res.status(400).json({ error: "非法存档槽位名称" });

    const row = db.prepare("SELECT * FROM gnoth_cloud_saves WHERE user_id=? AND app_id=? AND slot=?").get(uid, app.id, slot);
    if (!row) return res.status(404).json({ error: "云存档槽位不存在" });
    const loc = saveDiskPath(uid, app.id, row.file_name);
    if (!loc || !fs.existsSync(loc.full)) return res.status(404).json({ error: "存档文件已丢失" });

    res.set({
      "Content-Type": "application/octet-stream",
      "Content-Length": String(row.size_bytes),
      "X-Gnoth-Revision": String(row.revision),
      "X-Gnoth-SHA256": row.sha256,
      ETag: `"rev-${row.revision}-${row.sha256.slice(0, 12)}"`,
      "Cache-Control": "private, no-store",
    });
    fs.createReadStream(loc.full).pipe(res);
  });

  r.put(
    "/apps/:appId/cloud/*slot",
    requireGnothUser("gnoth.cloud"),
    (req, res, next) => {
      if (req.is("application/octet-stream")) {
        return express.raw({ type: "application/octet-stream", limit: MAX_SAVE_FILE_BYTES })(req, res, next);
      }
      next();
    },
    (req, res) => {
      const app = resolveApp(req.params.appId);
      if (!app) return res.status(404).json({ error: "应用不存在" });
      const uid = req.gnothAuth.user.id;
      if (!canAccessAppContent(req.gnothAuth.user, app)) return res.status(403).json({ error: "尚未拥有该应用" });
      const slot = normalizeSlot(req.params.slot);
      if (!slot) return res.status(400).json({ error: "非法存档槽位名称" });

      let buf;
      let baseRevHeader = req.get("x-gnoth-base-revision");
      let force = req.query.force === "1" || req.query.force === "true";

      if (Buffer.isBuffer(req.body)) {
        buf = req.body;
      } else {
        const b64 = str(req.body?.dataBase64 || req.body?.data).replace(/\s+/g, "");
        if (!b64) return res.status(400).json({ error: "缺少存档数据（octet-stream 或 dataBase64）" });
        buf = Buffer.from(b64, "base64");
        if (req.body?.baseRevision !== undefined && baseRevHeader === undefined) {
          baseRevHeader = String(req.body.baseRevision);
        }
        if (req.body?.force) force = true;
      }
      if (buf.length > MAX_SAVE_FILE_BYTES) {
        return res.status(413).json({ error: "单存档文件超出 10MB 限制" });
      }

      const existing = db.prepare("SELECT * FROM gnoth_cloud_saves WHERE user_id=? AND app_id=? AND slot=?").get(uid, app.id, slot);
      if (existing && baseRevHeader !== undefined && baseRevHeader !== "" && !force) {
        const baseRev = Number(baseRevHeader);
        if (!Number.isInteger(baseRev) || baseRev !== existing.revision) {
          return res.status(409).json({
            error: "云存档版本冲突，请确认保留本地还是覆盖云端",
            conflict: true,
            remote: {
              slot: existing.slot,
              revision: existing.revision,
              sizeBytes: existing.size_bytes,
              sha256: existing.sha256,
              updatedAt: existing.updated_at,
            },
          });
        }
      }

      const usedRow = db.prepare("SELECT COALESCE(SUM(size_bytes), 0) total FROM gnoth_cloud_saves WHERE user_id=? AND app_id=?")
        .get(uid, app.id);
      const nextUsed = (usedRow?.total || 0) - (existing?.size_bytes || 0) + buf.length;
      if (nextUsed > MAX_SAVE_APP_QUOTA) {
        return res.status(413).json({ error: "超出该游戏 50MB 云存档总配额" });
      }

      const hash = sha256(buf);
      const fileName = `${sha256(slot)}.bin`;
      const loc = saveDiskPath(uid, app.id, fileName);
      if (!loc) return res.status(400).json({ error: "非法存档路径" });
      fs.mkdirSync(loc.root, { recursive: true });
      const tmp = `${loc.full}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, loc.full);

      const nextRev = existing ? existing.revision + 1 : 1;
      const ts = Date.now();
      db.prepare(`
        INSERT INTO gnoth_cloud_saves (user_id, app_id, slot, file_name, size_bytes, sha256, revision, updated_at)
        VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(user_id, app_id, slot) DO UPDATE SET
          file_name=excluded.file_name,
          size_bytes=excluded.size_bytes,
          sha256=excluded.sha256,
          revision=excluded.revision,
          updated_at=excluded.updated_at
      `).run(uid, app.id, slot, fileName, buf.length, hash, nextRev, ts);

      res.set({ "X-Gnoth-Revision": String(nextRev), "X-Gnoth-SHA256": hash });
      res.json({ ok: true, slot, sizeBytes: buf.length, sha256: hash, revision: nextRev, updatedAt: ts });
    },
  );

  r.delete("/apps/:appId/cloud/*slot", requireGnothUser("gnoth.cloud"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const uid = req.gnothAuth.user.id;
    const slot = normalizeSlot(req.params.slot);
    if (!slot) return res.status(400).json({ error: "非法存档槽位名称" });

    const existing = db.prepare("SELECT * FROM gnoth_cloud_saves WHERE user_id=? AND app_id=? AND slot=?").get(uid, app.id, slot);
    if (!existing) return res.status(404).json({ error: "云存档槽位不存在" });
    db.prepare("DELETE FROM gnoth_cloud_saves WHERE user_id=? AND app_id=? AND slot=?").run(uid, app.id, slot);
    const loc = saveDiskPath(uid, app.id, existing.file_name);
    if (loc) {
      try { fs.unlinkSync(loc.full); } catch { /* ignore */ }
    }
    res.json({ ok: true, deleted: slot });
  });

  // ================= 成就定义、查询与解锁 =================
  r.put("/dev/apps/:appId/achievements", requireGnothUser(), requireAppManager, (req, res) => {
    const list = Array.isArray(req.body?.achievements) ? req.body.achievements : null;
    if (!list || list.length > 200) return res.status(400).json({ error: "achievements 需为最多 200 项数组" });

    const clean = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      const key = str(a?.key || a?.achKey).trim();
      const name = str(a?.name).trim().slice(0, 60);
      if (!KEY_RE.test(key)) return res.status(400).json({ error: `成就 key 不合法：${key}` });
      if (!name) return res.status(400).json({ error: `成就 ${key} 缺少名称` });
      if (seen.has(key)) return res.status(400).json({ error: `重复成就 key：${key}` });
      seen.add(key);
      clean.push({
        key,
        name,
        description: str(a?.description).trim().slice(0, 240),
        iconUrl: str(a?.iconUrl).trim().slice(0, 300),
        hidden: a?.hidden ? 1 : 0,
        points: Math.max(0, Math.min(1000, Math.trunc(Number(a?.points) || 10))),
        sortOrder: i,
      });
    }

    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM gnoth_achievements WHERE app_id=?").run(req.gnothApp.id);
      const ins = db.prepare(`
        INSERT INTO gnoth_achievements (app_id, ach_key, name, description, icon_url, hidden, points, sort_order)
        VALUES (?,?,?,?,?,?,?,?)
      `);
      for (const a of clean) {
        ins.run(req.gnothApp.id, a.key, a.name, a.description, a.iconUrl, a.hidden, a.points, a.sortOrder);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    res.json({ ok: true, count: clean.length });
  });

  r.get("/apps/:appId/achievements", (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const viewerId = req.gnothAuth?.user?.id || 0;
    const isMgr = viewerId && (req.gnothAuth.user.role === "admin" || app.developer_user_id === viewerId);
    if (app.status !== "published" && !isMgr) return res.status(404).json({ error: "应用未上架" });

    const ownersCount = Math.max(1, db.prepare("SELECT COUNT(*) c FROM gnoth_entitlements WHERE app_id=? AND revoked_at IS NULL").get(app.id).c);
    const defs = db.prepare("SELECT * FROM gnoth_achievements WHERE app_id=? ORDER BY sort_order ASC, ach_key ASC").all(app.id);
    const mine = new Map(
      viewerId
        ? db.prepare("SELECT ach_key, unlocked_at FROM gnoth_user_achievements WHERE user_id=? AND app_id=?").all(viewerId, app.id).map((x) => [x.ach_key, x.unlocked_at])
        : [],
    );
    const globalCounts = new Map(
      db.prepare("SELECT ach_key, COUNT(*) c FROM gnoth_user_achievements WHERE app_id=? GROUP BY ach_key").all(app.id).map((x) => [x.ach_key, x.c]),
    );

    const achievements = defs.map((d) => {
      const unlockedAt = mine.get(d.ach_key) || null;
      const unlocked = Boolean(unlockedAt);
      const gCount = globalCounts.get(d.ach_key) || 0;
      return {
        key: d.ach_key,
        name: d.name,
        description: d.hidden && !unlocked && !isMgr ? "隐藏成就，解锁后可见" : d.description,
        iconUrl: d.icon_url,
        hidden: !!d.hidden,
        points: d.points,
        unlocked,
        unlockedAt,
        globalUnlockPct: Math.min(100, Math.round((gCount / ownersCount) * 1000) / 10),
      };
    });
    res.json({
      appId: app.id,
      unlockedCount: achievements.filter((a) => a.unlocked).length,
      totalCount: achievements.length,
      achievements,
    });
  });

  r.post("/apps/:appId/achievements/:key/unlock", (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const actor = resolveActorForPlayerApi(req, app, "gnoth.stats");
    if (actor.error) return res.status(actor.status).json({ error: actor.error });
    if (!actor.viaServer && !canAccessAppContent(actor.user, app)) {
      return res.status(403).json({ error: "尚未拥有该应用，无法解锁成就" });
    }
    const key = str(req.params.key).trim();
    const def = db.prepare("SELECT * FROM gnoth_achievements WHERE app_id=? AND ach_key=?").get(app.id, key);
    if (!def) return res.status(404).json({ error: `成就 ${key} 未定义` });

    const ts = Date.now();
    const rIns = db.prepare(`
      INSERT OR IGNORE INTO gnoth_user_achievements (user_id, app_id, ach_key, unlocked_at)
      VALUES (?,?,?,?)
    `).run(actor.user.id, app.id, key, ts);
    const newlyUnlocked = rIns.changes > 0;
    const row = db.prepare("SELECT unlocked_at FROM gnoth_user_achievements WHERE user_id=? AND app_id=? AND ach_key=?")
      .get(actor.user.id, app.id, key);

    if (newlyUnlocked) {
      notifyUser(actor.user.id, {
        type: "achievement_unlocked",
        appId: app.id,
        appTitle: app.title,
        achievement: { key: def.ach_key, name: def.name, description: def.description, points: def.points, iconUrl: def.icon_url },
        unlockedAt: row.unlocked_at,
      });
    }
    res.json({ ok: true, key, unlocked: true, newlyUnlocked, unlockedAt: row.unlocked_at });
  });

  // ================= 玩家统计（Stats）与排行榜（Leaderboard） =================
  r.get("/apps/:appId/stats", (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const actor = resolveActorForPlayerApi(req, app, "gnoth.stats");
    if (actor.error) return res.status(actor.status).json({ error: actor.error });

    const rows = db.prepare("SELECT stat_key, stat_value, updated_at FROM gnoth_user_stats WHERE user_id=? AND app_id=? ORDER BY stat_key ASC")
      .all(actor.user.id, app.id);
    const stats = {};
    for (const row of rows) stats[row.stat_key] = { value: row.stat_value, updatedAt: row.updated_at };
    res.json({ appId: app.id, userId: actor.user.id, stats });
  });

  r.put("/apps/:appId/stats", (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const actor = resolveActorForPlayerApi(req, app, "gnoth.stats");
    if (actor.error) return res.status(actor.status).json({ error: actor.error });
    if (!actor.viaServer && !canAccessAppContent(actor.user, app)) {
      return res.status(403).json({ error: "尚未拥有该应用，无法上报统计" });
    }

    const updates = Array.isArray(req.body?.updates) ? req.body.updates : [];
    if (!updates.length || updates.length > 50) return res.status(400).json({ error: "updates 需包含 1–50 项" });

    const ts = Date.now();
    const out = {};
    db.exec("BEGIN");
    try {
      const getStmt = db.prepare("SELECT stat_value FROM gnoth_user_stats WHERE user_id=? AND app_id=? AND stat_key=?");
      const upStmt = db.prepare(`
        INSERT INTO gnoth_user_stats (user_id, app_id, stat_key, stat_value, updated_at)
        VALUES (?,?,?,?,?)
        ON CONFLICT(user_id, app_id, stat_key) DO UPDATE SET stat_value=excluded.stat_value, updated_at=excluded.updated_at
      `);
      for (const u of updates) {
        const key = str(u?.key).trim();
        const op = str(u?.op || "set").trim().toLowerCase();
        const val = Number(u?.value);
        if (!KEY_RE.test(key) || !Number.isFinite(val)) {
          throw Object.assign(new Error(`非法统计项：${key}`), { status: 400 });
        }
        const cur = getStmt.get(actor.user.id, app.id, key);
        let next = val;
        if (cur) {
          if (op === "inc") next = cur.stat_value + val;
          else if (op === "max") next = Math.max(cur.stat_value, val);
          else if (op === "min") next = Math.min(cur.stat_value, val);
        }
        upStmt.run(actor.user.id, app.id, key, next, ts);
        out[key] = next;
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      return res.status(err.status || 400).json({ error: err.message || "更新统计失败" });
    }
    res.json({ ok: true, stats: out });
  });

  r.get("/apps/:appId/leaderboard/:statKey", (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const key = str(req.params.statKey).trim();
    if (!KEY_RE.test(key)) return res.status(400).json({ error: "非法 statKey" });
    const dir = req.query.order === "asc" ? "ASC" : "DESC";
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));

    const rows = db.prepare(`
      SELECT s.user_id, s.stat_value, s.updated_at, u.username, u.display_name
      FROM gnoth_user_stats s JOIN users u ON u.id = s.user_id
      WHERE s.app_id=? AND s.stat_key=? AND u.banned=0
      ORDER BY s.stat_value ${dir}, s.updated_at ASC
      LIMIT ?
    `).all(app.id, key, limit);
    res.json({
      appId: app.id,
      statKey: key,
      entries: rows.map((row, idx) => ({
        rank: idx + 1,
        userId: row.user_id,
        username: row.username,
        displayName: row.display_name || row.username,
        value: row.stat_value,
        updatedAt: row.updated_at,
      })),
    });
  });

  // ================= 游玩时长心跳（Playtime Heartbeat） =================
  r.post("/apps/:appId/playtime/heartbeat", requireGnothUser("gnoth.stats"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    const uid = req.gnothAuth.user.id;
    const ent = getActiveEntitlement(uid, app.id);
    if (!ent) return res.status(403).json({ error: "尚未拥有该应用，无法记录游玩时长" });

    const delta = Math.max(0, Math.min(600, Math.trunc(Number(req.body?.deltaSeconds) || 0)));
    const ts = Date.now();
    db.prepare(`
      UPDATE gnoth_entitlements
      SET playtime_seconds = playtime_seconds + ?, last_played_at = ?
      WHERE user_id = ? AND app_id = ?
    `).run(delta, ts, uid, app.id);

    if (req.body?.updatePresence !== false) {
      setUserPresence(uid, {
        status: "ingame",
        appId: app.id,
        appTitle: app.title,
        richPresence: req.body?.richPresence,
      });
    }
    const updated = getActiveEntitlement(uid, app.id);
    res.json({ ok: true, playtimeSeconds: updated.playtime_seconds, lastPlayedAt: updated.last_played_at });
  });

  return r;
}
