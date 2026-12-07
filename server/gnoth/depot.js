// Gnoth 版本分发、Wharf 风格分块增量同步与 HTTP Range 断点续传下载
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { Router } from "express";
import { db, GNOTH_STORAGE_DIR } from "../db.js";
import { str } from "../util.js";
import {
  ALLOWED_PLATFORMS, canAccessAppContent, requireAppManager, requireGnothUser,
  resolveApp, safeJson, sha256,
} from "./auth.js";

const SHA256_RE = /^[a-f0-9]{64}$/;
const CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MEDIA_FILE_RE = /^[a-f0-9-]+\.(?:jpg|png|webp)$/;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_DIRECT_PACKAGE_BYTES = 100 * 1024 * 1024;

function chunkDiskPath(hash) {
  return path.join(GNOTH_STORAGE_DIR, "chunks", hash.slice(0, 2), hash.slice(2, 4), hash);
}

function sanitizeFilename(name) {
  const base = path.basename(str(name || "build.zip").trim()).replace(/[^A-Za-z0-9._-]/g, "_");
  return base.slice(0, 120) || "build.zip";
}

function sanitizeRelPath(p) {
  const s = str(p).replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!s || s.length > 260 || s.includes("\0")) return "";
  const segs = s.split("/").filter(Boolean);
  if (!segs.length || segs.some((x) => x === "." || x === "..")) return "";
  return segs.join("/");
}

function promoteChannel({ appId, platform, channel, buildId, branchPassword }) {
  const ts = Date.now();
  const pwHash = branchPassword !== undefined
    ? (str(branchPassword).trim() ? sha256(str(branchPassword).trim()) : null)
    : undefined;

  if (pwHash !== undefined) {
    db.prepare(`
      INSERT INTO gnoth_channels (app_id, platform, name, build_id, branch_password_hash, updated_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(app_id, platform, name) DO UPDATE SET
        build_id=excluded.build_id,
        branch_password_hash=excluded.branch_password_hash,
        updated_at=excluded.updated_at
    `).run(appId, platform, channel, buildId, pwHash, ts);
  } else {
    db.prepare(`
      INSERT INTO gnoth_channels (app_id, platform, name, build_id, updated_at)
      VALUES (?,?,?,?,?)
      ON CONFLICT(app_id, platform, name) DO UPDATE SET
        build_id=excluded.build_id,
        updated_at=excluded.updated_at
    `).run(appId, platform, channel, buildId, ts);
  }
}

function buildDto(b) {
  return {
    id: b.id,
    appId: b.app_id,
    platform: b.platform,
    version: b.version,
    changelog: b.changelog,
    launchExec: b.launch_exec,
    launchArgs: b.launch_args,
    deliveryMode: b.delivery_mode,
    totalSize: b.total_size,
    packageName: b.package_name || "",
    packageSha256: b.package_sha256 || "",
    downloadUrl: b.delivery_mode === "package" ? `/api/gnoth/v1/apps/${b.app_id}/builds/${b.id}/download` : null,
    manifestUrl: `/api/gnoth/v1/apps/${b.app_id}/builds/${b.id}/manifest`,
    createdAt: b.created_at,
  };
}

