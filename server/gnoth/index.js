// Gnoth 游戏平台后端主入口：汇总商店、库、分发、玩家服务、社区、WS 在线状态与客户端自动发现端点
import { Router } from "express";
import { base } from "../util.js";
import { GNOTH_OFFICIAL_CLIENT_ID, SCOPES, ensureOfficialGnothClient } from "../oauth.js";
import { gnothAuthMiddleware, gnothCors } from "./auth.js";
import { createStoreRouter } from "./store.js";
import { createKeysRouter, KEY_ALPHABET } from "./keys.js";
import { createDepotRouter } from "./depot.js";
import { createPlayerRouter } from "./player.js";
import { createSocialRouter } from "./social.js";
import { attachGnothPresence, closeGnothPresence } from "./presence.js";

const router = Router();
router.use(gnothCors);
router.use(gnothAuthMiddleware);

const v1 = Router();
v1.get("/ping", (req, res) => {
  res.json({
    ok: true,
    service: "gnoth-supply",
    version: "1.0.0",
    authenticated: Boolean(req.gnothAuth?.user),
    authVia: req.gnothAuth?.via || null,
    user: req.gnothAuth?.user
      ? {
        id: req.gnothAuth.user.id,
        username: req.gnothAuth.user.username,
        displayName: req.gnothAuth.user.display_name || req.gnothAuth.user.username,
        role: req.gnothAuth.user.role,
      }
      : null,
  });
});

v1.use(createStoreRouter());
v1.use(createKeysRouter());
v1.use(createDepotRouter());
v1.use(createPlayerRouter());
v1.use(createSocialRouter());

router.use("/v1", v1);

export function gnothDiscoveryHandler(req, res) {
  res.set("Access-Control-Allow-Origin", "*");
  const origin = base(req);
  const wsOrigin = origin.replace(/^http/i, "ws");
  res.json({
    platform: "Gnoth",
    provider: "GoutouStdio",
    api_base: `${origin}/api/gnoth/v1`,
    ws_presence_url: `${wsOrigin}/ws/gnoth`,
    oauth: {
      issuer: origin,
      official_client_id: GNOTH_OFFICIAL_CLIENT_ID,
      authorization_endpoint: `${origin}/oauth/authorize`,
      device_authorization_endpoint: `${origin}/oauth/device_authorization`,
      device_verification_uri: `${origin}/oauth/device`,
      token_endpoint: `${origin}/oauth/token`,
      userinfo_endpoint: `${origin}/oauth/userinfo`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      redirect_uris: [
        "gnoth://oauth/callback",
        "http://127.0.0.1/oauth/callback",
        "http://localhost/oauth/callback",
      ],
      scopes_supported: Object.keys(SCOPES),
    },
    depot: {
      manifest_formats: ["gnoth-wharf-v1", "gnoth-package-v1"],
      recommended_chunk_bytes: 1024 * 1024,
      max_chunk_bytes: 16 * 1024 * 1024,
      max_package_bytes: 100 * 1024 * 1024,
      supports_http_range: true,
    },
    cloud_saves: {
      max_file_bytes: 10 * 1024 * 1024,
      max_app_quota_bytes: 50 * 1024 * 1024,
      optimistic_locking: true,
    },
    cdkeys: {
      format: "XXXX-XXXX-XXXX-XXXX",
      alphabet: KEY_ALPHABET,
      check_digit: "luhn-mod-32",
      supports_preview: true,
      key_types: ["standard", "beta_override", "promo", "dev_comp"],
      web_redeem_url: `${origin}/gnoth/redeem`,
      deep_link_redeem: "gnoth://redeem/{code}",
    },
    platforms_supported: ["windows", "linux", "macos", "android", "universal"],
    deep_link_scheme: "gnoth://",
  });
}

export { attachGnothPresence, closeGnothPresence, ensureOfficialGnothClient };
export default router;
