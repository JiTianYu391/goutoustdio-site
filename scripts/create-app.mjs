#!/usr/bin/env node
// 注册 / 查看开放平台应用（游戏）。用法：
//   npm run app:create -- --name "我的游戏" --redirect http://localhost:5173/oauth/callback
//   npm run app:create -- --name "服务端游戏" --redirect https://game.example/oauth/callback --secret
//   node scripts/create-app.mjs list
// 把开放平台当作 SpacePay 的支付回调（平台验签、记账后再签名转发给你的服务器）：
//   npm run app:create -- --name "我的游戏" --redirect https://game.example/cb --secret \
//        --webhook-url https://game.example/webhooks/gs --spacepay-secret whsec_xxx
//   node scripts/create-app.mjs webhook gs_app_xxx --webhook-url https://… --spacepay-secret whsec_… [--rotate]
import { parseArgs } from "node:util";
import { db } from "../server/db.js";
import { createClient, getClient, updateClientWebhook, validRedirectUri, SCOPES } from "../server/oauth.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string", short: "n" },
    redirect: { type: "string", short: "r", multiple: true },
    scope: { type: "string", short: "s", default: "profile" },
    homepage: { type: "string" },
    secret: { type: "boolean", default: false },
    list: { type: "boolean", default: false },
    "webhook-url": { type: "string" },
    "spacepay-secret": { type: "string" },
    rotate: { type: "boolean", default: false },
  },
});

if (positionals[0] === "list" || values.list) {
  const rows = db.prepare("SELECT * FROM oauth_clients ORDER BY created_at DESC").all();
  if (!rows.length) { console.log("还没有注册任何应用。"); process.exit(0); }
  for (const c of rows) {
    console.log(`${c.id}  ${c.name}${c.secret_hash ? "  [机密客户端]" : "  [公共客户端 · PKCE]"}${c.disabled ? "  [已停用]" : ""}`);
    console.log(`  回调: ${JSON.parse(c.redirect_uris).join(", ")}`);
    console.log(`  scope: ${c.scopes}  homepage: ${c.homepage || "-"}  创建: ${new Date(c.created_at).toISOString()}`);
    if (c.spacepay_secret || c.webhook_url) {
      console.log(`  SpacePay 回调: /oauth/spacepay/webhook/${c.id}${c.spacepay_secret ? "" : "  [缺 SpacePay 密钥]"}  转发到: ${c.webhook_url || "-"}`);
    }
  }
  process.exit(0);
}

const siteUrl = (process.env.SITE_URL || "https://goutoustdio.top").replace(/\/$/, "");
function printWebhookInfo(id, out) {
  console.log(`\nSpacePay 回调（在 SpacePay 商户后台 → Webhook 填这个地址）：`);
  console.log(`  ${siteUrl}/oauth/spacepay/webhook/${id}`);
  if (out.webhookUrl) {
    console.log(`平台转发到：${out.webhookUrl}`);
    console.log(`  转发签名密钥  ${out.webhookSecret}   ← 你的服务器用它校验 X-GS-Signature`);
  }
  console.log(`付款结果页（可作为 success_url）：${siteUrl}/oauth/pay/return?client_id=${id}&reference=<订单号>`);
}

if (positionals[0] === "webhook") {
  const id = positionals[1];
  if (!id || !getClient(id)) { console.error("用法：node scripts/create-app.mjs webhook <client_id> --webhook-url … --spacepay-secret … [--rotate]"); process.exit(1); }
  try {
    const out = updateClientWebhook(id, {
      webhookUrl: values["webhook-url"],
      spacepaySecret: values["spacepay-secret"],
      rotate: values.rotate,
    });
    console.log(`已更新 ${id}：SpacePay 密钥${out.hasSpacepaySecret ? "已配置" : "未配置"}`);
    printWebhookInfo(id, out);
  } catch (e) { console.error(e.message); process.exit(1); }
  process.exit(0);
}

const name = (values.name || "").trim();
const redirects = (values.redirect || []).map((s) => s.trim()).filter(Boolean);
const scopes = String(values.scope || "profile").split(/[\s,]+/).filter(Boolean);
const allowedScopes = Object.keys(SCOPES);
const bad = scopes.filter((s) => !allowedScopes.includes(s));

if (!name || name.length > 60) { console.error("缺少 --name（1–60 字符）"); process.exit(1); }
if (!redirects.length) { console.error("缺少 --redirect，例如 --redirect http://localhost:5173/oauth/callback"); process.exit(1); }
for (const u of redirects) {
  if (!validRedirectUri(u)) {
    console.error(`回调地址不合法：${u}（支持 https://、本机 http://localhost|127.0.0.1 或自定义原生协议如 gnoth://oauth/callback）`);
    process.exit(1);
  }
}
if (bad.length) { console.error(`不支持的 scope：${bad.join(" ")}（可选：${allowedScopes.join("、")}）`); process.exit(1); }

let out;
try {
  out = createClient({
    name, redirectUris: redirects, scopes, homepage: values.homepage || "", confidential: values.secret,
    webhookUrl: values["webhook-url"] || "", spacepaySecret: values["spacepay-secret"] || "",
  });
} catch (e) { console.error(e.message); process.exit(1); }

const app = getClient(out.id);
console.log(`\n应用已创建：${name}`);
console.log(`  client_id      ${app.id}`);
if (out.secret) console.log(`  client_secret  ${out.secret}   ← 只显示这一次，请立即保存到服务端环境变量`);
else console.log("  类型           公共客户端（无 client_secret，必须用 PKCE）");
console.log(`  redirect_uris  ${redirects.join(", ")}`);
console.log(`  scope          ${app.scopes}`);
console.log(`\n授权入口示例：`);
const params = new URLSearchParams({
  response_type: "code", client_id: app.id, redirect_uri: redirects[0],
  scope: app.scopes, state: "STATE", code_challenge: "CHALLENGE", code_challenge_method: "S256",
});
console.log(`  ${siteUrl}/oauth/authorize?${params.toString()}`);
if (values["spacepay-secret"] || values["webhook-url"]) printWebhookInfo(app.id, { webhookUrl: app.webhook_url, webhookSecret: out.webhookSecret });
console.log("");
