# 跨机会话实时同步与单写者互斥设计（双向可见 · 单写者）

* 状态：待评审（评审通过后分阶段实现：P3-1 镜像读 → P3-2 写权租约 → P3-3 锁与接管 UI）
* 日期：2026-12-08
* 前置文档：[docs/mesh-project-design.md](./mesh-project-design.md)、[docs/mesh-project-edit-and-remote-context-design.md](./mesh-project-edit-and-remote-context-design.md)
* 目标：让同一共享项目的会话在已配对电脑间**双向可见、可接力续写**，但**同一时刻只允许一端写入**（另一端点「申请接管」或在对方 turn 结束后自动获得写权），从而避免并发共写带来的合并难题。

---

## 1. 为什么是「双向可见 + 单写者」

会话本质是一条 **只追加（append-only）的 JSONL 日志**：首行是 `{type:"session", id, cwd, version}` 头，其后每条消息/工具结果逐行追加。若允许多端同时追加，会出现条目交错、`tool_call` 与 `tool_result` 错位、`compaction` 边界分叉、上下文不一致等一连串问题（详见与用户讨论的 C 方案难点）。

**单写者互斥**把问题降维：任一时刻只有一个端 append，历史天然连续，**不需要任何合并逻辑**；另一端只需在拿到写权前把自己的副本补齐到写权边界即可。读则始终双向、实时、增量。

```
        读：两端持续增量镜像（无锁）
   A 副本  ◄──── mirrorPull/mirrorChanged ────►  B 副本
        写：同一时刻仅一端持有写权（租约）
   A ──acquire/grant── B ──release──► 轮换
```

---

## 2. 术语与范围

| 术语 | 含义 |
| --- | --- |
| 副本（replica） | 同一会话在每个持有它的主机上的本地 JSONL 文件；字节级收敛 |
| 写权（writer lease） | 一条会话级互斥租约；只有持有者允许 append |
| baseSize | 授予写权时副本的字节长度；写入方必须先补齐到该长度 |
| 水位（watermark） | 某主机记录的对端副本已同步到的字节偏移 |
| 共享会话 | 绑定到「共享项目 projectId」、参与跨机镜像/续写的会话 |

**范围内**：共享项目下会话的跨机镜像（读）、单写者续写（写）、写权接管（force）、冲突保尾（fork）。
**范围外**：真并发共写/无锁合并；私有项目会话（永不出本机）；Relay 服务端改动（保持零存储）；<3 台以上的多数派写权（首期按两机点对点实现，协议预留 quorum 字段）。

---

## 3. 设计原则

1. **Relay 零改动**：全部走现有 peer 平面（白名单 + extras），E2EE 点对点。
2. **单一写者**：会话的写入是串行的；落盘顺序即唯一历史，不做合并。
3. **只追加**：正常路径只 append，不重写；检测到重写（长度回退/头不匹配）则整份重建副本。
4. **乐观锁而非强一致**：授予写权时校验 `baseSize` 对齐；不依赖中心仲裁者，两机点对点 grant。
5. **安全优先**：读走 `allow.sessionHistory`（默认开），写走更高的 `allow.sessionWrite`（**共享项目默认开**，见 §16 决策 1；可配置关闭），且仅共享项目。
6. **本地可读离线**：副本在本地，离线也能查看；写则需对端在线（写权必须能 grant/release）。

---

## 4. 数据模型

### 4.1 会话副本（SessionReplica）

每个持有该会话的主机各有一份。位置：

- **创建方**：保持原位置 `sessionIndex.sessionsRoot()/<...>/<id>.jsonl`（作为普通会话，出现在其项目组）。
- **镜像方**：`<desktopDataRoot>/mesh-sessions/<sessionId>.jsonl`（**不**在 sessionsRoot，避免被 `sessionIndex` 递归扫描进本机会话列表）。

副本内容为同一份 append-only JSONL；首行 header 的 `id` 在各副本上一致。

### 4.2 跨机会话索引（mesh-sessions-index.json）

位于 `<desktopDataRoot>/mesh-sessions/index.json`，记录每份副本的同步与写权状态：

