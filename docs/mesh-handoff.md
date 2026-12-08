# 多机互联（Mesh）交接文档

- 状态：**P1 / P2 / P3 已实现，静态门禁与全量测试全绿；代码仍留在工作树未提交；两台真机验收未完成**
- 最后更新：2026-12-08 18:10（交接给下一个 AI 开发）
- 关联文档：[mesh-project-design.md](./mesh-project-design.md)（总规划与 §13–16 状态）、[mesh-project-edit-and-remote-context-design.md](./mesh-project-edit-and-remote-context-design.md)（上一期对等编辑）、[mesh-session-sync-design.md](./mesh-session-sync-design.md)（P3 会话同步与单写者）、[mesh-next-ai-prompt.md](./mesh-next-ai-prompt.md)（可直接粘贴的接手提示词）

---

## 0. 一分钟摘要

- 仓库 `D:\work\pi-desktop`（Electron 桌面 + `agent-host` utilityProcess），`main` HEAD = `b343c57`（已推送）。
- 本轮（P1/P2/P3）改动**全部还在工作树**：37 个文件修改（35 个代码/测试 + 2 个设计文档）+ 23 个新增源码/测试 + 4 个新增文档，`+2356 / -152`。
- 绿色版便携包已交付：`dist\Pi-Agent-Desktop-0.7.2-win-x64-portable-mesh.zip`（217,761,851 字节 ≈ 208 MiB，265 条目，直接解压运行，无需安装）。
- 待做：① 提交代码；② 双机真机验收（清单见 §11）；③ 可选增强与设置页开关（§12）。

三条铁律（后续任何改动都不要破坏）：

1. **Relay 零存储**：跨机数据全部走已配对的 E2EE peer 连接，`server/` 本轮零改动；Relay 只做路由与限流。
2. **只复用 peer 平面**：新能力 = `src/agent-host/peer/policy.ts` 白名单 + `peer-service.ts` 的 `extras` 扩展点，不新开通道、不加服务端接口。
3. **提醒不为锁**：并发提醒是"礼貌信号"；唯一的互斥是"共享会话写权租约"，且支持让出与接管，不做静默阻塞。

---

## 1. 仓库与运行环境

- 平台：Windows 10/11，Shell 用 **git-bash**（MSYS），不要用 PowerShell 语法。
- 运行链路：Renderer（Vite/React 19）→ preload → 主进程 → `agent-host`（utilityProcess，tsup 产物 `out/main/agent-host.mjs`）→ 本地 `pi` agent 运行时；Relay 是独立 Node 服务（`server/` → `out/relay/relay.mjs`）。
- 关键命令：

| 用途 | 命令 |
| --- | --- |
| 开发 | `npm run dev` |
| 全量构建 | `npm run build` |
| 只构建 main/host | `npm run build:main` |
| 只构建渲染层 | `npm run build:renderer` |
| 打包未安装目录 | `npm run pack`（产出 `dist/win-unpacked`） |
| 单元/集成测试 | `npm test`（`scripts/test.mjs`，`node:test`） |
| 单文件取证 | `node --test <file>` |

- 冒烟与专项 e2e：`npm run smoke`、`npm run test:browser-electron`、`npm run test:herdr-windows-e2e`。

---

## 2. 当前 Git 状态（接手第一件事）

- `git log -1`：`b343c57 feat(mesh): support peer-equal project editing, deletion, and remote browsing`（main，已推送）。
- 工作树（未提交）：

| 类别 | 数量 | 代表文件 |
| --- | --- | --- |
| 修改（代码/测试） | 35 | `peer/policy.ts`、`peer/peer-service.ts`、`handlers/{files,worktrees,sessions,projects}.ts`、`remote/controller.ts`、`contract/{api,types,desktop}.ts`、`FileExplorer.tsx`、`FileViewer.tsx`、`ChatWindow.tsx`、`SessionSidebar.tsx`、`i18n/{files,session}.ts` |
| 修改（文档） | 2 | `docs/mesh-project-design.md`（§15/§16）、`docs/mesh-project-edit-and-remote-context-design.md`（状态行） |
| 新增源码/测试 | 23 | `peer/{activity-sync,session-history,session-sync,session-writer}.ts` + 各自 `.test.mjs`、`mesh-session-store.ts(.test.mjs)`、`remote/controller-presence.test.mjs`、`handlers/git-remote.test.mjs`、`RemoteSessionViewer.tsx`、`SessionWriterBar.tsx`、`sidebar/{MirrorSessionSection,PeerSessionSection}.tsx` + 测试、`hooks/{usePeerPresence,usePeerActivity,useMirrorSessions,useSessionWriter}.ts` |
| 新增文档 | 4 | `docs/mesh-session-sync-design.md`、`mesh-p1-p2-plan.md`、`docs/mesh-handoff.md`、`docs/mesh-next-ai-prompt.md` |
| 其他 | — | `.dumate/`（本机工具目录，勿提交） |

