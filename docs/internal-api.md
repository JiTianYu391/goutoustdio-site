# 站内后端接口与数据说明

给维护本站的人看的内部文档。面向第三方游戏的接入说明在 `/docs`（`public/docs/`），这里讲站内自用的后端：智考中心、开放平台的支付中继、GS 仓库枪战的账号与金币。

所有 `/api/*` 写请求都要带同源 `Origin`（CSRF 校验）；响应一律 `Cache-Control: no-store`。错误统一返回 `{ "error": "中文说明" }`，部分带 `code` 或额外字段。

## 1. 智考中心 `/api/exam`

代码：`server/routes/exam.js`、`server/exam-types.js`。管理端接口都在 `/api/exam/admin/*`，需要管理员（`needAdmin`）。

### 考试类型与周期

| `examType` | 中文 | 周期 |
| --- | --- | --- |
| `intern` | 实习考 | 不分期 |
| `weekly` | 周考 | ISO 周，如 `2026-W48`（周一为一周开始，跨年周按 ISO 归属年） |
| `monthly` | 月考 | 自然月，如 `2026-11` |
| `quarterly` | 季度考 | 如 `2026-Q4` |
| `probation` | 转正考 | 不分期 |
| `special` | 专项考 | 不分期 |
| `mock` | 模拟考 | 不分期；**不计入**个人平均得分率与趋势 |
| `other` | 其他 | 不分期 |

`exams.period` 由 `examType + examDate` 推导并在新建 / 编辑时重新计算，客户端不能直接写。要改类型表，只改 `server/exam-types.js` 里的 `EXAM_TYPES`；前端有一份兜底拷贝（`public/js/exam.js` 的 `FALLBACK_TYPES`），后端没返回类型表时才用。

### 考试对象

`GET /list`、`POST/PATCH /admin/exams` 等返回的 `exam` 都由 `examDto()` 生成：

```jsonc
{
  "id": 7, "title": "第 48 周周考",
  "examType": "weekly", "examTypeLabel": "周考",
  "period": "2026-W48", "periodLabel": "2026 年第 48 周",
  "term": "2026 秋季", "examDate": "2026-11-27", "description": "",
  "status": "published",          // draft | published
  "showRank": true,
  "version": 3,                    // 乐观锁版本，每次 PATCH +1
  "createdAt": 0, "updatedAt": 0
}
```

### 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/me` | 个人概览：`stats`（场次 / 平均得分率 / 错题）、`byType[]`（每个类型的场次、均值、最佳、最近、`delta`）、`trends[]`（含 `examType`） |
| GET | `/list?type=weekly` | 考试列表（普通用户只看已发布）。返回 `exams`、`examTypes`、`typeCounts`；`type` 非法返回 400 |
| GET | `/exams/:id/report` | 成绩报告，含 `exam`（`examDto`）、`typeHistory`（同类型最近 8 次，含本场）、雷达、诊断 |
| GET | `/mistakes?type=` | 错题本，可按考试类型筛；条目带 `examType` |
| GET | `/admin/exam-types` | 类型表 |
| POST | `/admin/exams` | 新建，返回 `{ exam, warnings[] }`；同类型同周期已有考试时 `warnings` 有提醒（不拦截） |
| PATCH | `/admin/exams/:id` | 编辑。带 `version` 时做乐观锁，不一致返回 **409** `{ conflict: true, exam }`（`exam` 是最新版本） |
| POST | `/admin/exams/:id/clone` | 复制为下一期：科目与题目照搬，日期顺延（周 +7 天、月 +1 月并夹到月末、季度 +3 月），标题按周期生成，存为草稿，不带成绩与试卷。可选 body：`title`、`examDate` |
| DELETE | `/admin/exams/:id` | 删除考试及其成绩、试卷文件 |
| GET | `/admin/exams/:id/logs?userId=` | 成绩变更记录，最近 200 条 |
| PUT | `/admin/exams/:id/scores` | 单人录分；`POST .../scores/batch` 批量；`DELETE .../scores/:userId` 删除（写审计） |

AI 阅卷、扫描、试卷、成员与考号等其余 `admin` 接口本次没有改动，行为见 `server/routes/exam.js` 顶部注释。

### 校验规则（新建 / 编辑）

- `title` 2–100 字；`examType` 必须在类型表里；`examDate` 必须是真实的 `YYYY-MM-DD`（拒绝 `2026-02-30`），缺省为今天；`status` 只能 `draft` / `published`。
- 科目 1–20 个，**科目名不区分大小写不能重复**；同一科目内**题号不能重复**；满分 1–1000。
- 编辑时调低科目满分，已录的超分成绩自动改成新满分。
- 所有 `:id` 路径参数用 `toId()` 解析，非正整数按“不存在”处理（404），不会触发 500。

### 成绩审计 `exam_score_logs`

