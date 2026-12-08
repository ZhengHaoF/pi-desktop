# 跨主机项目编辑与远端上下文/文件浏览设计

* 状态：已实现（含已拍板细节：纯远端编辑支持追加本机目录；远端 `@` 引用采用 `@[hostId]<path>` 形式；后续 P1/P2/P3 已落地，总览见 [docs/mesh-handoff.md](./mesh-handoff.md)，历史规划见 [docs/mesh-project-design.md](./mesh-project-design.md) 第 14–16 节）
* 日期：2026-12-08
* 前置文档：[docs/mesh-project-design.md](./mesh-project-design.md)
* 本次涵盖两大能力：
  1. **项目编辑（`projects.update`）**：创建后支持修改项目名称、增删/替换本机目录、调整角色与共享状态，并在已配对主机间安全合并同步。
  2. **远端上下文与文件浏览补全**：会话启动时自动加载远端根目录 `AGENTS.md`、右侧文件树/文件预览支持查看远端文件、输入 `@` 支持补全远端目录文件。

---

## 1. 设计原则与边界

1. **Relay 零改动**：全部复用现有 `peer.fs.read`、`peer.fs.list`、`peer.fs.find` 与 `peer.project.upsert` / `peer.project.list` / `peer.project.delete` 帧，不引入新的 Relay 服务端接口。
2. **目录本地主权（Local Sovereignty）**：
   - 项目名称、共享开关（纯本机项目）是对等共享的逻辑属性；
   - **每台电脑的目录列表（路径、增删、角色、标签、该机主目录）只由该目录所在电脑本地编辑**。任何主机都无权替另一台电脑修改其本地路径。
   - **纯远端项目**在本机没有本地文件夹，在本机打开「编辑项目」时**只允许修改项目名称**，目录区只读提示“位于 `<对端主机>`，请在该电脑上修改目录”。
3. **无并发覆盖**：不能沿用全局单一 `revision` 整包覆盖对端（否则 A 改了本机路径、B 改了项目名或 B 路径，后同步的一方会把先改的目录冲掉）。改为**项目元信息与按主机切片目录各自独立版本**。
4. **安全下限不变**：渲染层依然不直连 peer 协议；所有远端文件树、预览与搜索都由 `agent-host` 代理到对端 `peer-service`，受对端 `sharedLocalRoots()` 与 `PEER_MAX_*` 边界约束。

---

## 2. 第一部分：项目对等编辑（`projects.update`）

### 2.1 各角色可编辑矩阵

| 项目形态（相对当前操作电脑） | 项目名称 | 本机文件夹（增/删/换路径/设主目录/改角色） | 远端文件夹 | 共享开关 |
| --- | --- | --- | --- | --- |
| **纯本机私有/共享项目** | 可改 | 可改（至少保留 1 个本机目录） | 可选：新增已授权远端目录（变成联合项目）或保留为空 | 可切换（私有 ↔ 共享） |
| **联合项目（含本机 + 远端目录）** | 可改 | 可改（至少保留 1 个本机目录，防止误拆空） | 只读展示（标明所在电脑，去对应电脑改） | 强制锁定开启（不可取消共享） |
| **纯远端项目（本机无目录）** | 可改 | 无（不提供本机目录增删，保持纯远端语义） | 只读展示（标明所在电脑，去对应电脑改） | 只读（仅在有本地目录的源电脑控制） |

> 注：若联合项目确实不再需要，直接在侧边栏使用「移除项目」（对等删除 + 墓碑清理），不在编辑窗内把本机目录删成 0 个。

### 2.2 分片版本与合并模型（解决双端编辑互相覆盖）

当前 `DesktopProject` 使用单一 `revision: number` 与整包替换。要同时支持“两边都能改项目名 + 各改各的本地目录”，需要把冲突粒度拆开：