```ts
interface MeshSessionEntry {
  sessionId: string;
  projectId: string;            // 必须属于共享项目
  originHostId: string;         // 最初创建该会话的主机
  localPath: string;            // 本机副本绝对路径
  role: "origin" | "replica";   // 创建方 / 镜像方
  headerId: string;             // JSONL 头里的 id，用于一致性校验
  version: number;              // JSONL 头里的 version
  size: number;                 // 本机副本当前字节数
  watermarkByHost: Record<string, number>; // hostId -> 已同步到该主机的偏移
  writer?: SessionWriter;       // 当前写权（若本机记录）
  state: "syncing" | "synced" | "stale" | "conflict";
  updatedAt: string;
}

interface SessionWriter {
  hostId: string;               // 当前写者
  leaseId: string;              // 本次租约随机 id
  baseSize: number;             // 授予时的副本长度
  acquiredAt: string;
  expiresAt: string;            // TTL，写入方心跳续期
}
```

### 4.3 写者审计记录（写进会话 JSONL）

在每次写权 grant 边界，由写者向会话追加一条审计行（两条副本都会通过镜像收到）：

```json
{"type":"desktop/writer","hostId":"...","leaseId":"...","at":"2026-12-08T16:31:00.000Z"}
```

`type` 使用 `desktop/` 前缀，与 pi 原生 `message`/`tool_result` 等区分；读取端（镜像/查看器）识别后折叠为「写入者」标记，不进入模型上下文。

---

## 5. 协议（peer 白名单 + extras）

新增方法全部挂在 `peer.session.*` 前缀下（沿用现有 `peer.session.list/context/summary` 的白名单与审计）。均返回 `{ ok: boolean, result?: ..., error?: {code,message} }`。

| 方法 | 方向 | 参数 | 返回 |
| --- | --- | --- | --- |
| `peer.session.mirrorList` | 拉取 | `{ projectId? }` | `{ sessions: Array<{sessionId, projectId, name?, size, modified, headerId, version, writer?}> }`（仅共享项目） |
| `peer.session.mirrorPull` | 拉取 | `{ sessionId, offset, maxBytes }` | `{ base64, eof, size, headerId, version }` |
| `peer.session.mirrorChanged` | 推送 | `{ sessionId, size, projectId }` | `{ ok }`（对端已记录水位/触发拉取） |
| `peer.session.acquire` | 请求 | `{ sessionId, mySize, leaseId, ttlMs, force? }` | `{ granted: true, baseSize }` 或 `{ granted: false, reason, currentWriter?, size }` |
| `peer.session.release` | 通知 | `{ sessionId, leaseId, size }` | `{ ok }` |
| `peer.session.heartbeat` | 通知 | `{ sessionId, leaseId }` | `{ ok, expiresAt }` |
| `peer.session.state` | 查询 | `{ sessionId }` | `{ writer?, size, updatedAt }` |

**错误码**

| code | 触发 |
| --- | --- |
| `PEER_SESSION_DISABLED` | 本机 `allow.sessionHistory/sessionWrite` 关闭 |
| `PEER_SESSION_NOT_SHARED` | 会话不属于共享项目 |
| `PEER_SESSION_BUSY` | acquire 时对端已持有写权 |
| `PEER_SESSION_BEHIND` | acquire 时 `mySize < 对端 size`，需先补齐 |
| `PEER_SESSION_DIVERGED` | 双方副本分离（均有对方没有的尾部），需 fork 保尾 |
| `PEER_SESSION_CORRUPT` | 头 id/version 不匹配或长度回退且非重写 |
| `PEER_SESSION_TOO_LARGE` | 超过单会话上限 |

**尺寸与帧预算**（硬约束）

- 分块 `maxBytes ≤ 1 MiB`（base64 ≈ 1.33 MiB/帧 < `PEER_MAX_READ_BYTES=4MiB`）。
- Relay 对 hello 后**每一帧**限流 **240 帧/60s/连接**（`server/src/hub.ts:121`）。镜像分块、心跳、acquire 全部计入：单会话串行分块；全局每连接并发上限（建议 4）；心跳 10s/次可忽略。
- 单会话上限 50 MiB；超限只同步到上限并标 `truncated`（可选配置）。
- 请求超时：mirrorPull/acquire 默认 15s（`PEER_REQUEST_TIMEOUT_MS`）；大块按 1 MiB 分多次请求。

