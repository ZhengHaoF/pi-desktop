# 多机互联 P1/P2：状态感知、文件/Git 体验补全与跨机会话接力

## 任务要求

### 用户原始 QUERY

> 我正在开发 d:\work\pi-desktop（多机互联 P2P Agent Desktop），目前已完成了多机项目对等编辑、对等删除、纯远端项目执行、远端 AGENTS.md 加载及远端文件浏览/@补全，最新代码已提交并推送到 main 分支（commit b343c57）。
>
> 请先阅读以下文档了解仓库约定、架构设计与当前进度，然后再动手：
>
> 1. AGENTS.md 和 docs/ui-components.md（UI 控件、语义 token、i18n 与检查门禁约定）
> 2. docs/mesh-project-design.md（重点看第 13–15 节的已落地状态与下一阶段规划）
> 3. docs/mesh-project-edit-and-remote-context-design.md（参考最近一期已落地的对等边界与实现细节）
>
> 接下来我们需要按优先级推进以下两个新需求（请复用现有的 Relay 零存储与 E2EE peer-service 体系，不要推翻现有架构）：
>
> ### 需求一（P1，优先）：跨设备状态感知与文件 / Git 体验补全
>
> 1. 主机在线状态指示：在侧栏项目列表与右侧 FileExplorer 远端根标题处，直观标出远端电脑「在线 / 离线 / 同步中」，避免对端关机时点开远端文件才报错。
> 2. 远端 Git 状态 & Diff、图片/文档预览与文件下载：目前 useFileExplorer.ts / file-explorer-data.ts / FileViewer.tsx / FileExplorer.tsx 对带 hostId 的远端路径跳过了 git.status、Diff、二进制预览且隐藏了下载；补齐后端 peer 协议与前端支持，使远端看改动/看文件/下载的体验接近本地。
> 3. 同项目多端并发提醒：同一共享/多机项目允许两端各自独立开会话，通过 Peer 轻量同步各端当前正在运行（running）的会话数，在侧栏或聊天区顶部给出温和的并发提醒，避免双端同时误改同一远端文件（不要做成硬锁阻塞）。
>
> ### 需求二（P2）：跨机会话历史查看与接力
>
> - 目前对话记录仍只存在发起会话的那台电脑本地；经常跨设备（家里 A / 公司 B）使用同一项目时，希望做到：
>
> 1. 同项目对端会话历史只读列表同步 / 按需拉取查看（从在线对端按需读取，不存 Relay）；
> 2. 查看后支持「基于摘要在本机新开会话接力」继续协作。
>
> 请你在读完上述文档和相关关键代码后：
>
> 1. 先分别给出 P1 和 P2 的具体技术方案（涉及的协议/文件/安全与性能边界、待确认的产品细节）；
> 2. 等我审阅确认方案后，我们再分阶段动手实现并跑完验证。

### 明确调整

- 2026-12-08 用户：「打包一个绿色版 zip，我测一下」——交付免安装便携 zip（win-unpacked）供实测。
- 2026-12-08 16:23 用户：「还是得做做真正的会话跨机同步/镜像，你评估一下怎么做吧」——要求评估真·会话跨机同步/镜像（非只读查看）方案，先出设计评估待确认，不立刻改码。
- 2026-12-08 用户回复「好的，开始动手吧」：方案获批，按方案中推荐默认细节实施（syncing=gateway connecting/reconcile；远端无 watch、Diff=工作区 vs HEAD；下载50MiB/预览10MiB、音频暂缓；侧栏徽章对端running≥1常显、聊天横幅双方running≥1可关闭；P2仅共享项目会话、离线stale内存缓存、文本全文+工具折叠、确定性摘要≤32KiB；allow.sessionHistory 默认开，与 allow.write 同级）。进入分阶段实现。

- 2026-12-08 18:02 用户：「我要换 AI 开发了。帮我把之前那个交接文档和各种文档更新一下，然后写一段提示词给我，方便直接转移到下个 AI 开发」——本条为新一轮任务：①更新交接文档（本文档）与各设计文档状态；②产出一段自包含、可直接粘贴给下一个 AI 开发的交接提示词。不改动代码业务逻辑。

### 需求清单

