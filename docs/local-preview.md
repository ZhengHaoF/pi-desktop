# 本地 HTML 预览（Agent + 内置 Browser）

状态：现行 · 更新：2026-12-13

范围：让 Agent 用内置 Browser 打开并检查本机静态页面或 dev server

相关代码：`src/main/browser/browser-network-policy.ts`、`src/main/browser/browser-tab-manager.ts`、`src/agent-host/managed-process/tools.ts`

Agent 不能用 `file://`，也不会自动获得 localhost 权限。要让它看到本地页面，需要同时满足两件事：

1. 有一个 HTTP server 提供页面；
2. Browser 打开两个默认关闭的权限开关。

这两件事是分开的：启用受管进程不代表 Browser 放行 localhost；反过来也一样。

## 1. Browser 权限

`Settings → Browser` 里打开：

- **Allow plain HTTP**：`http://127.0.0.1:8765/...` 使用的是明文 HTTP；
- **Allow private network and localhost**：`localhost` / `127.0.0.1` 属于私网目标。

两个都要开。只开第一个会得到 `PRIVATE_NETWORK_BLOCKED`；只开第二个仍然会得到 `NAVIGATION_BLOCKED`。

设置页的警告是准确的：明文 HTTP 存在降级风险，私网访问能触达本机服务；这不是沙箱。

Agent 不能自己改设置，只能请你打开。你在 Browser 里手动打开 localhost 时出现的 “Open private network website?” 对话框只对**你这次手动导航**生效，**不会**解除 Agent 导航的限制。

## 2. 启动预览服务器

受管进程在受支持的平台上默认开启（非沙箱，可在 `Settings → Managed processes` 手动关闭）。让 Agent 用：

```text
process_start
  command: "python -m http.server 8765 --bind 127.0.0.1"
  cwd: "D:\\work\\motola-models"
  kind: "server"
  waitFor: { "type": "loopback-url", "timeoutMs": 10000 }
```

如果 `waitFor` 没有在 10 秒内确认，继续用 `process_read` / `process_wait` 读日志和 cursor，不要改用阻塞 shell。

如果受管进程仍被禁用，`process_start` 会返回：

```text
PROCESS_FEATURE_DISABLED: Enable Managed Processes in Settings first
```

这时应让用户到设置里启用，**不要**用 PowerShell `Start-Process` 或 shell `&` 起服务器：它们不在 Pi 的生命周期里，无法从 Processes 面板停止，也会在会话结束后残留。

## 3. 打开与检查

权限和服务器都就绪后：

```text
browser_tab action="open" url="http://127.0.0.1:8765/demo-swiss.html"
browser_inspect tabId="..." screenshot.enabled=true
```

需要视觉证据时用 `browser_screenshot`；需要控制台/网络时用对应的 `browser_console` / `browser_network` 工具。检查完记得 `browser_tab action="close"`。

## 4. 清理

- 受管进程：`process_stop`（带 `processId` 和当前 `runId`）；
- Browser：关闭标签页；
- Docker：受管进程只管理 CLI 进程树，不管理容器。`docker run` 起的容器仍需 `docker ps` / `docker logs` / `docker stop` / `docker rm` 单独收尾。

## 5. 排错

| 错误 | 原因 | 处理 |
| --- | --- | --- |
| `NAVIGATION_BLOCKED: Plain HTTP navigation is disabled` | `Allow plain HTTP` 未开 | 打开该开关；如果是 localhost，同时打开私有网络开关 |
| `PRIVATE_NETWORK_BLOCKED` | `Allow private network and localhost` 未开 | 打开该开关；Agent 只能请你操作 |
| `PROCESS_FEATURE_DISABLED` | 受管进程未启用 | 到 Settings → Managed processes 启用，重启服务器 |
| `NAVIGATION_FAILED` / 连接被拒绝 | 服务器没启动、端口不对，或 bind 的不是 127.0.0.1 | 先用 `process_read` 或 `curl.exe` 检查端口和日志 |
| `PROCESS_PROJECT_UNTRUSTED` | 项目未受信任 | 在项目上确认信任后再启动 |

内置的文件查看器也有 HTML 预览，但它是给你看的 `app://preview/...` 页面，不在 Browser 工具的可导航协议里；Agent 要检查页面，仍然走上面的 HTTP + 两个 Browser 开关。
