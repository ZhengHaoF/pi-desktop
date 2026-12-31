# Relay VPS 部署指南（pm2）

> **面向用户的从零部署教程见 [relay-tutorial.md](relay-tutorial.md)**（含 Release 下载、systemd、TLS/wss 与故障排查）。
> 本文是维护者的运维速记，绑定当前实际部署的机器与环境。

> 以北京腾讯云 `82.156.168.149`（ssh 别名 `tencent-bj`，Ubuntu 26.04 / Node 22 / pm2 7）为例。
> 产物是单文件，服务器不需要仓库和 node_modules。
> CI 发布：打 `v*` tag 后 `release-mobile-relay` job 会把 `pi-relay-<version>.mjs` 与 APK 一起放进 draft release。

## GitHub Actions 发布 secrets（一次性配置）

打 tag 前先在 GitHub 仓库 → Settings → Secrets and variables → Actions 配置 4 个 secret：

| Secret | 值 | 说明 |
|---|---|---|
| `ANDROID_KEYSTORE_BASE64` | `scratch/keystore/keystore.base64` 文件内容 | 发布 keystore（base64） |
| `ANDROID_KEYSTORE_PASSWORD` | `scratch/keystore/password.txt` 内容 | keystore 口令 |
| `ANDROID_KEY_ALIAS` | `pi-remote` | 别名固定 |
| `ANDROID_KEY_PASSWORD` | 同 `ANDROID_KEYSTORE_PASSWORD` | key 口令（与 store 相同） |

> ⚠️ `scratch/keystore/` 整个目录已被 gitignore（jks + password + base64），**务必自行另存备份**（密码管理器/离线盘）。keystore 丢失后无法为已发布应用续签名升级。
> 本地无这些 env 时，release 构建自动回退 debug 签名（`flutter run --release` 不受影响）。


## 产物

```bash
node scripts/build-relay.mjs   # → out/relay/relay.mjs（约 150KB，含 ws）
```

## 部署

```bash
ssh tencent-bj "mkdir -p ~/pi-relay/data"
scp out/relay/relay.mjs tencent-bj:~/pi-relay/relay.mjs
```

`~/pi-relay/ecosystem.config.cjs`：

```js
// pi-desktop remote-control relay (Step 1 pairing + Step 2 E2EE enforced).
// Defaults are fail-closed: RELAY_CIPHER_REQUIRED=true, RELAY_PAIRING_REQUIRED=true.
// Do NOT set RELAY_ALLOW_PLAINTEXT_PUBLIC on this box.
module.exports = {
  apps: [{
    name: "pi-relay",
    script: "/home/ubuntu/pi-relay/relay.mjs",
    env: {
      RELAY_PORT: "8788",
      RELAY_STATE_PATH: "/home/ubuntu/pi-relay/data/relay-pairings.json",
      RELAY_DEBUG_LOG: "/home/ubuntu/pi-relay/data/relay-debug.log",
      // 可选：客户端心跳间隔（默认 30_000ms）。失联客户端（离开 WiFi、
      // 进程被杀）在一个周期后被 terminate，不再有幽灵"在线"设备。
      // RELAY_HEARTBEAT_MS: "30000",
    },
    max_memory_restart: "300M",
    time: true,
  }],
};
```

```bash
pm2 start ~/pi-relay/ecosystem.config.cjs
pm2 save
pm2 startup systemd -u ubuntu --hp /home/ubuntu   # 按输出执行一次 sudo 命令
```

## 端口与防火墙

- 默认 **8788**（8787/8443 被该机原有面板服务占用）
- ufw：`sudo ufw allow 8788/tcp`
- **腾讯云控制台安全组**：入站放行 TCP 8788（CLI 不可达，必须控制台操作）

## 验证

```bash
curl http://127.0.0.1:8788/healthz
# {"ok":true,"hosts":0,"devices":0,"cipherRequired":true}
curl -m 8 http://82.156.168.149:8788/healthz   # 从任意外网机器测
```

`cipherRequired:true` 确认强制 E2EE 生效；未设任何 `RELAY_ALLOW_PLAINTEXT_PUBLIC` 时配置为 fail-closed（config.ts 强制校验）。

## 排障日志（RELAY_DEBUG_LOG）

配对失败时（手机提示「配对失败…（pairing token rejected）」，或卡在 `pairing required`），先看这份 JSONL 日志：

```bash
# 桌面局域网 relay：默认已开启，文件在 app 的 userData 下
#   Windows: %APPDATA%\<app>\relay-debug.log
# VPS/自建 relay：显式指定路径才开启
export RELAY_DEBUG_LOG=/home/ubuntu/pi-relay/data/relay-debug.log
```