建议：接手后先确认 `npm run typecheck && npm run lint && npm run check:i18n && npm run check:architecture`，再以一次提交固化 P1–P3（提交前请让用户确认提交范围与信息）。

---

## 3. 架构地图（自上而下）

| 层 | 关键文件 | 职责 | 约束 |
| --- | --- | --- | --- |
| 渲染层 | `src/renderer/**` | 侧栏分区、状态点、文件树/预览、会话视图、写权条与横幅 | ui/ 共享组件唯一控件来源；语义 token；`t(key, fallback)` + 三语 |
| RPC/流契约 | `src/contract/{api,types,desktop}.ts` | 定义 RPC 方法、流主题、跨机数据结构 | 新增字段保持向后兼容 |
| Host 处理器 | `src/agent-host/handlers/*.ts` | `files.*`、`git.*`、`sessions.*`、`projects.*`；本地与 `hostId` 双路径 | 远端路径一律经 `peer` 端口转发 |
| 远端控制 | `src/agent-host/remote/controller.ts` | `peerHosts()` 在线态聚合、`peerAllowSessionHistory/Write()`、`peers.changed` 发射 | 20s 轮询 + 事件触发，不做高频探测 |
| Peer 平面 | `src/agent-host/peer/peer-service.ts` + `policy.ts` | 白名单校验、root 校验、extras 扩展点、审计 | 未知方法直接拒绝；无通配 |
| 通道 | `src/agent-host/remote/gateway.ts` | E2EE seal/open、钉扎公钥、请求 15s 超时 | 单帧读 ≤4 MiB |
| Relay | `server/src/hub.ts` | 路由已配对主机、逐帧限流 | **240 帧/60s/连接**，超限 1008 关闭 |
| 会话存储 | `getAgentDir()/sessions/*.jsonl` | 首行 header `{type:"session",id,cwd,version}`，其后 append-only | 索引扫描排除镜像目录 |
| 镜像存储 | `desktopDataRoot()/mesh-sessions/` + `index.json` | 对端会话副本与水位 | 独立目录，不进入 `session-index` |

---

## 4. 能力清单（按阶段，含关键文件）

### 4.1 基线（b343c57 及之前）

多机项目定义同步、对等编辑/删除（tombstone）、纯远端项目执行（空锚点 + 工具路由 + 远端 `AGENTS.md`）、远端文件浏览与 `@[hostId]` 补全。详见 `docs/mesh-project-edit-and-remote-context-design.md`。

### 4.2 P1-a 主机在线态

- `controller.ts` 聚合 gateway 状态 + `peer.pair.list`（约 20s 轮询）→ `online / offline / syncing`；`projects.hosts` 结果带 `state`；新增流 `peers.changed`。
- 前端 `hooks/usePeerPresence.ts` → `sidebar/ProjectSessionGroup.tsx`、`FileExplorer.tsx` 的状态点（在线/离线/同步中）；离线禁止展开并提示，恢复在线自动刷新。
- 测试：`remote/controller-presence.test.mjs`、`file-explorer.test.mjs`（需桩 `usePeerPresence`）。

### 4.3 P1-b 远端 Git / 二进制 / 下载

- 新 peer 方法：`peer.git.status`、`peer.git.diff`、`peer.fs.readBinary`（每帧 2 MiB 原始字节，base64 ≈2.7 MiB）。
- `shared/worktree.ts` 的 `getGitFileDiff`：**HEAD vs 工作区**，每侧 ≤1 MiB，覆盖二进制/未跟踪/已删除语义；结果字段 `oldContent/newContent`。
- `handlers`: `files.read / files.preview / files.download / git.status / git.diff` 全部接受 `hostId`；上限对齐本地（预览 10 MiB、文本预览 256 KiB、下载 50 MiB、图片 10 MiB、docx 10 MiB）。
- 每个 peer 一条串行分块队列，避免与心跳/轮询抢帧预算。
- 前端：远端 git 头、下载按钮、图片/PDF/docx 预览、按需 Git Diff（复用 `DiffView`）；远端音频**只下载不内嵌播放**；远端不做 watch，手动刷新 + 上线自动刷新。
- 测试：`handlers/git-remote.test.mjs`、`handlers/files-remote.test.mjs`。