export function createDepotRouter() {
  const r = Router();

  // ================= 公开媒体资源（封面 / 图标 / 截图） =================
  r.get("/media/:appId/:fileName", (req, res) => {
    const appId = Number(req.params.appId);
    const fileName = str(req.params.fileName);
    if (!Number.isInteger(appId) || appId <= 0 || !MEDIA_FILE_RE.test(fileName)) {
      return res.status(400).json({ error: "非法媒体路径" });
    }
    const root = path.resolve(GNOTH_STORAGE_DIR, "media", `app_${appId}`);
    const full = path.resolve(root, fileName);
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) {
      return res.status(404).json({ error: "图片不存在" });
    }
    const ext = path.extname(fileName).toLowerCase();
    const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
    res.set({
      "Content-Type": mime,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=31536000, immutable",
    });
    res.sendFile(full);
  });

  // ================= 开发者：Wharf 风格分块查重、上传与构建发布 =================
  r.post("/dev/apps/:appId/chunks/check", requireGnothUser(), requireAppManager, (req, res) => {
    const hashes = Array.isArray(req.body?.hashes) ? req.body.hashes : [];
    if (hashes.length > 2000) return res.status(400).json({ error: "单次最多查询 2000 个分块哈希" });
    const missing = [];
    let presentCount = 0;
    const stmt = db.prepare("SELECT 1 FROM gnoth_chunks WHERE sha256=?");
    for (const raw of hashes) {
      const h = str(raw).trim().toLowerCase();
      if (!SHA256_RE.test(h)) return res.status(400).json({ error: `非法 SHA-256 哈希：${raw}` });
      if (stmt.get(h) && fs.existsSync(chunkDiskPath(h))) presentCount++;
      else missing.push(h);
    }
    res.json({ presentCount, missing });
  });

  r.put(
    "/dev/apps/:appId/chunks/:sha256",
    requireGnothUser(),
    requireAppManager,
    express.raw({ type: "*/*", limit: MAX_CHUNK_BYTES }),
    (req, res) => {
      const hash = str(req.params.sha256).trim().toLowerCase();
      if (!SHA256_RE.test(hash)) return res.status(400).json({ error: "无效的分块 SHA-256" });
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!buf.length) return res.status(400).json({ error: "分块内容不能为空" });
      const actual = sha256(buf);
      if (actual !== hash) {
        return res.status(400).json({ error: `分块校验失败：期望 ${hash}，实际 ${actual}` });
      }
      const dst = chunkDiskPath(hash);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (!fs.existsSync(dst)) {
        const tmp = `${dst}.${crypto.randomBytes(6).toString("hex")}.tmp`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, dst);
      }
      db.prepare(`
        INSERT OR IGNORE INTO gnoth_chunks (sha256, size_bytes, ref_app_id, created_at)
        VALUES (?,?,?,?)
      `).run(hash, buf.length, req.gnothApp.id, Date.now());
      res.status(201).json({ ok: true, sha256: hash, sizeBytes: buf.length });
    },
  );

  r.post("/dev/apps/:appId/builds", requireGnothUser(), requireAppManager, (req, res) => {
    const platform = str(req.body?.platform || "windows").trim().toLowerCase();
    const version = str(req.body?.version).trim().slice(0, 48);
    const changelog = str(req.body?.changelog).trim().slice(0, 4000);
    const launchExec = sanitizeRelPath(req.body?.launchExec || "");
    const launchArgs = str(req.body?.launchArgs).trim().slice(0, 240);
    const channel = str(req.body?.channel || "").trim().toLowerCase();
    const manifestIn = req.body?.manifest;

    if (!ALLOWED_PLATFORMS.has(platform)) return res.status(400).json({ error: "不支持的平台类型" });
    if (!version) return res.status(400).json({ error: "请填写版本号（如 1.0.0）" });
    if (channel && !CHANNEL_RE.test(channel)) return res.status(400).json({ error: "通道名不合法（仅允许小写字母、数字、._-）" });
    if (!manifestIn || !Array.isArray(manifestIn.files) || !manifestIn.files.length) {
      return res.status(400).json({ error: "manifest.files 不能为空" });
    }
    if (manifestIn.files.length > 5000) return res.status(400).json({ error: "单次构建文件数上限 5000" });

    const chunkCheck = db.prepare("SELECT size_bytes FROM gnoth_chunks WHERE sha256=?");
    const cleanFiles = [];
    let totalSize = 0;

    for (const f of manifestIn.files) {
      const rel = sanitizeRelPath(f?.path);
      if (!rel) return res.status(400).json({ error: `非法文件路径：${f?.path}` });
      const fSha = str(f?.sha256).trim().toLowerCase();
      if (!SHA256_RE.test(fSha)) return res.status(400).json({ error: `文件 ${rel} 缺少合法 sha256` });
      const chunksIn = Array.isArray(f?.chunks) ? f.chunks : [];
      if (!chunksIn.length) return res.status(400).json({ error: `文件 ${rel} 缺少分块列表` });

      let fileSize = 0;
      const cleanChunks = [];
      for (const c of chunksIn) {
        const ch = str(typeof c === "string" ? c : c?.sha256).trim().toLowerCase();
        if (!SHA256_RE.test(ch)) return res.status(400).json({ error: `文件 ${rel} 包含非法分块哈希` });
        const row = chunkCheck.get(ch);
        if (!row || !fs.existsSync(chunkDiskPath(ch))) {
          return res.status(400).json({ error: `分块尚未上传：${ch}` });
        }
        cleanChunks.push({ sha256: ch, offset: fileSize, size: row.size_bytes });
        fileSize += row.size_bytes;
      }
      cleanFiles.push({
        path: rel,
        size: fileSize,
        sha256: fSha,
        executable: Boolean(f?.executable),
        chunks: cleanChunks,
      });
      totalSize += fileSize;
    }

    const cleanManifest = {
      format: "gnoth-wharf-v1",
      chunkSize: Math.max(65536, Math.min(MAX_CHUNK_BYTES, Number(manifestIn.chunkSize) || 1024 * 1024)),
      files: cleanFiles,
    };

    const ts = Date.now();
    const buildId = Number(db.prepare(`
      INSERT INTO gnoth_builds (app_id, platform, version, changelog, launch_exec, launch_args, delivery_mode, total_size, manifest_json, uploaded_by, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      req.gnothApp.id, platform, version, changelog, launchExec, launchArgs,
      "chunks", totalSize, JSON.stringify(cleanManifest), req.gnothAuth.user.id, ts,
    ).lastInsertRowid);

    if (channel) {
      promoteChannel({
        appId: req.gnothApp.id,
        platform,
        channel,
        buildId,
        branchPassword: req.body?.branchPassword,
      });
    }
    const created = db.prepare("SELECT * FROM gnoth_builds WHERE id=?").get(buildId);
    res.status(201).json({ ok: true, build: buildDto(created) });
  });

  // ================= 开发者：单包直传（Web 开发者后台 / CLI 均可调用） =================
  r.post(
    "/dev/apps/:appId/builds/upload",
    requireGnothUser(),
    requireAppManager,
    (req, res, next) => {
      if (req.is("application/octet-stream")) {
        return express.raw({ type: "application/octet-stream", limit: MAX_DIRECT_PACKAGE_BYTES })(req, res, next);
      }
      next();
    },
    (req, res) => {
      let buf;
      let platform;
      let version;
      let changelog;
      let launchExec;
      let launchArgs;
      let channel;
      let fileName;
      let branchPassword;

      if (Buffer.isBuffer(req.body)) {
        buf = req.body;
        platform = str(req.get("x-gnoth-platform") || req.query.platform || "windows").trim().toLowerCase();
        version = str(req.get("x-gnoth-version") || req.query.version).trim().slice(0, 48);
        changelog = decodeURIComponent(str(req.get("x-gnoth-changelog") || "")).trim().slice(0, 4000);
        launchExec = sanitizeRelPath(req.get("x-gnoth-launch-exec") || "");
        launchArgs = str(req.get("x-gnoth-launch-args") || "").trim().slice(0, 240);
        channel = str(req.get("x-gnoth-channel") || "stable").trim().toLowerCase();
        fileName = sanitizeFilename(req.get("x-gnoth-filename") || `${req.gnothApp.slug}-${version || "build"}.zip`);
      } else {
        const b64 = str(req.body?.fileBase64 || req.body?.dataBase64).replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
        if (!b64) return res.status(400).json({ error: "缺少构建包二进制数据（fileBase64 或 octet-stream）" });
        buf = Buffer.from(b64, "base64");
        platform = str(req.body?.platform || "windows").trim().toLowerCase();
        version = str(req.body?.version).trim().slice(0, 48);
        changelog = str(req.body?.changelog).trim().slice(0, 4000);
        launchExec = sanitizeRelPath(req.body?.launchExec || "");
        launchArgs = str(req.body?.launchArgs).trim().slice(0, 240);
        channel = str(req.body?.channel || "stable").trim().toLowerCase();
        fileName = sanitizeFilename(req.body?.fileName || `${req.gnothApp.slug}-${version || "build"}.zip`);
        branchPassword = req.body?.branchPassword;
      }

      if (!buf.length || buf.length > MAX_DIRECT_PACKAGE_BYTES) {
        return res.status(400).json({ error: "构建包大小需在 1B – 100MB 之间" });
      }
      if (!ALLOWED_PLATFORMS.has(platform)) return res.status(400).json({ error: "不支持的平台类型" });
      if (!version) return res.status(400).json({ error: "请填写版本号（如 1.0.0）" });
      if (channel && !CHANNEL_RE.test(channel)) return res.status(400).json({ error: "通道名不合法" });

      const pkgSha = sha256(buf);
      const relDir = `app_${req.gnothApp.id}`;
      const storedName = `${crypto.randomUUID()}-${fileName}`;
      const relFile = `${relDir}/${storedName}`;
      const fullDir = path.join(GNOTH_STORAGE_DIR, "packages", relDir);
      fs.mkdirSync(fullDir, { recursive: true });
      fs.writeFileSync(path.join(fullDir, storedName), buf);

      const manifest = {
        format: "gnoth-package-v1",
        fileName,
        size: buf.length,
        sha256: pkgSha,
        launchExec,
      };
      const ts = Date.now();
      const buildId = Number(db.prepare(`
        INSERT INTO gnoth_builds (app_id, platform, version, changelog, launch_exec, launch_args, delivery_mode, total_size, manifest_json, package_file, package_name, package_sha256, uploaded_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        req.gnothApp.id, platform, version, changelog, launchExec, launchArgs,
        "package", buf.length, JSON.stringify(manifest), relFile, fileName, pkgSha, req.gnothAuth.user.id, ts,
      ).lastInsertRowid);

      if (channel) {
        promoteChannel({ appId: req.gnothApp.id, platform, channel, buildId, branchPassword });
      }
      const created = db.prepare("SELECT * FROM gnoth_builds WHERE id=?").get(buildId);
      res.status(201).json({ ok: true, build: buildDto(created) });
    },
  );

  r.get("/dev/apps/:appId/builds", requireGnothUser(), requireAppManager, (req, res) => {
    const builds = db.prepare("SELECT * FROM gnoth_builds WHERE app_id=? ORDER BY id DESC LIMIT 100")
      .all(req.gnothApp.id).map(buildDto);
    const channels = db.prepare(`
      SELECT c.*, b.version FROM gnoth_channels c JOIN gnoth_builds b ON b.id = c.build_id
      WHERE c.app_id=? ORDER BY c.platform ASC, c.name ASC
    `).all(req.gnothApp.id).map((c) => ({
      platform: c.platform,
      name: c.name,
      buildId: c.build_id,
      version: c.version,
      locked: Boolean(c.branch_password_hash),
      updatedAt: c.updated_at,
    }));
    res.json({ builds, channels });
  });

  r.put("/dev/apps/:appId/channels/:platform/:channel", requireGnothUser(), requireAppManager, (req, res) => {
    const platform = str(req.params.platform).trim().toLowerCase();
    const channel = str(req.params.channel).trim().toLowerCase();
    const buildId = Number(req.body?.buildId);
    if (!ALLOWED_PLATFORMS.has(platform)) return res.status(400).json({ error: "不支持的平台" });
    if (!CHANNEL_RE.test(channel)) return res.status(400).json({ error: "通道名不合法" });
    const b = db.prepare("SELECT * FROM gnoth_builds WHERE id=? AND app_id=?").get(buildId, req.gnothApp.id);
    if (!b) return res.status(404).json({ error: "目标构建不存在" });
    if (b.platform !== platform && b.platform !== "universal") {
      return res.status(400).json({ error: `构建平台（${b.platform}）与通道平台（${platform}）不一致` });
    }
    promoteChannel({ appId: req.gnothApp.id, platform, channel, buildId: b.id, branchPassword: req.body?.branchPassword });
    res.json({ ok: true, platform, channel, buildId: b.id, version: b.version });
  });

  // ================= 客户端下载与增量更新（强校验所有权） =================
  r.get("/apps/:appId/channels", requireGnothUser("gnoth.library"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    if (!canAccessAppContent(req.gnothAuth.user, app)) {
      return res.status(403).json({ error: "尚未拥有该应用，无法获取下载通道" });
    }
    const platform = str(req.query.platform).trim().toLowerCase();
    const branchPw = str(req.query.branchPassword || req.get("x-gnoth-branch-password")).trim();
    const isMgr = req.gnothAuth.user.role === "admin" || app.developer_user_id === req.gnothAuth.user.id;

    const rows = platform
      ? db.prepare(`
          SELECT c.*, b.version, b.changelog, b.total_size, b.delivery_mode, b.launch_exec, b.launch_args, b.created_at AS build_at
          FROM gnoth_channels c JOIN gnoth_builds b ON b.id = c.build_id
          WHERE c.app_id=? AND (c.platform=? OR c.platform='universal') ORDER BY c.name ASC
        `).all(app.id, platform)
      : db.prepare(`
          SELECT c.*, b.version, b.changelog, b.total_size, b.delivery_mode, b.launch_exec, b.launch_args, b.created_at AS build_at
          FROM gnoth_channels c JOIN gnoth_builds b ON b.id = c.build_id
          WHERE c.app_id=? ORDER BY c.platform ASC, c.name ASC
        `).all(app.id);

    const channels = rows.map((c) => {
      const locked = Boolean(c.branch_password_hash);
      let unlocked = !locked || isMgr;
      if (locked && !unlocked && branchPw) {
        const a = Buffer.from(sha256(branchPw));
        const b = Buffer.from(c.branch_password_hash);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) unlocked = true;
      }
      return {
        platform: c.platform,
        name: c.name,
        locked,
        unlocked,
        buildId: unlocked ? c.build_id : null,
        version: unlocked ? c.version : "",
        changelog: unlocked ? c.changelog : "",
        totalSize: unlocked ? c.total_size : 0,
        deliveryMode: unlocked ? c.delivery_mode : "",
        launchExec: unlocked ? c.launch_exec : "",
        launchArgs: unlocked ? c.launch_args : "",
        manifestUrl: unlocked ? `/api/gnoth/v1/apps/${app.id}/builds/${c.build_id}/manifest` : null,
        updatedAt: c.updated_at,
      };
    });
    res.json({ appId: app.id, channels });
  });

  r.get("/apps/:appId/builds/:buildId/manifest", requireGnothUser("gnoth.library"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    if (!canAccessAppContent(req.gnothAuth.user, app)) {
      return res.status(403).json({ error: "尚未拥有该应用，无法获取构建清单" });
    }
    const b = db.prepare("SELECT * FROM gnoth_builds WHERE id=? AND app_id=?").get(Number(req.params.buildId), app.id);
    if (!b) return res.status(404).json({ error: "构建版本不存在" });
    res.json({
      build: buildDto(b),
      manifest: safeJson(b.manifest_json, {}),
      chunkUrlTemplate: `/api/gnoth/v1/apps/${app.id}/chunks/{sha256}`,
    });
  });

  r.get("/apps/:appId/chunks/:sha256", requireGnothUser("gnoth.library"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    if (!canAccessAppContent(req.gnothAuth.user, app)) {
      return res.status(403).json({ error: "尚未拥有该应用，禁止下载分块" });
    }
    const hash = str(req.params.sha256).trim().toLowerCase();
    if (!SHA256_RE.test(hash)) return res.status(400).json({ error: "非法分块哈希" });
    const full = chunkDiskPath(hash);
    if (!fs.existsSync(full)) return res.status(404).json({ error: "分块不存在" });
    const stat = fs.statSync(full);
    res.set({
      "Content-Type": "application/octet-stream",
      "Content-Length": String(stat.size),
      "Accept-Ranges": "bytes",
      ETag: `"${hash}"`,
      "X-Gnoth-SHA256": hash,
      "Cache-Control": "private, max-age=31536000, immutable",
    });
    fs.createReadStream(full).pipe(res);
  });

  r.get("/apps/:appId/builds/:buildId/download", requireGnothUser("gnoth.library"), (req, res) => {
    const app = resolveApp(req.params.appId);
    if (!app) return res.status(404).json({ error: "应用不存在" });
    if (!canAccessAppContent(req.gnothAuth.user, app)) {
      return res.status(403).json({ error: "尚未拥有该应用，禁止下载安装包" });
    }
    const b = db.prepare("SELECT * FROM gnoth_builds WHERE id=? AND app_id=?").get(Number(req.params.buildId), app.id);
    if (!b || b.delivery_mode !== "package" || !b.package_file) {
      return res.status(404).json({ error: "该构建不是单包分发模式，请通过 Manifest 拉取分块" });
    }
    const root = path.resolve(GNOTH_STORAGE_DIR, "packages");
    const full = path.resolve(root, b.package_file);
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) {
      return res.status(404).json({ error: "构建包文件不存在" });
    }
    const total = fs.statSync(full).size;
    const baseHeaders = {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${sanitizeFilename(b.package_name || "build.zip")}"`,
      "Accept-Ranges": "bytes",
      ETag: `"${b.package_sha256}"`,
      "X-Gnoth-SHA256": b.package_sha256,
      "Cache-Control": "private, no-store",
    };

    const range = str(req.get("range"));
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
      if (!m) {
        res.set("Content-Range", `bytes */${total}`);
        return res.status(416).end();
      }
      let start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2] || 0));
      let end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
      if (!m[1] && m[2]) end = total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
        res.set("Content-Range", `bytes */${total}`);
        return res.status(416).end();
      }
      res.writeHead(206, {
        ...baseHeaders,
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": String(end - start + 1),
      });
      return fs.createReadStream(full, { start, end }).pipe(res);
    }

    res.writeHead(200, { ...baseHeaders, "Content-Length": String(total) });
    fs.createReadStream(full).pipe(res);
  });

  return r;
}
