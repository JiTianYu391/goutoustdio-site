// 员工内部考试系统（智考中心 /exam）：4 位考号、成绩与诊断报告、扫描试卷存储与批改、自动错题本、管理员考务与用户管理
import { Router } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { db, EXAM_UPLOAD_DIR } from "../db.js";
import * as A from "../auth.js";
import {
  str, USER_RE, MAIL_RE, EXAM_NO_RE, authLimit, need, needAdmin, getUser, pubUser, syncAdmin,
} from "../util.js";
import { parseExamDocument } from "../exam-parser.js";
import { getDeepSeekConfig, saveDeepSeekConfig, parseExamPhotosWithAI, gradeExamPapersWithAI } from "../exam-ai-parser.js";
import {
  EXAM_TYPES, isExamType, examTypeLabel, parseExamDate, formatDate, periodKey, periodLabel,
  nextPeriodDate, TREND_EXCLUDED_TYPES,
} from "../exam-types.js";

const r = Router();
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_STATUS = new Set(["draft", "published"]);
const ALLOWED_FILTERS = new Set(["magic", "bw", "gray", "enhance", "original"]);
const ALLOWED_ANN_TYPES = new Set(["check", "cross", "circle", "line", "text"]);
const ALLOWED_ANN_SIZES = new Set(["sm", "md", "lg"]);
const ALLOWED_QTYPES = new Set(["choice", "multi_choice", "judge", "blank", "listening", "essay", "other"]);
const EXAM_STAGING_DIR = path.join(EXAM_UPLOAD_DIR, "_staging");
const STAGING_ID_RE = /^[a-f0-9-]+\.(?:jpg|png|webp)$/;
export const EXAM_DEPARTMENTS = ["管理部", "内核开发部", "自行车动作部", "软件部", "游戏部"];
const EXAM_DEPT_SET = new Set(EXAM_DEPARTMENTS);
const SETTING_SELF_REG = "exam_self_register_enabled";

function isSelfRegisterEnabled() {
  const row = db.prepare("SELECT value FROM settings WHERE key=?").get(SETTING_SELF_REG);
  return row ? row.value !== "0" : true;
}

function pickAvailableExamNo() {
  const usedIds = new Set(db.prepare("SELECT id FROM users").all().map((x) => x.id));
  const usedNos = new Set(
    db.prepare("SELECT exam_no FROM users WHERE exam_no IS NOT NULL AND exam_no <> ''").all().map((x) => x.exam_no),
  );
  const usedNames = new Set(db.prepare("SELECT username FROM users").all().map((x) => String(x.username || "").toLowerCase()));
  const usedEmails = new Set(db.prepare("SELECT email FROM users").all().map((x) => String(x.email || "").toLowerCase()));

  const isFree = (noStr) => !usedIds.has(Number(noStr))
    && !usedNos.has(noStr)
    && !usedNames.has(noStr)
    && !usedEmails.has(`${noStr}@exam.goutoustdio.top`);

  for (let i = 0; i < 120; i++) {
    const noStr = String(crypto.randomInt(1, 10000)).padStart(4, "0");
    if (isFree(noStr)) return noStr;
  }
  for (let i = 1; i <= 9999; i++) {
    const noStr = String(i).padStart(4, "0");
    if (isFree(noStr)) return noStr;
  }
  return null;
}

async function allocateExamNoAndRegister({ fullName, department, emailVerified }) {
  const cleanName = str(fullName).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const cleanDept = str(department).trim();
  if (!cleanName || cleanName.length > 32) {
    const err = new Error("姓名长度需为 1–32 字");
    err.status = 400;
    throw err;
  }
  if (!EXAM_DEPT_SET.has(cleanDept)) {
    const err = new Error(`部门必须选择：${EXAM_DEPARTMENTS.join(" / ")}`);
    err.status = 400;
    throw err;
  }

  for (let attempt = 0; attempt < 15; attempt++) {
    const examNo = pickAvailableExamNo();
    if (!examNo) {
      const err = new Error("4 位考号已全部分配完毕");
      err.status = 409;
      throw err;
    }
    const uid = Number(examNo);
    const email = `${examNo}@exam.goutoustdio.top`;
    const hash = await A.hashPassword(examNo);
    try {
      db.prepare(`
        INSERT INTO users (id, username, email, password_hash, role, email_verified, created_at, display_name, exam_no, department, admin_manual)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
      `).run(uid, examNo, email, hash, "user", emailVerified ? 1 : 0, Date.now(), cleanName, examNo, cleanDept, 0);

      const user = getUser(uid);
      return {
        user,
        credentials: {
          id: uid,
          examNo,
          username: examNo,
          password: examNo,
          fullName: cleanName,
          department: cleanDept,
        },
      };
    } catch (e) {
      if (String(e?.message || "").includes("UNIQUE")) continue;
      throw e;
    }
  }
  const err = new Error("考号分配冲突，请重试");
  err.status = 409;
  throw err;
}

/** 路径 / 查询里的数字 ID：必须是正整数，否则返回 0（调用方按“不存在”处理） */
const toId = (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};

/** 考试对外结构（列表 / 详情 / 管理端共用，保证字段一致） */
function examDto(ex, extra = {}) {
  return {
    id: ex.id,
    title: ex.title,
    examType: ex.exam_type || "other",
    examTypeLabel: examTypeLabel(ex.exam_type),
    period: ex.period || "",
    periodLabel: periodLabel(ex.period),
    term: ex.term,
    examDate: ex.exam_date,
    description: ex.description,
    status: ex.status,
    showRank: !!ex.show_rank,
    version: ex.version || 1,
    createdAt: ex.created_at,
    updatedAt: ex.updated_at,
    ...extra,
  };
}

/** 校验科目配置；重名科目会让成绩录入和报表对不上，直接拒绝 */
function cleanSubjects(list) {
  if (!Array.isArray(list) || !list.length || list.length > 20) {
    throw Object.assign(new Error("请至少配置 1 个科目（最多 20 个）"), { status: 400 });
  }
  const seen = new Set();
  return list.map((s, i) => {
    const name = str(s?.name).trim().slice(0, 40);
    if (!name) throw Object.assign(new Error(`第 ${i + 1} 个科目名称不能为空`), { status: 400 });
    const key = name.toLowerCase();
    if (seen.has(key)) throw Object.assign(new Error(`科目「${name}」重复了`), { status: 400 });
    seen.add(key);
    const fullScore = Math.max(1, Math.min(1000, round1(num(s?.fullScore, 100))));
    const passScore = Math.max(0, Math.min(fullScore, round1(num(s?.passScore, round1(fullScore * 0.6)))));
    const excellentScore = Math.max(passScore, Math.min(fullScore, round1(num(s?.excellentScore, round1(fullScore * 0.85)))));
    const questions = parseQuestions(s?.questions, fullScore);
    const nos = new Set();
    for (const q of questions) {
      if (nos.has(q.no)) throw Object.assign(new Error(`科目「${name}」的题号 ${q.no} 重复`), { status: 400 });
      nos.add(q.no);
    }
    return { id: toId(s?.id), name, fullScore, passScore, excellentScore, questions, sortOrder: i };
  });
}

/** 读取并校验考试元信息（新建时 base=null，编辑时用旧值兜底） */
function cleanExamMeta(body, base) {
  const pick = (k, fallback) => (body[k] !== undefined ? body[k] : fallback);
  const title = str(pick("title", base?.title)).trim();
  if (title.length < 2 || title.length > 100) throw Object.assign(new Error("考试名称需为 2–100 字"), { status: 400 });
  const examType = str(pick("examType", base?.exam_type || "other")).trim();
  if (!isExamType(examType)) {
    throw Object.assign(new Error(`考试类型无效，可选：${EXAM_TYPES.map((t) => t.label).join(" / ")}`), { status: 400 });
  }
  const rawDate = str(pick("examDate", base?.exam_date || "")).trim();
  let examDate;
  if (!rawDate) examDate = formatDate(new Date());
  else {
    const dt = parseExamDate(rawDate);
    if (!dt) throw Object.assign(new Error("考试日期格式应为 YYYY-MM-DD，且必须是真实日期"), { status: 400 });
    examDate = formatDate(dt);
  }
  const statusIn = str(pick("status", base?.status || "draft"));
  if (!ALLOWED_STATUS.has(statusIn)) throw Object.assign(new Error("状态只能是 draft 或 published"), { status: 400 });
  const showRankIn = pick("showRank", base ? !!base.show_rank : true);
  return {
    title,
    examType,
    examDate,
    period: periodKey(examType, examDate),
    term: str(pick("term", base?.term || "")).trim().slice(0, 40),
    description: str(pick("description", base?.description || "")).trim().slice(0, 500),
    status: statusIn,
    showRank: showRankIn === false || showRankIn === 0 ? 0 : 1,
  };
}

/** 同类型同周期已有考试时给出提醒（不拦截：一周可能有两场周考） */
function periodWarnings(meta, selfId = 0) {
  if (!meta.period) return [];
  const dup = db.prepare("SELECT id, title FROM exams WHERE exam_type=? AND period=? AND id<>?").all(meta.examType, meta.period, selfId);
  return dup.length
    ? [`${periodLabel(meta.period)}已有 ${dup.length} 场${examTypeLabel(meta.examType)}：${dup.map((d) => d.title).join("、")}`]
    : [];
}

function sendErr(res, e, fallback) {
  const status = Number(e?.status) >= 400 && Number(e?.status) < 500 ? Number(e.status) : 400;
  return res.status(status).json({ error: e?.message || fallback });
}

const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const safeJson = (text, fallback) => {
  try { return JSON.parse(text); } catch { return fallback; }
};

function calcGrade(rate) {
  if (rate >= 0.92) return "A+";
  if (rate >= 0.85) return "A";
  if (rate >= 0.78) return "B+";
  if (rate >= 0.70) return "B";
  if (rate >= 0.60) return "C";
  return "D";
}

function calcMedian(sortedAsc) {
  if (!sortedAsc.length) return 0;
  const mid = Math.floor(sortedAsc.length / 2);
  return sortedAsc.length % 2
    ? sortedAsc[mid]
    : round1((sortedAsc[mid - 1] + sortedAsc[mid]) / 2);
}

function calcStdDev(vals, avg) {
  if (!vals.length) return 0;
  const variance = vals.reduce((s, v) => s + (v - avg) ** 2, 0) / vals.length;
  return round1(Math.sqrt(variance));
}

function competitionRank(sortedDesc, myVal) {
  let rank = 1;
  let below = 0;
  for (const v of sortedDesc) {
    if (v > myVal + 1e-6) rank++;
    else if (v < myVal - 1e-6) below++;
  }
  const total = sortedDesc.length;
  const beatPct = total <= 1 ? 100 : Math.round((below / (total - 1)) * 100);
  return { rank, beatPct, total };
}

function parseQuestions(rawQuestions, fullScoreFallback = 100) {
  if (!Array.isArray(rawQuestions)) return [];
  return rawQuestions.slice(0, 150).map((q, idx) => {
    const item = {
      no: str(q?.no || String(idx + 1)).trim().slice(0, 16) || String(idx + 1),
      title: str(q?.title).trim().slice(0, 240),
      tag: str(q?.tag).trim().slice(0, 32) || "综合能力",
      full: Math.max(0.5, Math.min(1000, num(q?.full, round1(fullScoreFallback / Math.max(1, rawQuestions.length))))),
      answer: str(q?.answer).trim().slice(0, 1500),
    };
    const section = str(q?.section).trim().slice(0, 24);
    const qtype = str(q?.qtype).trim();
    if (section) item.section = section;
    if (ALLOWED_QTYPES.has(qtype)) item.qtype = qtype;
    return item;
  });
}

function normalizeAnnotations(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const a of raw.slice(0, 200)) {
    if (!a || typeof a !== "object") continue;
    const type = str(a.type);
    if (!ALLOWED_ANN_TYPES.has(type)) continue;
    const size = str(a.size);
    const item = {
      type,
      x: Math.max(0, Math.min(1, num(a.x, 0.5))),
      y: Math.max(0, Math.min(1, num(a.y, 0.5))),
      color: /^#[0-9a-fA-F]{3,8}$/.test(str(a.color)) ? str(a.color) : "#e11d48",
    };
    if (ALLOWED_ANN_SIZES.has(size)) item.size = size;
    if (type === "line") {
      item.x2 = Math.max(0, Math.min(1, num(a.x2, item.x)));
      item.y2 = Math.max(0, Math.min(1, num(a.y2, item.y)));
    }
    if (type === "text") {
      item.text = str(a.text).trim().slice(0, 48);
      if (!item.text) continue;
    }
    out.push(item);
  }
  return out;
}

function cleanupOldStaging() {
  try {
    if (!fs.existsSync(EXAM_STAGING_DIR)) return;
    const cutoff = Date.now() - 2 * 3600 * 1000;
    for (const name of fs.readdirSync(EXAM_STAGING_DIR)) {
      if (!STAGING_ID_RE.test(name)) continue;
      const p = path.join(EXAM_STAGING_DIR, name);
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs < cutoff) fs.unlinkSync(p);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function stageImageBuffer(decoded) {
  cleanupOldStaging();
  fs.mkdirSync(EXAM_STAGING_DIR, { recursive: true });
  const stagingId = `${crypto.randomUUID()}.${decoded.ext}`;
  fs.writeFileSync(path.join(EXAM_STAGING_DIR, stagingId), decoded.buf);
  return stagingId;
}

function unlinkStagedFiles(stagedPages) {
  const root = path.resolve(EXAM_STAGING_DIR);
  let removed = 0;
  for (const sp of Array.isArray(stagedPages) ? stagedPages : []) {
    const id = str(sp?.stagingId).trim();
    if (!STAGING_ID_RE.test(id)) continue;
    const resolved = path.resolve(root, id);
    if (!resolved.startsWith(root + path.sep)) continue;
    try {
      fs.unlinkSync(resolved);
      removed++;
    } catch { /* ignore */ }
  }
  return removed;
}

function unlinkPaperFiles(rows) {
  const root = path.resolve(EXAM_UPLOAD_DIR);
  for (const row of rows) {
    if (!row?.file_name) continue;
    const resolved = path.resolve(root, row.file_name);
    if (!resolved.startsWith(root + path.sep)) continue;
    try { fs.unlinkSync(resolved); } catch (e) {
      if (e.code !== "ENOENT") console.error("[exam] unlink failed:", e.message);
    }
  }
}

function decodeImageDataUrl(dataUrl) {
  const s = str(dataUrl).trim();
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(s);
  if (!m) throw new Error("图片格式不支持，请上传 JPEG / PNG / WebP");
  const mime = m[1];
  const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
  if (!buf.length || buf.length > MAX_IMAGE_BYTES) {
    throw new Error("图片大小须在 1B – 8MB 之间");
  }
  // 校验文件头魔数，防止伪造 MIME
  const isJpeg = mime === "image/jpeg" && buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = mime === "image/png" && buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = mime === "image/webp" && buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
  if (!isJpeg && !isPng && !isWebp) {
    throw new Error("图片内容校验失败");
  }
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  return { mime, ext, buf };
}

function examUserDto(u) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name || "",
    email: u.email,
    examNo: u.exam_no || "",
    department: u.department || "",
    role: u.role,
    emailVerified: !!u.email_verified,
    banned: !!u.banned,
    banReason: u.ban_reason || "",
    createdAt: u.created_at,
  };
}