---

## 6. 写权状态机与并发正确性

### 6.1 状态机

```
        acquire（对端 grant，baseSize 对齐）
 idle ─────────────────────────────────────────────► held（本端为 writer）
   ▲                                                  │
   │ release / TTL 过期（对端可再授予）                 │ 每个 turn 结束自动 release
   └──────────────────────────────────────────────────┘
                     │ force 接管（对端确认或对端 TTL 过期）
                     ▼
                takeover（先拉齐到最后一个完整行，再 append，写 writer 审计行）
```

### 6.2 acquire 算法（点对点 grant，乐观锁）

写入方 `me`，对端集合 `peers`（该会话的其它副本宿主，首期为 1 个）：

1. `me` 读取本机副本 `mySize`。
2. 对每个 peer 发 `peer.session.acquire { sessionId, mySize, leaseId, ttlMs }`：
   - peer 若已持有有效 lease 且 `writer.hostId !== me` → `{granted:false, reason:"busy", currentWriter, size}`。
   - peer 若 `mySize < peer.size` → `{granted:false, reason:"behind", size}`；`me` 先 `mirrorPull` 补齐到该 size，重试。
   - peer 若 `mySize > peer.size`（peer 落后）→ peer 先向 `me` 拉齐（通过 `me` 推送 `mirrorChanged` + peer `mirrorPull`），或 acquire 返回 `{granted:false, reason:"behind", size: mySize}` 让 `me` 等 peer 追上后再试。
   - 全部 peer 且 `mySize === peer.size` → 各自记录 `writer = {hostId:me, leaseId, baseSize:mySize, expiresAt}`，返回 `{granted:true, baseSize:mySize}`。
3. 全部授予 → `me` 记录写权，**append 一条 `desktop/writer` 审计行**，开始写入。
4. 任一 peer 拒绝 → 不写入；若 `reason==="diverged"` → 走冲突 fork（见 6.5）。

**正确性**：peer 对同一会话同一时刻只授予一个 writer（自己的 `writer` 只能被一次 acquire 覆盖，且要求其当前 writer 为空或已过期/是同一 leaseId 重入）。两机点对点即满足互斥。3 台以上时，需 `granted ≥ 多数派`，协议用 `peers` 数组与 `quorum` 字段预留（首期不实现）。

### 6.3 心跳与 TTL

- TTL 建议 **30s**，写入方每 **10s** 发 `peer.session.heartbeat` 续期；peer 收到即把 `expiresAt` 后延。
- peer 侧定时清理过期 lease；过期即视为可再授予（防止写入方崩溃后永久占用）。
- **长 turn**（工具执行数分钟）：心跳在 turn 期间持续发送，租约不因 turn 长而失效。

### 6.4 释放与 turn 边界

- **粒度 = 一个 turn**（用户发送 → 模型回复 + 工具结果全部落盘 → `agent_end`/`running=false`）。turn 结束立即 `release`（附最终 size），让对端尽快可续写。
- 也支持用户「主动让出」按钮或关闭会话时释放。
- 空闲持有：**不保持**——turn 结束即释放，避免对端长时间等待；对端在拿到写权前只需读。

### 6.5 分区与冲突

- 网络分区时两端可能都认为 lease 过期并各自 append。恢复后 `mirrorChanged`/reconcile 校验发现**双方都有对方没有的尾部**（`mySize > peer.watermark` 且 `peer.size > my.watermark`）→ `PEER_SESSION_DIVERGED`。
- 处理：**保尾 fork**——以 `baseSize`（共同前缀）为准，分叉出的两段尾部各自写成新的 `.jsonl`（新会话 id，标 `conflictForkFrom`），两份都保留，用户可各自查看/合并；原会话回滚到共同前缀。**绝不静默截断丢历史**。
- **UI 处理：自动保留两份 + 顶部提示**（不打断对话）。主副本继续用，分叉的那段另存为 `<sessionId>.fork-<hostId>-<ts>.jsonl`；会话内顶部横幅「检测到历史分叉，已保留两份，可分别查看」，侧栏标 `state: "conflict"` 红点。不弹窗强制选择。