记录的是**判定结果**，不是内容：不含 token/secret 明文（只有 10 位 SHA-256 摘要，可用来把 `pair.create` 与 `device.hello` 对上），不含任何会话数据。

| event | 关键字段 | 用途 |
| --- | --- | --- |
| `relay.start` | `bindingsLoaded`, `statePath` | relay 启动时加载了几条绑定（0 = 状态文件不在/路径变了） |
| `host.hello` | `hostId`, `declaredHostId` | PC 的 gateway 实际用了哪个 hostId 上线 |
| `pair.create` | `hostId`, `tokenDigest` | 二维码里的 token 是谁签发的 |
| `device.hello` | `hasPairingToken`, `tokenVerdict`, `credentialVerdict`（`ok` / `no-binding` / `secret-mismatch`）, `bindingHostIds`, `onlineHostIds` | 一次失败的完整归因 |
| `hello.reject` | `code`, `reason` | 被拒的关闭码与原因 |
| `pair.unbind` / `pair.revoke` | `deviceId`, `hostId`, `removed`/`revoked` | 谁解绑/撤销了什么 |

判读速查：

- `tokenVerdict: "unknown pairing token"` → 这个 token 不是**当前这个 relay 进程**签发的（换过 relay、端口/机器不同，或 relay 重启过——待配对 token 只在内存里，只有设备绑定会落盘）。
- `tokenVerdict: "pairing consumed"` → 手机在重放一个已经用掉的一次性 token；同一个 `pairingTokenDigest` 能在 `pair.create` 里找到就是这种情况。手机端在 hello_ack 后不再重放 token（2026-11 起）；见到这条且手机仍在重放，说明手机端是旧版本，重新扫码即可。
- 重配对（re-pair）采用**确认后生效**：新签发的凭证在手机首次使用前以 pending 态暂存，期间**旧凭证一直可用**——配对 ack 丢失不会再把已配对的手机锁死；手机拿新凭证连上的一次即完成轮换，旧凭证随之作废。
- `credentialVerdict: "no-binding"` + `bindingHostIds: []` → relay 侧没有这台设备的绑定（`statePath` 不对/被清）；`bindingHostIds` 里有别的 hostId → 手机寻址的 PC 身份变了（多 PC 或重装后 hostId 重新生成）。
- `credentialVerdict: "secret-mismatch"` → 绑定存在但凭证不对（手机端 `remote.deviceSecret.*` 与本 relay 的 secret 不是同一份）。
- `onlineHostIds: []` + `device.hello` 被拒 → 顺带说明 PC 的 gateway 根本没连上这个 relay，光修配对也拉不到数据。

日志写入是 best-effort：超过 4 MB 轮转成 `relay-debug.log.1`，任何 I/O 错误都会让它自我禁用，绝不影响 relay 服务。

## 客户端接入

1. 桌面：设置 → 消息渠道 → 自建托管 → 切「自定义 Relay」→ `ws://82.156.168.149:8788/ws`
2. 手机：桌面设置卡片生成**配对二维码**扫码（公网 relay 强制配对，凭证签发后持久在服务器 `relay-pairings.json`，重连免扫码）

## 升级

```bash
node scripts/build-relay.mjs && scp out/relay/relay.mjs tencent-bj:~/pi-relay/relay.mjs
ssh tencent-bj "pm2 restart pi-relay"
```

## 已知限制

- 传输层是 `ws://` 明文（消息内容有 E2EE 保护；重连 hello 的 deviceSecret 一瞬明文过网）。长期公网使用建议加域名 + nginx/Caddy 终结 TLS → `wss://`
- 服务器重启后主机目录（离线 host 记录）为内存态，需 host 重新上线后恢复

## 官方账号与 QQ 邮箱 SMTP 部署配置

> 协议与接口定义见 [official-account-contract.md](official-account-contract.md)。
> 官方账号模式是**可选**的：不设 `RELAY_AUTH_ENABLED` 时 relay 行为与之前完全一致（局域网 / 自定义配对码模式不受影响）。