function subjectDto(s) {
  return {
    id: s.id,
    examId: s.exam_id,
    name: s.name,
    fullScore: s.full_score,
    passScore: s.pass_score,
    excellentScore: s.excellent_score,
    questions: safeJson(s.questions_json, []),
    sortOrder: s.sort_order,
  };
}

function paperDto(p) {
  return {
    id: p.id,
    examId: p.exam_id,
    subjectId: p.subject_id,
    userId: p.user_id,
    pageNo: p.page_no,
    mimeType: p.mime_type,
    width: p.width,
    height: p.height,
    sizeBytes: p.size_bytes,
    filterMode: p.filter_mode,
    annotations: safeJson(p.annotations_json, []),
    createdAt: p.created_at,
    url: `/api/exam/papers/${p.id}/image`,
  };
}

function resolveUser(userId, examNo) {
  if (userId !== undefined && userId !== null && userId !== "") {
    return db.prepare("SELECT * FROM users WHERE id=?").get(Number(userId)) || null;
  }
  const no = str(examNo).trim();
  if (EXAM_NO_RE.test(no)) {
    return db.prepare("SELECT * FROM users WHERE exam_no=?").get(no) || null;
  }
  return null;
}

function normPersonName(v) {
  return str(v)
    .trim()
    .replace(/^(?:姓名|考生|名字)[:：\s]*/u, "")
    .replace(/[\s·•.\-_()（）「」『』\[\]]+/g, "")
    .toLowerCase();
}

function normDeptName(v) {
  return str(v)
    .trim()
    .replace(/\s+/g, "")
    .replace(/(?:部门?|小组|组)$/u, "")
    .toLowerCase();
}

function normExamNoOcr(v) {
  const mapped = str(v)
    .trim()
    .replace(/[Oo]/g, "0")
    .replace(/[Il|]/g, "1")
    .replace(/[Zz]/g, "2")
    .replace(/[Ss]/g, "5")
    .replace(/[B]/g, "8");
  const m4 = /\d{4}/.exec(mapped);
  if (m4) return m4[0];
  const m3 = /^\d{3}$/.exec(mapped.replace(/\D/g, ""));
  if (m3) return `0${m3[0]}`;
  return "";
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, (_, i) => i);
  for (let j = 1; j <= n; j++) {
    let prev = dp[0];
    dp[0] = j;
    for (let i = 1; i <= m; i++) {
      const tmp = dp[i];
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i], dp[i - 1]);
      prev = tmp;
    }
  }
  return dp[m];
}

function calcNameSimilarity(detRaw, candRaw) {
  const a = Array.from(normPersonName(detRaw));
  const b = Array.from(normPersonName(candRaw));
  if (!a.length || !b.length) return 0;
  if (a.join("") === b.join("")) return 1;
  const maxLen = Math.max(a.length, b.length);
  const editSim = 1 - levenshtein(a, b) / maxLen;
  const common = a.filter((ch) => b.includes(ch)).length / maxLen;
  let bonus = 0;
  if (a.length >= 2 && b.length >= 2 && a.slice(1).join("") === b.slice(1).join("")) {
    bonus += 0.2;
  } else if (a.length >= 3 && b.length >= 3 && a[0] === b[0] && a[a.length - 1] === b[b.length - 1]) {
    bonus += 0.15;
  } else if (a[0] === b[0] || a[a.length - 1] === b[b.length - 1]) {
    bonus += 0.1;
  }
  return Math.min(0.95, Math.max(editSim, common * 0.85) + bonus);
}

function hamming4(a, b) {
  if (!EXAM_NO_RE.test(a) || !EXAM_NO_RE.test(b)) return 99;
  let diff = 0;
  for (let i = 0; i < 4; i++) {
    if (a[i] !== b[i]) diff++;
  }
  return diff;
}

function matchStudentCandidates(detected, targetUser) {
  const detNo = normExamNoOcr(detected?.examNo);
  const detNameRaw = str(detected?.name).trim();
  const detName = normPersonName(detNameRaw);
  const detDeptRaw = str(detected?.department).trim();
  const detDept = normDeptName(detDeptRaw);

  const targetDisp = targetUser ? (targetUser.display_name || targetUser.username || "") : "";
  const targetNameNorm = normPersonName(targetDisp);
  const targetUserNorm = targetUser ? normPersonName(targetUser.username) : "";
  const targetNo = targetUser?.exam_no || "";
  const targetDeptNorm = targetUser ? normDeptName(targetUser.department) : "";

  const nameMatchesTarget = !detName || (detName === targetNameNorm) || (targetUserNorm && detName === targetUserNorm);
  const noMatchesTarget = !detNo || detNo === targetNo;
  const deptMatchesTarget = !detDept || !targetDeptNorm || detDept === targetDeptNorm;
  const isExactTargetMatch = Boolean(targetUser && noMatchesTarget && nameMatchesTarget && deptMatchesTarget);

  const discrepancyReasons = [];
  if (!isExactTargetMatch) {
    if (detNo && detNo !== targetNo) {
      discrepancyReasons.push(`AI 识别卷面考号「${detNo}」与当前考生考号「${targetNo || "无"}」不一致`);
    }
    if (detName && !nameMatchesTarget) {
      discrepancyReasons.push(`AI 识别卷面姓名「${detNameRaw}」与当前考生「${targetDisp || "无"}」不一致`);
    }
    if (detDept && targetDeptNorm && detDept !== targetDeptNorm) {
      discrepancyReasons.push(`AI 识别部门「${detDeptRaw}」与「${targetUser?.department || "无"}」不一致`);
    }
  }

  const allUsers = db.prepare("SELECT * FROM users WHERE banned=0 ORDER BY exam_no ASC, id ASC").all();
  const availableMax = (detNo ? 55 : 0) + (detName ? 45 : 0) + (detDept ? 10 : 0);

  function scoreUser(u) {
    let score = 0;
    const reasons = [];
    const uNo = u.exam_no || "";
    const uDisp = u.display_name || u.username || "";
    const uDeptNorm = normDeptName(u.department);

    let noExact = true;
    if (detNo) {
      noExact = false;
      if (uNo && uNo === detNo) {
        score += 55;
        noExact = true;
        reasons.push(`考号一致 (${uNo})`);
      } else if (uNo) {
        const hd = hamming4(detNo, uNo);
        if (hd === 1) {
          score += 30;
          reasons.push(`考号相近 (${detNo} ≈ ${uNo})`);
        } else if (hd === 2) {
          score += 12;
          reasons.push(`考号部分相近 (${uNo})`);
        }
      }
    }

    let nameExact = true;
    if (detName) {
      nameExact = false;
      const sim = Math.max(
        calcNameSimilarity(detNameRaw, u.display_name || ""),
        calcNameSimilarity(detNameRaw, u.username || ""),
      );
      if (sim >= 0.999) {
        score += 45;
        nameExact = true;
        reasons.push(`姓名完全一致 (${uDisp})`);
      } else if (sim >= 0.6) {
        score += Math.round(sim * 40);
        reasons.push(`姓名高度相似 (${detNameRaw} ≈ ${uDisp})`);
      } else if (sim >= 0.35) {
        score += Math.round(sim * 40);
        reasons.push(`姓名部分相似 (${uDisp})`);
      }
    }

    let deptExact = true;
    if (detDept && uDeptNorm) {
      deptExact = uDeptNorm === detDept;
      if (deptExact) {
        score += 10;
        reasons.push(`部门一致 (${u.department})`);
      }
    }

    const exactAll = noExact && nameExact && deptExact && Boolean(detNo || detName);
    const matchPct = exactAll
      ? 100
      : (availableMax > 0 ? Math.min(99, Math.round((score / availableMax) * 100)) : 0);

    return {
      ...examUserDto(u),
      score,
      matchPct,
      reasons,
    };
  }

  const scored = allUsers.map(scoreUser).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (targetUser && a.id === targetUser.id) return -1;
    if (targetUser && b.id === targetUser.id) return 1;
    return a.id - b.id;
  });

  const top = scored.filter((c) => c.matchPct >= 20).slice(0, 5);
  if (targetUser && !top.some((c) => c.id === targetUser.id)) {
    const targetScored = scored.find((c) => c.id === targetUser.id);
    if (targetScored) {
      top.push({
        ...targetScored,
        reasons: targetScored.reasons.length ? targetScored.reasons : ["当前页面选中的考生"],
      });
    }
  }

  return {
    isExactTargetMatch,
    discrepancyReasons,
    bestMatch: top[0] || null,
    candidates: top,
  };
}

function syncMistakes(userId, examId, subjectId, items, absent) {
  const now = Date.now();
  if (absent || !Array.isArray(items) || !items.length) {
    db.prepare("DELETE FROM exam_mistakes WHERE user_id=? AND exam_id=? AND subject_id=?").run(userId, examId, subjectId);
    return;
  }
  const wrongNos = new Set();
  const upsert = db.prepare(`
    INSERT INTO exam_mistakes (user_id, exam_id, subject_id, question_no, title, tag, full_score, got_score, answer, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id, exam_id, subject_id, question_no) DO UPDATE SET
      title=excluded.title,
      tag=excluded.tag,
      full_score=excluded.full_score,
      got_score=excluded.got_score,
      answer=excluded.answer,
      updated_at=excluded.updated_at
  `);
  for (const it of items) {
    const isWrong = it.wrong || it.got < it.full - 1e-6;
    if (!isWrong) continue;
    wrongNos.add(it.no);
    upsert.run(
      userId, examId, subjectId,
      it.no, it.title || "", it.tag || "综合能力",
      it.full, it.got, it.answer || "", now,
    );
  }
  // 如果某道题复核改回满分，且用户没有手写复盘笔记，自动清理出待巩固错题
  const existing = db.prepare("SELECT id, question_no, reflection FROM exam_mistakes WHERE user_id=? AND exam_id=? AND subject_id=?").all(userId, examId, subjectId);
  for (const row of existing) {
    if (!wrongNos.has(row.question_no) && !row.reflection.trim()) {
      db.prepare("DELETE FROM exam_mistakes WHERE id=?").run(row.id);
    }
  }
}