---

## 7. 镜像增量同步流程

### 7.1 首次发现（拉取式）

1. 建立对等连接 / 打开项目时，各自 `peer.session.mirrorList` 拉取对端**共享项目**会话摘要。
2. 对本机没有的 `sessionId`：创建 `mesh-sessions/<id>.jsonl`，`mirrorPull` 从 0 分块拉到 `eof`，校验首行 header `id/version`。
3. 写入 `mesh-sessions-index.json`（`role:"replica"`, `originHostId`, `watermarkByHost`）。

### 7.2 增量跟随（推送触发 + 拉取增量）

1. **写入方**每次 append（每轮结束或流式落盘）后，`debounce 2s`（复用 `activity-sync` 模式）向在线 peer 推 `peer.session.mirrorChanged {sessionId, size}`。
2. **接收方**收到后：若 `size > 本地 size` → 循环 `mirrorPull {offset: 本地size, maxBytes:1MiB}` 直到 `eof`，逐块 append 到本地副本并更新 `size`/`watermark`；若 `size === 本地size` 忽略；若 `size < 本地size` → 疑似重写（见 7.4）。
3. 校验：append 前比对 `headerId/version`；块可带 hash（整体或分块）用于完整性。
4. 只在“有变化”时拉取；空闲零流量。

### 7.3 reconcile（启动/重连）

- `onPeerPlaneReady` 后（沿用 `project-sync` 的 reconcile 钩子）：对每个已知会话 `peer.session.state`/`mirrorList` 取对端 size 与本地比对：
  - 对端更大 → 拉增量补齐；
  - 本地更大且无有效 lease → 推 `mirrorChanged` 让对端拉；
  - 对端已不存在该会话 → 本机副本置 tombstone（从 index 移除并删除文件）；
  - 双方分离 → 冲突 fork。

### 7.4 重写/压缩/删除/改名/分叉

| 事件 | 处理 |
| --- | --- |
| 改名（`appendSessionInfo`） | 追加式增长 → 正常增量同步 |
| 删除会话 | 写者删除后推 `mirrorChanged`+tombstone（或 `state` 返回 not found）→ 对端删副本、index 移除 |
| fork（新会话文件） | 新文件作为新 `sessionId` 的镜像（若绑定共享项目） |
| compaction | **待实现确认**：若为追加式压缩记录 → 正常增量；若重写文件 → 长度回退/头不匹配，触发**整份重建**（删副本重拉），并提示用户 |
| 版本升级（header version 变） | 拒绝增量，整份重建 |

---

## 8. 存储布局与索引

```
%APPDATA%/Pi Agent Desktop/
├─ ...（既有）
├─ mesh-sessions/
│  ├─ index.json                     # MeshSessionEntry[]
│  └─ <sessionId>.jsonl              # 镜像方副本（origin 方仍在 sessionsRoot）
└─ peer-audit.jsonl                  # 既有 peer 审计
```

- `sessionIndex.discoverSessionFiles()` 递归扫 sessionsRoot；需将 `mesh-sessions/` 加入排除集合（沿用 `directoryForkWorkspaceRoot()` 的排除先例），避免镜像被当成本机会话重复索引。
- `mesh-sessions-index.json` 原子写（临时文件 + rename），启动时校验每个 `localPath` 存在与 header 一致，不一致则重建。
- 副本读取复用 `readSessionSnapshot(filePath)` + `buildSessionContext`（只读解析，不需可写），因此查看器可离线渲染镜像。

---

## 9. 写路径与 composer 集成

1. **发送前 acquire**：用户在会话里点发送时，若本机未持有写权 → 先 `sessions.writerAcquire {sessionId}`（renderer RPC → agent-host → 对端 `peer.session.acquire`）。授予成功才执行 `agent.command`/`agent.new`。
2. **授予失败**：输入框保持禁用，顶部提示「A 正在对话，结束后可继续」+「申请接管」；`writerChanged` 流推送到达时自动解锁。
3. **turn 结束释放**：`agent_end`/`running=false` 钩子（可用 `rpc-manager.getRunningRpcSessionIds` + agent 生命周期）→ `sessions.writerRelease`。
4. **心跳**：持有期间 agent-host 每 10s 发 `peer.session.heartbeat`；进程退出/窗口关闭时尽力 `release`。
5. **代理写入**：无论本地会话还是镜像会话，写入都落**本机副本**；对端通过镜像增量拿到尾部。写者身份记入 `desktop/writer` 审计行。