`normalizeAndSaveScore()` 每次保存都会记一条（分数和缺考状态都没变的不记），`source` 取值：`manual`（单人录分）、`batch`（批量）、`ai`（AI 阅卷自动保存 / 确认）、`scan`（扫描阅卷）。删除成绩记 `action = delete`。随考试、考生删除而级联清理。

### 旧库升级

`server/db.js` 第一次给 `exams` 加 `exam_type` 列时，按标题猜类型（含“周考”→周考、“实习”→实习考……猜不到的归 `other`）并补周期，之后由管理员在界面上修正。这段只跑一次。

## 2. 开放平台与 SpacePay 中继

代码：`server/oauth.js`（授权、令牌、自省、已授权应用）、`server/payments.js`（中继）。面向接入方的说明见 `/docs/oauth`、`/docs/tokens`、`/docs/webhooks#relay`、`/docs/errors`。

### 数据表

| 表 | 用途 |
| --- | --- |
| `oauth_clients` | 应用。新增列：`webhook_url`（应用接收转发的地址）、`webhook_secret`（平台→应用签名密钥 `gs_whsec_…`）、`spacepay_secret`（应用在 SpacePay 后台的 `whsec_…`，用来验 SpacePay 的签名） |
| `oauth_tokens` | 令牌。新增列：`family_id`（同一次授权的令牌家族，重放检测用）、`code_id`（签发它的授权码，授权码重放时回溯撤销） |
| `pay_events` | 已收到的 SpacePay 投递，主键 `(client_id, delivery_id)`，去重用，保留 90 天 |
| `pay_orders` | 支付单快照，主键 `(client_id, payment_id)`。状态只进不退：`CREATED < EXPIRED/CANCELED/FAILED < SUCCEEDED < PARTIALLY_REFUNDED < REFUNDED`；金额首次写入后不可变；退款额取最大值 |
| `pay_outbox` | 待转发给应用的事件。`pending` → `delivered` / `failed`，保留 30 天 |

### 令牌行为速查

| 场景 | 结果 |
| --- | --- |
| refresh token 第二次使用 | `refresh_used` 条件更新失败 → `revokeFamily(family_id)`，`invalid_grant` |
| 授权码第二次使用 | 删除 `code_id` 对应的所有令牌家族，`invalid_grant` |
| refresh 的 `client_id` 与签发应用不符 | `invalid_grant`（不透露令牌属于谁） |
| 刷新时 `scope` 超出原授权 | `invalid_scope` |
| 用户被封禁 / 应用停用 | `userinfo`、`introspect` 视为无效；换令牌 `invalid_grant` |
| 撤销 refresh token | 整个家族下线；撤销 access token 只让它过期 |

同意页 CSRF 令牌 = `HMAC(站点密钥, "oauth-consent|" + sha256(会话 cookie) + "|" + client_id)`，换会话或换应用都会失效。

### 中继数据流

```
SpacePay ──POST /oauth/spacepay/webhook/:client_id──► 平台
   验签（X-SpacePay-Signature，应用的 spacepay_secret，±300s）
   去重（X-SpacePay-Delivery，缺省用事件 id） → pay_events
   落库（状态单调、金额不可变、解析 metadata.gs_user_id） → pay_orders
   写 outbox → pay_outbox（同一事务内）
   立即触发一次投递，之后每 20 秒扫一轮到期事件
平台 ──POST webhook_url（X-GS-Event / X-GS-Delivery / X-GS-Signature）──► 应用
   10 秒超时、不跟随重定向；失败按 1m / 5m / 30m / 2h / 6h 重试，共 6 次
```

处理 SpacePay 请求的返回值：签名错 / 事件格式错 / 金额不一致 / 应用未配置分别返回 400 / 400 / 409 / 404，SpacePay 对非 2xx 都会按自己的节奏重投，这些要靠改配置或数据解决，不是等重试能好的。不认识的事件类型只记 `pay_events` 并返回 200，避免无意义重试。

### 运维注意

- `spacepay_secret` 和 `webhook_secret` 以**明文**存在 `oauth_clients`（HMAC 必须用到原值，和 TOTP 密钥同一类处理）。数据库文件的访问权限要和备份策略一起管好。
- `webhook_url` 只校验协议（生产必须 HTTPS），**不拦截内网地址**。它只能由服务器上的管理员通过 `scripts/create-app.mjs` 设置，所以风险可控；将来若开放给应用自助配置，必须先加内网地址过滤。
- outbox 投递用进程内锁防并发，**单实例部署**才安全；若水平扩容，要改成数据库行级领取。
- 配置命令：`node scripts/create-app.mjs webhook <client_id> --spacepay-secret whsec_… --webhook-url https://… [--rotate]`；`list` 会显示每个应用的回调路径和转发目标。

