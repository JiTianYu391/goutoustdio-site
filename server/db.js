import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { guessTypeFromTitle, periodKey } from "./exam-types.js";

const dir = process.env.DATA_DIR || path.resolve("data");
mkdirSync(dir, { recursive: true });
export const DATA_DIR = dir;
export const EXAM_UPLOAD_DIR = path.join(dir, "exam_uploads");
mkdirSync(EXAM_UPLOAD_DIR, { recursive: true });
export const GNOTH_STORAGE_DIR = path.join(dir, "gnoth_storage");
for (const sub of ["chunks", "packages", "saves", "media"]) {
  mkdirSync(path.join(GNOTH_STORAGE_DIR, sub), { recursive: true });
}

export const db = new DatabaseSync(path.join(dir, "site.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    email_verified INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,            -- sha256(token)
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS email_tokens (
    id TEXT PRIMARY KEY,            -- sha256(token)
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,             -- verify | reset
    expires_at INTEGER NOT NULL
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY,
    page TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_comments_page ON comments(page, id);
`);
// 旧库升级：缺哪列补哪列
const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
const add = (t, c, def) => { if (!cols(t).includes(c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`); };
add("users", "display_name", "TEXT NOT NULL DEFAULT ''");
add("users", "bio", "TEXT NOT NULL DEFAULT ''");
add("sessions", "created_at", "INTEGER NOT NULL DEFAULT 0");
add("sessions", "last_seen", "INTEGER NOT NULL DEFAULT 0");
add("sessions", "ua", "TEXT NOT NULL DEFAULT ''");
add("sessions", "ip", "TEXT NOT NULL DEFAULT ''");

// ---- v3：两步验证 / Passkey / 订阅 / 评论回复与点赞 / 工单 / 封禁 ----
add("users", "banned", "INTEGER NOT NULL DEFAULT 0");
add("users", "ban_reason", "TEXT NOT NULL DEFAULT ''");
add("users", "ban_reason_en", "TEXT NOT NULL DEFAULT ''");
add("users", "lang", "TEXT NOT NULL DEFAULT ''");          // 浏览器语言：zh / en，决定通知邮件用哪种语言
add("users", "ban_kind", "TEXT NOT NULL DEFAULT ''");      // "" 人工封禁 / "geo" 地区自动封禁
add("users", "geo_exempt", "INTEGER NOT NULL DEFAULT 0");  // 地区自动封禁被管理员解封后不再自动封禁
add("users", "ban_final", "INTEGER NOT NULL DEFAULT 0");
add("users", "ban_appeal_url", "TEXT NOT NULL DEFAULT ''");
add("users", "ban_ref", "TEXT NOT NULL DEFAULT ''");
add("users", "banned_at", "INTEGER NOT NULL DEFAULT 0");
add("users", "banned_by", "INTEGER");
add("users", "totp_secret", "TEXT");
add("users", "totp_pending", "TEXT");
add("users", "totp_last_step", "INTEGER NOT NULL DEFAULT 0");
add("sessions", "sudo_until", "INTEGER NOT NULL DEFAULT 0");
add("comments", "parent_id", "INTEGER REFERENCES comments(id) ON DELETE CASCADE");
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS recovery_codes (
    id TEXT PRIMARY KEY,                -- sha256(code)
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS passkeys (
    id TEXT PRIMARY KEY,                -- credential id (base64url)
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_used INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS mfa_pending (
    id TEXT PRIMARY KEY,                -- sha256(token)
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS appeal_sessions (
    id TEXT PRIMARY KEY,                -- sha256(token)；被封禁用户只能用它提交 / 查看申诉
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    PRIMARY KEY (user_id, topic)
  );
  CREATE TABLE IF NOT EXISTS comment_likes (
    comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (comment_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    category TEXT NOT NULL,             -- bug | feature | question | other
    status TEXT NOT NULL DEFAULT 'open',-- open | in_progress | resolved | closed
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ticket_messages (
    id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    staff INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ticket_msgs ON ticket_messages(ticket_id, id);
  CREATE TABLE IF NOT EXISTS broadcasts (
    id INTEGER PRIMARY KEY,
    topic TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    link TEXT NOT NULL DEFAULT '',
    recipients INTEGER NOT NULL DEFAULT 0,
    sent INTEGER NOT NULL DEFAULT 0,
    created_by INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ban_events (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    action TEXT NOT NULL,               -- ban | unban
    reason TEXT NOT NULL DEFAULT '',
    final INTEGER NOT NULL DEFAULT 0,
    created_by INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ban_events_user ON ban_events(user_id, id);
`);

// ---- 开放平台：第三方应用（游戏）用 OAuth 2.0 接入账号 ----
db.exec(`
  CREATE TABLE IF NOT EXISTS oauth_clients (
    id TEXT PRIMARY KEY,              -- client_id，如 gs_app_xxxxxxxx
    secret_hash TEXT,                 -- null = 公共客户端（只能 PKCE，无密钥）
    name TEXT NOT NULL,
    homepage TEXT NOT NULL DEFAULT '',
    redirect_uris TEXT NOT NULL,      -- JSON 数组，精确匹配
    scopes TEXT NOT NULL DEFAULT 'profile',
    created_at INTEGER NOT NULL,
    owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    disabled INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS oauth_codes (
    id TEXT PRIMARY KEY,              -- sha256(code)
    client_id TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    scope TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS oauth_tokens (
    id TEXT PRIMARY KEY,              -- sha256(access_token)
    client_id TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    refresh_hash TEXT,                -- sha256(refresh_token)，未签发为 null
    refresh_used INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    refresh_expires_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauth_consents (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, client_id)
  );
  CREATE TABLE IF NOT EXISTS oauth_device_codes (
    device_code_hash TEXT PRIMARY KEY,
    user_code TEXT NOT NULL UNIQUE,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied | consumed
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    interval_sec INTEGER NOT NULL DEFAULT 5,
    last_poll_at INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_oauth_tokens_refresh ON oauth_tokens(refresh_hash);
  CREATE INDEX IF NOT EXISTS idx_oauth_codes_client ON oauth_codes(client_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_oauth_device_exp ON oauth_device_codes(expires_at);
`);

// ---- Gnoth 游戏平台供给系统（商店 / 库 / 分发 / 云存档 / 成就统计 / 社交） ----
db.exec(`
  CREATE TABLE IF NOT EXISTS gnoth_apps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
    title TEXT NOT NULL,
    tagline TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    developer_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    publisher TEXT NOT NULL DEFAULT '',
    app_type TEXT NOT NULL DEFAULT 'game',     -- game | dlc | tool
    parent_app_id INTEGER REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    price_cents INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'CNY',
    discount_pct INTEGER NOT NULL DEFAULT 0,
    genres_json TEXT NOT NULL DEFAULT '[]',
    platforms_json TEXT NOT NULL DEFAULT '["windows","linux"]',
    icon_url TEXT NOT NULL DEFAULT '',
    cover_url TEXT NOT NULL DEFAULT '',
    screenshots_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'draft',      -- draft | pending_review | published | suspended
    review_note TEXT NOT NULL DEFAULT '',
    app_secret_hash TEXT,
    app_secret_prefix TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_apps_status ON gnoth_apps(status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_gnoth_apps_dev ON gnoth_apps(developer_user_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_gnoth_apps_parent ON gnoth_apps(parent_app_id);

  CREATE TABLE IF NOT EXISTS gnoth_builds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,                    -- windows | linux | macos | android | universal
    version TEXT NOT NULL,
    changelog TEXT NOT NULL DEFAULT '',
    launch_exec TEXT NOT NULL DEFAULT '',
    launch_args TEXT NOT NULL DEFAULT '',
    delivery_mode TEXT NOT NULL DEFAULT 'chunks', -- chunks | package
    total_size INTEGER NOT NULL DEFAULT 0,
    manifest_json TEXT NOT NULL DEFAULT '{}',
    package_file TEXT NOT NULL DEFAULT '',
    package_name TEXT NOT NULL DEFAULT '',
    package_sha256 TEXT NOT NULL DEFAULT '',
    uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_builds_app ON gnoth_builds(app_id, platform, id DESC);

  CREATE TABLE IF NOT EXISTS gnoth_channels (
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    name TEXT NOT NULL,                        -- stable | beta | nightly ...
    build_id INTEGER NOT NULL REFERENCES gnoth_builds(id) ON DELETE CASCADE,
    branch_password_hash TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (app_id, platform, name)
  );

  CREATE TABLE IF NOT EXISTS gnoth_chunks (
    sha256 TEXT PRIMARY KEY,
    size_bytes INTEGER NOT NULL,
    ref_app_id INTEGER REFERENCES gnoth_apps(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS gnoth_entitlements (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    source TEXT NOT NULL DEFAULT 'free',       -- free | purchase | cdkey | grant | developer
    order_no TEXT NOT NULL DEFAULT '',
    playtime_seconds INTEGER NOT NULL DEFAULT 0,
    last_played_at INTEGER NOT NULL DEFAULT 0,
    acquired_at INTEGER NOT NULL,
    revoked_at INTEGER,
    PRIMARY KEY (user_id, app_id)
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_ent_app ON gnoth_entitlements(app_id);

  CREATE TABLE IF NOT EXISTS gnoth_orders (
    order_no TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'CNY',
    status TEXT NOT NULL DEFAULT 'pending',    -- pending | paid | failed | refunded | expired
    payment_provider TEXT NOT NULL DEFAULT 'virtual', -- spacepay | virtual
    provider_payment_id TEXT NOT NULL DEFAULT '',
    checkout_url TEXT NOT NULL DEFAULT '',
    qr_url TEXT NOT NULL DEFAULT '',
    idempotency_key TEXT,
    created_at INTEGER NOT NULL,
    paid_at INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_orders_user ON gnoth_orders(user_id, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_gnoth_orders_idem ON gnoth_orders(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';

  CREATE TABLE IF NOT EXISTS gnoth_cdkey_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    key_type TEXT NOT NULL DEFAULT 'standard',   -- standard | beta_override | promo | dev_comp
    extra_app_ids_json TEXT NOT NULL DEFAULT '[]',
    max_uses_per_key INTEGER NOT NULL DEFAULT 1,
    total_count INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    status TEXT NOT NULL DEFAULT 'active',       -- active | revoked
    revoked_at INTEGER,
    revoke_reason TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_batches_app ON gnoth_cdkey_batches(app_id, id DESC);

  CREATE TABLE IF NOT EXISTS gnoth_cdkeys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    batch_id INTEGER REFERENCES gnoth_cdkey_batches(id) ON DELETE SET NULL,
    code_hash TEXT NOT NULL UNIQUE,
    code_hint TEXT NOT NULL,
    batch_note TEXT NOT NULL DEFAULT '',
    key_type TEXT NOT NULL DEFAULT 'standard',
    max_uses INTEGER NOT NULL DEFAULT 1,
    uses_count INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    revoked_at INTEGER,
    revoke_reason TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    redeemed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    redeemed_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_cdkeys_app ON gnoth_cdkeys(app_id, id DESC);

  CREATE TABLE IF NOT EXISTS gnoth_cdkey_redemptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_id INTEGER NOT NULL REFERENCES gnoth_cdkeys(id) ON DELETE CASCADE,
    batch_id INTEGER REFERENCES gnoth_cdkey_batches(id) ON DELETE SET NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    granted_app_ids_json TEXT NOT NULL DEFAULT '[]',
    ip_hash TEXT NOT NULL DEFAULT '',
    redeemed_at INTEGER NOT NULL,
    revoked_at INTEGER,
    UNIQUE(key_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_cdkey_red_user ON gnoth_cdkey_redemptions(user_id, redeemed_at DESC);
  CREATE INDEX IF NOT EXISTS idx_gnoth_cdkey_red_key ON gnoth_cdkey_redemptions(key_id);

  CREATE TABLE IF NOT EXISTS gnoth_cdkey_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    ip_hash TEXT NOT NULL DEFAULT '',
    attempted_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_cdkey_att_user ON gnoth_cdkey_attempts(user_id, attempted_at DESC);
  CREATE INDEX IF NOT EXISTS idx_gnoth_cdkey_att_ip ON gnoth_cdkey_attempts(ip_hash, attempted_at DESC);

  CREATE TABLE IF NOT EXISTS gnoth_cloud_saves (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    file_name TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, app_id, slot)
  );

  CREATE TABLE IF NOT EXISTS gnoth_achievements (
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    ach_key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    icon_url TEXT NOT NULL DEFAULT '',
    hidden INTEGER NOT NULL DEFAULT 0,
    points INTEGER NOT NULL DEFAULT 10,
    sort_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (app_id, ach_key)
  );

  CREATE TABLE IF NOT EXISTS gnoth_user_achievements (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    ach_key TEXT NOT NULL,
    unlocked_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, app_id, ach_key)
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_uach_app ON gnoth_user_achievements(app_id, ach_key);

  CREATE TABLE IF NOT EXISTS gnoth_user_stats (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    stat_key TEXT NOT NULL,
    stat_value REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, app_id, stat_key)
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_stats_board ON gnoth_user_stats(app_id, stat_key, stat_value DESC);

  CREATE TABLE IF NOT EXISTS gnoth_friendships (
    user_low INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_high INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending',    -- pending | accepted | blocked
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_low, user_high)
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_friends_high ON gnoth_friendships(user_high, status);

  CREATE TABLE IF NOT EXISTS gnoth_wishlists (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, app_id)
  );

  CREATE TABLE IF NOT EXISTS gnoth_reviews (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id INTEGER NOT NULL REFERENCES gnoth_apps(id) ON DELETE CASCADE,
    recommended INTEGER NOT NULL DEFAULT 1,
    body TEXT NOT NULL DEFAULT '',
    playtime_at_review INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, app_id)
  );
  CREATE INDEX IF NOT EXISTS idx_gnoth_reviews_app ON gnoth_reviews(app_id, updated_at DESC);
`);

// Gnoth CD-Key 升级列迁移（兼容旧表）
add("gnoth_cdkeys", "batch_id", "INTEGER");
add("gnoth_cdkeys", "key_type", "TEXT NOT NULL DEFAULT 'standard'");
add("gnoth_cdkeys", "max_uses", "INTEGER NOT NULL DEFAULT 1");
add("gnoth_cdkeys", "uses_count", "INTEGER NOT NULL DEFAULT 0");
add("gnoth_cdkeys", "expires_at", "INTEGER");
add("gnoth_cdkeys", "revoked_at", "INTEGER");
add("gnoth_cdkeys", "revoke_reason", "TEXT NOT NULL DEFAULT ''");
// 可再次查看：明文加密保存（见 server/gnoth/vault.js）
add("gnoth_cdkeys", "code_enc", "TEXT");
add("gnoth_apps", "app_secret_enc", "TEXT");
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_gnoth_cdkeys_batch ON gnoth_cdkeys(batch_id, id DESC);
  UPDATE gnoth_cdkeys SET uses_count = 1 WHERE redeemed_at IS NOT NULL AND uses_count = 0;
`);

// ---- 开放平台 v2：令牌家族（refresh 重放检测）、授权码回溯撤销、应用回调与 SpacePay 中继 ----
add("oauth_tokens", "family_id", "TEXT");
add("oauth_tokens", "code_id", "TEXT");
add("oauth_clients", "webhook_url", "TEXT NOT NULL DEFAULT ''");   // 应用接收平台转发事件的地址
add("oauth_clients", "webhook_secret", "TEXT");                    // 平台 → 应用 的签名密钥（gs_whsec_…）
add("oauth_clients", "spacepay_secret", "TEXT");                   // 应用在 SpacePay 后台的 whsec_…，用来验 SpacePay 的签名
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);
  CREATE INDEX IF NOT EXISTS idx_oauth_tokens_code ON oauth_tokens(code_id);
  CREATE TABLE IF NOT EXISTS pay_events (
    delivery_id TEXT NOT NULL,          -- X-SpacePay-Delivery（缺省用事件 id），重试不变
    client_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    type TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (client_id, delivery_id)
  );
  CREATE TABLE IF NOT EXISTS pay_orders (
    client_id TEXT NOT NULL,
    payment_id TEXT NOT NULL,           -- SpacePay 支付单 id，如 pay_12
    reference TEXT NOT NULL DEFAULT '',
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    sku TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    amount_cents INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'USD',
    status TEXT NOT NULL,
    refunded_cents INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    paid_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (client_id, payment_id)
  );
  CREATE INDEX IF NOT EXISTS idx_pay_orders_ref ON pay_orders(client_id, reference);
  CREATE INDEX IF NOT EXISTS idx_pay_orders_user ON pay_orders(user_id, updated_at);
  CREATE TABLE IF NOT EXISTS pay_outbox (
    id TEXT PRIMARY KEY,                -- gsevt_…，转发给应用的事件 id（重试不变）
    client_id TEXT NOT NULL,
    type TEXT NOT NULL,
    body TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | delivered | failed
    next_attempt_at INTEGER NOT NULL,
    last_error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_pay_outbox_due ON pay_outbox(status, next_attempt_at);
`);

// ---- 员工内部考试系统（智考中心 /exam）：4 位考号、考试、成绩、扫描试卷、错题本 ----
add("users", "exam_no", "TEXT");
add("users", "department", "TEXT NOT NULL DEFAULT ''");
add("users", "admin_manual", "INTEGER NOT NULL DEFAULT 0");
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_exam_no ON users(exam_no) WHERE exam_no IS NOT NULL AND exam_no <> '';
  CREATE TABLE IF NOT EXISTS exams (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    term TEXT NOT NULL DEFAULT '',
    exam_date TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',    -- draft | published
    show_rank INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS exam_subjects (
    id INTEGER PRIMARY KEY,
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    full_score REAL NOT NULL DEFAULT 100,
    pass_score REAL NOT NULL DEFAULT 60,
    excellent_score REAL NOT NULL DEFAULT 85,
    questions_json TEXT NOT NULL DEFAULT '[]',
    sort_order INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_exam_subjects_exam ON exam_subjects(exam_id, sort_order, id);
  CREATE TABLE IF NOT EXISTS exam_scores (
    id INTEGER PRIMARY KEY,
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    subject_id INTEGER NOT NULL REFERENCES exam_subjects(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    score REAL NOT NULL DEFAULT 0,
    absent INTEGER NOT NULL DEFAULT 0,
    item_scores_json TEXT NOT NULL DEFAULT '[]',
    teacher_comment TEXT NOT NULL DEFAULT '',
    graded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (exam_id, subject_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_exam_scores_exam ON exam_scores(exam_id, subject_id);
  CREATE INDEX IF NOT EXISTS idx_exam_scores_user ON exam_scores(user_id, exam_id);
  CREATE TABLE IF NOT EXISTS exam_paper_pages (
    id INTEGER PRIMARY KEY,
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    subject_id INTEGER NOT NULL REFERENCES exam_subjects(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page_no INTEGER NOT NULL DEFAULT 1,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    filter_mode TEXT NOT NULL DEFAULT 'magic',
    annotations_json TEXT NOT NULL DEFAULT '[]',
    uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_exam_papers_lookup ON exam_paper_pages(exam_id, subject_id, user_id, page_no);
  CREATE TABLE IF NOT EXISTS exam_mistakes (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    subject_id INTEGER NOT NULL REFERENCES exam_subjects(id) ON DELETE CASCADE,
    question_no TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    tag TEXT NOT NULL DEFAULT '',
    full_score REAL NOT NULL DEFAULT 0,
    got_score REAL NOT NULL DEFAULT 0,
    answer TEXT NOT NULL DEFAULT '',
    reflection TEXT NOT NULL DEFAULT '',
    mastered INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    UNIQUE (user_id, exam_id, subject_id, question_no)
  );
  CREATE INDEX IF NOT EXISTS idx_exam_mistakes_user ON exam_mistakes(user_id, mastered, updated_at);
`);

// ---- 智考 v2：考试类型（实习考 / 周考 / 月考 …）、周期、乐观锁版本号、成绩变更审计 ----
{
  const hadType = cols("exams").includes("exam_type");
  add("exams", "exam_type", "TEXT NOT NULL DEFAULT 'other'");
  add("exams", "period", "TEXT NOT NULL DEFAULT ''");
  add("exams", "version", "INTEGER NOT NULL DEFAULT 1");
  if (!hadType) {
    // 老库第一次升级：按标题猜类型并补周期，之后由管理员在界面上修正
    const rows = db.prepare("SELECT id, title, exam_date FROM exams").all();
    const upd = db.prepare("UPDATE exams SET exam_type=?, period=? WHERE id=?");
    for (const r of rows) {
      const t = guessTypeFromTitle(r.title);
      upd.run(t, periodKey(t, r.exam_date), r.id);
    }
  }
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_exams_type ON exams(exam_type, exam_date);
  CREATE TABLE IF NOT EXISTS exam_score_logs (
    id INTEGER PRIMARY KEY,
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    subject_id INTEGER,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    action TEXT NOT NULL,               -- save | delete
    source TEXT NOT NULL DEFAULT 'manual', -- manual | batch | ai | scan
    old_score REAL,
    new_score REAL,
    old_absent INTEGER,
    new_absent INTEGER,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_exam_score_logs ON exam_score_logs(exam_id, user_id, id);
`);

// ---- GS 仓库枪战：账号钱包、金币流水（幂等）、外观库存与装备、战绩 ----
db.exec(`
  CREATE TABLE IF NOT EXISTS game_wallets (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
    lifetime_earned INTEGER NOT NULL DEFAULT 0,
    checkin_day TEXT NOT NULL DEFAULT '',     -- 最近签到日（北京时间 YYYY-MM-DD）
    checkin_streak INTEGER NOT NULL DEFAULT 0,
    loadout_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS game_ledger (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    delta INTEGER NOT NULL,
    reason TEXT NOT NULL,                     -- match | checkin | purchase | admin
    ref TEXT,                                 -- 幂等键：同一用户同一 ref 只记一次
    note TEXT NOT NULL DEFAULT '',
    day TEXT NOT NULL,
    balance_after INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_game_ledger_ref ON game_ledger(user_id, ref) WHERE ref IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_game_ledger_user ON game_ledger(user_id, id);
  CREATE INDEX IF NOT EXISTS idx_game_ledger_day ON game_ledger(user_id, reason, day);
  CREATE TABLE IF NOT EXISTS game_inventory (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    acquired_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, item_id)
  );
  CREATE TABLE IF NOT EXISTS game_stats (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    matches INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    kills INTEGER NOT NULL DEFAULT 0,
    deaths INTEGER NOT NULL DEFAULT 0,
    pvp_matches INTEGER NOT NULL DEFAULT 0,
    pvp_wins INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
`);

// 站点级随机密钥（退订链接签名用），首次启动生成并持久化
export function siteSecret() {
  let row = db.prepare("SELECT value FROM settings WHERE key='secret'").get();
  if (!row) {
    const v = (globalThis.crypto.getRandomValues(new Uint8Array(32))).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "");
    db.prepare("INSERT INTO settings (key,value) VALUES ('secret',?)").run(v);
    row = { value: v };
  }
  return row.value;
}
