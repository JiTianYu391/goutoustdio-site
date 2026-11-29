// 智考中心：考试类型与周期。
// 类型决定“周期”的口径：周考按 ISO 周、月考按自然月、季度考按季度，其余类型不分期。
// 周期由考试日期推导并落库（exams.period），用于按期筛选、同期重复提醒和“复制为下一期”。

export const EXAM_TYPES = [
  { key: "intern", label: "实习考", desc: "实习生入职或阶段考核", period: "none" },
  { key: "weekly", label: "周考", desc: "每周例行小测", period: "week" },
  { key: "monthly", label: "月考", desc: "每月综合测评", period: "month" },
  { key: "quarterly", label: "季度考", desc: "季度能力评估", period: "quarter" },
  { key: "probation", label: "转正考", desc: "试用期转正考核", period: "none" },
  { key: "special", label: "专项考", desc: "单一技能或项目专项", period: "none" },
  { key: "mock", label: "模拟考", desc: "练手用，不计入个人趋势", period: "none" },
  { key: "other", label: "其他", desc: "未归类的考试", period: "none" },
];

const BY_KEY = new Map(EXAM_TYPES.map((t) => [t.key, t]));
export const EXAM_TYPE_KEYS = EXAM_TYPES.map((t) => t.key);
/** 不计入个人成长趋势的类型（模拟考只是练手） */
export const TREND_EXCLUDED_TYPES = new Set(["mock"]);

export const isExamType = (k) => BY_KEY.has(k);
export const examTypeLabel = (k) => BY_KEY.get(k)?.label || "其他";
export const examTypeInfo = (k) => BY_KEY.get(k) || BY_KEY.get("other");

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 严格校验 YYYY-MM-DD 且是真实存在的日期（拒绝 2026-02-30） */
export function parseExamDate(s) {
  const m = DATE_RE.exec(String(s || "").trim());
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (y < 2000 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt;
}

export const formatDate = (dt) => dt.toISOString().slice(0, 10);

/** ISO 8601 周：周一为一周开始，含当年第一个周四的那周为第 1 周 */
export function isoWeek(dt) {
  const t = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return { year: t.getUTCFullYear(), week };
}

/** 由类型和日期推导周期键：2026-W48 / 2026-11 / 2026-Q4，不分期的类型返回 "" */
export function periodKey(type, dateStr) {
  const dt = parseExamDate(dateStr);
  if (!dt) return "";
  switch (examTypeInfo(type).period) {
    case "week": {
      const { year, week } = isoWeek(dt);
      return `${year}-W${String(week).padStart(2, "0")}`;
    }
    case "month":
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    case "quarter":
      return `${dt.getUTCFullYear()}-Q${Math.floor(dt.getUTCMonth() / 3) + 1}`;
    default:
      return "";
  }
}

/** 周期键转中文：2026-W48 → 2026 年第 48 周 */
export function periodLabel(key) {
  let m = /^(\d{4})-W(\d{2})$/.exec(key || "");
  if (m) return `${m[1]} 年第 ${Number(m[2])} 周`;
  m = /^(\d{4})-(\d{2})$/.exec(key || "");
  if (m) return `${m[1]} 年 ${Number(m[2])} 月`;
  m = /^(\d{4})-Q([1-4])$/.exec(key || "");
  if (m) return `${m[1]} 年第 ${m[2]} 季度`;
  return "";
}

/** “复制为下一期”时的默认日期：周考 +7 天、月考 +1 月（月末自动夹到下月最后一天）、季度 +3 月，其余 +7 天 */
export function nextPeriodDate(type, dateStr) {
  const dt = parseExamDate(dateStr) || new Date();
  const kind = examTypeInfo(type).period;
  const addMonths = (n) => {
    const y = dt.getUTCFullYear(), mo = dt.getUTCMonth() + n, d = dt.getUTCDate();
    const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
    return new Date(Date.UTC(y, mo, Math.min(d, last)));
  };
  if (kind === "month") return formatDate(addMonths(1));
  if (kind === "quarter") return formatDate(addMonths(3));
  return formatDate(new Date(dt.getTime() + 7 * 86400000));
}

/** 旧数据迁移：按标题猜类型（只在新增 exam_type 列时跑一次） */
export function guessTypeFromTitle(title) {
  const t = String(title || "");
  if (/实习/.test(t)) return "intern";
  if (/周考|周测|weekly/i.test(t)) return "weekly";
  if (/月考|月测|monthly/i.test(t)) return "monthly";
  if (/季度/.test(t)) return "quarterly";
  if (/转正/.test(t)) return "probation";
  if (/模拟|mock/i.test(t)) return "mock";
  if (/专项/.test(t)) return "special";
  return "other";
}
