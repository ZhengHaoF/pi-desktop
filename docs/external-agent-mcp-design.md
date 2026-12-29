# 外部 Agent MCP 接入设计（External-Agent）

- 状态：**Stage 1+2+3a+3b+4 已实现**（含会话创建、任务委派队列、自动批准、设置页卡片）；Stage 5 未动工
- 最后更新：2026-12-29
- 关联文档：[mesh-project-design.md](./mesh-project-design.md)（多机互联总规划）、`docs/remote-control-plan.md`（手机远程平面与 ApprovalBridge）

---

## 1. 背景与目标

让本机上的 Google Antigravity（及 Gemini CLI）能完整驱动 Pi Agent Desktop：在同一台机器上创建/读取/控制会话、委派长任务、读文件、跑进程，而不必靠 UI 自动化或往返复制粘贴。

现状事实（Stage 1 核查）：

- 合同 `src/contract/api.ts` 共约 204 个请求方法 + 27 个流主题，纯 TS 类型、无运行时 schema；新增方法只需加类型并在 `handlers.ts` 注册（`check:contract` 校验覆盖）。
- `agent.new` 已接受 `cwd / projectId / provider / modelId / toolNames / thinkingLevel / message`，外部委派建会话无需新合同。
- `ask_question` 走 extension-UI 通道，`ASK_QUESTION_TIMEOUT_MS` = 5 分钟（`src/agent-host/ask-tool.ts`）。
- 手机平面已通过 `remote/approval-bridge.ts` 镜像 ask/confirm 请求（桌面同显、先答先赢），本设计复用同一 pending 广播，不另起炉灶。
- Host 进程是 utilityProcess，RPC 合同在 `src/contract/`；远程控制（`RemoteControlController`）已有“配置默认关、状态回推”的成熟模式，本设计镜像它。

目标：一个**回环、token 鉴权、默认关闭**的 Streamable HTTP MCP 服务，内置 allowlist 门禁，可审计、可轮换 token。

## 2. 非目标

- 应用管理面不暴露：`auth.*`、`channels.*`、`remote.*`、`transfer.*`、`settings.*`、`modelsConfig.*`、`models.preferences.set / default.set / routing.set / multiAgent.set`、`models.test`、`herdr.runtime.*`、`host.toolchain`（本机查询面亦不在允许名单内）、`system.allowRoot`、`sessions.writerAcquire / writerRelease` 一律拒绝（deny）。外部 agent 不得改凭据、配对、通道登录、应用设置与模型配置。
- 不引入 `@modelcontextprotocol/sdk`（未安装）；手写最小 MCP 服务。
- 不碰手机/peer 平面的既有 allowlist（`remote/policy.ts`、`peer/policy.ts` 零改动）。
- 本阶段不做核心工具集（Stage 3）；设置页 UI 后于 Stage 4 补齐（见第 10/13 节）。
- **本机 only**：跨已配对主机的访问不在允许范围内——`sessions.remoteList / remoteContext / remoteSummary` 不在 allowlist 中，且任何 params 顶层 `hostId` 非空的调用在 RPC port 分发前即被拒绝（`cross-host access is not available on the external-agent plane`）；`sessions.mirrorList / mirrorContext`（本机镜像副本）仍允许。

## 3. 架构

```mermaid
flowchart LR
  A["Antigravity / Gemini CLI<br/>（本机外部 agent）"] -->|"Streamable HTTP<br/>127.0.0.1:8789/mcp<br/>Bearer token"| S["Host 内 ExternalAgentMcpServer<br/>external-agent/mcp-server.ts"]
  S --> P["policy 门禁<br/>external-agent/policy.ts<br/>allowlist + 审计环"]
  P --> H["Host RPC<br/>agent.new / command / files.* …"]
  H --> W["Worker 会话<br/>（便宜模型 + 完全访问）"]
  U["桌面 UI"] -.->|同显 pending ask<br/>先答先赢| W
  M["手机端"] -.->|ApprovalBridge 镜像| W
```

旁路关系：桌面 UI 与手机看到的是同一批会话与 pending 请求；外部 agent 的委派会话与用户本机操作完全等价（可随时接管）。

## 4. 三层暴露面与 allowlist 原则

