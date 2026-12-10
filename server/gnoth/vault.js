// Gnoth 密钥保管：App Secret 与 CD-Key 明文以 AES-256-GCM 加密落库，所有者 / 管理员登录后可随时再次查看。
// 加密密钥由站点密钥经 HKDF-SHA256 派生；验证仍只用 SHA-256 哈希，数据库被拖走时没有站点密钥也读不出明文。
import crypto from "node:crypto";
import { siteSecret } from "../db.js";

let cachedKey = null;
let cachedFrom = "";

function vaultKey() {
  const secret = siteSecret();
  if (!cachedKey || cachedFrom !== secret) {
    cachedKey = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from("gnoth-vault"), Buffer.from("gnoth-secret-v1"), 32));
    cachedFrom = secret;
  }
  return cachedKey;
}

/** 加密：返回 "v1.<iv>.<tag>.<ciphertext>"（base64url） */
export function sealSecret(plain, aad = "") {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", vaultKey(), iv);
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

/** 解密：失败（旧数据 / 被篡改 / 站点密钥变了）返回 null */
export function openSecret(sealed, aad = "") {
  if (typeof sealed !== "string" || !sealed.startsWith("v1.")) return null;
  const parts = sealed.split(".");
  if (parts.length !== 4) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", vaultKey(), Buffer.from(parts[1], "base64url"));
    if (aad) decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