### 4.4 P1-c 同项目并发提醒

- `peer/activity-sync.ts`：extras `peer.activity.update`（推送，2s 防抖）/`peer.activity.get`（ready 时拉取）；只传 `{projectId, running}` 计数，接收端按共享项目过滤，内存 TTL 90s。
- `subscribeRunningSessions` 变化 → `schedulePush()`；RPC `peers.activity` + 流 `peers.activity`。
- 前端：`usePeerActivity` → 侧栏 warning 徽章（对端 running ≥1）+ `AppShell` 顶部横幅（双方 running ≥1 时可关闭）。**无硬锁**。

### 4.5 P2-a 远端会话只读查看

- `peer/session-history.ts`：extras `peer.session.list`（仅共享项目会话，≤200 条，首条消息截断 200 字）/ `peer.session.context`（游标分页，默认 40 轮 / 256 KiB，上限 2 MiB；文本全文，工具条目折叠为 `{name,isError}`，不跨机传工具原始输出）。
- RPC `sessions.remoteList`（使用 `listBoundSessions()` 投影绑定后的 `projectId`，45s 内存缓存）/ `sessions.remoteContext`。

### 4.6 P2-b 摘要接力

- extras `peer.session.summary`：源端确定性摘要 ≤32 KiB（目标 / 最近 8 轮 / 最新 assistant 文本 / 工具名），不做模型压缩。
- RPC `sessions.remoteSummary`（`PeerSessionSection` / `MirrorSessionSection` 已并入统一的侧栏项目树交互；组件与只读分页器保留向后兼容与单测）。

### 4.7 P3-1 双向会话镜像与统一侧栏

- `projects.ts`：`listBoundSessions()`、`resolveAnySessionPath()` 与 `resolveProjectWorkspaceForSession()`，将 `project-registry.ts` 中的绑定投影至 `activitySync / sessionHistory / sessionSync / sessionWriter`，并把对端会话与镜像副本的运行目录映射为本机目录（联合项目映射到本机主目录，纯远端映射到 `remote-workspaces/<id>`）。
- `mesh-session-store.ts`：镜像根 `desktopDataRoot()/mesh-sessions`，`index.json` 原子写；追加与原端回写统一由 `appendSessionChunk()` 校验首行 `header id`；同目录 `deleted.json` tombstone（≤500 条）防离线删后复活；`readMirrorMeta()` 提供 `firstMessage` / `messageCount` / `name`；`session-index.ts` 排除该目录。
- `peer/session-sync.ts`：`peer.session.mirrorList / mirrorPull / mirrorChanged / delete`；增量按 watermark 拉取与双向回推（对端续写镜像时可回推至原端原生 JSONL，且用 `pushedSizes` 抑制回声），删除通过 `peer.session.delete` + tombstone 双端同步删除（重命名也随 JSONL/元数据推送同步）。
- 侧栏统一（`SessionSidebar.tsx` / `ProjectSessionGroup.tsx` / `SessionTree.tsx`）：侧栏分为顶部折叠区「互联项目」（含「联合 / 远端 / 共享」徽章）与底部「本机项目」；镜像会话直接并入所属项目时间线树并附来源主机徽章，点击直接在主聊天区查看与申请接管续写。

### 4.8 P3-2 写权租约（单写者）

- `peer/session-writer.ts`：`peer.session.acquire / release / heartbeat / state`；TTL 30s、心跳 10s；`baseSize` 乐观锁（`behind` 先补齐，`diverged` 走保尾 fork，`busy` 拒绝，`force` 显式接管）；写者每次写入在会话 JSONL 追加 `desktop/writer` 审计行。
- `index.ts` 装配：`acquireLocal/releaseLocal`、running → idle 时自动释放（turn 结束），`sessions.writerChanged` 流。
- 门控：`allow.sessionWrite`（**共享项目默认开**，`controller.peerAllowSessionWrite()` 以 `!== false` 判定）。