```ts
export interface DesktopProject {
  // 既有字段保持兼容：id, name, roots, primaryRootId, primaryRootByHost, shared, ownerHostId, revision, ...
  /** 元信息（name / shared）独立版本号；仅在修改 name 或 shared 时递增 */
  metaRevision?: number;
  /** 元信息最后修改时间与修改方，同 metaRevision 并发冲突时做确定性决胜 */
  metaUpdatedAt?: string;
  metaUpdatedByHostId?: string;
  /** 每台成员主机自己的目录切片版本号（涵盖该主机的 roots 与 primaryRootByHost[hostId]） */
  rootsRevisionByHost?: Record<string, number>;
}
```

#### 合并规则（`applyRemoteProject(fromHostId, incoming, localHostId)`）
1. **墓碑优先**：若 `id` 存在于 `deletedProjects`，直接拒绝（`reason: "deleted"`），绝不复活。
2. **私有项目保护**：若本地存在同名 `id` 且本机未共享（`ownerHostId === undefined && !projectIsShared(existing)`），拒绝覆盖（`reason: "owned-elsewhere"`）。
3. **元信息合并（`name` / `shared`）**：
   - 比较 `incoming.metaRevision ?? incoming.revision` 与本地 `existing.metaRevision ?? existing.revision`：
   - 严格更大者胜出；若相等，比较 `(metaUpdatedAt, metaUpdatedByHostId)` 字典序确定性决胜（两端结果必然一致）。
   - 若本机是纯本机项目且对端发来非空远端目录（创建/首次同步），按现有规则接收。
4. **目录切片按 `hostId` 合并（核心防覆盖）**：
   - 将 `existing.roots` 与 `incoming.roots` 分别按归属主机分组（本地无 `hostId` 的归为 `localHostId`）：
   - **本机自己的切片（`hostId === localHostId`）**：永远以**本机**当前版本为准（除非本机尚未拥有任何该主机的切片），**对端传来的旧本机路径绝不会覆盖本机刚刚修改过的路径**。
   - **其他主机 `H` 的切片**：比较 `incoming.rootsRevisionByHost?.[H]` 与本地已知的 `existing.rootsRevisionByHost?.[H]`，只有严格更新（或本机原本没有 `H` 的记录）才采用 `incoming` 中属于 `H` 的那组目录以及 `primaryRootByHost[H]`。
   - 合并后重新计算本机的 `primaryRootId`：优先保留本机原本选择的本地主目录（若仍存在），否则取本机第一个本地目录；若本机无本地目录（纯远端），取主目录的远端 `id`。

#### 兼容旧版本节点
- 若对方还是旧版本（未带 `metaRevision` / `rootsRevisionByHost`）：缺省回落为 `revision`，且发片时 `serializeProject` 仍同步递增全局 `revision`，确保向后兼容。

### 2.3 「共享 ↔ 私有」切换与删除墓碑的区别

* **取消共享（`shared: true → false`，仅纯本机项目可操作）**：
  * **不写永久 `deletedProjects` 墓碑**（与「删除项目」严格区分）。
  * 本机保存 `shared: false` 后，向对端发送一条带标记的清理或依靠 `peer.project.list` 不再列出该项目：
    * 建议在 `peer.project.delete` 增加可选参数 `{ projectId, reason?: "deleted" | "unshared" }`：
    * `reason === "unshared"` 时，对端调用 `removeRemoteProject` 删除副本与绑定，**不写墓碑**；这样以后用户重新把该项目勾回「共享」时，`publish` / `reconcile` 仍能正常推送过去恢复。
    * `reason` 缺省或 `"deleted"` 时，保持现有对等删除逻辑（写墓碑 + 清理两端会话记录）。