- r1 (must, content_quality)：先阅读 AGENTS.md、docs/ui-components.md、mesh-project-design.md 第 13–15 节、mesh-project-edit-and-remote-context-design.md 及相关关键代码，再给方案。
- r2 (must, content_quality)：给出 P1 具体技术方案，覆盖①主机在线状态指示（侧栏项目列表 + FileExplorer 远端根标题，在线/离线/同步中）②远端 Git 状态 & Diff、图片/文档预览、文件下载（补 peer 协议 + 前端）③同项目多端 running 会话数轻量同步与温和并发提醒（非硬锁）。方案含协议/文件/安全与性能边界/待确认产品细节。
- r3 (must, content_quality)：给出 P2 具体技术方案：对端会话历史只读列表同步/按需拉取查看（不存 Relay）+ 基于摘要在本机新开会话接力。方案含协议/文件/安全与性能边界/待确认产品细节。
- r4 (must, delivery)：本轮只交付方案供审阅；用户确认后才分阶段实现并跑验证。不得先行改代码。
- r5 (must, content_quality)：复用现有 Relay 零存储与 E2EE peer-service 体系，不推翻现有架构。
- r6 (must, delivery)：更新交接文档与各设计文档（mesh-project-design §14/§15、mesh-session-sync-design、edit-and-remote-context 指向、本文档），使文档与实际代码状态一致。
- r7 (must, delivery)：产出一段交接提示词，自包含（含仓库约定、门禁、已完成能力、协议清单、坑位、未完成项与下一步），可直接粘贴给下一个 AI 开发，无需再补背景。
- r8 (must, content_quality)：提示词与文档不得虚构未提交/未实现的状态；改动仍在工作树未提交这一事实必须写明。
- r9 (must, content_quality)：提示词须沿用用户长期约束——复用 Relay 零存储 + E2EE peer-service，不推翻现有架构；并发提醒不做硬锁；先给方案待确认再动手的分工方式。

## 环境理解

- 仓库 D:\work\pi-desktop，git main @ b343c57，工作区干净。Windows + git-bash；验证门禁：typecheck / lint / npm test / check:architecture（完整 verify）。
- UI 约定：ui/ 共享组件唯一控件来源（ESLint 拦截裸元素）；语义 token；t(key, fallback) + i18n-dictionaries 中文；新组件带 .test.mjs；StatusDot 可用于状态点。
- 已读关键代码事实（来源为本轮 read/grep）：
  - peer 平面：`remote/gateway.ts` peerRequest（白名单 `peer/policy.ts`，默认 15s 超时，E2EE seal/open，钉扎公钥）；`peer/peer-service.ts` root 校验 + extras 扩展点（peer.project.* / settings-sync 走 extras）；读上限 4MiB、写 4MiB、list 2000、find 500、walk 20k/深度16。
  - Relay：`server/src/hub.ts` 对 hello 之后**每一帧**做 checkRateLimit（默认 240 帧/60s/连接，超限 ws.close 1008）——分块传输/轮询必须计入该预算；路由仅放行已配对主机，零存储。
  - 在线态：`remote/controller.ts` peerHosts() = 配置 peers + relay peer.pair.list online 标志；gateway 状态 disabled/stopped/connecting/ready，2s 状态轮询；onPeerPlaneReady → projectSync.reconcile（3 次尝试）。`projects.hosts` RPC 已存在；SessionSidebar 仅在打开创建弹窗时拉取，无推送流。
  - 文件面：`handlers/files.ts` list/read/meta/index 已支持 hostId；远端 read 仅 utf8，二进制靠 \u0000 检测后降级（base64 空内容）；files.download / files.preview / git.status（handlers/worktrees.ts → shared/worktree.getGitStatus，git 10s 超时）均仅本地。
  - 前端：useFileExplorer/file-explorer-data 对 hostId 跳过 git 与 watch；FileExplorer 下载按钮 `!hostId`；FileViewer hostId 一律 TextFileViewer（无下载、无 Diff；本地 Diff 由 watch 的 prevContent 驱动，DiffView 接收 old/new 内容）。file-blob.ts readFilePayload 已带 hostId，fileToObjectUrl/downloadFileViaRpc 未带。
  - 会话面：JSONL + session-index 扫描；sessions.list 返回 SessionInfo[]（含 projectId/projectContext）+ runningSessionIds（rpc-manager.getRunningRpcSessionIds）；sessions.export 支持 md/json/bundle；readSessionSnapshot + buildSessionContext 可离线解析；sessions.contextPage 分页先例。渲染层 subscribe(topic,key,on) 流机制（projects.changed / sessions.changed / agent.running）。
  - 共享授权：projectIsShared / sharedLocalRoots() 每请求现算；私有项目不出本机。

