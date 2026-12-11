import nodemailer from "nodemailer";

const e = process.env;
let tx = null;
if (e.MAIL_SMTP_HOST) {
  tx = nodemailer.createTransport({
    host: e.MAIL_SMTP_HOST,
    port: Number(e.MAIL_SMTP_PORT) || 465,
    secure: e.MAIL_SMTP_SECURE !== "false",
    auth: { user: e.MAIL_SMTP_USER, pass: e.MAIL_SMTP_PASS },
  });
}
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export async function sendMail(to, subject, text, link) {
  if (!tx) { console.warn("[mail] SMTP 未配置，邮件未发送：", subject, link); return false; }
  await tx.sendMail({
    from: e.MAIL_FROM || e.MAIL_SMTP_USER, to, subject, text: `${text}\n\n${link}`,
    html: `<p>${esc(text)}</p><p><a href="${esc(link)}">${esc(link)}</a></p><p style="color:#888">如果这不是你本人的操作，请忽略此邮件。</p>`,
  });
  return true;
}

// 通用邮件：paragraphs 为纯文本段落数组；可选按钮链接与退订链接
export async function sendNotice(to, subject, paragraphs, { link, linkText, unsubscribe } = {}) {
  if (!tx) { console.warn("[mail] SMTP 未配置，邮件未发送：", subject, link || ""); return false; }
  const text = paragraphs.join("\n\n") + (link ? `\n\n${linkText || "打开链接"}：${link}` : "") + (unsubscribe ? `\n\n退订：${unsubscribe}` : "");
  const html = `<div style="font-family:-apple-system,Segoe UI,PingFang SC,sans-serif;max-width:560px;margin:auto;color:#1f2328;line-height:1.6">
    <p style="font-weight:700;font-size:16px">GoutouStdio</p>
    ${paragraphs.map((p) => `<p style="white-space:pre-wrap">${esc(p)}</p>`).join("")}
    ${link ? `<p><a href="${esc(link)}" style="display:inline-block;padding:8px 16px;background:#4b3fd6;color:#fff;border-radius:6px;text-decoration:none">${esc(linkText || "打开链接")}</a></p>` : ""}
    <hr style="border:none;border-top:1px solid #d0d7de;margin:24px 0">
    <p style="color:#656d76;font-size:12px">这封邮件由 GoutouStdio 自动发送。${unsubscribe ? `<a href="${esc(unsubscribe)}" style="color:#656d76">退订此类邮件</a>` : "如果这不是你本人的操作，请尽快修改密码。"}</p></div>`;
  await tx.sendMail({ from: e.MAIL_FROM || e.MAIL_SMTP_USER, to, subject, text, html,
    headers: unsubscribe ? { "List-Unsubscribe": `<${unsubscribe}>` } : undefined });
  return true;
}


// ---- 安全团队通知（封禁 / 解封）：只用一种语言，按用户浏览器语言（users.lang）选中文或英文 ----
// 版式：米色底、顶部居中 Logo、正文左对齐，参照常见的账户安全通知邮件
const LOGO_CID = "gs-logo@goutoustdio";
const LOGO_FILE = new URL("../public/img/mail-logo.png", import.meta.url);
export const mailLang = (lang) => (lang === "en" ? "en" : lang === "zh" ? "zh" : (e.MAIL_DEFAULT_LANG === "en" ? "en" : "zh"));

const WEEK = 7 * 24 * 3600 * 1000;
function whenText(lang, bannedAt, now) {
  if (!bannedAt || now - bannedAt <= WEEK) return lang === "en" ? "Earlier this week" : "本周早些时候";
  const tz = e.MAIL_TZ || "Asia/Shanghai";
  const fmt = (loc) => new Intl.DateTimeFormat(loc, { timeZone: tz, year: "numeric", month: "long", day: "numeric" }).format(new Date(bannedAt));
  return lang === "en" ? "On " + fmt("en-US") : fmt("zh-CN");
}

// 发件人显示为安全团队，地址沿用 MAIL_FROM（可以是 "名字 <地址>" 或纯地址）
function safeguardsFrom() {
  const raw = e.MAIL_FROM || e.MAIL_SMTP_USER || "";
  const m = /<([^>]+)>/.exec(raw);
  return { name: e.MAIL_SAFEGUARDS_NAME || "GoutouStdio Safeguards", address: (m ? m[1] : raw).trim() };
}