---

## 10. 安全与隐私

- **两级门槛**：
  - 读镜像：`allow.sessionHistory`（默认开，与 P2 一致；仅共享项目）。
  - 写会话：**新增 `allow.sessionWrite`——共享项目默认开**（与读一致，配对后即可跨机续写），设置页保留总开关可关；私有项目永不出本机。未开启时 `acquire`/`release`/`heartbeat` 返回 `PEER_SESSION_DISABLED`。写意味着对端可向你会话注入内容（prompt injection 通道），故保留显式关闭入口。
- **仅共享项目**：`projectIsShared(project)` 为真才参与镜像与写权；私有项目永不出本机。
- **审计**：每次 grant 追加 `desktop/writer` 行；peer 审计写既有 `peer-audit.jsonl`（方法/结果/sessionId）。
- **尺寸上限**：单会话 ≤50 MiB、单块 ≤1 MiB；内嵌图片（`ImageContent` base64）默认保留但受单会话上限约束，超限截断并标 `truncated`（可选「剥离图片」策略以减轻带宽）。
- **不落 Relay**：全部内容只在端点间 E2EE 传输与本地落盘。

---

## 11. 前端交互

### 11.1 侧栏

- 新增「**共享会话（跨机）**」分区（可复用在 `PeerSessionSection` 附近），列出本机镜像 + 本项目参与的共享会话，行显示：来源主机徽标、写权状态（我的/对端/空闲）、同步状态点（`syncing`/`synced`/`stale`/`conflict`）。
- 会话在 **创建方** 仍出现在其项目组内，并加「共享」徽标；对端出现在「共享会话」分区。

### 11.2 会话视图与输入

- 打开共享会话：读本地副本渲染（复用 `RemoteSessionViewer`/`MarkdownBody` 的只读渲染，或新 `SessionViewer` 支持写态）。
- **写权不在本机** → 输入框禁用 + 顶部条：
  - 「`<host>` 正在对话中，结束后可继续」；
  - 「申请接管」（`sessions.writerAcquire {force:true}`）；
  - 对方 turn 结束后自动解锁（`writerChanged` 流）。
- **本机持有** → 正常输入；顶部显示「你正在对话」（可点「让出」= `writerRelease`）。
- **空闲** → 首次发送自动 acquire。

### 11.3 流与 RPC（渲染层）

- 新流：`sessions.mirrorChanged`（`{sessions|sessionId, state, size}`）、`sessions.writerChanged`（`{sessionId, writer?}`）。
- 新 RPC：
  - `sessions.mirrorList`（列出本机镜像/共享会话 + 写权态）
  - `sessions.mirrorContext`/`mirrorContextPage`（读副本分页，复用 history 分页）
  - `sessions.writerState` / `sessions.writerAcquire`（含 `force`）/ `sessions.writerRelease`
- 全部仍由 agent-host 代理到 peer-service，渲染层不直连。

### 11.4 i18n

新增键（三语）：`sharedSessionSection`、`sharedSessionWriterMine`、`sharedSessionWriterPeer`（含 `{host}`）、`sharedSessionBusyHint`、`sharedSessionTakeover`、`sharedSessionGiveUp`、`sharedSessionSyncState`（syncing/synced/stale/conflict）、`sharedSessionConflictHint` 等；按 `check:i18n` 补 `src/renderer/i18n/session.ts`。

---

## 12. 实现文件清单（按阶段）

**协议与后端（P3-1 / P3-2）**