function logScoreChange({ examId, subjectId, userId, action, source, before, after, actorId }) {
  const same = before && after && before.score === after.score && !!before.absent === !!after.absent;
  if (action === "save" && same) return;
  db.prepare(`
    INSERT INTO exam_score_logs (exam_id, subject_id, user_id, action, source, old_score, new_score, old_absent, new_absent, actor_id, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    examId, subjectId ?? null, userId, action, source || "manual",
    before ? before.score : null, after ? after.score : null,
    before ? (before.absent ? 1 : 0) : null, after ? (after.absent ? 1 : 0) : null,
    actorId ?? null, Date.now(),
  );
}

function normalizeAndSaveScore({ examId, subject, userId, gradedBy, payload, source = "manual" }) {
  if (!payload || typeof payload !== "object") throw Object.assign(new Error("成绩数据格式不正确"), { status: 400 });
  const before = db.prepare("SELECT score, absent FROM exam_scores WHERE exam_id=? AND subject_id=? AND user_id=?").get(examId, subject.id, userId);
  const absent = payload.absent ? 1 : 0;
  const teacherComment = str(payload.teacherComment).trim().slice(0, 500);
  const template = safeJson(subject.questions_json, []);
  let items = [];
  let score = 0;

  if (!absent) {
    const rawItems = Array.isArray(payload.items) ? payload.items : null;
    if (rawItems && rawItems.length) {
      const byNo = new Map();
      for (const x of rawItems) {
        if (x && x.no !== undefined) byNo.set(str(x.no).trim(), x);
      }
      if (template.length) {
        items = template.map((q) => {
          const hit = byNo.get(q.no);
          const full = q.full;
          const got = hit ? Math.max(0, Math.min(full, num(hit.got, full))) : 0;
          const out = {
            no: q.no,
            title: q.title || "",
            tag: q.tag || "综合能力",
            full,
            got: round1(got),
            wrong: !!(hit?.wrong) || got < full - 1e-6,
            answer: q.answer || "",
          };
          if (q.section) out.section = q.section;
          if (q.qtype) out.qtype = q.qtype;
          if (hit?.studentAnswer) out.studentAnswer = str(hit.studentAnswer).trim().slice(0, 500);
          if (hit?.aiComment) out.aiComment = str(hit.aiComment).trim().slice(0, 500);
          return out;
        });
      } else {
        items = rawItems.slice(0, 150).map((x, idx) => {
          const full = Math.max(0.5, Math.min(1000, num(x.full, 10)));
          const got = Math.max(0, Math.min(full, num(x.got, 0)));
          const out = {
            no: str(x.no || String(idx + 1)).trim().slice(0, 16) || String(idx + 1),
            title: str(x.title).trim().slice(0, 240),
            tag: str(x.tag).trim().slice(0, 32) || "综合能力",
            full,
            got: round1(got),
            wrong: !!(x.wrong) || got < full - 1e-6,
            answer: str(x.answer).trim().slice(0, 1500),
          };
          if (x.section) out.section = str(x.section).trim().slice(0, 24);
          if (ALLOWED_QTYPES.has(str(x.qtype).trim())) out.qtype = str(x.qtype).trim();
          if (x.studentAnswer) out.studentAnswer = str(x.studentAnswer).trim().slice(0, 500);
          if (x.aiComment) out.aiComment = str(x.aiComment).trim().slice(0, 500);
          return out;
        });
      }
      const sumItems = round1(items.reduce((s, it) => s + it.got, 0));
      score = payload.score !== undefined && payload.score !== "" && payload.score !== null && !payload.useItemsSum
        ? round1(Math.max(0, Math.min(subject.full_score, num(payload.score, sumItems))))
        : Math.min(subject.full_score, sumItems);
    } else {
      score = round1(Math.max(0, Math.min(subject.full_score, num(payload.score, 0))));
    }
  }

  const now = Date.now();
  db.prepare(`
    INSERT INTO exam_scores (exam_id, subject_id, user_id, score, absent, item_scores_json, teacher_comment, graded_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(exam_id, subject_id, user_id) DO UPDATE SET
      score=excluded.score,
      absent=excluded.absent,
      item_scores_json=excluded.item_scores_json,
      teacher_comment=excluded.teacher_comment,
      graded_by=excluded.graded_by,
      updated_at=excluded.updated_at
  `).run(examId, subject.id, userId, score, absent, JSON.stringify(items), teacherComment, gradedBy, now, now);

  syncMistakes(userId, examId, subject.id, items, !!absent);
  logScoreChange({
    examId, subjectId: subject.id, userId, action: "save", source,
    before: before || null, after: { score, absent }, actorId: gradedBy,
  });
  return { subjectId: subject.id, score, absent: !!absent, items, teacherComment };
}

/** 汇总某场考试所有考生数据（纯内存聚合，绝不向普通用户透出他人明文） */
function computeExamAggregates(examId) {
  const subjects = db.prepare("SELECT * FROM exam_subjects WHERE exam_id=? ORDER BY sort_order ASC, id ASC").all(examId);
  const fullTotal = round1(subjects.reduce((s, sub) => s + sub.full_score, 0));
  const scores = db.prepare(`
    SELECT sc.*, u.username, u.display_name, u.exam_no, u.department
    FROM exam_scores sc
    JOIN users u ON u.id = sc.user_id
    WHERE sc.exam_id = ?
  `).all(examId);
  const paperCounts = new Map(
    db.prepare("SELECT user_id, COUNT(*) c FROM exam_paper_pages WHERE exam_id=? GROUP BY user_id")
      .all(examId).map((x) => [x.user_id, x.c]),
  );

  // 按考生聚合成绩
  const byUser = new Map();
  for (const row of scores) {
    let entry = byUser.get(row.user_id);
    if (!entry) {
      entry = {
        userId: row.user_id,
        username: row.username,
        displayName: row.display_name || "",
        examNo: row.exam_no || "",
        department: row.department || "",
        totalScore: 0,
        absentAll: true,
        hasAny: false,
        bySubject: new Map(),
        paperCount: paperCounts.get(row.user_id) || 0,
      };
      byUser.set(row.user_id, entry);
    }
    entry.hasAny = true;
    if (!row.absent) {
      entry.absentAll = false;
      entry.totalScore = round1(entry.totalScore + row.score);
    }
    entry.bySubject.set(row.subject_id, {
      score: row.score,
      absent: !!row.absent,
      items: safeJson(row.item_scores_json, []),
      teacherComment: row.teacher_comment || "",
      updatedAt: row.updated_at,
    });
  }

  const participants = [...byUser.values()].filter((p) => !p.absentAll);
  const totalListDesc = participants.map((p) => p.totalScore).sort((a, b) => b - a);
  const totalListAsc = [...totalListDesc].reverse();
  const avgTotal = totalListDesc.length ? round1(totalListDesc.reduce((a, b) => a + b, 0) / totalListDesc.length) : 0;
  const maxTotal = totalListDesc.length ? totalListDesc[0] : 0;
  const minTotal = totalListDesc.length ? totalListDesc[totalListDesc.length - 1] : 0;
  const medianTotal = calcMedian(totalListAsc);
  const stdTotal = calcStdDev(totalListDesc, avgTotal);
  const passCount = participants.filter((p) => fullTotal > 0 && p.totalScore / fullTotal >= 0.6).length;
  const excCount = participants.filter((p) => fullTotal > 0 && p.totalScore / fullTotal >= 0.85).length;

  // 5 档得分率分布（按百分比区间，兼容任意满分）
  const bands = [
    { label: "90–100%", min: 0.90, max: 1.01, count: 0 },
    { label: "80–89%", min: 0.80, max: 0.90, count: 0 },
    { label: "70–79%", min: 0.70, max: 0.80, count: 0 },
    { label: "60–69%", min: 0.60, max: 0.70, count: 0 },
    { label: "< 60%", min: -1, max: 0.60, count: 0 },
  ];
  for (const p of participants) {
    const rate = fullTotal > 0 ? p.totalScore / fullTotal : 0;
    const b = bands.find((x) => rate >= x.min && rate < x.max) || bands[bands.length - 1];
    b.count++;
  }

  // 分科目聚合 & 小题平均得分率
  const subjectStats = new Map();
  for (const sub of subjects) {
    const subEntries = [...byUser.values()]
      .map((u) => ({ user: u, rec: u.bySubject.get(sub.id) }))
      .filter((x) => x.rec && !x.rec.absent);
    const valsDesc = subEntries.map((x) => x.rec.score).sort((a, b) => b - a);
    const valsAsc = [...valsDesc].reverse();
    const avg = valsDesc.length ? round1(valsDesc.reduce((a, b) => a + b, 0) / valsDesc.length) : 0;

    // 小题均分统计
    const itemAgg = new Map();
    for (const x of subEntries) {
      for (const it of x.rec.items) {
        const cur = itemAgg.get(it.no) || { gotSum: 0, fullSum: 0, count: 0, tag: it.tag || "综合能力" };
        cur.gotSum += num(it.got, 0);
        cur.fullSum += num(it.full, 0);
        cur.count++;
        itemAgg.set(it.no, cur);
      }
    }

    subjectStats.set(sub.id, {
      count: valsDesc.length,
      avg,
      max: valsDesc.length ? valsDesc[0] : 0,
      min: valsDesc.length ? valsDesc[valsDesc.length - 1] : 0,
      median: calcMedian(valsAsc),
      stdDev: calcStdDev(valsDesc, avg),
      passRate: valsDesc.length ? Math.round((valsDesc.filter((v) => v >= sub.pass_score).length / valsDesc.length) * 100) : 0,
      excellentRate: valsDesc.length ? Math.round((valsDesc.filter((v) => v >= sub.excellent_score).length / valsDesc.length) * 100) : 0,
      valsDesc,
      itemAgg,
    });
  }

  return {
    subjects,
    fullTotal,
    byUser,
    participants,
    totalListDesc,
    summary: {
      totalParticipants: participants.length,
      avgTotal,
      maxTotal,
      minTotal,
      medianTotal,
      stdTotal,
      passRate: participants.length ? Math.round((passCount / participants.length) * 100) : 0,
      excellentRate: participants.length ? Math.round((excCount / participants.length) * 100) : 0,
      scoreBands: bands.map(({ label, count }) => ({ label, count })),
    },
    subjectStats,
  };
}

// ====================================================================
// 独立智考会话解析（不绑定主站账号也可单独登录/退出；保留主站账号回退）
// ====================================================================
r.use((req, _res, next) => {
  req.siteUser = req.user || null;
  const examToken = req.cookies?.[A.EXAM_COOKIE];
  if (examToken) {
    req.user = A.sessionUser(examToken);
    req.examAuthMode = req.user ? "exam" : "none";
  } else if (req.cookies?.[A.EXAM_DETACHED_COOKIE] === "1") {
    req.user = null;
    req.examAuthMode = "detached";
  } else if (req.siteUser) {
    req.examAuthMode = "site";
  } else {
    req.examAuthMode = "none";
  }
  next();
});

// ====================================================================
// 公开配置、独立账密登录/退出与自动考号自助注册（免主站绑定）
// ====================================================================
r.get("/public/config", (_req, res) => {
  res.json({
    departments: EXAM_DEPARTMENTS,
    selfRegisterEnabled: isSelfRegisterEnabled(),
  });
});

r.get("/public/session", (req, res) => {
  const active = req.user ? getUser(req.user.id) : null;
  const site = req.siteUser ? getUser(req.siteUser.id) : null;
  res.json({
    user: active ? examUserDto(active) : null,
    siteUser: site ? examUserDto(site) : null,
    authMode: req.examAuthMode || "none",
    departments: EXAM_DEPARTMENTS,
    selfRegisterEnabled: isSelfRegisterEnabled(),
  });
});

r.post("/public/login", authLimit, async (req, res) => {
  const id = str(req.body?.identifier || req.body?.username).trim();
  const password = str(req.body?.password);
  if (!id || !password) return res.status(400).json({ error: "请输入账号和密码" });

  let u = db.prepare("SELECT * FROM users WHERE username=? OR email=?").get(id, id);
  if (!u && EXAM_NO_RE.test(id)) u = db.prepare("SELECT * FROM users WHERE exam_no=?").get(id);
  const ok = u ? await A.verifyPassword(password, u.password_hash) : (await A.hashPassword(password), false);
  if (!ok) return res.status(401).json({ error: "用户名、考号或密码错误" });
  if (u.banned) return res.status(403).json({ error: `账号已被封禁${u.ban_reason ? "：" + u.ban_reason : ""}` });
  if (u.totp_secret) {
    res.cookie(A.MFA_COOKIE, A.createMfaPending(u.id), {
      httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production",
      path: "/api/login", maxAge: 5 * 60 * 1000,
    });
    return res.json({ mfa: "totp" });
  }

  syncAdmin(u.id);
  A.destroySession(req.cookies?.[A.EXAM_COOKIE]);
  A.setExamCookie(res, A.createSession(u.id, req));
  A.setExamDetachedCookie(res, false);
  res.json({ user: examUserDto(getUser(u.id)), authMode: "exam" });
});

r.post("/public/logout", (req, res) => {
  A.destroySession(req.cookies?.[A.EXAM_COOKIE]);
  A.clearExamCookie(res);
  const alsoSite = req.body?.alsoSite === true;
  if (alsoSite) {
    A.destroySession(req.cookies?.[A.COOKIE]);
    res.clearCookie(A.COOKIE, { path: "/" });
    A.setExamDetachedCookie(res, false);
  } else if (req.siteUser) {
    A.setExamDetachedCookie(res, true);
  } else {
    A.setExamDetachedCookie(res, false);
  }
  res.json({ ok: true, siteStillLoggedIn: !!(req.siteUser && !alsoSite) });
});

r.post("/public/use-site-account", (req, res) => {
  if (!req.siteUser) return res.status(401).json({ error: "主站尚未登录 GoutouStdio 账号" });
  A.destroySession(req.cookies?.[A.EXAM_COOKIE]);
  A.clearExamCookie(res);
  A.setExamDetachedCookie(res, false);
  res.json({ ok: true, user: examUserDto(getUser(req.siteUser.id)), authMode: "site" });
});

r.post("/public/auto-register", authLimit, async (req, res) => {
  if (!isSelfRegisterEnabled()) {
    return res.status(403).json({ error: "管理员已关闭自助考号注册，请联系管理员统一分配考号" });
  }
  try {
    const { user, credentials } = await allocateExamNoAndRegister({
      fullName: req.body?.fullName,
      department: req.body?.department,
      emailVerified: false,
    });
    A.destroySession(req.cookies?.[A.EXAM_COOKIE]);
    A.setExamCookie(res, A.createSession(user.id, req));
    A.setExamDetachedCookie(res, false);
    res.status(201).json({ user: pubUser(user), credentials, authMode: "exam" });
  } catch (e) {
    const status = Number(e?.status) >= 400 && Number(e?.status) < 500 ? Number(e.status) : 400;
    res.status(status).json({ error: e?.message || "自动考号注册失败" });
  }
});

// ====================================================================
// 员工端路由（需登录）
// ====================================================================
r.use(need);

r.get("/me", (req, res) => {
  const u = getUser(req.user.id);
  const exams = db.prepare("SELECT * FROM exams WHERE status='published' ORDER BY exam_date ASC, id ASC").all();
  const trends = [];
  for (const ex of exams) {
    const agg = computeExamAggregates(ex.id);
    const mine = agg.byUser.get(u.id);
    if (!mine || !mine.hasAny || mine.absentAll) continue;
    const rate = agg.fullTotal > 0 ? round1((mine.totalScore / agg.fullTotal) * 100) : 0;
    const { rank, beatPct, total } = competitionRank(agg.totalListDesc, mine.totalScore);
    trends.push({
      examId: ex.id,
      title: ex.title,
      examType: ex.exam_type || "other",
      examTypeLabel: examTypeLabel(ex.exam_type),
      period: ex.period || "",
      periodLabel: periodLabel(ex.period),
      term: ex.term,
      examDate: ex.exam_date,
      score: mine.totalScore,
      fullScore: agg.fullTotal,
      avgScore: agg.summary.avgTotal,
      avgRate: agg.fullTotal > 0 ? round1((agg.summary.avgTotal / agg.fullTotal) * 100) : 0,
      rate,
      grade: calcGrade(agg.fullTotal > 0 ? mine.totalScore / agg.fullTotal : 0),
      rank: ex.show_rank || u.role === "admin" ? rank : null,
      beatPct,
      totalParticipants: total,
    });
  }
  const mistakeTotal = db.prepare(`
    SELECT COUNT(*) c FROM exam_mistakes m
    JOIN exams e ON e.id = m.exam_id
    WHERE m.user_id=? AND (e.status='published' OR ?=1)
  `).get(u.id, u.role === "admin" ? 1 : 0).c;
  const mistakePending = db.prepare(`
    SELECT COUNT(*) c FROM exam_mistakes m
    JOIN exams e ON e.id = m.exam_id
    WHERE m.user_id=? AND m.mastered=0 AND (e.status='published' OR ?=1)
  `).get(u.id, u.role === "admin" ? 1 : 0).c;
  // 模拟考只是练手，不计入平均得分率
  const counted = trends.filter((t) => !TREND_EXCLUDED_TYPES.has(t.examType));
  const avgRate = counted.length ? round1(counted.reduce((s, t) => s + t.rate, 0) / counted.length) : 0;

  // 分类型统计：场次、均分率、最近一次、较上一次的变化
  const byType = EXAM_TYPES.map((t) => {
    const list = trends.filter((x) => x.examType === t.key);
    if (!list.length) return null;
    const last = list[list.length - 1];
    const prev = list.length > 1 ? list[list.length - 2] : null;
    return {
      examType: t.key,
      label: t.label,
      count: list.length,
      avgRate: round1(list.reduce((s, x) => s + x.rate, 0) / list.length),
      bestRate: Math.max(...list.map((x) => x.rate)),
      latestRate: last.rate,
      latestTitle: last.title,
      delta: prev ? round1(last.rate - prev.rate) : null,
    };
  }).filter(Boolean);

  res.json({
    user: examUserDto(u),
    stats: {
      examCount: trends.length,
      avgRate,
      mistakeTotal,
      mistakePending,
    },
    byType,
    trends,
  });
});

r.get("/list", (req, res) => {
  const isAdmin = req.user.role === "admin";
  const typeFilter = str(req.query.type).trim();
  if (typeFilter && !isExamType(typeFilter)) return res.status(400).json({ error: "考试类型无效" });
  const rows = db.prepare(
    isAdmin ? "SELECT * FROM exams ORDER BY exam_date DESC, id DESC" : "SELECT * FROM exams WHERE status='published' ORDER BY exam_date DESC, id DESC",
  ).all();

  const typeCounts = Object.fromEntries(EXAM_TYPES.map((t) => [t.key, 0]));
  for (const ex of rows) typeCounts[ex.exam_type || "other"] = (typeCounts[ex.exam_type || "other"] || 0) + 1;

  const myPaperCounts = new Map(
    db.prepare("SELECT exam_id, COUNT(*) c FROM exam_paper_pages WHERE user_id=? GROUP BY exam_id").all(req.user.id).map((x) => [x.exam_id, x.c]),
  );
  const allPaperCounts = isAdmin
    ? new Map(db.prepare("SELECT exam_id, COUNT(*) c FROM exam_paper_pages GROUP BY exam_id").all().map((x) => [x.exam_id, x.c]))
    : myPaperCounts;

  const exams = rows.filter((ex) => !typeFilter || ex.exam_type === typeFilter).map((ex) => {
    const agg = computeExamAggregates(ex.id);
    const mine = agg.byUser.get(req.user.id);
    const myPapers = myPaperCounts.get(ex.id) || 0;
    const totalPapers = allPaperCounts.get(ex.id) || 0;
    let mySummary = null;
    if (mine && mine.hasAny) {
      const rate = agg.fullTotal > 0 ? mine.totalScore / agg.fullTotal : 0;
      const rk = mine.absentAll ? { rank: null, beatPct: 0 } : competitionRank(agg.totalListDesc, mine.totalScore);
      mySummary = {
        absent: mine.absentAll,
        score: mine.totalScore,
        rate: round1(rate * 100),
        grade: mine.absentAll ? "缺考" : calcGrade(rate),
        rank: ex.show_rank || isAdmin ? rk.rank : null,
        beatPct: rk.beatPct,
      };
    }
    return examDto(ex, {
      fullScore: agg.fullTotal,
      subjects: agg.subjects.map(subjectDto),
      totalParticipants: agg.summary.totalParticipants,
      avgTotal: agg.summary.avgTotal,
      passRate: agg.summary.passRate,
      paperCount: totalPapers,
      myPaperCount: myPapers,
      mine: mySummary,
    });
  });

  res.json({ exams, examTypes: EXAM_TYPES, typeCounts });
});

r.get("/exams/:examId/report", (req, res) => {
  const examId = toId(req.params.examId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });

  const isAdmin = req.user.role === "admin";
  if (ex.status !== "published" && !isAdmin) {
    return res.status(403).json({ error: "该场考试尚未发布成绩" });
  }

  let target = getUser(req.user.id);
  if (isAdmin && (req.query.userId || req.query.examNo)) {
    const found = resolveUser(req.query.userId, req.query.examNo);
    if (!found) return res.status(404).json({ error: "目标考生不存在" });
    target = found;
  }

  const agg = computeExamAggregates(examId);
  const mineEntry = agg.byUser.get(target.id);
  const canSeeRank = !!ex.show_rank || isAdmin;

  const papersAll = db.prepare(
    "SELECT * FROM exam_paper_pages WHERE exam_id=? AND user_id=? ORDER BY subject_id ASC, page_no ASC, id ASC",
  ).all(examId, target.id);

  // 部门内排名（同部门参与考生）
  let deptRank = null;
  let deptTotal = 0;
  if (mineEntry && !mineEntry.absentAll && target.department) {
    const deptScores = agg.participants
      .filter((p) => p.department === target.department)
      .map((p) => p.totalScore)
      .sort((a, b) => b - a);
    deptTotal = deptScores.length;
    if (canSeeRank && deptTotal) {
      deptRank = competitionRank(deptScores, mineEntry.totalScore).rank;
    }
  }

  let mineOverview = {
    hasRecord: !!(mineEntry && mineEntry.hasAny),
    absent: mineEntry ? mineEntry.absentAll : false,
    totalScore: mineEntry ? mineEntry.totalScore : 0,
    fullScore: agg.fullTotal,
    rate: mineEntry && agg.fullTotal > 0 ? round1((mineEntry.totalScore / agg.fullTotal) * 100) : 0,
    grade: !mineEntry || !mineEntry.hasAny ? "—" : mineEntry.absentAll ? "缺考" : calcGrade(agg.fullTotal > 0 ? mineEntry.totalScore / agg.fullTotal : 0),
    rank: null,
    beatPct: 0,
    totalParticipants: agg.summary.totalParticipants,
    deptRank,
    deptTotal,
  };
  if (mineEntry && mineEntry.hasAny && !mineEntry.absentAll) {
    const rk = competitionRank(agg.totalListDesc, mineEntry.totalScore);
    mineOverview.rank = canSeeRank ? rk.rank : null;
    mineOverview.beatPct = rk.beatPct;
  }

  // 分科目详情与小题细目
  const tagTotals = new Map();
  const subjectsOut = agg.subjects.map((sub) => {
    const st = agg.subjectStats.get(sub.id);
    const rec = mineEntry?.bySubject.get(sub.id) || null;
    const subPages = papersAll.filter((p) => p.subject_id === sub.id).map(paperDto);

    let subMine = null;
    if (rec) {
      const rate = sub.full_score > 0 ? rec.score / sub.full_score : 0;
      const rk = rec.absent ? { rank: null, beatPct: 0 } : competitionRank(st.valsDesc, rec.score);
      const itemsOut = rec.items.map((it) => {
        const ia = st.itemAgg.get(it.no);
        const classRate = ia && ia.fullSum > 0 ? Math.round((ia.gotSum / ia.fullSum) * 100) : 0;
        const myItemRate = it.full > 0 ? Math.round((it.got / it.full) * 100) : 0;

        // 统计知识点维度
        const tName = it.tag || "综合能力";
        const tCur = tagTotals.get(tName) || { myGot: 0, myFull: 0, classGot: 0, classFull: 0 };
        tCur.myGot += num(it.got, 0);
        tCur.myFull += num(it.full, 0);
        if (ia) { tCur.classGot += ia.gotSum; tCur.classFull += ia.fullSum; }
        tagTotals.set(tName, tCur);

        return {
          no: it.no,
          title: it.title || "",
          tag: tName,
          ...(it.section ? { section: it.section } : {}),
          ...(it.qtype ? { qtype: it.qtype } : {}),
          ...(it.studentAnswer ? { studentAnswer: it.studentAnswer } : {}),
          ...(it.aiComment ? { aiComment: it.aiComment } : {}),
          full: it.full,
          got: it.got,
          wrong: !!it.wrong || it.got < it.full - 1e-6,
          answer: it.answer || "",
          myRate: myItemRate,
          classRate,
        };
      });

      subMine = {
        score: rec.score,
        absent: rec.absent,
        rate: round1(rate * 100),
        grade: rec.absent ? "缺考" : calcGrade(rate),
        rank: canSeeRank ? rk.rank : null,
        beatPct: rk.beatPct,
        teacherComment: rec.teacherComment,
        items: itemsOut,
      };
    }

    return {
      id: sub.id,
      name: sub.name,
      fullScore: sub.full_score,
      passScore: sub.pass_score,
      excellentScore: sub.excellent_score,
      questions: safeJson(sub.questions_json, []),
      classStats: {
        count: st.count,
        avg: st.avg,
        avgRate: sub.full_score > 0 ? round1((st.avg / sub.full_score) * 100) : 0,
        max: st.max,
        min: st.min,
        passRate: st.passRate,
        excellentRate: st.excellentRate,
      },
      mine: subMine,
      papers: subPages,
    };
  });

  // 雷达图：科目雷达 & 知识点雷达
  const subjectRadar = subjectsOut.map((s) => ({
    label: s.name,
    mine: s.mine && !s.mine.absent ? s.mine.rate : 0,
    avg: s.classStats.avgRate,
  }));
  const tagRadar = [...tagTotals.entries()].map(([label, v]) => ({
    label,
    mine: v.myFull > 0 ? round1((v.myGot / v.myFull) * 100) : 0,
    avg: v.classFull > 0 ? round1((v.classGot / v.classFull) * 100) : 0,
  }));
  const radar = subjectRadar.length >= 3 ? subjectRadar : (tagRadar.length >= 3 ? tagRadar : subjectRadar);

  // 智学网式强弱项诊断
  const diffs = subjectsOut
    .filter((s) => s.mine && !s.mine.absent)
    .map((s) => ({ name: s.name, diff: round1(s.mine.rate - s.classStats.avgRate), rate: s.mine.rate }))
    .sort((a, b) => b.diff - a.diff);
  const strong = diffs.filter((d) => d.diff >= 0).slice(0, 2);
  const weak = diffs.filter((d) => d.diff < 0).reverse().slice(0, 2);
  let summaryText = "暂无成绩记录，请等待管理员录入。";
  if (mineOverview.hasRecord && mineOverview.absent) {
    summaryText = "本场考试标记为缺考。";
  } else if (mineOverview.hasRecord) {
    const gap = round1(mineOverview.totalScore - agg.summary.avgTotal);
    const gapStr = gap >= 0 ? `高于全员均分 ${gap} 分` : `低于全员均分 ${Math.abs(gap)} 分`;
    const weakPart = weak.length ? `，建议重点复盘「${weak.map((w) => w.name).join("、")}」` : "，各维度保持稳健均衡";
    summaryText = `本次总分 ${mineOverview.totalScore}/${agg.fullTotal}（${mineOverview.grade}），${gapStr}，超越 ${mineOverview.beatPct}% 参考成员${weakPart}。`;
  }

  // 同类型历次对比（如“近 8 次周考”），只看已发布的、日期不晚于本场的
  const sameType = db.prepare(`
    SELECT * FROM exams WHERE exam_type=? AND (status='published' OR id=?) AND (exam_date < ? OR (exam_date = ? AND id <= ?))
    ORDER BY exam_date DESC, id DESC LIMIT 8
  `).all(ex.exam_type || "other", ex.id, ex.exam_date, ex.exam_date, ex.id).reverse();
  const typeHistory = sameType.map((e) => {
    const a = e.id === ex.id ? agg : computeExamAggregates(e.id);
    const m = a.byUser.get(target.id);
    const has = !!(m && m.hasAny && !m.absentAll);
    return {
      examId: e.id,
      title: e.title,
      examDate: e.exam_date,
      periodLabel: periodLabel(e.period),
      rate: has && a.fullTotal > 0 ? round1((m.totalScore / a.fullTotal) * 100) : null,
      avgRate: a.fullTotal > 0 ? round1((a.summary.avgTotal / a.fullTotal) * 100) : 0,
      current: e.id === ex.id,
    };
  });

  res.json({
    exam: examDto(ex, { fullScore: agg.fullTotal }),
    typeHistory,
    targetUser: {
      id: target.id,
      username: target.username,
      displayName: target.display_name || "",
      examNo: target.exam_no || "",
      department: target.department || "",
    },
    overview: agg.summary,
    mine: mineOverview,
    subjects: subjectsOut,
    radar,
    tagRadar,
    diagnosis: { strong, weak, summary: summaryText },
  });
});

r.get("/papers/:pageId/image", (req, res) => {
  const pageId = Number(req.params.pageId);
  const row = db.prepare(`
    SELECT p.*, e.status AS exam_status
    FROM exam_paper_pages p
    JOIN exams e ON e.id = p.exam_id
    WHERE p.id = ?
  `).get(pageId);
  if (!row) return res.status(404).json({ error: "试卷页不存在" });

  const isAdmin = req.user.role === "admin";
  if (!isAdmin && (row.user_id !== req.user.id || row.exam_status !== "published")) {
    return res.status(403).json({ error: "无权查看该试卷" });
  }

  const root = path.resolve(EXAM_UPLOAD_DIR);
  const resolved = path.resolve(root, row.file_name);
  if (!resolved.startsWith(root + path.sep) || !fs.existsSync(resolved)) {
    return res.status(404).json({ error: "试卷图片文件不存在" });
  }
  res.set({
    "Content-Type": row.mime_type || "image/jpeg",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=3600",
  });
  res.sendFile(resolved);
});

r.get("/mistakes", (req, res) => {
  const isAdmin = req.user.role === "admin";
  const examId = Number(req.query.examId) || 0;
  const subject = str(req.query.subject).trim();
  const masteredParam = str(req.query.mastered);

  const conds = ["m.user_id = ?"];
  const params = [req.user.id];
  if (!isAdmin) conds.push("e.status = 'published'");
  if (examId) { conds.push("m.exam_id = ?"); params.push(examId); }
  if (subject) { conds.push("s.name = ?"); params.push(subject); }
  const typeFilter = str(req.query.type).trim();
  if (typeFilter) {
    if (!isExamType(typeFilter)) return res.status(400).json({ error: "考试类型无效" });
    conds.push("e.exam_type = ?");
    params.push(typeFilter);
  }
  if (masteredParam === "0" || masteredParam === "1") {
    conds.push("m.mastered = ?");
    params.push(Number(masteredParam));
  }

  const rows = db.prepare(`
    SELECT m.*, e.title AS exam_title, e.exam_date, e.exam_type, s.name AS subject_name
    FROM exam_mistakes m
    JOIN exams e ON e.id = m.exam_id
    JOIN exam_subjects s ON s.id = m.subject_id
    WHERE ${conds.join(" AND ")}
    ORDER BY m.mastered ASC, e.exam_date DESC, m.exam_id DESC, m.id ASC
    LIMIT 300
  `).all(...params);

  const pagesCache = new Map();
  const getPages = (eid, sid) => {
    const k = `${eid}:${sid}`;
    if (!pagesCache.has(k)) {
      pagesCache.set(k, db.prepare(
        "SELECT * FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=? ORDER BY page_no ASC, id ASC",
      ).all(eid, sid, req.user.id).map(paperDto));
    }
    return pagesCache.get(k);
  };

  const mistakes = rows.map((m) => ({
    id: m.id,
    examId: m.exam_id,
    examTitle: m.exam_title,
    examDate: m.exam_date,
    examType: m.exam_type || "other",
    examTypeLabel: examTypeLabel(m.exam_type),
    subjectId: m.subject_id,
    subjectName: m.subject_name,
    questionNo: m.question_no,
    title: m.title,
    tag: m.tag,
    fullScore: m.full_score,
    gotScore: m.got_score,
    answer: m.answer,
    reflection: m.reflection,
    mastered: !!m.mastered,
    updatedAt: m.updated_at,
    papers: getPages(m.exam_id, m.subject_id),
  }));

  res.json({ mistakes });
});

r.patch("/mistakes/:id", (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare("SELECT * FROM exam_mistakes WHERE id=?").get(id);
  if (!row) return res.status(404).json({ error: "错题记录不存在" });
  if (row.user_id !== req.user.id) return res.status(403).json({ error: "不能修改他人错题" });

  const reflection = req.body.reflection !== undefined
    ? str(req.body.reflection).trim().slice(0, 1000)
    : row.reflection;
  const mastered = req.body.mastered !== undefined ? (req.body.mastered ? 1 : 0) : row.mastered;
  const now = Date.now();
  db.prepare("UPDATE exam_mistakes SET reflection=?, mastered=?, updated_at=? WHERE id=?")
    .run(reflection, mastered, now, id);
  res.json({ ok: true, reflection, mastered: !!mastered, updatedAt: now });
});

r.delete("/mistakes/:id", (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare("SELECT * FROM exam_mistakes WHERE id=?").get(id);
  if (!row) return res.status(404).json({ error: "错题记录不存在" });
  if (row.user_id !== req.user.id && req.user.role !== "admin") {
    return res.status(403).json({ error: "不能删除他人错题" });
  }
  db.prepare("DELETE FROM exam_mistakes WHERE id=?").run(id);
  res.json({ ok: true });
});

// ====================================================================
// 管理员路由（用户与 4 位考号 / 考试 / 成绩 / 扫描件与红笔批改）
// ====================================================================
r.use("/admin", needAdmin);

r.get("/admin/settings", (_req, res) => {
  res.json({
    departments: EXAM_DEPARTMENTS,
    selfRegisterEnabled: isSelfRegisterEnabled(),
  });
});

r.put("/admin/settings", (req, res) => {
  if (req.body?.selfRegisterEnabled !== undefined) {
    const val = req.body.selfRegisterEnabled ? "1" : "0";
    db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(SETTING_SELF_REG, val);
  }
  res.json({
    departments: EXAM_DEPARTMENTS,
    selfRegisterEnabled: isSelfRegisterEnabled(),
  });
});

r.post("/admin/users/auto-register", async (req, res) => {
  const rawEntries = Array.isArray(req.body?.entries)
    ? req.body.entries
    : [{ fullName: req.body?.fullName, department: req.body?.department }];

  if (!rawEntries.length || rawEntries.length > 30) {
    return res.status(400).json({ error: "单次自动分配注册人数须在 1–30 人之间" });
  }

  const created = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const ent = rawEntries[i];
    try {
      const { user, credentials } = await allocateExamNoAndRegister({
        fullName: ent?.fullName,
        department: ent?.department,
        emailVerified: true,
      });
      created.push({ user: examUserDto(user), credentials });
    } catch (e) {
      const status = Number(e?.status) >= 400 && Number(e?.status) < 500 ? Number(e.status) : 400;
      return res.status(status).json({
        error: rawEntries.length > 1 ? `第 ${i + 1} 条失败：${e?.message || "注册失败"}` : (e?.message || "注册失败"),
        created,
      });
    }
  }
  res.status(201).json({
    created: created.map((c) => c.credentials),
    users: created.map((c) => c.user),
  });
});

r.get("/admin/users", (req, res) => {
  const q = `%${str(req.query.q).trim()}%`;
  const dept = str(req.query.department).trim();
  const rows = db.prepare(`
    SELECT u.*
    FROM users u
    WHERE (u.username LIKE ? OR u.display_name LIKE ? OR u.email LIKE ? OR COALESCE(u.exam_no,'') LIKE ? OR u.department LIKE ?)
      ${dept ? "AND u.department = ?" : ""}
    ORDER BY (CASE WHEN u.exam_no IS NOT NULL AND u.exam_no <> '' THEN 0 ELSE 1 END), u.exam_no ASC, u.id DESC
    LIMIT 300
  `).all(...(dept ? [q, q, q, q, q, dept] : [q, q, q, q, q]));

  // 统计参考次数与最近得分率
  const scoreSummary = new Map();
  const scoreRows = db.prepare(`
    SELECT sc.user_id, sc.exam_id, SUM(CASE WHEN sc.absent=0 THEN sc.score ELSE 0 END) AS got,
           MIN(sc.absent) AS all_absent,
           (SELECT SUM(es.full_score) FROM exam_subjects es WHERE es.exam_id = sc.exam_id) AS full_sum
    FROM exam_scores sc
    GROUP BY sc.user_id, sc.exam_id
    ORDER BY sc.exam_id ASC
  `).all();
  for (const sr of scoreRows) {
    if (sr.all_absent) continue;
    const cur = scoreSummary.get(sr.user_id) || { count: 0, latestRate: null };
    cur.count++;
    cur.latestRate = sr.full_sum > 0 ? round1((sr.got / sr.full_sum) * 100) : 0;
    scoreSummary.set(sr.user_id, cur);
  }

  res.json({
    users: rows.map((u) => {
      const st = scoreSummary.get(u.id) || { count: 0, latestRate: null };
      return { ...examUserDto(u), examCount: st.count, latestRate: st.latestRate };
    }),
  });
});

r.get("/admin/users/next-exam-no", (_req, res) => {
  const used = new Set(
    db.prepare("SELECT exam_no FROM users WHERE exam_no IS NOT NULL AND exam_no <> ''").all().map((x) => x.exam_no),
  );
  if (used.size >= 9999) return res.status(409).json({ error: "4 位考号已分配完" });
  for (let i = 0; i < 60; i++) {
    const n = String(crypto.randomInt(1, 10000)).padStart(4, "0");
    if (!used.has(n)) return res.json({ examNo: n });
  }
  for (let i = 1; i <= 9999; i++) {
    const n = String(i).padStart(4, "0");
    if (!used.has(n)) return res.json({ examNo: n });
  }
  res.status(409).json({ error: "4 位考号已分配完" });
});

r.get("/admin/users/by-exam-no/:examNo", (req, res) => {
  const no = str(req.params.examNo).trim();
  if (!EXAM_NO_RE.test(no)) return res.status(400).json({ error: "考号必须为 4 位数字（如 0413）" });
  const u = db.prepare("SELECT * FROM users WHERE exam_no=?").get(no);
  if (!u) return res.status(404).json({ error: `未找到考号 ${no} 对应的成员` });
  res.json({ user: examUserDto(u) });
});

r.post("/admin/users", async (req, res) => {
  const username = str(req.body.username).trim();
  const displayName = str(req.body.displayName).trim();
  let email = str(req.body.email).trim();
  const password = str(req.body.password);
  const examNo = str(req.body.examNo).trim();
  const department = str(req.body.department).trim().slice(0, 40);
  const role = req.body.role === "admin" ? "admin" : "user";
  const emailVerified = req.body.emailVerified === false ? 0 : 1;

  if (!USER_RE.test(username)) return res.status(400).json({ error: "用户名为 2–24 位字母、数字、中文、_ 或 -" });
  if (displayName.length > 32) return res.status(400).json({ error: "姓名/昵称最多 32 字" });
  if (email) {
    if (!MAIL_RE.test(email)) return res.status(400).json({ error: "邮箱格式不正确" });
  } else {
    const baseTag = examNo || `exam_${crypto.randomBytes(4).toString("hex")}`;
    email = `${baseTag}@exam.goutoustdio.top`;
    let tries = 0;
    while (db.prepare("SELECT 1 FROM users WHERE email=?").get(email) && tries < 8) {
      email = `${baseTag}_${crypto.randomBytes(2).toString("hex")}@exam.goutoustdio.top`;
      tries++;
    }
  }
  if (password.length < 4 || password.length > 128) return res.status(400).json({ error: "初始密码长度需为 4–128 位" });
  if (examNo && !EXAM_NO_RE.test(examNo)) return res.status(400).json({ error: "考号必须为 4 位数字（如 0413）" });

  if (db.prepare("SELECT 1 FROM users WHERE username=? OR email=?").get(username, email)) {
    return res.status(409).json({ error: "用户名或邮箱已被占用" });
  }
  if (examNo && db.prepare("SELECT 1 FROM users WHERE exam_no=?").get(examNo)) {
    return res.status(409).json({ error: `考号 ${examNo} 已被占用` });
  }

  const hash = await A.hashPassword(password);
  const uid = Number(db.prepare(`
    INSERT INTO users (username, email, password_hash, role, email_verified, created_at, display_name, exam_no, department, admin_manual)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(username, email, hash, role, emailVerified, Date.now(), displayName, examNo || null, department, role === "admin" ? 1 : 0).lastInsertRowid);

  syncAdmin(uid);
  res.status(201).json({ user: examUserDto(getUser(uid)) });
});