### 4.9 P3-3 UI 锁与接管

- `hooks/useSessionWriter.ts`（快照 + `writerChanged` 流 + acquire/release，`blocked` = 对端持有且非本机）；`SessionWriterBar.tsx`（对端持有 → 提示 + 「申请接管」；本机持有 → 「让出」；`conflict` → 保留两份提示；`idle/disabled` 不渲染）。
- `ChatInput` 新增可选 `sendBlocked`；`ChatWindow` 共享判定 + 发送前 acquire 门控（`handleWriterGatedSend`）+ 横幅；`MirrorSessionSection` 冲突横幅。
- i18n 键：`sharedSessionSection / WriterMine / WriterPeer / BusyHint / Takeover / GiveUp / SyncState / ConflictHint` 等（三语）。

---

## 5. 协议清单

### 5.1 peer 方法（`src/agent-host/peer/policy.ts`，共 32 个，无通配）

| 分组 | 方法 | 说明 / 上限 |
| --- | --- | --- |
| 基础 | `peer.ping` | 连通性 |
| 文件 | `peer.fs.stat / read / readBinary / list / grep / find / write / edit` | 读 ≤4 MiB；二进制单帧 ≤2 MiB；list 2000；grep 200 命中/1 MiB 单文件；find 500；walk 20000/深度 16 |
| Git | `peer.git.status / diff` | diff 每侧 ≤1 MiB，HEAD vs 工作区 |
| Shell | `peer.shell.exec / abort` | 单命令默认 120s，输出 256 KiB |
| 审计 | `peer.audit.list` | 内存环 200 条 |
| 项目 | `peer.project.list / roots / upsert / delete` | 只暴露已授权 roots |
| 设置 | `peer.settings.export` | 手动同步 |
| 活跃度 | `peer.activity.update / get` | 仅计数，TTL 90s |
| 会话只读 | `peer.session.list / context / summary` | ≤200 条；分页 ≤2 MiB；摘要 ≤32 KiB |
| 会话镜像与同步删除 | `peer.session.mirrorList / mirrorPull / mirrorChanged / delete` | 单块 1 MiB；单会话 50 MiB；删除同步 + tombstone |
| 写权 | `peer.session.acquire / release / heartbeat / state` | TTL 30s；心跳 10s |

错误码：`PEER_SESSION_DISABLED / NOT_SHARED / BUSY / BEHIND / DIVERGED / CORRUPT / TOO_LARGE`。

### 5.2 RPC（渲染层 → host）

新增/扩展：`projects.hosts`（带 `state`）、`peers.activity`、`sessions.remoteList / remoteContext / remoteSummary`、`sessions.mirrorList / mirrorContext`、`sessions.writerState / writerAcquire / writerRelease`、`git.status` / `git.diff`（带 `hostId`）、`files.download / files.preview`（带 `hostId`）。

### 5.3 流主题

`peers.changed`、`peers.activity`、`sessions.mirrorChanged`、`sessions.writerChanged`（另有既有的 `projects.changed / sessions.changed / agent.running`）。

---

## 6. 配置与开关

`PeerPlaneConfig.allow`（`src/contract/desktop.ts`）：

| 字段 | 默认 | 作用 | 关闭后行为 |
| --- | --- | --- | --- |
| `write` | 开 | 远端改文件/执行 shell（原有） | 拒绝 `peer.fs.write/edit`、`peer.shell.*` |
| `shell` | 开 | 远端命令 | 拒绝 shell |
| `sessionHistory` | **开** | 只读会话（list/context/summary + 镜像读） | 所有 `peer.session.*` 拒绝，并丢弃本地镜像副本 |
| `sessionWrite` | **开（共享项目）** | 写权租约 | acquire 返回 `disabled`，UI 退回只读 |

审批开关：`requiresApproval`（shell 默认 true、write 默认 false）。`peer.allow.write` 仍是写文件的更高门槛，写权租约不替代它。

**缺口**：这两个新开关目前只有配置级地板，**设置页尚无 UI**（§12）。

---

## 7. 存储与隐私边界

