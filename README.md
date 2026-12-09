# GoutouStdio 官网

GoutouStdio 小组官方网站，部署在 FadeHost，域名 [goutoustdio.top](https://goutoustdio.top)。

站点页面在 `public/`（HTML + CSS + JS，动画用本地 GSAP / Lenis），`server/` 是 Node.js 后端（Express 5），提供账户系统。

## 账户系统

界面参照 GitHub Primer（Box / Subhead / NavList / Label / Timeline 等），样式在 `public/css/auth.css`。

- **账号**：注册、登录、邮箱验证、找回密码、改邮箱、注销；资料（昵称、简介）与公开主页 `/u/用户名`。
- **安全**：scrypt 密码哈希；HttpOnly 会话 cookie（库里只存 sha256）；写请求校验 Origin；接口限流；CSP。
  敏感操作需 10 分钟内确认过密码（sudo 模式）；密码 / 两步验证 / 通行密钥变动会发安全提醒邮件。
- **两步验证**：TOTP（otplib）+ 10 个一次性恢复码，带重放保护。
- **通行密钥**：WebAuthn / Passkey（SimpleWebAuthn），可发现凭据，免用户名一键登录。
- **登录设备**：查看并下线其他设备。
- **评论**：项目页底部讨论区，支持一层回复、点赞，回复会邮件提醒（可退订）。
- **问题反馈**：`/support` 工单，用户提交与跟进，管理员回复和改状态，双方邮件提醒。
- **邮件订阅**：PySpOS / SpaceOS 版本更新、站点公告、评论回复；每封邮件带签名的一键退订链接。
- **管理后台**：`/admin`，概览统计、用户搜索与封禁、评论审核、工单、群发版本更新通知。封禁支持多段理由、最终决定（不再审核申诉）、申诉链接和邮件通知；被封禁用户登录时会看到封禁页，理由、参考编号和申诉入口都在里面。
- 管理员 = 邮箱等于 `ADMIN_EMAIL` 且已验证的账号。

后端在 `server/`：`routes/` 下按领域拆分（auth、mfa、account、comments、tickets、admin）。
数据存 SQLite（Node 内置 `node:sqlite`，需要 Node ≥ 22.13），文件在 `DATA_DIR`；FadeHost 上应设为 `/data/storage`，代码目录每次部署都会被重置。

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `PORT` | 监听端口，默认 8080 |
| `NODE_ENV=production` | 打开 cookie 的 `Secure` |
| `SITE_URL` | 站点地址，用于邮件链接；通行密钥的 RP ID 也取它的域名，所以只在这个域名下可用 |
| `DATA_DIR` | SQLite 文件目录 |
| `ADMIN_EMAIL` | 用这个邮箱注册的账号自动成为管理员 |
| `MAIL_SMTP_HOST` `MAIL_SMTP_PORT` `MAIL_SMTP_SECURE` `MAIL_SMTP_USER` `MAIL_SMTP_PASS` `MAIL_FROM` | SMTP；不配置则只在日志里打印链接 |

本地运行：`npm install && npm start`。

## 开放平台

给游戏 / 第三方应用的接入能力，文档在 `/docs`（`public/docs/`，无构建步骤，侧栏由 `docs.js` 生成）。

- **账号登录**：OAuth 2.0 授权码 + PKCE，端点在 `/oauth/*`（`server/oauth.js`）。公共客户端无密钥，机密客户端用 `--secret` 创建。授权页由服务端渲染，未登录先去登录页，登录后自动回来。
- **注册应用**：`npm run app:create -- --name "我的游戏" --redirect https://game.example/oauth/callback`，`node scripts/create-app.mjs list` 查看；已有应用补 SpacePay 回调用 `node scripts/create-app.mjs webhook <client_id> …`。数据落在 `oauth_clients` / `oauth_codes` / `oauth_tokens` / `oauth_consents` 四张表，中继另有 `pay_events` / `pay_orders` / `pay_outbox`。
- **充值**：不在本站收款，直接用 SpacePay 商户 API（`pay.goutoustdio.top`），文档里讲清楚了商品配置、幂等、二维码付款页和 Webhook 验签。
- **示例**：`examples/game/` 是一个零依赖 Node 小游戏，登录 + 客户端商品配置 + 扫码付款页 + 回调发货，`node examples/game/server.mjs` 直接跑。

- **安全加固**（参照 RFC 9700）：refresh token 绑定应用、被重放时整条令牌家族作废；授权码重放会撤销它签发的令牌；同意页带会话绑定的 CSRF 令牌；授权响应带 `iss`（RFC 9207）；支持 `prompt=none`；新增令牌自省 `/oauth/introspect`（RFC 7662）。玩家可在「账号 → 已授权应用」查看并撤销授权。
- **SpacePay 回调中继**：SpacePay 的 Webhook 可以直接填 `/oauth/spacepay/webhook/<client_id>`。平台用应用登记的 `whsec_…` 验签（5 分钟时间窗）、按投递 id 去重、支付单状态只进不退、金额防篡改，再用平台密钥签名转发到应用的 `webhook_url`（outbox 持久化，失败按 1m/5m/30m/2h/6h 重试）。另有机密客户端查单 `GET /oauth/payments/:reference` 和付款结果页 `/oauth/pay/return`。代码在 `server/payments.js`，配置用 `node scripts/create-app.mjs webhook <client_id> --spacepay-secret … --webhook-url …`。

文档页：`/docs`、`/docs/oauth`、`/docs/tokens`、`/docs/recharge`、`/docs/webhooks`、`/docs/errors`、`/docs/example`。

站内后端接口与数据（智考中心类型与周期、中继数据流、游戏金币规则与 WebSocket 新增消息、运维注意事项）见 [`docs/internal-api.md`](docs/internal-api.md)。

测试：`npm test`（智考、OAuth 加固与 SpacePay 中继、游戏经济、既有流程与文档路由，各文件覆盖范围见 internal-api 的“测试”一节）。

## 智考中心（/exam）

员工内部考试：4 位考号、成绩报告与诊断、扫描答卷 + AI 阅卷、错题本、考务后台。

- **考试类型**：实习考 / 周考 / 月考 / 季度考 / 转正考 / 专项考 / 模拟考 / 其他（`server/exam-types.js`）。周考按 ISO 周、月考按自然月、季度考按季度自动归期（`exams.period`），同类型同周期重复会提醒。
- **按类型看成绩**：报告页顶部是“我的分类型表现”（最近得分率、均值、最佳、较上次涨跌），类型筛选 chip，“近 N 次周考/月考”对比；模拟考不计入个人平均与趋势。错题本也能按类型筛。
- **考务**：考试列表按类型筛选 + 搜索；“复制为下一期”沿用科目与题目、日期顺延一个周期、标题按周期生成、存为草稿；“成绩变更记录”审计每次改分（手动 / 批量 / AI / 扫描）与删除。
- **健壮性**：日期必须是真实的 `YYYY-MM-DD`；类型 / 状态白名单校验；同场考试科目与题号不能重复；编辑带 `version` 乐观锁，被别人改过返回 409；调低满分时已录成绩自动夹住；非法 ID 返回 404 而不是 500；上传落库失败会清理孤儿文件。
- **界面**：参照 Linear / Vercel 工作台与 GitHub Primer 重做：顶部身份横幅 + 三个关键指标、带图标的分组导航、类型色条与徽章、溢出菜单收纳次要操作、数字统一无衬线等宽数字，浅色 / 深色 / 手机宽度都适配。

## 游戏：GS 仓库枪战（/game）

`/game` 是站内独立入口，一个浏览器里的 1v1 战术射击，桌面键鼠，核显可玩。

- **玩法**：1v1 死斗，先到 10 杀；步枪 / 手枪 / 狙击枪三把武器，右键开镜，R 换弹，1/2/3 换枪，Q 冲刺 / E 回溯 / F 侦测 / X 大招·超载（技能和大招充能见 `public/game/js/abilities.js`），Ctrl 蹲、Space 跳、Tab 计分板、Esc 暂停。
- **联机**：房间码邀请、快速匹配、单人练习（机器人）。服务器权威模拟 30Hz，快照 30Hz（增量编码：只发变了的字段，约 0.2~0.3KB 一份；客户端网络积压时跳过旧快照），客户端做预测 / 回放 / 插值 / 延迟补偿；断线保留席位 15 秒，重连自动续上，超时由机器人接管。
- **辅助**：小地图只显示可见或刚开过火的敌人；辅助拉枪（开镜/开火、目标可见且准星进入小角度气泡时轻微旋转拉枪 + 灵敏度减速）可在设置中选关闭 / 弱 / 标准 / 强。
- **低配**：低多边形 + 程序化材质（混凝土 / 木箱 / 金属），日光阴影一次烘焙，自适应渲染分辨率，不依赖外部模型和音频资源。
- **建模**：人物、枪和场景道具都在代码里程序化生成（`world.js` 的 `partsGeometry`）：倒角盒、多边形圆柱、低段数椭球按部件拼好后烘成一个带顶点色的网格，圆头盔、护肩护膝、圆柱四肢、圆枪管、八角护木、红点镜与狙击镜都不再是方块；木箱有边框木条、集装箱有压筋和角柱、立柱有底座柱头（只画不碰撞）。draw call 与改前相同（对手 7、手中枪 2、地图 5），对手约 2.8k 三角形、手中枪 0.7–1.3k、地图约 8.7k；画质选“低”时角色和枪自动换成约一半段数的版本。
- **开阔场地**：四周 7 米高墙在碰撞里原样保留（服务器判定、走位都不变），画面上换成 1.2 米矮墙加铁丝网围栏，能看到外面的集装箱堆场、龙门吊、仓库、道路、树和远山；立柱顶加了灯头。铁丝网是一张透明菱形贴图，远处靠 mipmap 自然变成一层薄灰；围栏外的箱子、仓库和吊车并进地图原有的 4 个材质网格，地面加树 1 个网格，远山 1 个网格（关雾、颜色直接烘成灰蓝的“假远景”），整张地图 8 次 draw call、约 1.8 万三角形。打在铁丝网上只出火花、不留弹孔。
- **音效**：全部用 Web Audio 实时合成，没有外部音频文件。新增卷积混响（程序生成的指数衰减脉冲响应）、远处枪声按距离变闷并带回声、敌人子弹擦身而过的“嗖”声、弹壳落地声、狙击枪拉栓、起跳与落地声、两层脚步声；环境音有一阵阵的风声、远处低频底噪、随机鸟叫、远处金属碰撞声和车辆经过，菜单里音量减半。
- **代码**：页面与客户端在 `public/game/`，规则/地图/移动共用 `public/game/js/shared.js`（服务器也 import 同一份），服务端在 `server/game/`，WebSocket 路径 `/ws/game`，入口在 `server/index.js` 的 `attachGameServer`。
- **依赖**：新增 `ws`。部署需要宿主支持 WebSocket 升级；FadeHost / Cloudflare 反代下可用，免费实例休眠导致断开时客户端会自动重连。
- **账号与金币**：大厅显示 GoutouStdio 账号卡片；WebSocket 握手读同源登录 cookie 认人，登录玩家用账号昵称（不能冒充他人），带 ✓ 与称号。金币只能靠玩：对战参与 +10、每杀 +4、胜利 +30，练习赛约 1/5，对局有效时长不足 45 秒不发，自己打自己不发，每天对局最多 800；每日签到 +50 起、连签递增。不能充值（本站不涉及商业活动）。
- **商店**：只卖外观不卖数值——武器涂装（自己可见）、作战服（对手看到）、准星颜色、称号。目录在 `public/game/js/cosmetics.js`（两端共用），经济逻辑在 `server/game/economy.js`：每次加减币都在事务里写流水，对局奖励带幂等键，余额有 `CHECK >= 0` 兜底。接口在 `/api/game/*`（目录、我的钱包、签到、购买、装备、流水、胜场榜）。
- **测试**：`test/game.test.js` 覆盖 HTTP 入口、房间/匹配、快照、移动、开镜/狙击与掉线机器人接管；`test/game-netcodec.test.js` 覆盖增量快照编解码、背压与流量；`test/game-economy.test.js` 覆盖签到、购买、装备、结算规则、幂等与每日上限、WebSocket 账号识别。

## 大文件说明

下载用的大文件（两个 Uinxed ISO、OTA 更新包 zip）和两张截图因为是二进制文件，没有放进这个仓库，相关链接指向原 PySpOS 仓库的 raw 地址：

- `Uinxed-x64-slim.iso`、`spaceos8/Uinxed-x64-slim.iso`
- `ota/PySpOS-*.zip`（`ota/version.json` 里的 `download_url` 也是）
- `spaceos8-minecraft.png`、`spaceos9/fastfetch.png`（页面里的两张截图）

`logo.png` 和 `spaceos9.png` 在原 docs 里没有被任何页面引用，也没有放进这个仓库。

如果以后想让本站完全自包含，把这些文件传进本仓库，再把链接改回相对路径即可。