const L10N = {
  zh: { hello: "您好，", regards: "此致", team: "GoutouStdio 安全团队", ref: "参考编号：", colon: "：", html: "zh-CN", policy: "使用政策" },
  en: { hello: "Hello,", regards: "Regards", team: "GoutouStdio Safeguards Team", ref: "Reference: ", colon: ": ", html: "en", policy: "Usage Policy" },
};

/**
 * paras：段落数组，每段是字符串，或 [前文, 链接文字, 后文]（链接文字在有 policyUrl 时变成链接），
 * 或由字符串和 { t, href } 混排的数组（{ t, href } 变成指向 href 的文字链接）。
 * button：可选 { href, label }。logoSrc：默认用内嵌附件（cid），截图预览时可以换成 data: 地址。
 */
export function renderSafeguards({ lang, subject, paras, ref = "", button, policyUrl = "", logoSrc = `cid:${LOGO_CID}` }) {
  const L = L10N[mailLang(lang)];
  const seg = (p) => Array.isArray(p) && p.some((x) => x && typeof x === "object");
  const plain = (p) => (seg(p) ? p.map((x) => (typeof x === "string" ? x : `${x.t} (${x.href})`)).join("") : Array.isArray(p) ? p.join("") : p);
  const text = [L.hello, ...paras.map(plain), button ? `${button.label}${L.colon}${button.href}` : "", L.regards, L.team, ref ? `${L.ref}${ref}` : ""]
    .filter(Boolean).join("\n\n");

  const P = "margin:0 0 20px;font-size:16px;line-height:1.6;color:#3d3d3a;white-space:pre-wrap";
  const a = (href, t) => (href ? `<a href="${esc(href)}" style="color:#3d3d3a;text-decoration:underline">${esc(t)}</a>` : esc(t));
  const link = (t) => a(policyUrl, t);
  const para = (p) => `<p style="${P}">${seg(p) ? p.map((x) => (typeof x === "string" ? esc(x) : a(x.href, x.t))).join("")
    : Array.isArray(p) ? esc(p[0]) + link(p[1]) + esc(p[2]) : esc(p)}</p>`;
  const html = `<div lang="${L.html}" style="background:#faf9f5;padding:40px 16px">
  <div style="font-family:-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',Helvetica,Arial,sans-serif;max-width:560px;margin:auto;color:#3d3d3a">
    <div style="text-align:center;margin:0 0 40px;white-space:nowrap"><img src="${esc(logoSrc)}" width="30" height="30" alt="" style="display:inline-block;width:30px;height:30px;border:0;vertical-align:middle"><span style="display:inline-block;vertical-align:middle;margin-left:8px;font-size:23px;font-weight:600;letter-spacing:-0.01em;color:#141413">GoutouStdio</span></div>
    <p style="${P}">${esc(L.hello)}</p>
    ${paras.map(para).join("\n    ")}
    ${button ? `<p style="margin:4px 0 24px"><a href="${esc(button.href)}" style="display:inline-block;padding:10px 18px;background:#141413;color:#faf9f5;border-radius:6px;text-decoration:none;font-size:15px;font-weight:500">${esc(button.label)}</a></p>` : ""}
    <p style="${P}">${esc(L.regards)}</p>
    <p style="${P}">${esc(L.team)}</p>
    ${ref ? `<p style="margin:28px 0 0;font-size:13px;color:#8a8a85;word-break:break-all">${esc(L.ref)}${esc(ref)}</p>` : ""}
  </div>
</div>`;
  return { subject, text, html };
}

async function sendSafeguards(to, m) {
  if (!tx) { console.warn("[mail] SMTP 未配置，邮件未发送：", m.subject); return false; }
  await tx.sendMail({ from: safeguardsFrom(), to, subject: m.subject, text: m.text, html: m.html,
    attachments: [{ filename: "logo.png", path: LOGO_FILE.pathname, cid: LOGO_CID, contentDisposition: "inline" }] });
  return true;
}

const splitParas = (s) => String(s || "").split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean);

/**
 * 封禁通知（单语）。lang：用户语言；中文用户用 reason，英文用户用 reasonEn（没填时用通用英文说明）。
 * final：最终决定（不再受理申诉，不放申诉按钮）。appealLink：申诉入口（一般是登录页）。
 */
// 申诉流程在《账号处置与申诉》里：和政策页同一个站点
function appealsUrlFor(policyUrl) {
  try { return new URL("/policy/enforcement#appeals", policyUrl).href; } catch { return ""; }
}