### 1. 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `RELAY_AUTH_ENABLED` | `false` | 打开官方账号（SQLite 帐号库 + `/v1/*` HTTP API + WS `auth.deviceToken` 鉴权） |
| `RELAY_AUTH_REQUIRED` | `false` | `true` 时 WS `hello` 不带 `auth.deviceToken` 直接 4003；同一台 relay 仍可同时服务旧版配对客户端（保持默认 `false`） |
| `RELAY_AUTH_DB_PATH` | `<RELAY_STATE_PATH 目录>/accounts.sqlite` | SQLite 数据库路径（WAL 模式，自动建目录） |
| `RELAY_PUBLIC_URL` | `http://localhost:<RELAY_PORT>` | 验证 / 重置邮件里的链接前缀，公网部署必须填 `https://relay.example.com` |
| `RELAY_MAX_DEVICES_PER_USER` | `16` | 单账号非撤销设备上限（与 `PEER_PLANE_MAX_PEERS` 对齐） |
| `RELAY_ACCESS_TOKEN_TTL_MS` | `3600000` | accessToken 有效期（内存态，进程重启后需重新登录/刷新） |
| `RELAY_REFRESH_TOKEN_TTL_MS` | `2592000000` | refreshToken 有效期（30 天，用一次换一个） |
| `RELAY_EMAIL_TOKEN_TTL_MS` | `86400000` | 验证 / 重置邮件 token 有效期（24 小时） |
| `RELAY_ADMIN_TOKEN` | 空 | 管理后台 Bearer token。**不设则 `/admin` 与 `/v1/admin/*` 全部 404**（整个后台不存在） |
| `SMTP_HOST` | 空 | 不设则注册接口返回 `503 mailer_unavailable` |
| `SMTP_PORT` | `465` | QQ 邮箱用 465（隐式 TLS）；587 走 STARTTLS |
| `SMTP_SECURE` | `SMTP_PORT === 465` | `true` 首字节即 TLS |
| `SMTP_USER` | 空 | SMTP 登录账号 |
| `SMTP_PASS` | 空 | SMTP 授权码（**绝不能提交进仓库**） |
| `SMTP_FROM` | `SMTP_USER` | 发件人地址（QQ 邮箱要求与登录账号一致） |
| `SMTP_MAX_PER_HOUR` | `60` | relay 全局每小时成功发信上限（所有账号合计，小时级滚动窗口） |
| `SMTP_MAX_PER_DAY` | `300` | relay 全局 24 小时成功发信上限 |

### 2. QQ 邮箱授权码（不写进仓库）

1. QQ 邮箱网页版 → 设置 → 账号 → 「POP3/IMAP/SMTP…服务」→ 开启 **SMTP 服务**；
2. 按提示生成**授权码**（不是 QQ 登录密码，形如 16 位字母串）；
3. 授权码只通过部署机的环境变量注入（pm2 `ecosystem.config.cjs` / systemd `Environment=` / shell `export`），仓库、文档、聊天记录里都不要出现真实值。

### 3. ecosystem.config.cjs 示例

```js
module.exports = {
  apps: [{
    name: "pi-relay",
    script: "/home/ubuntu/pi-relay/relay.mjs",
    env: {
      RELAY_PORT: "8788",
      RELAY_STATE_PATH: "/home/ubuntu/pi-relay/data/relay-pairings.json",
      RELAY_DEBUG_LOG: "/home/ubuntu/pi-relay/data/relay-debug.log",

      // 官方账号
      RELAY_AUTH_ENABLED: "true",
      // 仍允许旧版配对客户端同机共存；只服务官方客户端时可改 true
      RELAY_AUTH_REQUIRED: "false",
      RELAY_AUTH_DB_PATH: "/home/ubuntu/pi-relay/data/accounts.sqlite",
      RELAY_PUBLIC_URL: "https://relay.example.com",

      // QQ 邮箱 SMTP（465 隐式 TLS）。真实值只放在部署机上。
      SMTP_HOST: "smtp.qq.com",
      SMTP_PORT: "465",
      SMTP_SECURE: "true",
      SMTP_USER: "",
      SMTP_PASS: "",
      SMTP_FROM: "",
    },
    max_memory_restart: "300M",
    time: true,
  }],
};
```

```bash
pm2 restart pi-relay --update-env
curl -s http://127.0.0.1:8788/healthz
# {"ok":true,...,"authEnabled":true,"authRequired":false,"mailerEnabled":true}
```

`mailerEnabled:false` 表示 `SMTP_HOST` 没生效——注册接口会返回 `503 mailer_unavailable`，已有账号的登录不受影响。

### 4. 部署自检