r.patch("/admin/users/:id", async (req, res) => {
  const id = Number(req.params.id);
  const u = getUser(id);
  if (!u) return res.status(404).json({ error: "用户不存在" });

  const username = req.body.username !== undefined ? str(req.body.username).trim() : u.username;
  const displayName = req.body.displayName !== undefined ? str(req.body.displayName).trim() : u.display_name;
  const email = req.body.email !== undefined ? str(req.body.email).trim() : u.email;
  const examNo = req.body.examNo !== undefined ? str(req.body.examNo).trim() : (u.exam_no || "");
  const department = req.body.department !== undefined ? str(req.body.department).trim().slice(0, 40) : u.department;
  const nextRole = req.body.role !== undefined ? (req.body.role === "admin" ? "admin" : "user") : u.role;
  const emailVerified = req.body.emailVerified !== undefined ? (req.body.emailVerified ? 1 : 0) : u.email_verified;
  const banned = req.body.banned !== undefined ? (req.body.banned ? 1 : 0) : u.banned;
  const banReason = req.body.banReason !== undefined ? str(req.body.banReason).trim().slice(0, 4000) : u.ban_reason;
  const banFinal = req.body.banFinal !== undefined ? (req.body.banFinal ? 1 : 0) : (u.ban_final || 0);
  const banAppealUrl = req.body.banAppealUrl !== undefined ? str(req.body.banAppealUrl).trim().slice(0, 500) : (u.ban_appeal_url || "");
  const banRef = banned ? (u.ban_ref || `GS-${Date.now().toString(36).toUpperCase()}-${id}`) : "";
  const newPassword = str(req.body.password);

  if (!USER_RE.test(username)) return res.status(400).json({ error: "用户名为 2–24 位字母、数字、中文、_ 或 -" });
  if (displayName.length > 32) return res.status(400).json({ error: "姓名/昵称最多 32 字" });
  if (!MAIL_RE.test(email)) return res.status(400).json({ error: "邮箱格式不正确" });
  if (examNo && !EXAM_NO_RE.test(examNo)) return res.status(400).json({ error: "考号必须为 4 位数字（如 0413）" });
  if (newPassword && (newPassword.length < 4 || newPassword.length > 128)) {
    return res.status(400).json({ error: "新密码长度需为 4–128 位" });
  }
  if (id === req.user.id && nextRole !== "admin") {
    return res.status(400).json({ error: "不能取消当前登录账号的管理员权限" });
  }
  if (id === req.user.id && banned) {
    return res.status(400).json({ error: "不能封禁自己" });
  }
  if (nextRole === "admin" && banned) {
    return res.status(400).json({ error: "不能封禁管理员" });
  }

  if (db.prepare("SELECT 1 FROM users WHERE (username=? OR email=?) AND id<>?").get(username, email, id)) {
    return res.status(409).json({ error: "用户名或邮箱已被其他用户占用" });
  }
  if (examNo && db.prepare("SELECT 1 FROM users WHERE exam_no=? AND id<>?").get(examNo, id)) {
    return res.status(409).json({ error: `考号 ${examNo} 已被其他用户占用` });
  }

  const adminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (nextRole !== "admin" && adminEmail && email.toLowerCase() === adminEmail && emailVerified) {
    return res.status(400).json({ error: "该邮箱对应系统预设管理员（ADMIN_EMAIL），无法降级" });
  }

  const adminManual = nextRole === "admin" ? 1 : 0;
  db.prepare(`
    UPDATE users
    SET username=?, display_name=?, email=?, exam_no=?, department=?, role=?, admin_manual=?, email_verified=?, banned=?, ban_reason=?,
        ban_final=?, ban_appeal_url=?, ban_ref=?
    WHERE id=?
  `).run(username, displayName, email, examNo || null, department, nextRole, adminManual, emailVerified, banned, banned ? banReason : "",
    banned ? banFinal : 0, banned ? banAppealUrl : "", banRef, id);

  if (newPassword) {
    const hash = await A.hashPassword(newPassword);
    db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(hash, id);
    A.destroyUserSessions(id);
  }
  if (banned) A.destroyUserSessions(id);

  syncAdmin(id);
  res.json({ user: examUserDto(getUser(id)) });
});