## 规划及进度

### 当前计划

- [x] 阅读约定/设计文档与关键代码（r1）
- [x] 产出 P1 技术方案（r2，已在对话交付，待审阅）
- [x] 产出 P2 技术方案（r3，已在对话交付，待审阅）
- [x] 用户审阅确认（r4，2026-12-08 获批，按推荐默认实施）
- [x] P1-a 在线态（已落地：controller presence 聚合/20s 轮询、projects.hosts+state、peers.changed 流、usePeerPresence、ProjectSessionGroup/FileExplorer StatusDot+离线守卫+上线自动刷新；typecheck/lint/i18n/architecture/单测 15+24 全过）
- [x] P1-b Git/二进制/下载（已落地：peer.git.status/diff + peer.fs.readBinary（2MiB/块）；getGitFileDiff（HEAD vs 工作区、1MiB/侧、二进制/未跟踪/删除语义）；files.read/preview/download + git.status/diff hostId；每 peer 串行分块队列；前端远端 git 头/下载/图片文档预览/按需 Git Diff（复用 DiffView）、远端音频仅下载；typecheck/lint/i18n/architecture + 24 单测全过）
- [x] P1-c 并发提醒（已落地：peer/activity-sync.ts（update/get extras、2s 防抖推送、ready 拉取、TTL 90s、接收端共享过滤）；running 变化钩子 subscribeRunningSessions→schedulePush；peers.activity RPC+流；侧栏 warning 徽章 + AppShell 双方 running 时可关闭横幅；typecheck/lint/i18n + 8 单测全过）
- [x] P2-a 历史列表/查看（已落地：peer/session-history.ts（list/context extras、共享项目守卫、allow.sessionHistory 地板、≤200 摘要/首条 200 字、cursor 分页默认 40 轮/256KiB≤2MiB、文本全文+工具折叠 name/isError）；sessions.remoteList（45s 内存缓存、离线回退 stale）/remoteContext；PeerSessionSection 侧栏按需分区 + RemoteSessionViewer 只读 Dialog 分页；三语 i18n；后端 7 单测 + 前端 1 单测；全量 npm test 2641·0 失败）
- [x] P2-b 接力（已落地：peer.session.summary extras + buildSessionSummary（确定性≤32KiB：goal/最近8轮/latest assistant/tools）；sessions.remoteSummary RPC+handler；RemoteSessionViewer「在本机继续」按钮+useConfirm 确认+来源标注预填；ProjectSessionGroup.handlePeerHandoff 写 new:${projectId} 草稿（setDraft/flushDraft）+onNewSessionInProject 本地根导航；remoteOnly 禁用接力；三语 i18n；后端 summary 单测 + 前端接力流程单测）
- [x] T11 打包绿色版 zip（已交付：build-main/relay/vite 重建 out/（含本次改动，跳过未改的 helper 交叉编译）→ electron-builder --dir 产出新 win-unpacked（589MB，exe/app.asar 16:02）→ 重命名 -mesh 便携目录 → .NET ZipFile.CreateFromDirectory Optimal 压缩。产物 dist/Pi-Agent-Desktop-0.7.2-win-x64-portable-mesh.zip（217,751,743 字节≈208MB，265 条目，顶层文件夹+exe+app.asar+relay+toolchains+herdr+helper 齐备已验）。跳过含 flaky 全量测试/浏览器 e2e 的 verify 门禁，静态质量门禁已单独验过）
- [x] T10 全量验证收尾（静态门禁全绿：typecheck/lint/eslint renderer 0 警告/i18n 1928 三语/architecture 712；定向单测全过；peer-link-e2e 扩展单独通过；全量并发超时 flaky 四项单独运行 50/15/5/17 全过，确认非回归）
- [x] T12 P3 会话跨机同步（P3-1 镜像读 / P3-2 写权租约 / P3-3 UI 锁与接管）全部落地并重新打包（详见第 116 行证据与 docs/mesh-session-sync-design.md）
- [x] T13 更新交接文档与各设计文档状态（r6，2026-12-08 18:15：新增 docs/mesh-handoff.md；mesh-project-design §15 标注已实现并新增 §16 实施状态；mesh-session-sync-design 修正 allow.sessionWrite 默认开、组件名与目录名、补 §17 实施状态与差异；edit-and-remote-context 状态行指向交接文档）
- [x] T14 产出直接可用的交接提示词（r7，docs/mesh-next-ai-prompt.md，已交付）