export function renderBanMail({ lang, kind = "", reason = "", reasonEn = "", final = false, ref = "", appealLink = "", policyUrl = e.USAGE_POLICY_URL || "", logoSrc } = {}) {
  const en = mailLang(lang) === "en";
  // 地区封禁：只说可能违反了《支持的国家和地区政策》，链接到 /policy/regions（由调用方传 policyUrl）。
  // 不放按钮：登录入口和申诉说明（/policy/enforcement#appeals）都是正文里的文字链接
  const geo = kind === "geo";
  const appealsUrl = appealsUrlFor(policyUrl);
  const signIn = (t) => (appealLink ? { t, href: appealLink } : t);
  const here = (t) => (appealsUrl ? { t, href: appealsUrl } : t);
  let paras = geo
    ? (en ? [["An internal investigation of suspicious signals associated with your account indicates you may be in violation of our ", "Supported Countries and Regions Policy", ". As a result, we have revoked your access to GoutouStdio."],
        ["To appeal our decision, ", signIn("log in to GoutouStdio"), " with this account and you'll be taken to the appeals page. You can learn more about the process ", here("here"), "."]]
      : [["我们对与您账户相关的可疑信号进行了内部调查，结果显示您可能违反了我们的", "支持的国家和地区政策", "。因此，我们已撤销您对 GoutouStdio 的访问权限。"],
        ["如需对我们的决定提出申诉，请用此账户", signIn("登录 GoutouStdio"), "，系统会将您带到申诉页面。您可以在", here("这里"), "进一步了解申诉流程。"]])
    : splitParas(en ? reasonEn : reason);
  if (!paras.length) {
    paras = en
      ? (final
        ? ["After careful review, we have decided not to restore your access to GoutouStdio. This decision is final, and you will not be able to request another review."]
        : [["Your account has been disabled for being in violation of our ", "Usage Policy", "."],
          "If you believe this was a mistake, sign in with this account and you will be guided to the appeal form."])
      : (final
        ? ["经过仔细审核，我们决定不恢复您对 GoutouStdio 的访问权限。此决定为最终决定，您将无法再次申请复核。"]
        : [["您的账户因违反我们的", "使用政策", "已被停用。"], "如果您认为这是误判，请用此账户登录，页面会引导您提交申诉。"]);
  }
  return renderSafeguards({
    lang, ref, policyUrl, logoSrc, paras,
    subject: en ? (final ? "Final decision on your appeal" : "Your account has been suspended") : (final ? "关于您申诉的最终决定" : "您的账户已被封禁"),
    button: !geo && !final && appealLink ? { href: appealLink, label: en ? "Sign in to appeal" : "登录并提交申诉" } : undefined,
  });
}
export const sendBanMail = (to, opts) => sendSafeguards(to, renderBanMail(opts));

/**
 * 解封通知（单语）。appealed：用户是否提交过申诉（决定用"收到您的申诉后"还是"经过进一步审查"）。
 * policyUrl：可选，使用政策页面地址（环境变量 USAGE_POLICY_URL），有就把"使用政策 / Usage Policy"做成链接。
 */
export function renderUnbanMail({ lang, kind = "", ref = "", bannedAt = 0, appealed = false, policyUrl = e.USAGE_POLICY_URL || "", now = Date.now(), logoSrc } = {}) {
  const en = mailLang(lang) === "en";
  const w = whenText(en ? "en" : "zh", bannedAt, now);
  const pol = kind === "geo" ? (en ? "Supported Countries and Regions Policy" : "支持的国家和地区政策") : (en ? "Usage Policy" : "使用政策");
  return renderSafeguards({
    lang, ref, policyUrl, logoSrc,
    subject: en ? "Your account has been reinstated" : "您的账户已恢复",
    paras: en
      ? [[`${w}, your account was disabled for being in violation of our `, pol, `. ${appealed ? "Upon receiving your appeal" : "Upon further review"}, we investigated this decision and reinstated your account. We apologize for any inconvenience.`]]
      : [[`${w}，您的账户因违反我们的`, pol, `而被停用。${appealed ? "收到您的申诉后" : "经过进一步审查"}，我们重新调查了这一决定，并已恢复您的账户。由此给您带来的不便，我们深表歉意。`]],
  });
}
export const sendUnbanMail = (to, opts) => sendSafeguards(to, renderUnbanMail(opts));