- 会话源文件：`getAgentDir()/sessions/*.jsonl`（append-only；`ImageContent` 可内嵌 base64，单会话可达数 MiB）。
- 镜像副本：`desktopDataRoot()/mesh-sessions/<sessionId>.jsonl` + `index.json`（`syncedSize/originSize/state`）；冲突 fork 落同目录 `*.fork-*`。
- 镜像目录被 `session-index` 排除 → 不会作为本地会话出现在列表，也不会被误续写。
- 写权审计：写入方在会话 JSONL 内追加 `desktop/writer` 行（谁、何时、leaseId）。
- 隐私：只有**共享项目**的会话会跨机；私有项目永不出本机（每个请求现算 `projectIsShared`）。工具原始输出不跨机。
- Relay：零存储，只路由与限流。

---

## 8. 关键常量与预算（改之前先算帧）

| 常量 | 值 | 位置 |
| --- | --- | --- |
| Relay 限流 | 240 帧 / 60s / 连接 | `server/src/hub.ts:121` |
| peer 请求超时 | 15s | `peer/policy.ts` |
| 单次读 / 写 | 4 MiB / 4 MiB | `PEER_MAX_READ_BYTES/WRITE_BYTES` |
| 二进制单块 | 2 MiB | `PEER_MAX_BINARY_CHUNK_BYTES` |
| 镜像单块 / 单会话 | 1 MiB / 50 MiB | `mesh-session-store.ts` |
| 镜像推送防抖 / 轮询 | 2s / 3s | `session-sync.ts` |
| reconcile 帧预算 | 150 帧 | `session-sync.ts` |
| 写权 TTL / 心跳 | 30s / 10s | `session-writer.ts` |
| 活跃度 TTL / 防抖 | 90s / 2s | `activity-sync.ts` |
| 会话列表 / 摘要 | 200 条 / 32 KiB | `session-history.ts` |
| 分页 | 40 轮 / 256 KiB（上限 2 MiB / 200 轮） | `session-history.ts` |
| 预览 / 下载上限 | 10 MiB（图、docx）/ 50 MiB（文本 256 KiB） | `shared/file-types.ts` |

---

## 9. 质量门禁与验证方法

```bash
npm run typecheck
npm run lint && npx eslint src/renderer --max-warnings=0
npm run check:i18n            # 当前 1938 键 × 三语
npm run check:architecture    # 当前 719 文件
npm test                      # 全量，当前 2668 项 / 0 失败（单独跑！）
```

- 单文件取证：`node --test src/agent-host/peer/session-sync.test.mjs`。
- 真 Relay e2e：`src/agent-host/peer/peer-link-e2e.test.mjs` 单用例内扩至 step14（文件互读 → P1-b git/diff/readBinary → P2 会话只读 → P3 镜像全量/增量/私有拒绝 → 写权互斥/审计/让出/behind）。需先 `npm run build:main` 产 `out/relay/relay.mjs`。
- 探针：`scripts/peer-host-probe.ts`（`state / peers / pair-* / mirror-* / writer-*`），可手工开两台进程验证。

---

## 10. 坑位与教训（必读）

1. **全量测试必须单独跑**：与 lint/eslint/i18n 等重型命令并行会让 timing 敏感用例（relay 配对、fork、suggestions）超时或 `EBUSY`。当前基线：单独跑 2668/0。
2. **`node --test` 多文件默认并行**：会让真 Relay e2e 出现 gateway 启动竞态（报 "relay is not connected"）。取证时单文件跑。
3. **Windows `EBUSY` 清理**：`peer-service` / `peer-shell` 的 `after` 钩子偶发 rmdir 失败（测试本体已通过）；单独重跑即绿，不是回归。
4. **渲染夹具虚拟化**：新增 hook 导入链（`usePeerPresence / usePeerActivity / useMirrorSessions / useSessionWriter`、`MarkdownBody`）会让 esbuild 夹具崩或 katex 无 loader；按仓库惯例在夹具里桩掉（`session-sidebar-bulk`、`use-session-list`、`sidebar-menus`、`file-explorer` 已处理）。
5. **不要把契约当自由**：曾把 `sessions.rename` 的返回值误改（handler 未变），已恢复 `{ok:true}`。改 `contract/api.ts` 前先 diff 意图。
6. **远端无 watch**：本地 Diff 依赖 watch 记录的 `prevContent`；远端 Diff 由 `git.diff`（HEAD vs 工作区）现算，两者语义不同，别混用 UI 假设。
7. **帧预算**：任何新循环拉取都要计入 240 帧/60s；大块必须串行分块（单 peer 一条队列）。
8. **镜像目录不能进 session-index**：否则镜像会被当成可续写的本地会话（已通过排除 + 独立 store 规避）。
9. **共享项目严格匹配**：会话归属靠 `session.projectId === projectId`；真机「对端暂无会话」几乎总是因为会话没绑到该共享项目（旧数据未做迁移，用户已确认不处理）。