| 层 | 内容 | 状态 |
| --- | --- | --- |
| Tier 1 | 约 15 个核心 MCP 工具直达（会话建/读/控、任务 start/wait 等） | Stage 3 |
| Tier 2 | 长尾 Host RPC 经 `pi_tools(query)` → `pi_call(name, args)`，必须过显式 allowlist | Stage 1+2 已定名单，Stage 3 接线 |
| Tier 3 | 应用管理面（第 2 节清单） | 永久拒绝 |

原则：deny-by-default、无通配符、名单逐条列名（`EXTERNAL_AGENT_ALLOWED_METHODS`，当前共 96 条（自 Stage 1+2 的 100 条移除 `sessions.remote*` 三条与 `herdr.terminal.input` 一条：后者需 `Uint8Array`、无法经 JSON `pi_call` 参数表达），逐条核对过 `api.ts` 存在）、每次调用写内存审计环（上限 500 条，含是否变更类）。未知方法字符串（如 `sessions.*`）直接拒绝。

## 5. 传输与安全

- 只绑 `127.0.0.1`（`listen(port, "127.0.0.1")`）；配置要求别的 host 时构造即抛错。端口默认 8789（relay 占 8788），端口 0 仅测试用。
- Bearer token 鉴权：`crypto.timingSafeEqual` 常量时间比较；缺失/错误回 401 + JSON-RPC `-32001 unauthorized`。请求体上限 1 MiB（超限 413）。
- 默认关闭：由 Host 侧配置 `{ enabled, port }` 控制（镜像 remote control 的启停模式），未开启不监听。
- Token 存储：`<desktopDataRoot>/external-agent.json`（`{ token, createdAt }`，文件模式 0o600 尽力而为，Windows 可忽略）；启停配置另存同目录 `external-agent-config.json`。Token **不进 uiState**（`DesktopUiState.externalAgent` 只放 `{enabled, port}`）、**不进 mesh/remote settings 导出**——已核查 `remote.settings.*` / `peer.settings.export` 的类别枚举只有 models/modelPrefs/appearance/agentPrefs/webSearch，token 不在任何导出路径上。`externalAgent.snapshot` 是唯一回读点，供受信本机渲染层展示/复制。
- 安全门禁例外：`scripts/check-desktop-security.mjs` 新增显式断言——服务文件含 `"127.0.0.1"`、`.listen(`、`timingSafeEqual`、`isExternalAgentMethodAllowed`；policy 与 controller 文件不得出现 `createServer` / `.listen(`；controller 只能经 `config.enabled` 门启停。既有断言不变。监听代码只能存在于 `mcp-server.ts` 一个文件。

## 6. 会话模型

- 默认 `worker` 模式：便宜模型 + 完全访问工具，排除 `goal_report` / `ai_feedback` / `delegate_task`（与既有 Worker 子会话的排除集一致），保留 `ask_question` 走 pending（见第 8 节）。
- 可选 `mode: "raw"`：按调用方显式参数原样建会话（工具集/模型由调用方定），供高级场景逃生。

## 7. 长任务协议

- `*_start` 工具立即返回 `taskId`，不在一次调用里死等；客户端用 `pi_wait(taskId)` 轮询或靠 MCP `notifications/progress`（`params._meta.progressToken` 存在时响应走 SSE，帧序为 progress* → 最终结果）。
- 结果塑形：文本上限 10 KiB（中间截断 `…N chars truncated…` + `[pointer: sessionId=…/taskId=…]` 指针），纯对象结果同时给 `structuredContent`（任意深度的字符串字段上限 4 KiB；序列化总预算 40 KiB，超限时嵌套大数组先被截断为 `{items, truncated: true, dropped}`，仍超限则整份丢弃 `structuredContent` 只保留文本）。
- 并发默认 4（`EXTERNAL_AGENT_MAX_CONCURRENT_TASKS = 4`，Stage 1+2 已在 policy 定义，Stage 3 任务层执行）。

## 8. ask 降级

Worker 的 `ask_question` 进入既有 pending 广播：Gemini 客户端、桌面 UI、手机（ApprovalBridge）同显同一请求，**先答先赢**（任一端回答都解决该 pending）。5 分钟无人应答 → `answered: null`，Worker 按自主规则继续（见 `pi_capabilities` 文案）。`pi_delegate_wait` 命中 pending ask 时任务进入 `waiting_user` 并记录 pending 请求 id，之后 `pi_delegate_resume({answer})` 在任务为 `waiting_user` 且有 pending ask 时直接经 `approvals.respond` 回答该 ask（字符串 = 单问题自由文本；数组 = `{question, selected, other?}[]` 透传校验），任务回到 `running`；无 pending ask 时回落到 handoff 续跑路径。手动审批工具 `pi_pending_requests` / `pi_respond` 仅作用于经本平面创建的会话（非外部会话的对话框既不列出也不能回答），桌面/手机会话的确认框不受 token 持有者操作。会话注册（`agent.new` 返回后）会调用 `approvals.recheck(sessionId)`，补查注册前已到达的 pending 对话框并照常自动批准+审计（每个请求至多一次）。