### 方案要点（已交付待审阅，实现时以此为准并按用户拍板修订）

- 全部新增能力走现有 peer 平面（白名单 + extras），**Relay 服务端零改动**；唯一 Relay 约束是逐帧限流 240/60s，靠客户端预算/串行化满足。
- P1-a：controller 聚合 gateway 状态 + peer.pair.list（~20s 轮询）+ reconcile 进行中 → online/offline/syncing；新 RPC `peers.status` + 流 `peers.changed`；渲染层 usePeerPresence → ProjectSessionGroup / FileExplorer 远端根 StatusDot；离线禁用展开并提示。
- P1-b：新 peer 方法 `peer.git.status`（复用 getGitStatus）、`peer.git.diff`（HEAD vs 工作区，old/new 各 ≤1MiB，复用 DiffView）、`peer.fs.readBinary`（base64 分块 ≤2MiB/帧）；handlers：git.status/files.read/files.preview/files.download 增 hostId；下载 ≤50MiB、预览 ≤10MiB 对齐本地；每 peer 串行分块；远端不做 watch，手动刷新 + 上线自动刷新。
- P1-c：extras `peer.activity.update`（推送，2s 防抖）/`peer.activity.get`（ready 拉取）；仅共享项目的 running 计数 + projectId；接收端内存 TTL 90s；侧栏徽章 + 聊天顶部温和可关闭横幅；无硬锁。
- P2-a：extras `peer.session.list`（仅本机共享项目绑定的会话，≤200 条摘要）/`peer.session.context`（分页 ≤2MiB，文本全文 + 工具条目折叠，不含原始工具输出）；RPC sessions.remoteList/remoteContext；请求端仅内存缓存（列表 TTL 30–60s，离线显示 stale 缓存）；只读 RemoteSessionViewer。
- P2-b：extras `peer.session.summary`（源端确定性摘要 ≤32KiB）→ 本机 agent.new 注入接力上下文（不复制 JSONL、不迁移进程）；第一期不做模型压缩摘要。
- 待确认产品细节 9 项已在对话列出（同步中语义、Diff 口径/刷新、上限与音频、提醒位置触发、P2 范围/离线缓存/保真/摘要方式/隐私开关）。

### 未解决项与下一步