r.delete("/admin/users/:id", (req, res) => {
  const id = Number(req.params.id);
  const u = getUser(id);
  if (!u) return res.status(404).json({ error: "用户不存在" });
  if (id === req.user.id) return res.status(400).json({ error: "不能删除当前登录的管理员账号" });

  const paperFiles = db.prepare("SELECT file_name FROM exam_paper_pages WHERE user_id=?").all(id);
  db.prepare("DELETE FROM users WHERE id=?").run(id);
  unlinkPaperFiles(paperFiles);
  res.json({ ok: true });
});

// ---- 试卷文档解析（PDF / DOCX / TXT / MD 自动扫描题型与分值） ----
r.post("/admin/parse-doc", async (req, res) => {
  try {
    const parsed = await parseExamDocument({
      filename: str(req.body?.filename),
      mimeType: str(req.body?.mimeType),
      fileDataUrl: str(req.body?.fileDataUrl),
      text: str(req.body?.text),
    });
    res.json({ parsed });
  } catch (e) {
    const status = Number(e?.status) >= 400 && Number(e?.status) < 500 ? Number(e.status) : 400;
    res.status(status).json({ error: e?.message || "试卷文档解析失败" });
  }
});

// ---- AI 拍照识卷配置与 DeepSeek 多模态识图（管理员） ----
r.get("/admin/ai-config", (_req, res) => {
  res.json({ config: getDeepSeekConfig() });
});