* **共享权限热更新**：
  * 因为 `PeerService` 每次请求现算 `getProjectRegistry().sharedLocalRoots()`（[src/agent-host/index.ts](../src/agent-host/index.ts#L69)），编辑增删本地目录或切换共享状态后，目录授权立即生效或收回，无需重启网关。

### 2.4 接口与前端改动

1. **Contract（[src/contract/project-types.ts](../src/contract/project-types.ts) & [src/contract/api.ts](../src/contract/api.ts)）**：
   - 新增 `UpdateProjectRequest`：
     ```ts
     export interface UpdateProjectRequest {
       projectId: string;
       name?: string;
       /** 仅允许传入本机目录（hostId === undefined）；远端目录由各自所在主机维护 */
       localRoots?: ProjectRoot[];
       localPrimaryRootId?: string;
       /** 允许在纯本机项目编辑时新追加已授权的远端目录 */
       addedRemoteRoots?: ProjectRoot[];
       shared?: boolean;
     }
     ```
   - 新增 `"projects.update": { params: UpdateProjectRequest; result: DesktopProject }`。
2. **Registry & Handler（[project-registry.ts](../src/agent-host/project-registry.ts)、[handlers/projects.ts](../src/agent-host/handlers/projects.ts)）**：
   - 新增 `registry.update(request, selfHostId)`：校验入参、规范化本地新目录、递增 `metaRevision` / `rootsRevisionByHost[selfHostId]`、落盘后刷新 `allowFileRoot`、触发 `projectSync.publish(updated)`（或取消共享时触发 `unshare` 通知）与 `projects.changed`。
   - **对已有会话的影响**：不改动已存在的 `bindings` 历史快照（保持“编辑对新会话立即生效，已打开会话保持原快照”）。
3. **UI（[CreateProjectDialog.tsx](../src/renderer/components/sidebar/CreateProjectDialog.tsx) & [ProjectSessionGroup.tsx](../src/renderer/components/sidebar/ProjectSessionGroup.tsx)）**：
   - 在 `ProjectSessionGroup` 的「⋮」菜单中增加「编辑项目」。
   - `CreateProjectDialog` 抽成支持 `mode: "create" | "edit"`（或薄包装 `EditProjectDialog` 复用表单）：
     - 编辑纯远端项目：仅显示「项目名称」可编辑，文件夹列表全部只读并标注所在电脑。
     - 编辑联合项目：本地目录可增删改路径/设主目录/改角色，远端目录行只读且禁用移除按钮，共享复选框锁定「多机项目」。
     - 编辑纯本机项目：全部本机目录、添加远端目录、共享复选框均可调整。

---

## 3. 第二部分：远端上下文与文件浏览补全

### 3.1 自动加载远端根目录 `AGENTS.md`

* **目标**：无论是**纯远端项目**还是**联合项目**，启动会话时模型自动拿到远端目录的 `AGENTS.md` 规范，无需用户每次口头提醒。
* **执行时机与链路**：
  1. 在 `startRpcSession`（[src/agent-host/rpc-manager.ts](../src/agent-host/rpc-manager.ts#L1560-L1595)）拿到 `projectContext` 后（`createAgentSessionServices` 之前）：
  2. 收集 `projectContext.folders` 中所有 `folder.hostId !== undefined` 的远端目录。
  3. 对每个远端目录并发发起轻量只读请求：
     `router.request(folder.hostId, "peer.fs.read", { path: remoteJoin(folder.path, "AGENTS.md") }, 2_000)`（2 秒短超时，不阻塞离线场景）。
     > 注：使用与远端路径风格一致的拼接逻辑（`/` 开头用 POSIX，否则 Win32），避免本机 Windows 把 Linux 远端路径拼出反斜杠。
  4. 对成功读到的文件，构造 `ContextFile`（路径标记为 `<hostId>:<remoteRoot>/AGENTS.md` 或保留远端路径）并传入 `createProjectExecutionContext` 的 `remoteContextFiles`。
  5. `projectContext.contextFilesOverride()` 将其纳入 `agentsFiles` 并附带统一的作用域头：
     `Project instructions apply only within this directory on host "<hostId>" and its descendants: <remoteRoot>`。
* **容错与边界**：
  * 对端离线、超时、`AGENTS.md` 不存在或超限：记录 debug/warn 日志并静默跳过，绝不影响会话正常启动。
  * 第一期仅加载各远端 root 根目录的 `AGENTS.md`；深层子目录 `AGENTS.md` 不在 `tool_call` 钩子内做同步 RPC 拦截（避免工具调用卡顿），交由模型按需自行 `read`。

### 3.2 右侧文件树（`FileExplorer`）与预览（`FileViewer`）支持远端目录

* **为什么走 `agent-host` 代理**：保持现有架构边界——渲染层只认 `files.*` RPC，不直接发 `peer.*` 帧；`agent-host` 代理到 `remoteControl.peerRequest(hostId, ...)`，目录越权检查依然由对端 `peer-service` 兜底。
* **Contract 扩展（[src/contract/api.ts](../src/contract/api.ts)）**：
  * 为 `files.list`、`files.read`、`files.meta` 增加可选参数 `hostId?: string`（`files.list` 结果条目额外可选返回 `path` / `hostId`；`files.read` 对远端纯文本返回现有 `{ content, encoding: "utf8", language, size, truncated }`）。
* **Agent Host 代理实现（[src/agent-host/handlers/files.ts](../src/agent-host/handlers/files.ts)）**：
  * 当 `hostId` 存在且不等于本机 `selfHostId` 时：
    * `files.list({ path, hostId })` → 转发 `peer.fs.list`（复用 `PEER_MAX_LIST_ENTRIES = 2000`），按路径风格拼接子项 `path`，按目录优先 + 名称排序后返回。
    * `files.read({ path, hostId })` → 转发 `peer.fs.read`（复用 `PEER_MAX_READ_BYTES = 4 MiB`），按文件名推断 `language`；若为二进制文件或超限返回明确降级提示（第一期远端预览聚焦源码/文本文件）。
    * `files.meta({ path, hostId })` → 若 `peer.fs.stat` 可用，直接转调并返回大小与类型。
* **渲染层适配**：
  * **[AppShell.tsx](../src/renderer/components/AppShell.tsx)**：
    * 取消纯远端项目在右侧文件面板的禁用锁，把 `contextRoots` 传给 `FileExplorer`（纯远端模式下直接以远端 root 列表渲染，不扫描本机空占位 `explorerCwd`）。
    * 文件 Tab 状态（`FileTab`）增加可选 `hostId?: string`，点击远端树节点时把 `root.hostId` 带进 Tab 与 `FileViewer`。
  * **[FileExplorer.tsx](../src/renderer/components/FileExplorer.tsx) & [useFileExplorer.ts](../src/renderer/hooks/useFileExplorer.ts) & [file-explorer-data.ts](../src/renderer/lib/file-explorer-data.ts)**：
    * `TreeNode` 与 `useDirectoryListing` 携带 `hostId?: string`；远端目录显示主机角标（如 `[DESKTOP-S2KNL0C]`）。
    * 远端目录**跳过 `files.watchStart` 与 `git.status`**（不发无效的本地 watch/git 调用），靠工具栏刷新按钮手动刷新。
    * 路径拼接抽成平台感知 helper（按根路径是否 `/` 开头决定 POSIX 还是 Win32 拼接，不再用本机平台规则拼远端路径）。
  * **[FileViewer.tsx](../src/renderer/components/FileViewer.tsx)**：
    * 支持可选 `hostId?: string`；有 `hostId` 时打开文本/代码只读视图（不挂本地 `files.watchStart`，显示 `static` 状态或对端主机标签），遇到二进制/超大远端文件给出清晰提示。

### 3.3 `@` 文件名引用补全支持远端文件

* **痛点与性能约束**：输入 `@` 时用户会连续打字，绝不能每敲一个键就跨 Relay 发一次 `peer.fs.find`，否则输入框会明显卡顿。
* **做法（按 `(hostId, root)` 短缓存 + 本地模糊过滤）**：
  1. **后端（[handlers/files.ts](../src/agent-host/handlers/files.ts) & [file-suggestions.ts](../src/agent-host/file-suggestions.ts)）**：
     - `files.index` 支持可选 `hostId?: string`：若带 `hostId`，调用 `peerRequest(hostId, "peer.fs.find", { path: root, pattern: "*" })`（复用 `peer-service` 内置的 `PEER_MAX_FIND_RESULTS = 500`、`PEER_MAX_WALK_DEPTH = 16` 与 symlink 防护），将相对路径列表按 root 归类。
     - 对同一 `(hostId, root)` 在 `agent-host` 或前端 `FileSuggestionLruCache` 做 **30–60 秒 TTL 缓存**（也可在点击 Explorer 刷新按钮时失效），后续连续输入直接在本地用 `filterFileEntries` 过滤。
  2. **前端（[useFileSuggestions.ts](../src/renderer/hooks/useFileSuggestions.ts) & [ChatInput.tsx](../src/renderer/components/ChatInput.tsx)）**：
     - 取消之前临时加的 `remoteOnly` 直接屏蔽（改为正常扫描各 `projectRoots`：本机 root 走本地 `files.index`，远端 root 走带 `hostId` 的 `files.index`，合并展示并带主机/目录标记）。
     - **选中远端文件插入 `@` 文本时的格式**：
       - 本机文件保持原有相对路径 `@src/app.ts`；
       - 远端文件建议插入明确带主机前缀或绝对路径的格式（如 `@[host-b]C:\server\src\app.ts` 或 `@C:\server\src\app.ts (on host-b)`，或在下拉显示主机标、插入带绝对路径），配合 `project-execution-context` 里的远端路径列表，模型能准确用对应 `host` 读取该文件。

---

## 4. 实施阶段与验收计划

建议拆成 **3 个可独立验收的阶段**：

1. **阶段 1：远端根目录 `AGENTS.md` 自动加载**（改动最小，优先落地）
   * 改动点：`rpc-manager.ts`、`project-execution-context.ts`、对应单测。
   * 验收：纯远端项目 & 联合项目开新会话时，云电脑根目录 `AGENTS.md` 的约束自动出现在会话规则生效中；对端离线时不报错且秒级回落。
2. **阶段 2：项目对等编辑（`projects.update`）**
   * 改动点：`project-types.ts`、`api.ts`、`project-registry.ts`、`project-sync.ts`、`handlers/projects.ts`、`handlers.ts`、`CreateProjectDialog.tsx`、`ProjectSessionGroup.tsx`、`SessionSidebar.tsx`、`useDesktopProjects.ts`、i18n 与单测。
   * 验收：
     - 两台电脑同时编辑各自本地路径与项目名，同步后互不冲掉对方目录；
     - 纯远端项目编辑仅可改名；
     - 共享 ↔ 私有切换正确撤销/恢复对端副本且不误写永久墓碑。
3. **阶段 3：右侧文件树 + 文本预览 + `@` 远端补全**
   * 改动点：`api.ts`、`handlers/files.ts`、`AppShell.tsx`、`FileExplorer.tsx`、`FileViewer.tsx`、`useFileExplorer.ts`、`file-explorer-data.ts`、`useFileSuggestions.ts`、`ChatInput.tsx` 与单测。
   * 验收：
     - 联合项目在右侧能同时展开本机与云电脑两棵目录树，纯远端项目也能直接浏览云电脑文件并点开源码预览；
     - 输入 `@` 能搜到云电脑文件名且打字流畅不卡顿。
4. **顺带清理（收尾）**：修掉 `CreateProjectDialog.tsx:131` 的动态 i18n 调用与 `session.ts` 3 个废弃旧 key，使 `npm run verify` 与 `npm run pack` 恢复全绿一键构建。

---

## 5. 待审阅确认的小决定

1. **纯远端项目在“编辑”时是否允许往里面“追加一个本机目录”**（把它直接升级成联合项目）？
   - 当前草案按你的设想写为“纯远端项目编辑只允许改名称”（最简单不易出错）；如果希望支持在纯远端项目里顺手“加上我本机前端目录”变成联合项目，只需在编辑模式里放开“+ 添加本机文件夹”按钮即可。
2. **`@` 引用远端文件时的插入文本形式**：
   - 更倾向 `@C:\server\src\app.ts`（简洁路径，由系统提示里的目录列表对照识别主机），还是 `@[host-b]C:\server\src\app.ts`（显式带主机 ID）？
