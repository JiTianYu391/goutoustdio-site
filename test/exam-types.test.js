// 智考中心 v2：考试类型（实习考 / 周考 / 月考 …）、周期推导、乐观锁、复制下一期、成绩审计
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  periodKey, periodLabel, nextPeriodDate, parseExamDate, guessTypeFromTitle, isoWeek,
} from "../server/exam-types.js";

const tmpDir = mkdtempSync(path.join(tmpdir(), "gs-exam-types-"));
process.env.DATA_DIR = tmpDir;
process.env.NODE_ENV = "test";
process.env.SITE_URL = "http://127.0.0.1";
process.env.ADMIN_EMAIL = "admin@goutoustdio.top";

const { app } = await import("../server/index.js");
const { db } = await import("../server/db.js");
const { syncAdmin } = await import("../server/util.js");

let server, base, adminCookie, empCookie, empId;
const cookiesFrom = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
async function api(method, p, body, cookie) {
  const headers = { origin: base };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${base}${p}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: r.status, headers: r.headers, json };
}

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const reg = await api("POST", "/api/register", { username: "boss", email: "admin@goutoustdio.top", password: "admin-password-123" });
  adminCookie = cookiesFrom(reg);
  const row = db.prepare("SELECT id FROM users WHERE email=?").get("admin@goutoustdio.top");
  db.prepare("UPDATE users SET email_verified=1 WHERE id=?").run(row.id);
  syncAdmin(row.id);
  const emp = await api("POST", "/api/exam/admin/users/auto-register", { fullName: "张三", department: "软件部" }, adminCookie);
  assert.equal(emp.status, 201);
  empId = emp.json.created[0].id;
  const login = await api("POST", "/api/exam/public/login", { identifier: emp.json.created[0].examNo, password: emp.json.created[0].password });
  empCookie = cookiesFrom(login);
});