```bash
# 1) 注册：201 + verificationRequired:true（同时应收到验证邮件）
curl -s -X POST https://relay.example.com/v1/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"user@example.com","password":"change-me-please"}'

# 2) 未验证登录必须被拒：403 email_not_verified
curl -s -X POST https://relay.example.com/v1/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"user@example.com","password":"change-me-please","deviceId":"host-demo","role":"host","e2eePub":"<base64url 32 字节 X25519 公钥>"}'

# 3) 点邮件里的链接（或机器上 curl 链接）后登录：200 + access/refresh/deviceToken
# 4) CORS 预检：204
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS https://relay.example.com/v1/auth/login
```

- 邮件里的 `GET /verify-email?token=...` 在浏览器打开即可验证（返回 HTML 页面）。
- 账号数据在 `accounts.sqlite`（+ `-wal` / `-shm`）：备份时把三个文件一起复制，或先 `pm2 stop` 再拷贝。
- WS 关闭码 `4003` 且 reason 为 `device revoked` / `password reset` / `account deleted` / `logged out` 是**终态**：客户端必须停止自动重连并回到登录页。
- 反向代理只需转发 HTTP 与 WebSocket（`/ws`），`/v1/*`、`/verify-email` 与普通 HTTP 同源；`RELAY_PUBLIC_URL` 必须是用户浏览器可访问的地址，否则邮件链接不可用。

### 5. 管理后台（可选，`RELAY_ADMIN_TOKEN`）

后台是**可选且默认关闭**的：不设 `RELAY_ADMIN_TOKEN` 时 `/admin` 与 `/v1/admin/*` 一律返回 `404`，攻击面不存在。启用只需在部署机注入一个随机长 token（不要写进仓库/文档）：

```bash
# 生成一个 token（只存在部署机的环境变量里）
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

```js
// ecosystem.config.cjs（env 里追加）
RELAY_ADMIN_TOKEN: "<部署机环境变量，不提交>",
SMTP_MAX_PER_HOUR: "60",
SMTP_MAX_PER_DAY: "300",
```

行为与接口：

- `GET /admin`（或 `/admin/`）：返回后台 HTML 页面，带严格 CSP（`default-src 'self'`、`frame-ancestors 'none'`）、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；页面本身不含 token，需在页面里粘贴 token。
- `/v1/admin/*` 全部需要 `Authorization: Bearer <RELAY_ADMIN_TOKEN>`：服务端用 SHA-256 + `timingSafeEqual` 比较；同一 IP 15 分钟内失败 10 次后返回 `429 rate_limited`（成功前不泄露 token 是否正确）。
- 读接口：`GET /v1/admin/overview`（用户/设备/会话/SMTP 配额计数）、`GET /v1/admin/users?search=&filter=all|verified|unverified|disabled&limit=50&offset=0`、`GET /v1/admin/users/:userId`、`GET /v1/admin/audit?limit=100`。
- 写接口：`POST /v1/admin/users/:userId/{verify,disable,enable,kick}`、`DELETE /v1/admin/users/:userId`、`POST /v1/admin/users/:userId/devices/:deviceId/revoke`、`POST /v1/admin/prune`。
- 封禁（disable）= `disabled_at` + 撤销全部设备/refresh session/access token + 用 WS 关闭码 `4003 reason=account disabled` 踢下线；之后该账号登录返回 `403 account_disabled`、刷新返回 `401`、WS hello 返回 `4003`。`enable` 只清除封禁状态，不恢复已撤销的设备（需重新登录）。
- 每次管理动作（verify/disable/enable/kick/revoke/delete/prune）写入 `admin_audit` 表：action、target、detail、actor IP、created_at。客户端 IP 取自 nginx 的 `x-real-ip`（或 `x-forwarded-for` 第一段），因此反代必须设置这两个头之一，否则审计里看到的是 nginx 的 127.0.0.1。
- `/healthz` 增加 `adminEnabled` 字段，便于确认 token 是否生效。

```bash
# 自检（token 用环境变量传入，不要写进 shell 历史/仓库）
curl -s -H "authorization: Bearer $RELAY_ADMIN_TOKEN" https://relay.example.com/v1/admin/overview
curl -s -H "authorization: Bearer $RELAY_ADMIN_TOKEN" "https://relay.example.com/v1/admin/users?filter=disabled"
curl -s -X POST -H "authorization: Bearer $RELAY_ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"reason":"spam"}' \
  https://relay.example.com/v1/admin/users/<userId>/disable
```

SMTP 配额是 relay 全局的（不分账号），超过上限时发信在建连前就被拒绝：注册会回滚未验证用户并返回 `503 mailer_unavailable`，重发/新设备提醒只是跳过；计数见 `GET /v1/admin/overview` 的 `smtp` 字段。