---

## 11. 真机验收清单（待做）

两台机器各解压一份 zip，登录同一 Relay、互相配对，创建/使用**同一个共享或多机项目**：

1. **在线态**：关掉 B → A 侧栏与远端文件树根显示离线并可提示；重启 B → 自动恢复在线并刷新。
2. **远端 Git/预览/下载**：在 B 改一个文件 → A 打开远端文件树看到 git M 标记、点开可看 Diff；图片/docx 可预览；任意 <50 MiB 文件可下载。
3. **并发提醒**：两端各开一个会话（running）→ 侧栏徽章 + 顶部横幅出现；结束后消失。
4. **统一项目分区与对等会话**：A/B 侧栏顶部分别收拢到「互联项目」（联合项目显示「联合」，纯远端显示「远端」，本机共享显示「共享」），不再出现「来自对端电脑的会话」和底部「共享会话」拆分区。
5. **双向会话镜像与直接续写**：B 发一轮 → 约 2s 内出现在 A 的同一项目时间线上并带来源主机徽章；A 点开即可在主聊天区查看并直接发送（自动申请接管租约，纯远端项目走本地 `sessionCwd`），A 续写完成后增量回推至 B；任一端重命名或删除会话（含离线后重连）两端保持一致且不复活。
6. **写权互斥**：A 在共享会话发送 → B 输入框被禁并显示「申请接管」；A 结束 turn 后 B 可写；B 强行接管后 A 退让；离线各自续写后出现「保留两份」冲突提示（保尾 fork）。

---

## 12. 未完成 / 待决策

| 项 | 现状 | 建议 |
| --- | --- | --- |
| 代码提交 | 全部未提交 | 真机验收通过后一次提交（含设计文档） |
| `dist` 中间目录 | 有 `win-unpacked` 与便携 zip | 真机验收期间保留便携包按需重建 |
| 设置页开关 | 已落地到「设备互联」设置面板 | `allowSessionHistory / allowSessionWrite` 默认开，可随时关 |
| 冲突 fork 的人工合并 | 只自动保留两份 + 提示 | 后续可加"挑一份继续"或差异对比 |
| 双向实时共写 | 未做（刻意） | 单写者已覆盖；真共写需合并语义，不建议短期做 |
| 旧会话绑定迁移 | 不做（用户已定） | 不回头处理旧数据 |
| 远端端口转发/托管进程/终端 | `remoteOnly` 下禁用 | 独立排期 |
| `check:desktop-security` 既有报错（`browser_inspect` L801–808） | 未修 | 修绿后可恢复 `npm run verify` 全量 |
| 远端音频内嵌播放 | 仅下载 | 视需求补 |
| 会话摘要质量 | 确定性拼接 | 若要更像"交接"，可加模型摘要（有成本与隐私权衡） |

---

## 13. 下一步建议顺序

1. 跑四条静态门禁 + 全量 `npm test` 确认工作树健康。
2. 以一次提交固化 P1–P3（含文档），提交信息按仓库惯例 `feat(mesh): …`。
3. 双机真机验收（§11），把问题记成清单。
4. 按反馈修补；然后补设置页开关与冲突处理体验。
5. 再考虑 §12 的长尾项。

---

## 14. 文档索引

| 文档 | 内容 |
| --- | --- |
| `docs/mesh-handoff.md` | 本文（交接总览） |
| `docs/mesh-next-ai-prompt.md` | 可直接粘贴给下一个 AI 的接手提示词 |
| `docs/mesh-project-design.md` | 跨主机项目总设计 + §13–16 实施状态与规划 |
| `docs/mesh-project-edit-and-remote-context-design.md` | 对等编辑 / 远端上下文与文件浏览 |
| `docs/mesh-session-sync-design.md` | 双向可见 + 单写者互斥（P3）设计与实施状态 |
| `docs/ui-components.md` / `AGENTS.md` | UI 控件、语义 token、i18n 与门禁约定 |
| `mesh-p1-p2-plan.md` | 本轮任务过程记录（含踩坑与逐阶段证据，内部用） |