r.put("/admin/ai-config", (req, res) => {
  try {
    const cfg = saveDeepSeekConfig({
      apiKey: req.body?.apiKey !== undefined ? str(req.body.apiKey) : undefined,
      baseUrl: req.body?.baseUrl !== undefined ? str(req.body.baseUrl) : undefined,
      model: req.body?.model !== undefined ? str(req.body.model) : undefined,
    });
    res.json({ config: cfg });
  } catch (e) {
    const status = Number(e?.status) >= 400 && Number(e?.status) < 500 ? Number(e.status) : 400;
    res.status(status).json({ error: e?.message || "保存 AI 配置失败" });
  }
});

r.post("/admin/parse-photos", async (req, res) => {
  try {
    const parsed = await parseExamPhotosWithAI({
      images: req.body?.images,
      apiKey: str(req.body?.apiKey),
      baseUrl: str(req.body?.baseUrl),
      model: str(req.body?.model),
    });
    res.json({ parsed });
  } catch (e) {
    const status = Number(e?.status) >= 400 && Number(e?.status) < 600 ? Number(e.status) : 400;
    res.status(status).json({ error: e?.message || "拍照识卷失败" });
  }
});

// ---- AI 自动批改考生答题卡扫描件（读取已上传原卷 -> 识别作答 -> 核对身份/数据库模糊匹配 -> 判分与生成红笔批注 -> 落库成绩与错题本） ----
r.post("/admin/ai-grade", async (req, res) => {
  const examId = Number(req.body?.examId);
  const subjectId = Number(req.body?.subjectId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });
  const sub = db.prepare("SELECT * FROM exam_subjects WHERE id=? AND exam_id=?").get(subjectId, examId);
  if (!sub) return res.status(404).json({ error: "科目不存在" });

  const target = resolveUser(req.body?.userId, req.body?.examNo);
  if (!target) return res.status(404).json({ error: "未找到目标考生，请核对 4 位考号" });

  const reqPageIds = Array.isArray(req.body?.pageIds)
    ? req.body.pageIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  let paperRows = db.prepare(
    "SELECT * FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=? ORDER BY page_no ASC, id ASC",
  ).all(examId, subjectId, target.id);
  if (reqPageIds.length) {
    const idSet = new Set(reqPageIds);
    const subset = paperRows.filter((row) => idSet.has(row.id));
    if (subset.length) paperRows = subset;
  }
  if (!paperRows.length) {
    return res.status(400).json({ error: "该考生在本科目下尚未上传答题卡/试卷扫描件，请先拍照或上传原卷" });
  }

  const rootDir = path.resolve(EXAM_UPLOAD_DIR);
  const pages = [];
  for (let i = 0; i < Math.min(paperRows.length, 16); i++) {
    const row = paperRows[i];
    const resolved = path.resolve(rootDir, row.file_name);
    if (!resolved.startsWith(rootDir + path.sep) || !fs.existsSync(resolved)) continue;
    const buf = fs.readFileSync(resolved);
    const mime = /^image\/(?:png|webp)$/.test(row.mime_type) ? row.mime_type : "image/jpeg";
    pages.push({
      id: row.id,
      pageNo: i + 1,
      actualPageNo: row.page_no,
      dataUrl: `data:${mime};base64,${buf.toString("base64")}`,
    });
  }
  if (!pages.length) {
    return res.status(404).json({ error: "扫描原卷图片文件不存在或已丢失" });
  }

  let grading;
  try {
    grading = await gradeExamPapersWithAI({
      pages,
      subject: subjectDto(sub),
      apiKey: str(req.body?.apiKey),
      baseUrl: str(req.body?.baseUrl),
      model: str(req.body?.model),
    });
  } catch (e) {
    const status = Number(e?.status) >= 400 && Number(e?.status) < 600 ? Number(e.status) : 400;
    return res.status(status).json({ error: e?.message || "AI 自动批改失败" });
  }

  const pageAnnotations = {};
  for (const p of pages) {
    const rawAnns = grading.annotationsByPageNo.get(p.pageNo) || [];
    pageAnnotations[String(p.id)] = normalizeAnnotations(rawAnns);
  }

  const hasAnyDetected = Boolean(grading.detectedStudent?.examNo || grading.detectedStudent?.name);
  const match = matchStudentCandidates(grading.detectedStudent, target);
  const confirmedUserId = req.body?.confirmedUserId ? Number(req.body.confirmedUserId) : 0;

  // 当卷面识别到的考号/姓名与当前选中考生不完全一致，且未预先确认时，先返回候选匹配清单询问管理员
  if (!confirmedUserId && hasAnyDetected && !match.isExactTargetMatch) {
    return res.json({
      ok: true,
      needsConfirmation: true,
      sourceUserId: target.id,
      currentTarget: examUserDto(target),
      pageIds: pages.map((p) => p.id),
      discrepancyReasons: match.discrepancyReasons,
      bestMatch: match.bestMatch,
      candidates: match.candidates,
      grading: {
        score: grading.score,
        fullScore: grading.fullScore,
        teacherComment: grading.teacherComment,
        items: grading.items,
        wrongCount: grading.wrongCount,
        model: grading.model,
        pagesUpdated: 0,
        autoSaved: false,
        saved: null,
        detectedStudent: grading.detectedStudent || null,
        pageAnnotations,
      },
    });
  }

  const finalTarget = (confirmedUserId && getUser(confirmedUserId)) || target;
  const applyAnnotations = req.body?.applyAnnotations !== false;
  const autoSave = req.body?.autoSave !== false;
  let pagesUpdated = 0;
  let savedScore = null;

  db.exec("BEGIN");
  try {
    if (finalTarget.id !== target.id) {
      let maxPage = db.prepare(
        "SELECT COALESCE(MAX(page_no), 0) m FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=?",
      ).get(examId, subjectId, finalTarget.id).m;
      const moveStmt = db.prepare("UPDATE exam_paper_pages SET user_id=?, page_no=? WHERE id=?");
      for (const p of pages) {
        maxPage += 1;
        moveStmt.run(finalTarget.id, maxPage, p.id);
      }
    }
    if (applyAnnotations) {
      const updPage = db.prepare("UPDATE exam_paper_pages SET annotations_json=? WHERE id=?");
      for (const p of pages) {
        updPage.run(JSON.stringify(pageAnnotations[String(p.id)] || []), p.id);
        pagesUpdated++;
      }
    }
    if (autoSave) {
      savedScore = normalizeAndSaveScore({
        examId,
        subject: sub,
        userId: finalTarget.id,
        gradedBy: req.user.id,
        source: "ai",
        payload: {
          score: grading.score,
          absent: false,
          items: grading.items,
          useItemsSum: grading.items.length > 0,
          teacherComment: grading.teacherComment,
        },
      });
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    return res.status(400).json({ error: e.message || "保存 AI 批改结果失败" });
  }

  res.json({
    ok: true,
    needsConfirmation: false,
    targetUser: examUserDto(finalTarget),
    grading: {
      score: grading.score,
      fullScore: grading.fullScore,
      teacherComment: grading.teacherComment,
      items: grading.items,
      wrongCount: grading.wrongCount,
      model: grading.model,
      pagesUpdated,
      autoSaved: autoSave,
      saved: savedScore,
      detectedStudent: grading.detectedStudent || null,
      pageAnnotations,
    },
  });
});