## 9. 事件获取

不依赖 MCP resources 订阅：轮询会话状态 / `pi_wait` + progress 通知。简单、与 Gemini CLI 客户端能力匹配，Stage 3 再按需补 `resources/list` 只读面。

## 10. 设置页（Stage 4，已实现）

设置页新增独立导航项「设置 → 外部 Agent」（位于 MCP 之后，`SettingsTab` 增加 `"externalAgent"`），页面组件 `ExternalAgentSettings`（`src/renderer/components/settings/ExternalAgentSettings.tsx`）按「概览 → 启用与连接 → 客户端配置 → 使用教程 → 能力与边界 → 安全与审计」的顺序纵向排布六个区块（每块一个标题 + 一行说明）：概览说明默认关闭、仅回环、token 即密码；启用与连接区块挂载既有 `ExternalAgentCard`（不再挂在设备互联页）；客户端配置区块指向卡片内的三份片段并提示保存后重启客户端；使用教程列六步（打开开关确认 running → 粘贴片段 → 重启客户端 → 先 `pi_capabilities` 再委派/直控 → 侧栏 `[agent]` 会话可接管/中止 → `needs_input` 先答先赢）并附示例序列代码块；能力与边界列 23 个直出工具分组、长尾 `pi_tools → pi_call`、不会暴露面（凭据、渠道登录与配对、设置写入、安装、跨主机）、限制（结果 ≤10 KiB 摘要 + 指针、并发 4、ask 5 分钟超时兜底）以及仍需在桌面点一次的三处确认（浏览器首次授权、受管进程 LAN 绑定、项目信任）；安全与审计区块展示令牌轮换提示、最近自动批准记录（新在前、最多 50、含时间/方法/标题/短 sessionId，由 `externalAgent.audit` RPC 提供，含手动刷新与空态）及完整设计文档外链（经 `window.piBridge.openExternal`）。

`ExternalAgentCard`（`src/renderer/components/settings/ExternalAgentCard.tsx`）本身不变职责：启用开关（`Switch`）、端口输入（1024–65535，默认 8789，非法值行内报错且不下发）、状态行（状态徽标 + `url` + `detail`，经 `externalAgent.status` 流实时更新，初值来自 `externalAgent.snapshot`）、token 展示（`SecretTextInput`）/复制/轮换（轮换走共享 `useConfirm` 确认框，提示旧令牌立即失效）、Antigravity（`timeoutSeconds: -1`）、Gemini CLI（`timeout: 600000`）与通用 MCP 客户端（`url` 形状，供 Claude Code / Cursor / pi 等）三份只读配置片段（token 默认掩码为 `Bearer ••••••••`，须点“显示”才明文，复制按钮始终复制真实片段）及各自复制按钮，每份片段上方标注目标文件路径。配置不进 `uiState`，RPC 是唯一事实来源。

## 11. 客户端配置片段

**推荐路径：直配提示词（Stage 4c）**。设置页「外部 Agent」卡片在手动片段上方提供「让 agent 自己配置（推荐）」区块：生成的提示词（`buildBootstrapPrompt`，`src/shared/external-agent-bootstrap.ts`，按实时快照端口与客户端生成）直接内嵌最终的 MCP 配置条目（含回环 URL 与真实 Bearer token）与目标客户端的配置文件路径，用户选择客户端（Antigravity / Gemini CLI / 通用，默认 Antigravity）后复制，粘贴给目标客户端的 agent 后由其把该条目写入 `mcpServers["pi-desktop"]` 并保留其他条目。token 由用户主动选择内嵌进入提示词：端点仅监听回环、token 只在本机有效，风险低；设置页文本框默认掩码显示（点「显示」才明文，复制始终复制真实提示词），尚无 token 时该区块禁用并给出提示。提示词后半段同时是使用教程（重启/重载后先 `pi_capabilities` 验证、委派/直控流程、`needs_input` 回答、≤10 KiB 摘要、并发 4、三处桌面确认）。手动片段保留为备用，默认折叠在「手动配置（备用）」开关之后。另：当 `externalAgent.snapshot` 调用失败（如 Host 为升级前启动的旧进程、模块尚未加载）时，卡片只渲染内联错误态（标题「外部 Agent 模块尚未加载」+ 重启提示 + 原始错误），不渲染片段/token/开关。