- P1（a/b/c）+ P2（a/b）全部实现并验证完成。静态门禁全绿；定向单测全过；e2e 扩展（probe 6 命令 + session-history extras；e2e step10-12 P1-b git/diff/readBinary + P2 session 共享守卫）单独通过。
- 全量 npm test 的失败纯为并发负载超时 flaky（每次失败集合不同：fork/execution-history/pi-104-runtime-regression/rpc/file-suggestions/e2e-step1/peer-shell-EBUSY），所属文件均非本次改动对象；逐个单独运行全过（fork 50、execution-history 15、pi-104 5、rpc 17、suggestions 10、e2e 1）。确认非回归。
- 改动在工作树（未提交，用户未要求提交）。后续可选：allow.sessionHistory 设置 UI 开关（当前配置级地板默认开）；两台真机实测；用户审阅后提交。
- 真机实测反馈（2026-12-08 16:19，ZHF-WORK ↔ DESKTOP-S2KNL0C）：两端「来自对端电脑的会话」均「对端电脑暂无会话」；本机「前后端联调」项目组也「暂无会话」但聊天区有对话；用户问「为啥对话不同步」。诊断：peer.session.list 与本地项目组均按 session.projectId===projectId 严格匹配（desktop-projects.ts:30、session-history.ts:48），可见对话所属会话未绑定该共享项目 projectId（或两端项目 id 不同），故两端均空。P2 设计为只读按需查看+摘要接力，不做对话双向同步。待用户定：修正绑定/改进空态提示让只读查看生效 vs 新增真·对话跨机同步（需扩展设计）。
- 2026-12-08 16:23 用户选定做真·跨机同步/镜像。P3 评估（已交付对话，待确认）：推荐「单向增量镜像 + 本机 fork 续写」，首期不做双向共写。协议：peer.session.stat / peer.session.readFrom(offset,length≤1MiB，base64 分块) / peer.session.listMirror；源侧会话追加后 debounce 2s 推 peer.session.changed（复用 activity-sync 模式），镜像方按 lastOffset 拉增量；上线 reconcile 比对 stat.size。存储：镜像落独立目录并排除于 sessionIndex 扫描（仿 directoryForkWorkspaceRoot 先例），配 mirror-index.json(lastSyncedSize/header id/version)；追加前校验 header/version，只追加不重写，不匹配则标记 corrupt 重建。边界：仅共享项目会话 + allow.sessionHistory 地板 + 单会话≤50MiB、单块≤1MiB；UI 独立只读镜像分区（复用 RemoteSessionViewer/MarkdownBody）；续写=fork 成本地新会话（新 id、绑当前 projectId）。关键事实：会话 JSONL append-only（首行 header {type:session,id,cwd,version}、其后逐条 append），根 getAgentDir()/sessions，本机 sessions 约 59M、单文件可多 MB、ImageContent 含 base64（会话可内嵌图片）；peer 平面 request/response 无流式，Relay 逐帧 240/60s、单读 4MiB；project-sync 为单向 owner/revision 无 merge 范式。开放问题：实时推 vs 按需拉、内嵌图片保留/上限、镜像独立分区 vs 并入项目组、fork vs 直改镜像、是否后续双向单写者租约。下一步：等用户拍板语义与默认后分 P3-1（镜像）/P3-2（fork 续写）阶段实现 + 门禁。
- 2026-12-08 16:31 用户定方案：双向可见 + 单写者互斥（同一时刻仅一端可写，另一端等待/接管，非并发合并），要求出详细设计文档。方案核心：会话=复制的 append-only JSONL 日志；写权=分布式单写者租约（两机 grant/release/heartbeat、baseSize 对齐、乐观锁校验 size、TTL 30s/心跳 10s、分区冲突 fork 保尾）；读=镜像增量同步（peer.session.mirrorList/mirrorPull/mirrorChanged，独立目录排除 sessionIndex）；写=peer.session.acquire/release/heartbeat/state；写权为更高门槛 allow.sessionWrite（默认关）。交付物：docs/mesh-session-sync-design.md（详细设计文档）。实施：P3-1 镜像读 / P3-2 写权租约 / P3-3 UI 锁与接管。

- 2026-12-08 18:20 交接完成：新增 docs/mesh-handoff.md（14 节：摘要/环境/Git 状态/架构地图/能力清单/协议/RPC 流/开关/存储与隐私/常量/门禁/坑位/真机验收/待办/下一步/索引）与 docs/mesh-next-ai-prompt.md（可直接粘贴的接手提示词）；设计文档状态已对齐代码：mesh-project-design §15 标注已实现 + 新增 §16；mesh-session-sync-design 修正 allow.sessionWrite 默认关→默认开（§3/§12/§13/§15 四处）、组件名 MirrorSessionSection、新增 §17 实施状态与差异；edit-and-remote-context 状态行指向交接文档。复验：check:i18n 1938、check:architecture 719 全绿；代码计数校正为 37 改 + 23 新增源码/测试 + 4 新增文档（+2356/-152）。

## 关键证据及证据分析

- Relay 逐帧限流：server/src/hub.ts:121（checkRateLimit 在 routeEnvelope 之前，作用于所有帧）→ 50MiB 下载≈25+ 帧，需串行化分块传输并预留轮询预算。
- 远端二进制降级现状：src/agent-host/handlers/files.ts:273-286（\u0000 → base64 空内容）。
- 下载隐藏现状：FileExplorer.tsx:172（!hostId）、FileViewer.tsx:1043（!hostId）。
- git 跳过现状：file-explorer-data.ts:41、useFileExplorer.ts:62/120。
- extras 先例：peer/project-sync.ts、peer/settings-sync.ts（应用级方法不做路径校验、走同一白名单/审计）。
- P2-a 落地证据：peer/session-history.ts（simplifyMessages 文本全文/工具折叠、assertSharedProject 守卫、分页字节预算）；handlers/sessions.ts remoteList/remoteContext（peer 端口注入、45s 缓存）；controller.peerAllowSessionHistory()（config.peer.allow.sessionHistory!==false）；contract/types.ts RemoteSessionSummary/RemoteSessionMessage；前端 RemoteSessionViewer.tsx + sidebar/PeerSessionSection.tsx。单测 peer/session-history.test.mjs 7/7、sidebar/peer-sessions.test.mjs 1/1。
- 接力注入入口：contract/api.ts:359 agent.new params.message?:string 会自动发送一轮 prompt（agent.ts:100），故接力改用渲染层草稿预填（非 agent.new message）：setDraft(`new:${projectId}`,{value:prefill,images:[]})+flushDraft → onNewSessionInProject（SessionSidebar 用 localPrimaryProjectPath 接线，自动本地根+导航）。ChatWindow draftKey=`new:${project.id}` 与预填键一致。
- P2-b 落地证据：session-history.ts buildSessionSummary/summary extras；sessions.ts remoteSummary；RemoteSessionViewer.tsx handleHandoff+useConfirm；ProjectSessionGroup.tsx handlePeerHandoff；peer-host-probe.ts sessionHistory extras+6 命令；peer-link-e2e.test.mjs step10-12。GitFileDiffResult 字段为 oldContent/newContent（非 old/new）。

