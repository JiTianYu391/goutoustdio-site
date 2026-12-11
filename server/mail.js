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


// ---- 解封通知（中英双语）：照 Anthropic 恢复账户邮件的写法 ----
const WEEK = 7 * 24 * 3600 * 1000;
function whenText(bannedAt, now) {
  if (!bannedAt || now - bannedAt <= WEEK) return { zh: "本周早些时候", en: "Earlier this week" };
  const tz = e.MAIL_TZ || "Asia/Shanghai";
  const d = new Date(bannedAt);
  return {
    zh: new Intl.DateTimeFormat("zh-CN", { timeZone: tz, year: "numeric", month: "long", day: "numeric" }).format(d),
    en: "On " + new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "long", day: "numeric" }).format(d),
  };
}

/**
 * 解封邮件内容。appealed：用户是否提交过申诉（决定用"收到您的申诉后"还是"经进一步审查"）。
 * policyUrl：可选，使用政策页面地址（环境变量 USAGE_POLICY_URL），有就把"使用政策 / Usage Policy"做成链接。
 */
export function renderUnbanMail({ ref = "", bannedAt = 0, appealed = false, policyUrl = e.USAGE_POLICY_URL || "", now = Date.now() } = {}) {
  const w = whenText(bannedAt, now);
  const zh = {
    hello: "您好，",
    body: [`${w.zh}，您的账户因违反我们的`, "使用政策", `而被停用。${appealed ? "收到您的申诉后" : "经过进一步审查"}，我们重新调查了这一决定，并已恢复您的账户。由此给您带来的不便，我们深表歉意。`],
    regards: "此致",
    team: "GoutouStdio 安全团队",
    ref: "参考编号：",
  };
  const en = {
    hello: "Hello,",
    body: [`${w.en}, your account was disabled for being in violation of our `, "Usage Policy", `. ${appealed ? "Upon receiving your appeal" : "Upon further review"}, we investigated this decision and reinstated your account. We apologize for any inconvenience.`],
    regards: "Regards",
    team: "GoutouStdio Safeguards Team",
    ref: "Reference: ",
  };
  const subject = "您的账户已恢复 | Your account has been reinstated";
  const block = (L) => `${L.hello}\n\n${L.body.join("")}\n\n${L.regards}\n\n${L.team}${ref ? `\n\n${L.ref}${ref}` : ""}`;
  const text = `${block(zh)}\n\n————————————————\n\n${block(en)}`;

  const P = "margin:0 0 20px;font-size:16px;line-height:1.6;color:#3d3d3a";
  const link = (t) => policyUrl ? `<a href="${esc(policyUrl)}" style="color:#3d3d3a;text-decoration:underline">${esc(t)}</a>` : esc(t);
  const htmlBlock = (L, lang) => `<div lang="${lang}">
      <p style="${P}">${esc(L.hello)}</p>
      <p style="${P}">${esc(L.body[0])}${link(L.body[1])}${esc(L.body[2])}</p>
      <p style="${P}">${esc(L.regards)}</p>
      <p style="${P}">${esc(L.team)}</p>
      ${ref ? `<p style="margin:28px 0 0;font-size:13px;color:#8a8a85;word-break:break-all">${esc(L.ref)}${esc(ref)}</p>` : ""}
    </div>`;
  const html = `<div style="background:#faf9f5;padding:32px 16px"><div style="font-family:-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;max-width:560px;margin:auto;color:#3d3d3a">
    ${htmlBlock(zh, "zh-CN")}
    <hr style="border:none;border-top:1px solid #e3e1d9;margin:32px 0">
    ${htmlBlock(en, "en")}
  </div></div>`;
  return { subject, text, html };
}

export async function sendUnbanMail(to, opts) {
  const m = renderUnbanMail(opts);
  if (!tx) { console.warn("[mail] SMTP 未配置，邮件未发送：", m.subject); return false; }
  await tx.sendMail({ from: e.MAIL_FROM || e.MAIL_SMTP_USER, to, subject: m.subject, text: m.text, html: m.html });
  return true;
}