- `src/agent-host/peer/policy.ts`：白名单增 `peer.session.mirrorList/mirrorPull/mirrorChanged/acquire/release/heartbeat/state`。
- `src/agent-host/peer/session-sync.ts`（新）：镜像拉取/推送、写权租约状态机、`desktop/writer` 审计行、reconcile、冲突 fork。
- `src/agent-host/mesh-session-store.ts`（新）：镜像目录、`index.json` 读写、append 校验、枚举。
- `src/agent-host/session-index.ts`：`discoverSessionFiles` 排除 `mesh-sessions/`。
- `src/agent-host/handlers/sessions.ts`：`mirrorList/mirrorContext/writerState/writerAcquire/writerRelease` 处理器与流发射；`peer` 端口注入（沿用）。
- `src/agent-host/index.ts`：创建 `sessionSync`、并入 `peerExtras`、`onPeerPlaneReady` 内 reconcile、`agent_end` 释放、`mirrorChanged`/`writerChanged` 流。
- `src/agent-host/remote/controller.ts`：`peerAllowSessionWrite()`、presence 复用；必要时把 `sessionSync` 的 push 挂到 `setPeerSyncActive`。
- `src/contract/api.ts`：新增 RPC 与 Stream 定义。
- `src/contract/types.ts`：`SessionWriter`、`MirrorSessionInfo`、`MirrorSyncState`。
- `src/contract/desktop.ts`：`allow.sessionWrite?: boolean`（**默认开**，按 §16 决策 1；设置页总开关暂缺）。

**前端（P3-3）**

- `src/renderer/hooks/useMirrorSessions.ts`（新）：`sessions.mirrorList` + `sessions.mirrorChanged` 流。
- `src/renderer/hooks/useSessionWriter.ts`（新）：`sessions.writerState` + `sessions.writerChanged` 流 + acquire/release。
- `src/renderer/components/sidebar/MirrorSessionSection.tsx`（新，或在 `PeerSessionSection` 扩展；实际落地名见 §17）。
- `src/renderer/components/ChatWindow.tsx` / `ChatInput.tsx`：写权禁用态、顶部条、申请接管/让出。
- `src/renderer/i18n/session.ts`：新增文案（三语）。

**测试**

- `src/agent-host/peer/session-sync.test.mjs`（新）：镜像增量、offset/gap、header 校验、acquire 互斥/grant/拒绝（busy/behind/diverged）、heartbeat/TTL、release、冲突 fork、reconcile、删除/改名/重写。
- `src/agent-host/mesh-session-store.test.mjs`（新）：index 原子写、append 校验、路径排除。
- `src/renderer/components/sidebar/mirror-sessions.test.mjs`（新）：分区渲染、写权禁用/解锁、申请接管。
- `src/agent-host/peer/peer-link-e2e.test.mjs`：扩展真 Relay 双主机——A 镜像 B 会话 → A acquire 写入 → B 收到增量 → B release 后 A 再写；断言互斥与收敛。
- 门禁：typecheck / lint / `eslint src/renderer --max-warnings=0` / `check:i18n` / `check:architecture` / `npm test`（收尾单独运行，避免并行 flaky）。

---

## 13. 分阶段实施与验收

| 阶段 | 交付 | 验收 |
| --- | --- | --- |
| **P3-1 镜像读** | `mirrorList/mirrorPull/mirrorChanged`、mesh 存储/index、sessionIndex 排除、只读分区 UI、reconcile | 两端在线即可在共享分区看到对方会话；增量跟随；离线可读；单测+e2e（读） |
| **P3-2 写权租约** | `acquire/release/heartbeat/state`、状态机、turn 边界释放、`allow.sessionWrite`（默认开，按 §16）、审计行 | 两机互斥可验证：A 持有时 B acquire 被拒；A release 后 B 可写且 A 收到尾部；冲突 fork 保尾；单测+e2e（写） |
| **P3-3 UI 锁与接管** | 写权禁用/解锁、申请接管/让出、force 接管、冲突提示、i18n | 交互可测；渲染层单测；三语 i18n |

---

## 14. 测试策略

- **单元**：状态机每转移（idle↔held↔takeover、TTL 过期、force）；acquire 的 busy/behind/diverged 分支；offset 分块与 eof；header/version 校验；index 原子写；reconcile 三分支；删除/改名/重写/压缩。
- **集成（真 Relay 双主机）**：镜像读收敛；acquire 互斥；release 后接力；分区冲突 fork；帧预算下大块分片不超限。
- **渲染层**：分区渲染、禁用/解锁、申请接管流程（复用 `dom-test-env` + portal 桩）。
- **回归**：全量 `npm test` 单独运行；确认 flaky 集合与本次无关（沿用既有判定方法）。