## 工具使用与问题反馈

- 无阻塞。memory_search 未命中本仓库相关历史任务（仅无关 cockpit 条目），不采用。
- 重要教训：P1-a/b/c 各阶段只跑了定向单测+静态门禁，未跑全量 npm test，累积 6 个回归到 P2-a 才暴露——①file-explorer.test.mjs 2 例：P1-a FileExplorer 引入 usePeerPresence 新增 peers.changed 订阅，使测试源索引错位/StrictMode 源数 4≠2/emit 误投 apply(event.hosts)；②sidebar-menus/use-session-list/session-sidebar-bulk 3 文件 esbuild 崩溃：P2-a ProjectSessionGroup→PeerSessionSection→RemoteSessionViewer→MarkdownBody 拉入 katex 字体（无 loader）。修复按仓库虚拟化惯例：file-explorer 桩 usePeerPresence；三侧栏夹具桩 MarkdownBody（+SessionSidebar 夹具桩 usePeerPresence/usePeerActivity）。修复后 4 文件 7/6/12/9 全过，全量 2641·0 失败。另修正一处意外改动：sessions.rename 契约 result 被误改为 {name}，恢复为 HEAD 的 {ok:true}（handler 未变）。今后每阶段收尾跑全量 npm test。
- 全量并行负载 flaky：npm test 与 lint/eslint/i18n 等重型 bash 并行时，timing 敏感测试（e2e relay 配对、fork、suggestions）会 120s 超时或 EBUSY；单独运行均通过。收尾全量应单独运行（不并行竞争 CPU）。session-sidebar-bulk 因 P2-b ProjectSessionGroup 新增 @/lib/draft-store 导入需纳入 realModules（已修，9/9）。

## 中间产物与文档