after(() => {
  server.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

test("周期推导：ISO 周、自然月、季度与跨年周", () => {
  assert.equal(periodKey("weekly", "2026-11-29"), "2026-W48");
  assert.equal(periodKey("weekly", "2027-01-01"), "2026-W53"); // 2027-01-01 是周五，属于 2026 年第 53 周
  assert.deepEqual(isoWeek(parseExamDate("2024-12-30")), { year: 2025, week: 1 });
  assert.equal(periodKey("monthly", "2026-02-03"), "2026-02");
  assert.equal(periodKey("quarterly", "2026-11-03"), "2026-Q4");
  assert.equal(periodKey("intern", "2026-11-03"), "");
  assert.equal(periodLabel("2026-W48"), "2026 年第 48 周");
  assert.equal(periodLabel("2026-11"), "2026 年 11 月");
  assert.equal(nextPeriodDate("weekly", "2026-11-27"), "2026-12-04");
  assert.equal(nextPeriodDate("monthly", "2026-01-31"), "2026-02-28"); // 月末夹到下月最后一天
  assert.equal(nextPeriodDate("quarterly", "2026-11-30"), "2027-02-28");
  assert.equal(parseExamDate("2026-02-30"), null);
  assert.equal(parseExamDate("2026/02/01"), null);
  assert.equal(guessTypeFromTitle("第 47 周周考"), "weekly");
  assert.equal(guessTypeFromTitle("2026 秋季实习生入职考"), "intern");
});

test("新建考试：类型 / 日期 / 重名科目校验", async () => {
  const bad = await api("POST", "/api/exam/admin/exams", { title: "坏类型", examType: "daily", subjects: [{ name: "A" }] }, adminCookie);
  assert.equal(bad.status, 400);
  const badDate = await api("POST", "/api/exam/admin/exams", { title: "坏日期", examType: "weekly", examDate: "2026-13-01", subjects: [{ name: "A" }] }, adminCookie);
  assert.equal(badDate.status, 400);
  const dupSub = await api("POST", "/api/exam/admin/exams", { title: "重名科目", subjects: [{ name: "JS" }, { name: "js" }] }, adminCookie);
  assert.equal(dupSub.status, 400);
  const dupQ = await api("POST", "/api/exam/admin/exams", {
    title: "重复题号", subjects: [{ name: "JS", questions: [{ no: "1", full: 5 }, { no: "1", full: 5 }] }],
  }, adminCookie);
  assert.equal(dupQ.status, 400);
  const badStatus = await api("POST", "/api/exam/admin/exams", { title: "坏状态", status: "open", subjects: [{ name: "A" }] }, adminCookie);
  assert.equal(badStatus.status, 400);
});

let weeklyId, monthlyId, internId;
test("按类型建考试、周期落库、同期重复提醒", async () => {
  const w = await api("POST", "/api/exam/admin/exams", {
    title: "第 48 周周考", examType: "weekly", examDate: "2026-11-27", status: "published",
    subjects: [{ name: "JavaScript", fullScore: 100, questions: [{ no: "1", full: 40 }, { no: "2", full: 60 }] }],
  }, adminCookie);
  assert.equal(w.status, 201);
  assert.equal(w.json.exam.examType, "weekly");
  assert.equal(w.json.exam.examTypeLabel, "周考");
  assert.equal(w.json.exam.period, "2026-W48");
  assert.equal(w.json.exam.periodLabel, "2026 年第 48 周");
  assert.deepEqual(w.json.warnings, []);
  weeklyId = w.json.exam.id;

  const w2 = await api("POST", "/api/exam/admin/exams", {
    title: "第 48 周加测", examType: "weekly", examDate: "2026-11-24", subjects: [{ name: "JS" }],
  }, adminCookie);
  assert.equal(w2.status, 201);
  assert.equal(w2.json.warnings.length, 1, "同周已有周考应提醒");
  await api("DELETE", `/api/exam/admin/exams/${w2.json.exam.id}`, undefined, adminCookie);

  const m = await api("POST", "/api/exam/admin/exams", {
    title: "11 月月考", examType: "monthly", examDate: "2026-11-30", status: "published", subjects: [{ name: "OS", fullScore: 50 }],
  }, adminCookie);
  monthlyId = m.json.exam.id;
  assert.equal(m.json.exam.period, "2026-11");
  const i = await api("POST", "/api/exam/admin/exams", {
    title: "实习入职考", examType: "intern", examDate: "2026-09-01", status: "published", subjects: [{ name: "综合" }],
  }, adminCookie);
  internId = i.json.exam.id;
  assert.equal(i.json.exam.period, "");
});

test("列表按类型筛选并返回各类型数量", async () => {
  const all = await api("GET", "/api/exam/list", undefined, empCookie);
  assert.equal(all.status, 200);
  assert.equal(all.json.typeCounts.weekly, 1);
  assert.equal(all.json.typeCounts.monthly, 1);
  assert.ok(all.json.examTypes.some((t) => t.key === "intern" && t.label === "实习考"));
  const weekly = await api("GET", "/api/exam/list?type=weekly", undefined, empCookie);
  assert.deepEqual(weekly.json.exams.map((e) => e.id), [weeklyId]);
  const bad = await api("GET", "/api/exam/list?type=nope", undefined, empCookie);
  assert.equal(bad.status, 400);
});

test("编辑：乐观锁冲突返回 409，满分调低时已录成绩被夹住", async () => {
  const first = await api("GET", "/api/exam/list?type=monthly", undefined, adminCookie);
  const ex = first.json.exams[0];
  assert.equal(ex.version, 1);
  await api("PUT", `/api/exam/admin/exams/${monthlyId}/scores`, { userId: empId, subjectId: ex.subjects[0].id, score: 48 }, adminCookie);

  const ok = await api("PATCH", `/api/exam/admin/exams/${monthlyId}`, {
    version: 1, subjects: [{ id: ex.subjects[0].id, name: "OS", fullScore: 40 }],
  }, adminCookie);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.exam.version, 2);
  const score = db.prepare("SELECT score FROM exam_scores WHERE exam_id=? AND user_id=?").get(monthlyId, empId).score;
  assert.equal(score, 40);

  const stale = await api("PATCH", `/api/exam/admin/exams/${monthlyId}`, { version: 1, title: "过期的修改" }, adminCookie);
  assert.equal(stale.status, 409);
  assert.equal(stale.json.conflict, true);

  const retype = await api("PATCH", `/api/exam/admin/exams/${monthlyId}`, { examType: "quarterly" }, adminCookie);
  assert.equal(retype.json.exam.period, "2026-Q4");
  await api("PATCH", `/api/exam/admin/exams/${monthlyId}`, { examType: "monthly" }, adminCookie);
});

test("复制为下一期：日期顺延、标题按周期生成、存为草稿且不带成绩", async () => {
  const c = await api("POST", `/api/exam/admin/exams/${weeklyId}/clone`, {}, adminCookie);
  assert.equal(c.status, 201);
  assert.equal(c.json.exam.examDate, "2026-12-04");
  assert.equal(c.json.exam.period, "2026-W49");
  assert.equal(c.json.exam.title, "2026 年第 49 周 周考");
  assert.equal(c.json.exam.status, "draft");
  assert.equal(c.json.exam.subjects[0].questions.length, 2);
  const scores = db.prepare("SELECT COUNT(*) c FROM exam_scores WHERE exam_id=?").get(c.json.exam.id).c;
  assert.equal(scores, 0);
  const missing = await api("POST", "/api/exam/admin/exams/999999/clone", {}, adminCookie);
  assert.equal(missing.status, 404);
});

test("成绩变更有审计记录；分类型趋势与同类型历次对比", async () => {
  const list = await api("GET", "/api/exam/list?type=weekly", undefined, adminCookie);
  const sub = list.json.exams.find((e) => e.id === weeklyId).subjects[0];
  await api("PUT", `/api/exam/admin/exams/${weeklyId}/scores`, { userId: empId, subjectId: sub.id, score: 70 }, adminCookie);
  await api("PUT", `/api/exam/admin/exams/${weeklyId}/scores`, { userId: empId, subjectId: sub.id, score: 70 }, adminCookie); // 未变化不记
  await api("PUT", `/api/exam/admin/exams/${weeklyId}/scores`, { userId: empId, subjectId: sub.id, score: 82 }, adminCookie);
  const logs = await api("GET", `/api/exam/admin/exams/${weeklyId}/logs?userId=${empId}`, undefined, adminCookie);
  assert.equal(logs.status, 200);
  assert.equal(logs.json.logs.length, 2);
  assert.equal(logs.json.logs[0].oldScore, 70);
  assert.equal(logs.json.logs[0].newScore, 82);
  assert.equal(logs.json.logs[1].oldScore, null);

  const me = await api("GET", "/api/exam/me", undefined, empCookie);
  const weekly = me.json.byType.find((t) => t.examType === "weekly");
  assert.equal(weekly.count, 1);
  assert.equal(weekly.latestRate, 82);
  assert.equal(me.json.trends[0].examType !== undefined, true);

  const rep = await api("GET", `/api/exam/exams/${weeklyId}/report`, undefined, empCookie);
  assert.equal(rep.json.exam.examType, "weekly");
  assert.equal(rep.json.typeHistory.length, 1);
  assert.equal(rep.json.typeHistory[0].current, true);

  const del = await api("DELETE", `/api/exam/admin/exams/${weeklyId}/scores/${empId}`, undefined, adminCookie);
  assert.equal(del.status, 200);
  const after = await api("GET", `/api/exam/admin/exams/${weeklyId}/logs`, undefined, adminCookie);
  assert.equal(after.json.logs[0].action, "delete");

  const missing = await api("DELETE", `/api/exam/admin/exams/999999/scores/${empId}`, undefined, adminCookie);
  assert.equal(missing.status, 404);
});

test("错题本按考试类型筛选；非法 ID 不报 500", async () => {
  const r = await api("GET", "/api/exam/mistakes?type=intern", undefined, empCookie);
  assert.equal(r.status, 200);
  const bad = await api("GET", "/api/exam/mistakes?type=zzz", undefined, empCookie);
  assert.equal(bad.status, 400);
  const weird = await api("GET", "/api/exam/exams/abc/report", undefined, empCookie);
  assert.equal(weird.status, 404);
  assert.ok(internId);
});