Antigravity（`C:\Users\<user>\.gemini\config\mcp_config.json`）：

```json
{
  "mcpServers": {
    "pi-desktop": {
      "serverUrl": "http://127.0.0.1:8789/mcp",
      "headers": { "Authorization": "Bearer <token>" },
      "timeoutSeconds": -1
    }
  }
}
```

Gemini CLI（`~/.gemini/settings.json`）：

```json
{
  "mcpServers": {
    "pi-desktop": {
      "httpUrl": "http://127.0.0.1:8789/mcp",
      "headers": { "Authorization": "Bearer <token>" },
      "timeout": 600000
    }
  }
}
```

通用 MCP 客户端（Claude Code / Cursor / pi 等，写入其 MCP 配置文件如 `~/.claude.json` 或 `.cursor/mcp.json`，保存后需重启客户端）：

```json
{
  "mcpServers": {
    "pi-desktop": {
      "url": "http://127.0.0.1:8789/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## 12. 测试策略

- policy：管理面拒绝、工作面放行、通配/未知拒绝、审计环有界（`policy.test.mjs`）。
- MCP 服务：真实 fetch 打临时端口（`mcp-server.test.mjs`）——401、initialize 协商与响应头、tools/list、tools/call 文本+structuredContent、SSE progress 帧序、10 KiB 截断、未知工具 `isError`、未知方法 `-32601`、数组体 `-32600`、GET 405、DELETE 200、healthz、拒绝非回环 host。
- controller：默认关、启用起服务、token 落盘且不进配置、轮换后旧 token 失效、端口冲突状态、跨实例恢复（`controller.test.mjs`）。
- 门禁/合同/架构：`check:desktop-security`、`check:contract`、`check:architecture`、`typecheck`、定向 eslint（见 Stage 1+2 汇报；`check:contract` 当前在基线即红，详见汇报）。

## 13. 分阶段计划与状态

- **Stage 1（完成）**：本设计文档；合同核查（204 方法 / 27 流主题、allowlist 初版 100 条逐条存在；Rework 第 1 轮移除 `sessions.remote*` 与 `herdr.terminal.input` 共 4 条，现 96 条，见第 2/14 节）。
- **Stage 2（完成）**：`external-agent/policy.ts` + `capabilities.ts`（`pi_capabilities` 使用指南）+ `mcp-server.ts`（手写 Streamable HTTP）+ `controller.ts`（启停/端口冲突/token）+ 合同 `externalAgent.*` 三方法与 `externalAgent.status` 流 + handlers 接线 + 安全门禁例外；三份测试全绿。
- Stage 3a（完成）：Tier 1 核心工具（会话/文件/项目直达工具、`pi_tools/pi_call`）。
- Stage 3b（完成）：任务委派与外部会话——`pi_session_create`（worker/raw）、`pi_delegate_start/wait/resume/abort/list`、`pi_wait`、并发 4 的 FIFO 任务注册表、worker 工具集解析（全量预设减去 `goal_report`/`ai_feedback`/`delegate_task`，保留 `ask_question`）、非 `ask` 扩展对话框自动批准与审计、`<handoff>` 结果塑形。偏差见第 14 节。
- Stage 4（完成）：设置页 `ExternalAgentCard`（开关/端口/状态/token/双片段，`useConfirm` 轮换确认，复制走共享 `@/lib/clipboard` 的 `copyText`）；卡片最初挂在设备互联页 Relay 卡之后；其后改为独立设置页「外部 Agent」（见上：`ExternalAgentSettings` 六区块 + 通用客户端片段 + `externalAgent.audit` 审计 RPC）。偏差：配置不经 uiState 转发（controller 的 `external-agent-config.json` + RPC 即唯一事实来源，`DesktopUiState.externalAgent` 字段保留不动）；Gemini 片段 `timeout` 按 Stage 4 任务规格定为 600000（第 11 节已同步）。
- Stage 4b（完成）：独立设置页「外部 Agent」（MCP 导航项之后）：概览/启用与连接（挂载 `ExternalAgentCard`）/客户端配置（含通用 MCP 客户端片段）/使用教程（六步 + 示例序列）/能力与边界/安全与审计（最近自动批准记录 + 设计文档外链）；`externalAgent.audit` RPC 合并 controller 审计环与自动批准日志（`registerAuditSource`，新在前、默认 50/最大 200、绝不含 token），卡片自设备互联页迁出。
- Stage 4c（完成）：设置页卡片新增「让 agent 自己配置（推荐）」直配提示词区块（`src/shared/external-agent-bootstrap.ts` 的 `buildBootstrapPrompt` / `bootstrapConfigEntry` / `bootstrapConfigPath`：提示词直接内嵌最终 MCP 配置条目含真实 token 与目标文件路径，由目标 agent 自己写入配置文件；客户端选择器默认 Antigravity，文本框默认掩码、复制始终复制真实提示词，无 token 时区块禁用并提示；含验证与使用规则），手动片段改为默认折叠的「手动配置（备用）」；`externalAgent.snapshot` 失败时卡片改渲染「外部 Agent 模块尚未加载」内联错误态（不渲染片段/token/开关）。定向测试：`external-agent-bootstrap.test.mjs` + 卡片/设置页测试更新。
- Stage 5：全量 `npm test` 收口（因 `src/contract/*` 变更）与真机 Antigravity/Gemini CLI 验收。

## 14. 风险

- 本机任意进程只要拿到 token 即可驱动 Host（等同本机代码执行权）——token 只存本机文件、默认关、可轮换是全部防线；设置页须明示这一点。
- Windows 上 0o600 模式无效，文件权限依赖用户目录 ACL。
- Gemini 客户端对 Streamable HTTP/SSE 的实现差异（以 Stage 5 真机验收为准；progressToken 缺失时自动退化为单次 JSON 响应）。
- `check:contract` 基线红（浏览器 IPC 缺失）在本阶段未处理，Stage 5 收口时一并确认。
- Rework 轮次 1 安全收口：`structuredContent` 递归封顶+总预算、`hostId`跨机拒绝、手动审批工具限定外部会话、token 哈希常量时间比较、端口校验（handler 与 controller 均限 1024–65535，0 仅 `allowEphemeralPort` 测试钩子，损坏的持久化值回落默认端口并记日志）、设置页片段 token 默认掩码、委派运行时上下文迁至宿主生命周期注册表（工具工厂重启不丢 queued 任务、旧事件订阅由 `dispose()` 注销）。
- Stage 3b 偏差与待办：
  - 会话来源标记：`session-source.ts` 的来源联合类型只有 `local|channel`，外部会话经 `agent.new` 创建后记为 `local`，无 `external-agent` 标记而不改合同；外部会话改以标题前缀 `[agent] ` 区分（`sessions.rename`）。如需精确来源标记，Stage 4/5 评估扩展来源联合类型与全部消费方。
  - 模型/路由：`agent.new` 无“关闭多智能体/自动路由”的逐会话参数。worker 模式仅在调用方同时给出 `provider+modelId` 时以 `modelSelectionExplicit: true` 钉住物理模型（绕过 Auto 虚拟模型）；未给定则继承桌面默认模型（默认即 Auto 时路由仍可能生效）。`delegate_task` 虽被排除出工具集，但多智能体扩展的同步逻辑可能在全局开启时将其重新加入激活集——执行层门禁仍会拦截未启用多智能体的会话；彻底隔离需要 `agent.new` 增加逐会话多智能体关闭标志，留 Stage 4/5。
  - 浏览器首次授权：`browser-tools.ts:135` 的 `browser.requestAuthorization` 是主进程弹窗（按会话租约判定），Host 侧无编程授权 API 可在外部会话创建时预授；需主进程提供按会话的程序化授权入口后才能自动处理。
  - 托管进程 LAN 绑定确认：`managed-process/service.ts:264` 的 `managedProcesses.confirmLanBind` 同样是主进程确认（按命令哈希），无 Host 侧预批准 API；需主进程按命令哈希的允许名单后处理。
  - 项目信任：无每会话信任开关合同；桌面会话默认按项目信任设置执行（`rpc-manager.ts:1764`）。外部会话不预授信任，沿用桌面行为。