- 本文档：任务状态与需求依据（内部记录，指向交接文档）。
- 交接文档（新增，已交付）：docs/mesh-handoff.md（架构地图/能力清单与文件索引/协议表/开关与常量/门禁与坑位/真机验收清单/未完成项）。
- 交接提示词（新增，已交付）：docs/mesh-next-ai-prompt.md（自包含，可直接粘贴给下一个 AI 开发）。
- 代码改动：P1/P2/P3 全部落地于工作树（37 个文件修改 + 23 个新增源码/测试，`+2356/-152`，未提交）。
- 绿色版便携 zip（已导出交付）：D:\work\pi-desktop\dist\Pi-Agent-Desktop-0.7.2-win-x64-portable-mesh.zip（≈208MB，免安装，解压后运行「Pi Agent Desktop.exe」）。中间脚本 C:\Users\zheng\AppData\Local\Temp\make-portable-zip.ps1。
- 详细设计文档（已导出交付）：docs/mesh-session-sync-design.md（「双向可见 + 单写者互斥」方案；16 节：术语/数据模型/协议/状态机与并发正确性/镜像增量同步/存储与索引/写路径与 composer/安全/前端/文件清单/分阶段/测试/边界/待确认；含 6 项待确认）。366 行，已校验。
- 2026-12-08 16:39 用户确认：写权 `allow.sessionWrite` 共享项目默认开；冲突保尾 fork + UI 自动保留两份并提示；首期两机点对点；不做旧会话绑定（旧数据不管）。→ 开始按 P3-1 镜像读 → P3-2 写权租约 → P3-3 锁与接管 UI 分阶段实现，复用 P1/P2 门禁与真 Relay e2e。
- P3-1 镜像读已落地：contract（MirrorSyncState/SessionWriter/MirrorSessionInfo + sessions.mirrorList/mirrorContext RPC + sessions.mirrorChanged 流 + allow.sessionWrite）、mesh-session-store（独立目录/index/头校验追加/50MiB·1MiB 上限）、peer/session-sync（mirrorList/mirrorPull/mirrorChanged extras + 增量拉取/reconcile/prune/maintain 地板与推送）、session-index 排除 mesh 根、handlers mirrorList/mirrorContext（复用 pageSessionMessages）、index 装配、controller.peerAllowSessionWrite；前端 useMirrorSessions + MirrorSessionSection（独立分区，离线可读）+ RemoteSessionViewer mirror 模式 + 侧栏挂载 + 三语 6 键。probe 增 mirror-list/pull/changed/reconcile/snapshot/cat/append/announce，e2e step13 真 Relay 镜像全量+增量+私有拒绝。静态门禁全绿（i18n 1934/architecture 716）；定向 15/15 过（store4+sync8+renderer2+e2e1）。全量 2639 仅 3 败已闭环：两侧栏夹具（session-sidebar-bulk/use-session-list）因 SessionSidebar 新增 useMirrorSessions 导入链未虚拟化→按惯例补桩，修复后 21/21 过；peer-service git 用例为 after 钩子 EBUSY（Windows 临时目录清理锁，测试本体过），单独重跑 19/19 绿，确认非回归。P3-1 完成。P3-2 写权租约已落地：peer/session-writer（acquire/release/heartbeat/state extras + acquireLocal/releaseLocal + 本机持有以 held 为准/对端记录按 TTL + 过期且不可达接管 + behind 补齐 + desktop/writer 审计行 + force）、session-sync 暴露 pullTo/announceTo、contract writerState/writerAcquire/writerRelease RPC + sessions.writerChanged 流、policy 白名单 4 法、mesh-store forkReplicaTail 保尾 fork、index 装配（sessionCopyPath origin/replica 解析 + subscribeRunningSessions running→idle turn 结束释放 + writerChanged 流）、handlers writer 端口。probe writer-acquire/release/state/origin-cat，e2e step14 真 Relay 互斥+审计+让出接力+behind 补齐。单测 session-writer 7/7（含 fork）；静态门禁全绿（lint 0/i18n 1934/architecture 717）；全量 2665 仅 2 败闭环（e2e 并行文件启动竞态 + peer-shell EBUSY 清理，单独 1/1 与 5/5 绿，非回归）。P3-2 完成。P3-3 UI 锁与接管已落地：useSessionWriter hook（writerState 快照 + writerChanged 流 + acquire/release，blocked=对端持有且非本机）、SessionWriterBar（对端持有→busy 提示+force 接管，本机持有→让出，conflict→保留两份提示，idle/disabled→null）、ChatInput 可选 sendBlocked 门控发送按钮、ChatWindow 共享判定+发送前 acquire 门控（handleWriterGatedSend）+横幅渲染、MirrorSessionSection 冲突顶部横幅、三语 4 键（1938）。单测 session-writer-bar 3/3 + mirror/composer 19/19 + AppShell 6/6；静态门禁全绿（lint 0/typecheck/i18n 1938/architecture 719）；全量 2668 项 0 失败（exit=0）。P3 完成。重新打包绿色版（17:46）：build-main/relay/vite/prepare-bundled-tools/electron-builder --dir 全成功（跳过未改 helper 交叉编译与含 flaky 全量测试的 verify 门禁；静态门禁与全量 0 失败已单独验过）。旧便携目录被进程占用致重命名受阻，改用从新 win-unpacked 流式逐条目压缩（顶层目录名不变，make-portable-zip-p3.ps1）。产物 dist/Pi-Agent-Desktop-0.7.2-win-x64-portable-mesh.zip（217,761,851 字节≈208MB，265 条目，exe/app.asar/relay.mjs/helper 齐备，out/main/agent-host.mjs 含 peer.session.acquire/mirrorPull/desktop/writer、renderer 含 sharedSessionTakeover/mirrorSessionsHeader 已抽查）。已 file_export 交付。改动仍在工作树未提交（用户未要求提交）。dist 留有 win-unpacked 与旧便携目录（占用）两份构建中间目录，不影响 zip 交付。