---

## 15. 边界、风险与回滚

| 风险 | 缓解 |
| --- | --- |
| 分区脑裂 | 乐观锁 + 冲突 fork 保尾，不静默丢历史 |
| 大会话/内嵌图片 | 单会话 50 MiB 上限、1 MiB 分块、可选剥图 |
| 帧限流 | 串行分块、全局并发上限、心跳低频 |
| compaction 语义 | 先确认 pi 是否重写；重写则整份重建 |
| 时钟漂移 | TTL 用本地单调时钟 + 对端 `expiresAt` 双判 |
| >2 台 | 首期点对点；协议留 `quorum` 字段，后续做多数派 |
| 回滚 | `allow.sessionWrite` 默认开，关闭（配置级，后续进设置页）即回到 P2 只读行为；镜像文件独立目录，删除即清除 |

---

## 16. 已确认决策（2026-12-08）

1. **写权默认**：`allow.sessionWrite` **共享项目默认开**，设置页保留总开关可关。
2. **共享会话 UI**：独立「共享会话」分区（不并入项目组）。
3. **内嵌图片**：保留，受单会话 50 MiB 上限+超限截断。
4. **冲突处理**：保尾 fork；UI **自动保留两份 + 顶部提示**（不弹窗强制选择）。
5. **多台**：首期只做两机点对点；协议留 `participants`/quorum 字段但不启用。
6. **旧会话绑定**：不做（旧数据不处理）。

---

## 17. 实施状态（2026-12-08 · 已落地）

P3-1 / P3-2 / P3-3 已按本文设计实现并通过验证。接手时**以代码为准**，与上文设计的差异如下：

* **协议扩展**：`peer.session.mirrorList / mirrorPull / mirrorChanged / delete / acquire / release / heartbeat / state` 全部落到 `peer/policy.ts` 白名单 + `peer-service.ts` extras，Relay 零改动；`peer.session.delete` + `mesh-sessions/deleted.json` tombstone 实现双端同步删与防离线复活。
* **项目绑定与双向回推**：`projects.ts` 通过 `listBoundSessions()` 将 `project-registry.ts` 绑定投影给 `activitySync / sessionHistory / sessionSync / sessionWriter`，并通过 `resolveAnySessionPath()`、`resolveProjectWorkspaceForSession()` 支持在主聊天区直接查看与续写镜像会话；镜像上的续写也会增量回推回原端原生 JSONL。
* **镜像目录**：实现为 `desktopDataRoot()/mesh-sessions/` + 同目录 `index.json` / `deleted.json`（§7.3/§8 写作 `mesh-sessions-index.json`，以代码为准）；`session-index.ts` 已排除该目录。
* **写权默认值与设置页开关**：`allow.sessionHistory / allow.sessionWrite` **共享项目默认开**（§16 决策 1），「设置 → 设备互联」已提供 `PeerDevicesSettings` UI 开关。
* **冲突处理**：`diverged` 时 `mesh-session-store.forkReplicaTail` 保尾 fork；前端只做"保留两份"顶部提示，不弹窗强制选择（§16 决策 4）。
* **前端实现（交互演进）**：原规划的独立 `MirrorSessionSection` 与 `PeerSessionSection` 不再在侧栏主路径挂载；镜像会话直接在 `SessionSidebar.tsx` 按 `projectId` 并入「互联项目」时间线（`SessionTree.tsx`），点击即在 `ChatWindow.tsx` 中查看与申请写权续写；`SessionWriterBar.tsx` + `hooks/useSessionWriter.ts` 提供接管/让出/保尾提示。
* **未做 / 已知限制**：重写检测仅覆盖"长度回退 / header 不匹配 → 整份重建"；内嵌图片不剥离（只受 50 MiB 上限）；多台 quorum 未启用；冲突两份需人工处理。
* **代码状态**：改动在工作树**未提交**（HEAD `b343c57`）。总览与待办见 [docs/mesh-handoff.md](./mesh-handoff.md)。