// ---- 一步式智能扫卷：直接传图 -> AI 识人判分 -> 精确匹配自动入库，否则暂存并弹出候选确认 ----
r.post("/admin/smart-scan-grade", async (req, res) => {
  const examId = Number(req.body?.examId);
  const subjectId = Number(req.body?.subjectId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });
  const sub = db.prepare("SELECT * FROM exam_subjects WHERE id=? AND exam_id=?").get(subjectId, examId);
  if (!sub) return res.status(404).json({ error: "科目不存在" });

  let pinnedTarget = null;
  const hasExplicitUser = (req.body?.userId !== undefined && req.body?.userId !== null && req.body?.userId !== "")
    || Boolean(str(req.body?.examNo).trim());
  if (hasExplicitUser) {
    pinnedTarget = resolveUser(req.body?.userId, req.body?.examNo);
    if (!pinnedTarget) return res.status(404).json({ error: "指定的目标考生不存在，请核对考号" });
  }

  const rawImgs = Array.isArray(req.body?.images) ? req.body.images : [];
  if (!rawImgs.length || rawImgs.length > 16) {
    return res.status(400).json({ error: "单次需上传 1–16 张答题卡照片" });
  }

  const decodedPages = [];
  try {
    for (let i = 0; i < rawImgs.length; i++) {
      const it = rawImgs[i];
      const dataUrl = typeof it === "string" ? it : str(it?.imageData || it?.dataUrl);
      const decoded = decodeImageDataUrl(dataUrl);
      decodedPages.push({
        pageNo: i + 1,
        decoded,
        dataUrl,
        width: Math.max(0, Math.min(10000, Math.round(num(it?.width, 0)))),
        height: Math.max(0, Math.min(10000, Math.round(num(it?.height, 0)))),
        filterMode: ALLOWED_FILTERS.has(str(it?.filterMode)) ? str(it?.filterMode) : "original",
      });
    }
  } catch (e) {
    return res.status(400).json({ error: e.message || "图片格式校验失败" });
  }

  let grading;
  try {
    grading = await gradeExamPapersWithAI({
      pages: decodedPages.map((p) => ({
        pageNo: p.pageNo,
        dataUrl: p.dataUrl,
      })),
      subject: subjectDto(sub),
      apiKey: str(req.body?.apiKey),
      baseUrl: str(req.body?.baseUrl),
      model: str(req.body?.model),
    });
  } catch (e) {
    const status = Number(e?.status) >= 400 && Number(e?.status) < 600 ? Number(e.status) : 400;
    return res.status(status).json({ error: e?.message || "AI 智能扫卷失败" });
  }

  const hasAnyDetected = Boolean(grading.detectedStudent?.examNo || grading.detectedStudent?.name);
  const match = matchStudentCandidates(grading.detectedStudent, pinnedTarget);
  const exactTie = Boolean(match.candidates[1] && match.candidates[1].matchPct === 100);
  const autoDetectedExact = Boolean(
    !pinnedTarget && match.bestMatch && match.bestMatch.matchPct === 100 && !exactTie,
  );
  const pinnedAutoOk = Boolean(pinnedTarget && (!hasAnyDetected || match.isExactTargetMatch));
  const canAutoSave = autoDetectedExact || pinnedAutoOk;

  if (canAutoSave) {
    const finalTarget = pinnedTarget || getUser(match.bestMatch.id);
    if (!finalTarget) return res.status(404).json({ error: "匹配到的目标用户不存在" });

    const subDir = `exam_${examId}`;
    const fullSubDir = path.join(EXAM_UPLOAD_DIR, subDir);
    fs.mkdirSync(fullSubDir, { recursive: true });
    const writtenFiles = [];
    const insertedPages = [];
    let savedScore = null;

    try {
      for (const p of decodedPages) {
        const relName = `${subDir}/${crypto.randomUUID()}.${p.decoded.ext}`;
        fs.writeFileSync(path.join(EXAM_UPLOAD_DIR, relName), p.decoded.buf);
        writtenFiles.push({ file_name: relName, page: p });
      }

      db.exec("BEGIN");
      try {
        let maxPage = db.prepare(
          "SELECT COALESCE(MAX(page_no), 0) m FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=?",
        ).get(examId, subjectId, finalTarget.id).m;
        const insPage = db.prepare(`
          INSERT INTO exam_paper_pages (exam_id, subject_id, user_id, page_no, file_name, mime_type, width, height, size_bytes, filter_mode, annotations_json, uploaded_by, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        const now = Date.now();
        for (const wf of writtenFiles) {
          maxPage += 1;
          const cleanAnns = normalizeAnnotations(grading.annotationsByPageNo.get(wf.page.pageNo) || []);
          const pid = Number(insPage.run(
            examId, subjectId, finalTarget.id, maxPage, wf.file_name, wf.page.decoded.mime,
            wf.page.width, wf.page.height, wf.page.decoded.buf.length, wf.page.filterMode,
            JSON.stringify(cleanAnns), req.user.id, now,
          ).lastInsertRowid);
          insertedPages.push(paperDto(db.prepare("SELECT * FROM exam_paper_pages WHERE id=?").get(pid)));
        }

        savedScore = normalizeAndSaveScore({
          examId,
          subject: sub,
          userId: finalTarget.id,
          gradedBy: req.user.id,
          source: "scan",
          payload: {
            score: grading.score,
            absent: false,
            items: grading.items,
            useItemsSum: grading.items.length > 0,
            teacherComment: grading.teacherComment,
          },
        });
        db.exec("COMMIT");
      } catch (dbErr) {
        db.exec("ROLLBACK");
        unlinkPaperFiles(writtenFiles);
        throw dbErr;
      }
    } catch (e) {
      return res.status(400).json({ error: e.message || "保存 AI 扫卷结果失败" });
    }

    return res.json({
      ok: true,
      needsConfirmation: false,
      targetUser: examUserDto(finalTarget),
      pages: insertedPages,
      grading: {
        score: grading.score,
        fullScore: grading.fullScore,
        teacherComment: grading.teacherComment,
        items: grading.items,
        wrongCount: grading.wrongCount,
        model: grading.model,
        pagesUpdated: insertedPages.length,
        autoSaved: true,
        saved: savedScore,
        detectedStudent: grading.detectedStudent || null,
      },
    });
  }

  // 需人工核对：写入 _staging 暂存，绝不污染数据库内任何考生原卷与成绩
  const stagedPages = [];
  const pageAnnotations = {};
  try {
    for (const p of decodedPages) {
      const stagingId = stageImageBuffer(p.decoded);
      const cleanAnns = normalizeAnnotations(grading.annotationsByPageNo.get(p.pageNo) || []);
      pageAnnotations[stagingId] = cleanAnns;
      stagedPages.push({
        stagingId,
        pageNo: p.pageNo,
        mimeType: p.decoded.mime,
        width: p.width,
        height: p.height,
        sizeBytes: p.decoded.buf.length,
        filterMode: p.filterMode,
        annotations: cleanAnns,
      });
    }
  } catch (e) {
    unlinkStagedFiles(stagedPages);
    return res.status(500).json({ error: e.message || "暂存扫描件失败" });
  }

  const reasons = [];
  if (!pinnedTarget) {
    reasons.push(hasAnyDetected
      ? "AI 自动识卷已检索数据库最相似成员，请核对确认后归档"
      : "未能清晰识别卷头考号或姓名，请手动指定答卷归属考生");
  } else {
    reasons.push(...match.discrepancyReasons);
  }

  return res.json({
    ok: true,
    needsConfirmation: true,
    sourceUserId: pinnedTarget ? pinnedTarget.id : 0,
    currentTarget: pinnedTarget ? examUserDto(pinnedTarget) : null,
    stagedPages,
    discrepancyReasons: reasons,
    bestMatch: match.bestMatch,
    candidates: match.candidates,
    grading: {
      score: grading.score,
      fullScore: grading.fullScore,
      teacherComment: grading.teacherComment,
      items: grading.items,
      wrongCount: grading.wrongCount,
      model: grading.model,
      pagesUpdated: 0,
      autoSaved: false,
      saved: null,
      detectedStudent: grading.detectedStudent || null,
      pageAnnotations,
    },
  });
});

// ---- 管理员确认 AI 识别错/模糊匹配的考生归属并正式写入成绩与批改 ----
r.post("/admin/ai-grade/confirm", (req, res) => {
  const examId = Number(req.body?.examId);
  const subjectId = Number(req.body?.subjectId);
  const targetUserId = Number(req.body?.targetUserId);
  const sourceUserId = req.body?.sourceUserId ? Number(req.body.sourceUserId) : 0;

  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });
  const sub = db.prepare("SELECT * FROM exam_subjects WHERE id=? AND exam_id=?").get(subjectId, examId);
  if (!sub) return res.status(404).json({ error: "科目不存在" });
  const targetUser = getUser(targetUserId);
  if (!targetUser) return res.status(404).json({ error: "所选确认考生不存在" });

  const gradingIn = req.body?.grading;
  if (!gradingIn || typeof gradingIn !== "object") {
    return res.status(400).json({ error: "缺少 AI 批改结果数据" });
  }

  const applyAnnotations = req.body?.applyAnnotations !== false;
  const pageAnnotations = gradingIn.pageAnnotations && typeof gradingIn.pageAnnotations === "object"
    ? gradingIn.pageAnnotations
    : {};
  const stagedIn = Array.isArray(req.body?.stagedPages) ? req.body.stagedPages : [];
  const pageIds = Array.isArray(req.body?.pageIds)
    ? req.body.pageIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];

  let targetPages = [];
  if (!stagedIn.length) {
    if (pageIds.length) {
      const placeholders = pageIds.map(() => "?").join(",");
      targetPages = db.prepare(
        `SELECT * FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND id IN (${placeholders}) ORDER BY page_no ASC, id ASC`,
      ).all(examId, subjectId, ...pageIds);
    } else if (sourceUserId) {
      targetPages = db.prepare(
        "SELECT * FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=? ORDER BY page_no ASC, id ASC",
      ).all(examId, subjectId, sourceUserId);
    }
  }

  let reassignedPapers = 0;
  let pagesUpdated = 0;
  let savedScore = null;
  const createdPages = [];
  const movedFiles = [];
  const stagingRoot = path.resolve(EXAM_STAGING_DIR);

  // 若有暂存扫描件，先检验并移入正式目录 exam_${examId}
  if (stagedIn.length) {
    const subDir = `exam_${examId}`;
    const fullSubDir = path.join(EXAM_UPLOAD_DIR, subDir);
    fs.mkdirSync(fullSubDir, { recursive: true });
    for (const sp of stagedIn.slice(0, 16)) {
      const sid = str(sp?.stagingId).trim();
      if (!STAGING_ID_RE.test(sid)) {
        return res.status(400).json({ error: "暂存扫描件标识非法" });
      }
      const srcPath = path.resolve(stagingRoot, sid);
      if (!srcPath.startsWith(stagingRoot + path.sep) || !fs.existsSync(srcPath)) {
        return res.status(404).json({ error: "暂存扫描件已过期或不存在，请重新扫描" });
      }
    }
    try {
      for (const sp of stagedIn.slice(0, 16)) {
        const sid = str(sp.stagingId).trim();
        const srcPath = path.resolve(stagingRoot, sid);
        const relName = `${subDir}/${sid}`;
        const dstPath = path.join(EXAM_UPLOAD_DIR, relName);
        try {
          fs.renameSync(srcPath, dstPath);
        } catch (mvErr) {
          if (mvErr.code === "EXDEV") {
            fs.copyFileSync(srcPath, dstPath);
            fs.unlinkSync(srcPath);
          } else {
            throw mvErr;
          }
        }
        movedFiles.push({ file_name: relName, sp });
      }
    } catch (e) {
      unlinkPaperFiles(movedFiles);
      return res.status(500).json({ error: e.message || "转存扫描件失败" });
    }
  }

  db.exec("BEGIN");
  try {
    if (movedFiles.length) {
      let maxPage = db.prepare(
        "SELECT COALESCE(MAX(page_no), 0) m FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=?",
      ).get(examId, subjectId, targetUser.id).m;
      const insPage = db.prepare(`
        INSERT INTO exam_paper_pages (exam_id, subject_id, user_id, page_no, file_name, mime_type, width, height, size_bytes, filter_mode, annotations_json, uploaded_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      `);
      const now = Date.now();
      for (const mf of movedFiles) {
        maxPage += 1;
        const sid = str(mf.sp.stagingId).trim();
        const rawAnns = applyAnnotations
          ? (pageAnnotations[sid] ?? mf.sp.annotations ?? [])
          : [];
        const cleanAnns = normalizeAnnotations(rawAnns);
        const mime = /^image\/(?:png|webp)$/.test(str(mf.sp.mimeType)) ? str(mf.sp.mimeType) : "image/jpeg";
        const filterMode = ALLOWED_FILTERS.has(str(mf.sp.filterMode)) ? str(mf.sp.filterMode) : "original";
        const pid = Number(insPage.run(
          examId, subjectId, targetUser.id, maxPage, mf.file_name, mime,
          Math.max(0, Math.round(num(mf.sp.width, 0))),
          Math.max(0, Math.round(num(mf.sp.height, 0))),
          Math.max(0, Math.round(num(mf.sp.sizeBytes, 0))),
          filterMode,
          JSON.stringify(cleanAnns),
          req.user.id,
          now,
        ).lastInsertRowid);
        createdPages.push(paperDto(db.prepare("SELECT * FROM exam_paper_pages WHERE id=?").get(pid)));
        pagesUpdated++;
      }
    } else {
      if (sourceUserId && sourceUserId !== targetUser.id && targetPages.length) {
        let maxPage = db.prepare(
          "SELECT COALESCE(MAX(page_no), 0) m FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=?",
        ).get(examId, subjectId, targetUser.id).m;
        const moveStmt = db.prepare("UPDATE exam_paper_pages SET user_id=?, page_no=? WHERE id=?");
        for (const row of targetPages) {
          if (row.user_id !== targetUser.id) {
            maxPage += 1;
            moveStmt.run(targetUser.id, maxPage, row.id);
            reassignedPapers++;
          }
        }
      }
      if (applyAnnotations && targetPages.length) {
        const updPage = db.prepare("UPDATE exam_paper_pages SET annotations_json=? WHERE id=?");
        for (const row of targetPages) {
          const rawAnns = pageAnnotations[String(row.id)] ?? pageAnnotations[row.id];
          if (Array.isArray(rawAnns)) {
            updPage.run(JSON.stringify(normalizeAnnotations(rawAnns)), row.id);
            pagesUpdated++;
          }
        }
      }
    }

    const itemsIn = Array.isArray(gradingIn.items) ? gradingIn.items : [];
    savedScore = normalizeAndSaveScore({
      examId,
      subject: sub,
      userId: targetUser.id,
      gradedBy: req.user.id,
      source: "ai",
      payload: {
        score: gradingIn.score,
        absent: false,
        items: itemsIn,
        useItemsSum: itemsIn.length > 0,
        teacherComment: str(gradingIn.teacherComment),
      },
    });
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    unlinkPaperFiles(movedFiles);
    return res.status(400).json({ error: e.message || "确认归档失败" });
  }

  res.json({
    ok: true,
    needsConfirmation: false,
    reassignedPapers,
    createdPages,
    targetUser: examUserDto(targetUser),
    grading: {
      score: savedScore.score,
      fullScore: gradingIn.fullScore || sub.full_score,
      teacherComment: savedScore.teacherComment,
      items: savedScore.items,
      wrongCount: savedScore.items.filter((x) => x.wrong || x.got < x.full - 1e-6).length,
      model: gradingIn.model || "",
      pagesUpdated,
      autoSaved: true,
      saved: savedScore,
      detectedStudent: gradingIn.detectedStudent || null,
    },
  });
});

// ---- 管理员取消暂存确认时清理未入库的临时扫描件 ----
r.post("/admin/ai-grade/discard", (req, res) => {
  const stagedPages = Array.isArray(req.body?.stagedPages) ? req.body.stagedPages : [];
  const discarded = unlinkStagedFiles(stagedPages);
  res.json({ ok: true, discarded });
});

// ---- 考试管理 ----
const insSubSql = `
  INSERT INTO exam_subjects (exam_id, name, full_score, pass_score, excellent_score, questions_json, sort_order)
  VALUES (?,?,?,?,?,?,?)
`;

function adminExamPayload(examId) {
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  const subs = db.prepare("SELECT * FROM exam_subjects WHERE exam_id=? ORDER BY sort_order ASC, id ASC").all(examId);
  return examDto(ex, {
    subjects: subs.map(subjectDto),
    fullScore: round1(subs.reduce((s, x) => s + x.full_score, 0)),
  });
}

/** 在事务里跑 fn；任何异常回滚并按 status 返回 4xx */
function inTx(fn) {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

r.get("/admin/exam-types", (_req, res) => {
  res.json({ examTypes: EXAM_TYPES });
});

r.post("/admin/exams", (req, res) => {
  let meta, subjectsClean;
  try {
    meta = cleanExamMeta(req.body || {}, null);
    subjectsClean = cleanSubjects(req.body?.subjects);
  } catch (e) {
    return sendErr(res, e, "新建考试失败");
  }
  const warnings = periodWarnings(meta);
  const now = Date.now();
  const examId = inTx(() => {
    const id = Number(db.prepare(`
      INSERT INTO exams (title, exam_type, period, term, exam_date, description, status, show_rank, version, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,1,?,?,?)
    `).run(meta.title, meta.examType, meta.period, meta.term, meta.examDate, meta.description, meta.status, meta.showRank, req.user.id, now, now).lastInsertRowid);
    const insSub = db.prepare(insSubSql);
    for (const sc of subjectsClean) {
      insSub.run(id, sc.name, sc.fullScore, sc.passScore, sc.excellentScore, JSON.stringify(sc.questions), sc.sortOrder);
    }
    return id;
  });
  res.status(201).json({ exam: adminExamPayload(examId), warnings });
});

r.patch("/admin/exams/:examId", (req, res) => {
  const examId = toId(req.params.examId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });

  // 乐观锁：客户端带上读取时的 version，期间被别人改过就返回 409，避免两个管理员互相覆盖
  if (req.body?.version !== undefined && Number(req.body.version) !== (ex.version || 1)) {
    return res.status(409).json({ error: "这场考试刚被其他人修改过，请刷新后再保存", conflict: true, exam: adminExamPayload(examId) });
  }

  let meta, subjectsClean = null;
  try {
    meta = cleanExamMeta(req.body || {}, ex);
    if (Array.isArray(req.body?.subjects)) subjectsClean = cleanSubjects(req.body.subjects);
  } catch (e) {
    return sendErr(res, e, "更新考试失败");
  }

  const removedFiles = [];
  const now = Date.now();
  try {
    inTx(() => {
      db.prepare(`
        UPDATE exams SET title=?, exam_type=?, period=?, term=?, exam_date=?, description=?, status=?, show_rank=?,
          version=version+1, updated_at=? WHERE id=?
      `).run(meta.title, meta.examType, meta.period, meta.term, meta.examDate, meta.description, meta.status, meta.showRank, now, examId);

      if (subjectsClean) {
        const existingIds = new Set(db.prepare("SELECT id FROM exam_subjects WHERE exam_id=?").all(examId).map((x) => x.id));
        const keptIds = new Set();
        const updSub = db.prepare(`
          UPDATE exam_subjects SET name=?, full_score=?, pass_score=?, excellent_score=?, questions_json=?, sort_order=?
          WHERE id=? AND exam_id=?
        `);
        const insSub = db.prepare(insSubSql);
        for (const sc of subjectsClean) {
          const qJson = JSON.stringify(sc.questions);
          if (sc.id && existingIds.has(sc.id)) {
            keptIds.add(sc.id);
            updSub.run(sc.name, sc.fullScore, sc.passScore, sc.excellentScore, qJson, sc.sortOrder, sc.id, examId);
          } else {
            keptIds.add(Number(insSub.run(examId, sc.name, sc.fullScore, sc.passScore, sc.excellentScore, qJson, sc.sortOrder).lastInsertRowid));
          }
        }
        for (const oldId of existingIds) {
          if (keptIds.has(oldId)) continue;
          removedFiles.push(...db.prepare("SELECT file_name FROM exam_paper_pages WHERE subject_id=?").all(oldId));
          db.prepare("DELETE FROM exam_subjects WHERE id=? AND exam_id=?").run(oldId, examId);
        }
        // 满分调低后，已录成绩不能超过新满分
        db.prepare(`
          UPDATE exam_scores SET score = (SELECT full_score FROM exam_subjects s WHERE s.id = exam_scores.subject_id)
          WHERE exam_id=? AND score > (SELECT full_score FROM exam_subjects s WHERE s.id = exam_scores.subject_id)
        `).run(examId);
      }
    });
  } catch (e) {
    return sendErr(res, e, "更新考试失败");
  }

  unlinkPaperFiles(removedFiles);
  res.json({ exam: adminExamPayload(examId), warnings: periodWarnings(meta, examId) });
});

/** 复制为下一期：沿用科目与题目配置，日期顺延一个周期，默认存为草稿，成绩与试卷不复制 */
r.post("/admin/exams/:examId/clone", (req, res) => {
  const examId = toId(req.params.examId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });
  const type = ex.exam_type || "other";
  const examDate = str(req.body?.examDate).trim() || nextPeriodDate(type, ex.exam_date);
  const nextPeriod = periodLabel(periodKey(type, examDate));
  const defaultTitle = nextPeriod ? `${nextPeriod} ${examTypeLabel(type)}` : `${ex.title}（副本）`;
  let meta;
  try {
    meta = cleanExamMeta({
      title: str(req.body?.title).trim() || defaultTitle.slice(0, 100),
      examType: type,
      examDate,
      term: ex.term,
      description: ex.description,
      status: "draft",
      showRank: !!ex.show_rank,
    }, null);
  } catch (e) {
    return sendErr(res, e, "复制考试失败");
  }
  const subs = db.prepare("SELECT * FROM exam_subjects WHERE exam_id=? ORDER BY sort_order ASC, id ASC").all(examId);
  const now = Date.now();
  const newId = inTx(() => {
    const id = Number(db.prepare(`
      INSERT INTO exams (title, exam_type, period, term, exam_date, description, status, show_rank, version, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,1,?,?,?)
    `).run(meta.title, meta.examType, meta.period, meta.term, meta.examDate, meta.description, "draft", meta.showRank, req.user.id, now, now).lastInsertRowid);
    const insSub = db.prepare(insSubSql);
    for (const sub of subs) {
      insSub.run(id, sub.name, sub.full_score, sub.pass_score, sub.excellent_score, sub.questions_json, sub.sort_order);
    }
    return id;
  });
  res.status(201).json({ exam: adminExamPayload(newId), warnings: periodWarnings(meta, newId) });
});

r.delete("/admin/exams/:examId", (req, res) => {
  const examId = toId(req.params.examId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });

  const paperFiles = db.prepare("SELECT file_name FROM exam_paper_pages WHERE exam_id=?").all(examId);
  db.prepare("DELETE FROM exams WHERE id=?").run(examId);
  unlinkPaperFiles(paperFiles);
  res.json({ ok: true });
});

/** 成绩变更记录：谁在什么时候把谁的哪科从几分改成几分 */
r.get("/admin/exams/:examId/logs", (req, res) => {
  const examId = toId(req.params.examId);
  if (!db.prepare("SELECT 1 FROM exams WHERE id=?").get(examId)) return res.status(404).json({ error: "考试不存在" });
  const userId = toId(req.query.userId);
  const rows = db.prepare(`
    SELECT l.*, s.name AS subject_name, u.display_name, u.username, u.exam_no,
           a.display_name AS actor_display, a.username AS actor_username
    FROM exam_score_logs l
    LEFT JOIN exam_subjects s ON s.id = l.subject_id
    JOIN users u ON u.id = l.user_id
    LEFT JOIN users a ON a.id = l.actor_id
    WHERE l.exam_id = ? ${userId ? "AND l.user_id = ?" : ""}
    ORDER BY l.id DESC LIMIT 200
  `).all(...(userId ? [examId, userId] : [examId]));
  res.json({
    logs: rows.map((l) => ({
      id: l.id,
      action: l.action,
      source: l.source,
      subjectId: l.subject_id,
      subjectName: l.subject_name || "",
      userId: l.user_id,
      userName: l.display_name || l.username,
      examNo: l.exam_no || "",
      oldScore: l.old_score,
      newScore: l.new_score,
      oldAbsent: l.old_absent === null ? null : !!l.old_absent,
      newAbsent: l.new_absent === null ? null : !!l.new_absent,
      actorName: l.actor_display || l.actor_username || "",
      createdAt: l.created_at,
    })),
  });
});

r.get("/admin/exams/:examId/overview", (req, res) => {
  const examId = toId(req.params.examId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });

  const agg = computeExamAggregates(examId);
  const ranking = [...agg.byUser.values()]
    .sort((a, b) => {
      if (a.absentAll !== b.absentAll) return a.absentAll ? 1 : -1;
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
      return (a.examNo || "9999").localeCompare(b.examNo || "9999");
    })
    .map((p) => {
      const rate = agg.fullTotal > 0 ? p.totalScore / agg.fullTotal : 0;
      const rk = p.absentAll ? { rank: null, beatPct: 0 } : competitionRank(agg.totalListDesc, p.totalScore);
      return {
        userId: p.userId,
        username: p.username,
        displayName: p.displayName,
        examNo: p.examNo,
        department: p.department,
        totalScore: p.totalScore,
        fullScore: agg.fullTotal,
        rate: round1(rate * 100),
        grade: p.absentAll ? "缺考" : calcGrade(rate),
        rank: rk.rank,
        beatPct: rk.beatPct,
        absent: p.absentAll,
        paperCount: p.paperCount,
        subjectScores: Object.fromEntries(agg.subjects.map((sub) => {
          const r = p.bySubject.get(sub.id);
          return [sub.id, r ? { score: r.score, absent: r.absent, items: r.items, teacherComment: r.teacherComment } : null];
        })),
      };
    });

  const allUsers = db.prepare("SELECT id, username, display_name, exam_no, department FROM users WHERE banned=0 ORDER BY exam_no ASC, id ASC").all();
  const unscoredUsers = allUsers
    .filter((u) => !agg.byUser.has(u.id))
    .map((u) => ({ id: u.id, username: u.username, displayName: u.display_name || "", examNo: u.exam_no || "", department: u.department || "" }));

  res.json({
    exam: examDto(ex, { fullScore: agg.fullTotal }),
    summary: agg.summary,
    subjects: agg.subjects.map((s) => {
      const st = agg.subjectStats.get(s.id);
      return {
        ...subjectDto(s),
        stats: {
          count: st.count, avg: st.avg, max: st.max, min: st.min,
          median: st.median, stdDev: st.stdDev, passRate: st.passRate, excellentRate: st.excellentRate,
        },
      };
    }),
    ranking,
    unscoredUsers,
  });
});

// ---- 成绩提交与批量录分 ----
r.put("/admin/exams/:examId/scores", (req, res) => {
  const examId = toId(req.params.examId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });

  const target = resolveUser(req.body.userId, req.body.examNo);
  if (!target) return res.status(404).json({ error: "未找到对应成员，请核对 4 位考号" });

  const subjects = db.prepare("SELECT * FROM exam_subjects WHERE exam_id=?").all(examId);
  const subMap = new Map(subjects.map((s) => [s.id, s]));
  const entries = Array.isArray(req.body.subjects)
    ? req.body.subjects
    : [{ subjectId: req.body.subjectId, score: req.body.score, absent: req.body.absent, items: req.body.items, teacherComment: req.body.teacherComment, useItemsSum: req.body.useItemsSum }];

  if (!entries.length) return res.status(400).json({ error: "缺少科目成绩数据" });

  const saved = [];
  db.exec("BEGIN");
  try {
    for (const item of entries) {
      const sub = subMap.get(Number(item.subjectId));
      if (!sub) throw new Error(`科目 ${item.subjectId} 不属于本场考试`);
      saved.push(normalizeAndSaveScore({ examId, subject: sub, userId: target.id, gradedBy: req.user.id, payload: item, source: "manual" }));
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    return res.status(400).json({ error: e.message || "保存成绩失败" });
  }

  res.json({ ok: true, userId: target.id, examNo: target.exam_no || "", saved });
});

r.post("/admin/exams/:examId/scores/batch", (req, res) => {
  const examId = toId(req.params.examId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });

  const records = Array.isArray(req.body.records) ? req.body.records : [];
  if (!records.length || records.length > 1000) return res.status(400).json({ error: "批量提交记录需在 1–1000 条之间" });

  const subMap = new Map(db.prepare("SELECT * FROM exam_subjects WHERE exam_id=?").all(examId).map((s) => [s.id, s]));
  let saved = 0;
  const errors = [];

  db.exec("BEGIN");
  try {
    records.forEach((rec, idx) => {
      const target = resolveUser(rec?.userId, rec?.examNo);
      if (!target) { errors.push({ index: idx, error: "未找到考生" }); return; }
      const sub = subMap.get(Number(rec?.subjectId));
      if (!sub) { errors.push({ index: idx, error: "科目不存在" }); return; }
      normalizeAndSaveScore({ examId, subject: sub, userId: target.id, gradedBy: req.user.id, payload: rec, source: "batch" });
      saved++;
    });
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    return res.status(400).json({ error: e.message || "批量提交失败" });
  }

  res.json({ ok: true, saved, errors });
});

r.delete("/admin/exams/:examId/scores/:userId", (req, res) => {
  const examId = toId(req.params.examId);
  const userId = toId(req.params.userId);
  if (!db.prepare("SELECT 1 FROM exams WHERE id=?").get(examId)) return res.status(404).json({ error: "考试不存在" });
  if (!userId || !getUser(userId)) return res.status(404).json({ error: "考生不存在" });
  let files = [];
  inTx(() => {
    const before = db.prepare("SELECT subject_id, score, absent FROM exam_scores WHERE exam_id=? AND user_id=?").all(examId, userId);
    db.prepare("DELETE FROM exam_scores WHERE exam_id=? AND user_id=?").run(examId, userId);
    db.prepare("DELETE FROM exam_mistakes WHERE exam_id=? AND user_id=?").run(examId, userId);
    for (const b of before) {
      logScoreChange({ examId, subjectId: b.subject_id, userId, action: "delete", source: "manual", before: b, after: null, actorId: req.user.id });
    }
    if (req.query.includePapers === "1") {
      files = db.prepare("SELECT file_name FROM exam_paper_pages WHERE exam_id=? AND user_id=?").all(examId, userId);
      db.prepare("DELETE FROM exam_paper_pages WHERE exam_id=? AND user_id=?").run(examId, userId);
    }
  });
  unlinkPaperFiles(files);
  res.json({ ok: true });
});

// ---- 扫描试卷上传与批改 ----
r.post("/admin/papers", (req, res) => {
  const examId = toId(req.body.examId);
  const subjectId = toId(req.body.subjectId);
  const ex = db.prepare("SELECT * FROM exams WHERE id=?").get(examId);
  if (!ex) return res.status(404).json({ error: "考试不存在" });
  const sub = db.prepare("SELECT * FROM exam_subjects WHERE id=? AND exam_id=?").get(subjectId, examId);
  if (!sub) return res.status(404).json({ error: "科目不存在" });

  const target = resolveUser(req.body.userId, req.body.examNo);
  if (!target) return res.status(404).json({ error: "未找到目标考生" });

  let decoded;
  try {
    decoded = decodeImageDataUrl(req.body.imageData);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  const maxPage = db.prepare(
    "SELECT COALESCE(MAX(page_no), 0) m FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=?",
  ).get(examId, subjectId, target.id).m;
  const pageNo = Math.max(1, Math.min(99, Math.round(num(req.body.pageNo, maxPage + 1))));
  const width = Math.max(0, Math.min(10000, Math.round(num(req.body.width, 0))));
  const height = Math.max(0, Math.min(10000, Math.round(num(req.body.height, 0))));
  const filterMode = ALLOWED_FILTERS.has(str(req.body.filterMode)) ? str(req.body.filterMode) : "magic";
  const annotations = normalizeAnnotations(req.body.annotations);

  const subDir = `exam_${examId}`;
  const fullSubDir = path.join(EXAM_UPLOAD_DIR, subDir);
  fs.mkdirSync(fullSubDir, { recursive: true });
  const relName = `${subDir}/${crypto.randomUUID()}.${decoded.ext}`;
  fs.writeFileSync(path.join(EXAM_UPLOAD_DIR, relName), decoded.buf);

  let id;
  try {
    id = Number(db.prepare(`
      INSERT INTO exam_paper_pages (exam_id, subject_id, user_id, page_no, file_name, mime_type, width, height, size_bytes, filter_mode, annotations_json, uploaded_by, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      examId, subjectId, target.id, pageNo, relName, decoded.mime,
      width, height, decoded.buf.length, filterMode, JSON.stringify(annotations), req.user.id, Date.now(),
    ).lastInsertRowid);
  } catch (e) {
    // 落库失败时别留下孤儿文件
    unlinkPaperFiles([{ file_name: relName }]);
    throw e;
  }

  const row = db.prepare("SELECT * FROM exam_paper_pages WHERE id=?").get(id);
  res.status(201).json({ page: paperDto(row) });
});

r.patch("/admin/papers/:pageId", (req, res) => {
  const pageId = Number(req.params.pageId);
  const row = db.prepare("SELECT * FROM exam_paper_pages WHERE id=?").get(pageId);
  if (!row) return res.status(404).json({ error: "试卷页不存在" });

  const pageNo = req.body.pageNo !== undefined ? Math.max(1, Math.min(99, Math.round(num(req.body.pageNo, row.page_no)))) : row.page_no;
  const annotations = req.body.annotations !== undefined
    ? JSON.stringify(normalizeAnnotations(req.body.annotations))
    : row.annotations_json;

  db.prepare("UPDATE exam_paper_pages SET page_no=?, annotations_json=? WHERE id=?").run(pageNo, annotations, pageId);
  res.json({ page: paperDto(db.prepare("SELECT * FROM exam_paper_pages WHERE id=?").get(pageId)) });
});

r.delete("/admin/papers/:pageId", (req, res) => {
  const pageId = Number(req.params.pageId);
  const row = db.prepare("SELECT * FROM exam_paper_pages WHERE id=?").get(pageId);
  if (!row) return res.status(404).json({ error: "试卷页不存在" });

  db.prepare("DELETE FROM exam_paper_pages WHERE id=?").run(pageId);
  unlinkPaperFiles([row]);
  res.json({ ok: true });
});

r.delete("/admin/papers", (req, res) => {
  const examId = Number(req.query.examId ?? req.body?.examId);
  const subjectId = Number(req.query.subjectId ?? req.body?.subjectId);
  const target = resolveUser(req.query.userId ?? req.body?.userId, req.query.examNo ?? req.body?.examNo);
  if (!examId || !subjectId || !target) {
    return res.status(400).json({ error: "缺少考试、科目或考生参数" });
  }
  const rows = db.prepare(
    "SELECT * FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=?",
  ).all(examId, subjectId, target.id);
  db.prepare("DELETE FROM exam_paper_pages WHERE exam_id=? AND subject_id=? AND user_id=?").run(examId, subjectId, target.id);
  unlinkPaperFiles(rows);
  res.json({ ok: true, deleted: rows.length });
});

export default r;