## 3. GS 仓库枪战 `/api/game` 与 WebSocket

代码：`server/routes/game.js`、`server/game/economy.js`、`server/game/index.js`、`server/game/room.js`；目录与奖励规则在 `public/game/js/cosmetics.js`（**客户端与服务器共用同一份，价格以服务器为准**）。

### HTTP 接口

| 方法 | 路径 | 登录 | 说明 |
| --- | --- | --- | --- |
| GET | `/catalog` | 否 | 栏位、商品、奖励规则（缓存 5 分钟） |
| GET | `/leaderboard` | 否 | 对战胜场榜前 20（封禁用户不上榜） |
| GET | `/me` | 否 | 未登录 `{ user: null }`；登录返回 `profile`：余额、已拥有、当前装备、签到状态、今日对局金币、战绩 |
| GET | `/ledger?limit=` | 是 | 金币流水，最多 100 条 |
| POST | `/checkin` | 是 | 每日签到（北京时间换日）；已签返回 409 |
| POST | `/buy` `{itemId}` | 是 | 购买；404 不存在、409 余额不足 / 已拥有 |
| POST | `/equip` `{slot,itemId}` | 是 | 装备；403 未拥有、400 栏位不匹配 |

购买、签到、装备限流每 IP 每分钟 40 次。

### 经济规则

金币只能靠游戏获得，**不能充值**，也不接 SpacePay。数值以 `REWARDS` 为准：

| 项目 | 对战 | 练习赛 |
| --- | --- | --- |
| 参与 | +10 | +2 |
| 每击杀 | +4 | +1 |
| 胜利 | +30（对手中途离开时减半） | +8 |

- 对局有效时长（从 `live` 开始算）不足 45 秒：不发币，也不计战绩。
- 同一账号占据两个座位（自己开两个窗口）：不发币，不计战绩。
- 每天（北京时间）对局金币上限 800；达到上限后仍记 0 币流水，用作“这局已结算”标记。
- 签到 +50，连续每多一天 +10，最多额外 +50。
- 结算幂等键：`match:<房间码>:<房间创建时间>:<局序号>:<userId>`，唯一索引保证同一局不会发两次；`game_wallets.balance` 有 `CHECK (balance >= 0)`；加减币和流水在 `BEGIN IMMEDIATE` 事务里完成。
- 要加商品：在 `cosmetics.js` 的 `COSMETICS` 里加一项即可，客户端商店、服务端校验、装备逻辑都读这份目录。已发布的商品不要改 `id`（库存按 id 记）；下架的商品，玩家已拥有但装备时会回落到默认。

### WebSocket 新增消息（`PROTOCOL_VERSION` 不变，字段均向后兼容）

服务器在升级请求里读同源的 `gs_session` cookie 认人，无效或缺失一律按游客处理。

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| S→C | `welcome` 新增 `account`（`username`、`displayName`、`coins`）和 `loadout` | 游客为 `account: null`；登录玩家的 `name` 取账号昵称 |
| S→C | `name-ok` 带 `locked: true` | 登录玩家改名无效 |
| C→S | `loadout` | 在商店换了装备后发，服务器从数据库**重新读取**，不信任客户端传来的物品 |
| S→C | `loadout` | 当前生效的装备 |
| S→C | `room` 的 `seats[]` 新增 `account`、`title`、`outfit` | 房间里的 ✓、称号和对手作战服 |
| S→C | `reward` | 对局结束后单发给有账号的座位：`coins`、`capped`、`balance`、`breakdown[]`、`tooShort` |

会话（`session.userId`）与账号绑定：换账号或登出后不能用旧的会话 id 续上别人的座位。

### 数据表

`game_wallets`（余额、签到、装备）、`game_ledger`（流水，`(user_id, ref)` 唯一）、`game_inventory`（拥有的物品）、`game_stats`（战绩，榜单用）。账号删除时级联清理。

## 4. 测试

`npm test` 跑 `test/*.test.js`：

| 文件 | 覆盖 |
| --- | --- |
| `exam.test.js` | 智考中心既有流程：考号、成绩、试卷、错题、AI 阅卷 |
| `exam-types.test.js` | 类型与周期推导（含跨年周、月末）、校验、乐观锁、复制下一期、审计、分类型统计 |
| `oauth.test.js` | 授权码 + PKCE 主流程、refresh 轮换 |
| `oauth-hardening.test.js` | 跨应用刷新、refresh / 授权码重放、CSRF、`prompt=none`、自省、撤销、已授权应用；SpacePay 验签 / 去重 / 状态单调 / 金额篡改 / 转发签名 / 重试 / 查单 / 结果页 |
| `game.test.js` | 游戏入口、房间、移动、开镜、机器人接管 |
| `game-economy.test.js` | 签到、购买、装备、结算规则、幂等、每日上限、WebSocket 账号识别与奖励 |
