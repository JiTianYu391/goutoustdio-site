# Gnoth 桌面客户端

GoutouStdio 的 Gnoth 游戏平台桌面版：商店、游戏库、下载安装、启动、云存档、成就、排行榜、好友在线状态和激活码兑换。

这个分支（`gnoth-client`）只放客户端代码，不合并进网站主分支。网站上的 `/gnoth/download` 下载页直接链到这里的 GitHub Release。

## 技术选型

- **Tauri 2 + Rust**：不打包 Node，也不带一个完整的 Chromium。Windows 用系统自带的 WebView2，macOS 用 WKWebView，Linux 用 WebKitGTK，安装包只有几 MB。
- 界面是纯 HTML/CSS/JS（`ui/`），所有网络请求都由 Rust 后端发出，令牌不进网页。
- 令牌存在系统钥匙串（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service），没有钥匙串的环境退回到只有本人可读的文件。

## 对接的 Gnoth API

| 功能 | 接口 |
| --- | --- |
| 扫码 / 设备码登录 | `/oauth/device_authorization`、`/oauth/token`、`/oauth/revoke` |
| 商店、详情、DLC、评测、愿望单 | `/store/apps`、`/store/apps/:id`、`/store/apps/:id/reviews`、`/wishlist` |
| 领取、下单 | `/apps/:id/claim`、`/orders`（带 Idempotency-Key） |
| 游戏库 | `/library` |
| 下载安装 | `/apps/:id/channels`、`/apps/:id/builds/:id/manifest`、`/apps/:id/chunks/:sha256`、`/apps/:id/builds/:id/download` |
| 启动和时长 | `/tickets`、`/apps/:id/playtime/heartbeat`、`/presence` |
| 云存档 | `/apps/:id/cloud`（带版本号乐观锁，冲突时询问是否覆盖） |
| 成就、统计、排行榜 | `/apps/:id/achievements`、`/apps/:id/stats`、`/apps/:id/leaderboard/:key` |
| 好友和实时在线 | `/friends`、`/ws/gnoth` |
| 激活码 | `/keys/preview`、`/keys/redeem`、`/keys/history` |

下载两种格式都支持：

- `gnoth-wharf-v1`：按块下载，每块校验 SHA-256，本地已有的块直接复用，所以更新只下变化的部分。
- `gnoth-package-v1`：单个安装包，支持断点续传，校验整包 SHA-256，zip 自动解压。

启动游戏时会把这些环境变量交给游戏进程：`GNOTH_APP_ID`、`GNOTH_TICKET`（所有权票据）、`GNOTH_API_BASE`、`GNOTH_BUILD_ID`、`GNOTH_CHANNEL`。

网页可以用 `gnoth://store/<id>`、`gnoth://install/<id>`、`gnoth://run/<id>`、`gnoth://redeem?code=...` 唤起客户端；安装和启动会先弹窗确认。

## 本地开发

```bash
# Linux 需要：libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libdbus-1-dev
cargo install tauri-cli --version "^2" --locked
cd src-tauri
GNOTH_SERVER=http://127.0.0.1:8787 cargo tauri dev   # 连本地服务器
cargo tauri build --bundles deb                       # 打 Linux 安装包
```

## 发布

推送到 `gnoth-client` 分支时，GitHub Actions 会在 Windows、macOS、Linux 上各打一遍包，作为构建产物保存。推送 `gnoth-v*` 标签时会创建公开的 Release，文件名固定：

- `Gnoth-windows-x64-setup.exe`、`Gnoth-windows-x64.msi`
- `Gnoth-macos-universal.dmg`
- `Gnoth-linux-amd64.deb`、`Gnoth-linux-amd64.AppImage`

安装包目前没有代码签名：Windows 首次运行会出现 SmartScreen 提示，macOS 第一次打开时需要到“系统设置 › 隐私与安全性”里点“仍要打开”。
