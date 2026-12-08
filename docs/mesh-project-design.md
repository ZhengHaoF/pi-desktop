# 跨主机项目（主机组）设计



* 状态：M0 链路层与 M1 只读跨机已落地；设计仍随实现修订

* 日期：2026-12-06（初稿）/ 2026-12-07（更新：记录实施进度，手机端本期不改造）

* 本次交付：概念模型、链路与权限模型、数据模型、接口边界、兼容迁移、风险与验收设计

* 核心需求：全栈开发场景下，前端在本机、后端在云电脑，希望一个 AI 会话能同时操作两台机器上的目录，并且两台主机地位平等、不需要来回切换环境。

* 2026-12-07 决定：**手机端本期不改造**。桌面端先把跨机只读与跨机项目做通，手机的按项目聚合与多链路留待后续单独立项；既有手机远程能力保持现状可用。

本草案在已落地的「多文件夹项目」（`docs/multi-folder-project-design.md`）之上，开放其中被显式排除的「跨设备混合文件夹」能力。原设计第 2 节「本期不包含：新增设备选择、SSH 项目或跨设备混合文件夹」与第 4.1 节「项目不能包含其他设备的路径」在本草案中被有意识地推翻，需在审阅时单独确认。

## 1. 设计结论

引入三个概念：



* **主机组（Host Group）**：一组互相配对、互相同权的主机。没有主节点；两端各自钉扎对方静态公钥，并各自维持一条常驻外拨链路。

* **主机链路（Peer Link）**：host↔host 的加密双向通道，经现有 Relay 中转，两端都是 outbound（延续「PC 不监听任何端口」的既有约束）。

* **跨机项目（Mesh Project）**：一个项目包含一个或多个 root，每个 root 归属某台主机；本机 root 与远端 root 在同一项目内平权。

**必须写死的一条原则：链路对等，会话有宿主。**



* 链路层对等：任何一方都可以发起请求、任何一方都可以提供工具，不存在入口主机或代理主机。

* 会话层有宿主：一个会话的模型循环、transcript 与工具授权只在某一台主机的 agent-host 进程内运行；其他主机对该会话而言是「工具提供方」。角色按会话确定，可以翻转 —— 在 B 上创建的会话同样可以使用 A 上的目录。

这不是主从关系，但若不在设计阶段显式定义，实现时极易退化为「一台主机代理另一台」。

## 2. 范围

### 本期包含



* Relay 放行已配对主机之间的路由，以及主机间的双向配对与撤销。

* 主机间端到端加密链路（复用现有 X25519 + AES-GCM 密码学材料）。

* 项目 root 归属主机；跨机项目的创建、校验、权威定义与副本同步。

* 会话内的跨机只读工具、跨机写入与 shell 工具，以及跨机审批、跨机中止与审计。

* 对端本地的权限硬下限与一键断链。

* 桌面端主机组设置与跨机项目创建入口。

手机端（按项目聚合会话、执行主机标识、多链路）**本期不做**，见下方「本期不包含」。

### 本期不包含



* 主机之间的文件自动同步、镜像或统一 Git 提交、跨机 worktree 联动（Git 仍由各主机各自管理）。

* 任何形式的单入口聚合代理（明确排除）。

* 在 Relay 侧存储项目、会话或任何业务结构（Relay 保持零知识）。

* 多 agent 编排 / 蜂群模式（跨机子会话派发留待后续独立设计）。

* 主机间直连（LAN / VPN / SSH）链路；第一期只走 Relay。

* **手机端改造**：不重写移动端界面，不做多链路连接池，不做按 `projectId` 聚合；既有远程控制接口与单链路行为保持兼容。手机在跨机项目上只看到当前连接那台主机的会话，属于已接受的临时降级。

## 3. 概念模型与角色



| 概念      | 归属                     | 说明                                        |
| ------- | ---------------------- | ----------------------------------------- |
| 主机身份    | 各主机                    | 复用现有稳定 `hostId` 与静态 X25519 密钥对            |
| Peer 绑定 | Relay 持久化 + 两端各自钉扎     | 双向确认后建立；任一方可单方面撤销                         |
| 项目定义    | 创建方主机权威（`ownerHostId`） | 其他主机只缓存副本，不本地改                            |
| 会话宿主    | 每个会话一个                 | 决定 `cwd`、transcript、工具授权所在主机              |
| 远端工具执行  | 工具提供方主机                | 在自己的 agent-host 进程与 toolchain runtime 中执行 |

会话宿主的 `cwd` 必须是**宿主主机上**的某个 root。远端 root 不参与本地 `cwd` 校验，也不参与本地路径解析。

## 4. 链路层

### 4.1 Relay 改动（`server/`）

现状限制（需修改）：



* `server/src/registry.ts` 的 `route()` 无条件拒绝同角色路由（`same-role routing denied`），因此 host↔host 当前物理上不通。

* `peers` 以 `id` 为键，同一 `deviceId` / `hostId` 只能存在一条连接。（手机端本期不改造，因此手机多链路所需的连接键改造延后；本期只按 `hostId` 维护主机间单条链路。）

* `pair.devices` 的在线判定依赖 `devicePeer?.addressedHostId === from.id`，多链路后需按链路判定。

拟改动：



* **同角色路由**：改为「仅当双方存在有效 peer 绑定时放行」。绑定键按两个 `hostId` 字典序规范化存储，避免方向歧义。

* **连接键**：由 `id` 改为链路键（角色 + 身份 + 链路目标），使同一手机可同时连多台主机、同一主机可同时服务多个对端。**本期延后**：手机端不改造，主机间按 `hostId` 维持单条链路；该改造保留作为手机多链路立项时的前置条件。

* **新增控制帧**：`peer.pair.create` / `peer.pair.submit` / `peer.pair.approve` / `peer.pair.revoke` / `peer.pair.list`。语义复用现有 `PairingService` 的一次性 token、哈希存储、失败锁定与 `timingSafeEqual` 校验，但绑定主体由 `(deviceId, hostId)` 变为 `(hostId, hostId)`，且**必须双向确认**，不允许单方面把另一台主机拉入组。

* **主机目录**：`hostDirectory` 增加 peer 关系元数据（仅 id /label/online / `e2eePub`），不含任何项目结构或路径。

* **持久化**：peer 绑定并入现有 `RELAY_STATE_PATH` 状态文件，与设备绑定同源；主机目录仍为内存态。

* **审计**：新增 `peer.pair.*` 与 `peer.route.forward`。

* **限流**：现有每 peer 令牌桶（默认 240 次 / 60 秒）面向控制面 RPC 设计，跨机文件传输与流式输出需要单独评估配额，避免正常传输被限流打断。

不变量：Relay 仍然不解析 `payload`，不新增业务存储，不因本功能获得任何明文项目、路径、命令或文件内容。

### 4.2 主机间端到端加密

复用 `src/agent-host/remote/cipher.ts` 的 X25519 ECDH → HKDF-SHA256 → AES-256-GCM、AAD 绑定信封头、滑动窗口重放防护。需要注意三处不兼容点：



1. **密钥方向**。现有 `deriveKeys()` 依赖 `isDevice` 决定 `c2h` / `h2c` 方向。host↔host 两端都是 host，必须改为**按两个公钥的字典序确定方向**（较小者使用 A→B，较大者使用 B→A），salt 使用排序后的两个公钥，info 标签使用独立的 `peer-a-to-b` / `peer-b-to-a`，避免与既有 device/host 密钥空间混淆。

2. **AAD 字段**。需纳入 `fromHostId` / `toHostId` 以防中转方改向；这两个键只在 `role: "peer"` 的帧上出现，`canonicalAad()` 按角色分支，保持现有跨语言 golden 向量与 Dart 客户端不变。

3. **信任锚点**。两端静态公钥在配对时互相钉扎（TOFU + 配对确认）。现状已知限制（见 `docs/remote-features.md`「E2EE 信任模型限制」）：host 私钥以明文存于 `userData`，本功能不改变该现状，但跨机后其影响面从「本机会话」扩大到「对端机器」，需在风险章节单独标注。

### 4.3 主机侧网关（新增 `src/agent-host/peer/`）



* `PeerGateway`：结构沿用 `remote/gateway.ts`—— 外拨 WebSocket、通过 `MessageChannel` 挂载到既有 `RpcServer`、30 秒心跳与自动重连、请求 / 响应按 `traceId` 或请求 id 关联。

* **独立白名单** `peer/policy.ts`：不与手机端 `remote/policy.ts` 共用列表。手机面是「只读会话 + 发消息」，主机面是「限定 root 内读写 + 执行 shell」，风险面不同，必须分开维护与测试。

* 对端**不接受任意 RPC 透传**：只接受白名单方法，并对参数做结构校验（工具名、root 归属、路径是否落在声明的 root 内）。

* 长命令与大文件需要独立超时与分块策略，不能沿用手机面的 30 秒请求超时。

## 5. 项目模型与持久化

### 5.1 数据模型（拟）



```
interface ProjectRoot {
  id: string;
  /** 归属主机；存储在本机时可不填，跨机帧里每项都带 hostId。 */
  hostId?: string;
  /** 由归属主机规范化后的绝对路径。 */
  path: string;
  /** 人类可读标签与角色（frontend / backend / shared / other）。 */
  label?: string;
  role?: "frontend" | "backend" | "shared" | "other";
}

interface DesktopProject {
  id: string;
  name: string;
  roots: ProjectRoot[];        // 有序、非空
  primaryRootId: string;       // 必须引用 roots 中恰好一项；副本落盘时改成本机 root
  /** 每台成员主机自己的主文件夹。 */
  primaryRootByHost?: Record<string, string>;
  /** 定义权威主机；其余主机只缓存副本。 */
  ownerHostId: string;
  /** 定义版本，用于副本同步与冲突裁决。 */
  revision: number;
  shared?: boolean;
  createdAt: string;
  updatedAt: string;
}

interface SessionProjectBinding {
  projectId: string;
  context: {
    cwd: string;               // 必须属于会话宿主主机的某个 root
    roots: ProjectRoot[];      // 会话创建时的快照
    primaryRootId: string;
  };
}
```

### 5.2 与现有实现的冲突点（必须处理）



* **root 去重**：现有 `assertValidRoots()` 使用 `canonicalPathForComparison()` 做**全局**路径去重。两台主机上完全可能存在同名同路径目录（例如都是 `D:\work\app`），跨机后去重键必须改为 `(hostId, canonicalPath)`。

* **校验分工**：现有 `validateRoots()` 与 `create()` 都直接做本机文件系统校验（`validateExistingDirectory` + `accessSync` + `readdirSync`）。远端 root 不得在本机做任何 FS 调用，必须经 peer RPC 由归属主机校验并返回其规范化路径。

* **文件访问授权**：`handlers/projects.ts` 的 `authorize()` 会把通过校验的 root 交给本机文件访问白名单（`allowRoot`）。该授权只能施加于本机 root；远端 root 的授权由对端在自己的进程内完成。

* **权威与同步**：每个项目定义由各自 `ownerHostId` 权威持有，变更经 peer 链路推送到组内其他主机；其他主机缓存副本，不直接编辑该项目。A、B 可以各自创建自己的项目，也可以把对方已授权的文件夹加进自己的多机项目；冲突按 `revision` 与 owner 裁决，不做自动合并。

* **持久化**：沿用 `projects.json`（`desktopDataRoot()`，当前 `SCHEMA_VERSION = 3`）的单队列串行写入与同目录原子替换；v1/v2 文档惰性迁移（读取时补齐字段，首次写入才落 v3）。

## 6. 会话与工具执行

### 6.1 项目执行上下文改造（`src/agent-host/project-execution-context.ts`）



* `assertRootsAvailable()` 只校验**本机** root；远端 root 仅在 manifest 中声明，执行时由对端再次校验。

* manifest 中为每个 root 标注归属主机标签，使模型能区分「本机目录」与「另一台电脑的目录」。

* `adaptTools()` 现有实现已为 `read` / `write` / `edit` / `grep` / `find` / `ls` / `bash` / `powershell` 增加可选 `cwd` 参数。跨机只需**再加一个&#x20;**`host`**&#x20;参数**（省略即本机），不生成 `b.read` / `b.bash` 这类新工具名：模型更容易理解「同一项目中的另一个目录」，权限映射与工具预设也更简单。

* `tool_call` 拦截层强制校验 `host` 是否为该项目成员主机，并拒绝把远端路径当作本地路径解析。

* 目录级规则文件（`AGENTS.md` 等）沿用现有 `unseenRules()` / `scopeFile()` /scoped instructions 机制：远端 root 的规则由对端在执行时返回，本机只负责拼接与拦截重试，不重写规则加载逻辑。

* 平台差异：对端可能是 Windows 或 Linux，`bash` / `powershell` 的可用性由对端 toolchain runtime 决定，本机不得假设。

### 6.2 远端工具执行

远端工具是本地工具的代理壳：



1. 会话宿主收到 `{tool, input, host, cwd}`；

2. 本机闸门校验（会话工具预设 + 项目成员 + `SessionToolPolicy`）；

3. 经 peer 链路发往对端；

4. 对端校验（root 归属、路径在 root 内、对端硬下限、是否需要审批）；

5. 对端在自己的 toolchain runtime 中执行，结果（含流式增量）回传；

6. 会话中止时，AbortSignal 跨机传递并清理对端进程树。

需要明确的上限：单次结果大小、流式分块、长命令超时、失败重试策略（默认不自动重试写操作）。

## 7. 权限、审批与撤销

### 7.1 双闸门

有效权限 = **本机闸门** ∩ **对端硬下限**。



* 本机闸门：会话工具预设（只读 / 默认 / 完全访问 / 自定义，`src/shared/tool-presets.ts`）与 `SessionToolPolicy`。

* 对端硬下限：对端本地策略，限定允许的 root、允许的工具、是否允许 shell、是否强制审批。

默认行为满足「A 给完全访问，B 也按完全访问执行」，但对端保留本地收紧的能力，并在首次配对时让用户确认一次默认下限。**不存在零配对的同权**：至少需要一次性双向配对，否则 Relay 上任意主机都可能读写另一台机器的磁盘。

### 7.2 审批必须双向可见

对端触发审批时：审批请求经对端 → 会话宿主 → 桌面 UI 与手机（复用现有 `remote.approval` 主题、`ApprovalBridge` 的未决重放与先答先赢语义）。**对端自己的桌面 UI 也必须能看到「远端会话正在本机执行命令」并可直接作答**，否则对端用户无法感知自己正在被操作。

### 7.3 撤销与审计



* 解除 peer 配对：立即切断该主机的所有远端工具通道，并中止正在执行的远端命令。

* 单会话可单独关闭远端访问，不必解除配对。

* 两端均记录 `peer.tool.exec`：发起主机、会话 id、目标 root、工具名、结果摘要。

## 8. 手机与桌面界面

### 手机（本期不改造，仅记录后续方向）



* 本期手机端保持现状：单链路、按 `projectRoot` 分组、无执行主机标识；跨机项目上只显示当前所连主机的会话，不报错也不隐藏历史。

* 后续立项时再做：按 `projectId` 分组、`RemoteConnection` 连接池（依赖 4.1 的连接键改造）、工具 / 审批卡片增加「执行主机」、新建会话选择宿主主机。

* 因此本期不要求 `SessionInfo.projectId` / `projectContext` 在手机端消费；协议字段先保留，不影响旧客户端。

### 桌面



* 创建项目弹窗增加「成员主机」选择；远端目录通过 peer RPC 列出与校验，**不得使用本机系统目录选择器**。

* 会话标题栏显示跨机标记与成员主机在线状态。

* 设置新增「设备互联」页：生成 / 输入长配对码、撤销、查看对端公钥指纹与在线状态、配置本机硬下限。

## 9. 兼容与迁移



* `projects.json` v1 → v2：读取时即视为 v2 —— 本地 root 不补 `hostId`（缺省即本机），项目不补 `ownerHostId`（缺省即本机），`revision` 补 1；首次写入才落 v2 文档。不修改源目录、Git 状态或历史会话正文。

* 既有单目录项目与历史会话行为不变；未配对主机时无法创建跨机项目。

* 成员主机离线时，跨机项目显示「部分不可用」，历史仍可查看；不得静默隐藏远端 root，也不得把远端路径当作本地路径执行。

* 手机端本期不改造：继续按 `projectRoot` 分组、单链路；在跨机项目上只能看到当前连接那台主机的会话，属于已接受的降级，不报错。

* 现有手机远程白名单（`remote/policy.ts`）不变；peer 白名单独立，不放宽手机面。

## 10. 风险与开放问题

### 风险



* **权限爆炸半径**：完全访问跨机传播后，会话宿主上一个被诱导的会话等价于对端的 shell。必须保留对端硬下限、审计与一键断链。

* **网络**：云电脑链路存在抖动与断链，长命令、大文件与流式输出需要超时、分块与断点策略，不得假设局域网质量。

* **一致性**：项目定义双写、两边 Git 状态不同、同一文件并发写。第一阶段只保证「项目定义由 owner 权威」，文件内容不做任何同步。

* **Relay 回归风险**：连接键与路由策略改造会影响 `pair.devices` 在线判定、`route.drop` 语义与限流，需要专项回归。

* **平台差异**：跨机工具在异构平台上的可用性、路径语义与 shell 选择。

* **E2EE 信任模型**：host 私钥明文存储的既有风险在跨机后影响面扩大。

### 开放问题（需审阅确认）



1. 项目定义权威：创建方主机权威（本草案选择）、每次变更者权威，还是以密文形式托管在 Relay？

2. 对端硬下限默认值：跟随会话预设（本草案选择，即同权），还是首次配对后默认只读？

3. 远端 shell 是否默认允许，还是默认需要审批？

4. 手机多链路：**已决定本期不做**（2026-12-07），后续单独立项；保留本节的连接池设计作为那时输入。

## 11. 实施顺序与验收

按依赖推进，每步打通完整链路后再进入下一步。



| 阶段          | 内容                                                                           | 验收要点                                           |
| ----------- | ---------------------------------------------------------------------------- | ---------------------------------------------- |
| M0 链路       | Relay peer 路由 + 双向配对 + host↔host E2EE + `peer.ping` 与单目录只读 `peer.files.read` | 两端互读一个文件；Relay 日志无明文；断链自动重连；未配对主机被拒            |
| M1 只读跨机     | `read` / `grep` / `find` / `ls` 支持 `host` 参数，UI 标来源主机                        | 会话可列出并搜索对端目录；「只读」预设下对端写操作被拒；远端规则文件正确返回         |
| M2 写与 shell | `write` / `edit` / `bash` / `powershell` 跨机；审批镜像；跨机 abort；审计（已实现，见 13.3） | 中止会话能终止对端进程；对端 write / shell 下限与审批生效；审计可查 |
| M3 项目层      | root 带 `hostId`、owner 权威与 revision 同步、弹窗选成员主机（已实现，见 13.4；对称多机见 13.8） | 重启后项目定义一致；成员离线显示部分不可用；同路径不同主机不被误判重复            |
| M4（可选）      | 跨机子会话派发（多 agent 协作）                                                          | 独立设计，不在本草案范围                                   |

手机端（按 `projectId` 聚合、多链路、执行主机标识）**不在本期里程碑内**：不改造移动端，跨机项目在手机上只呈现单主机视图；相关设计保留在 4.1 与第 8 节，供后续立项。

实施阶段运行仓库规定的验证命令：



```
npm run typecheck
npx eslint src/renderer --max-warnings=0
npm test
npm run check:architecture
```

Relay 侧需扩展 `server/test/hub.test.ts`（peer 路由、双向配对、跨主机拒绝、解配对即断）与桌面侧 peer 白名单测试；跨机链路需在两台真实主机上实测，单元测试不能替代。

## 12. 建议重点审阅的产品决定



* 链路对等但会话有宿主：接受「每个会话有一个宿主主机」，换取不需要主从拓扑。

* 至少一次性双向配对：同权不等于零配对。

* 有效权限取交集，对端保留硬下限：默认同权，但可本地收紧。

* 审批与执行状态必须双向可见。

* 项目定义由 owner 权威，文件内容不做任何同步。

本文件记录设计取舍与实施进度；第 13 节之前的部分是最初的拟议设计，与实际实现有差异处以第 13 节为准。

## 13. 实施状态（M0/M1/M2）

已落地的链路层与最小验证面：



* Relay：`pairing.ts` 增加 host↔host 一次性 token、双向绑定、持久化与对称查询；`registry.ts` 的同角色路由改为「仅已配对主机放行」；`hub.ts` 增加 `peer.pair.create|submit|revoke|list` 控制帧、`fromHostId`/`toHostId` 路由与身份校验，host `hello_ack` 附带 peer 列表。

* 密码学：`remote/cipher.ts` 增加 `sealPeerContext`/`openPeerContext`（按公钥字典序派生单一共享密钥）与 `peerKeyOrder`；AAD 增加 `fromHostId`/`toHostId`。既有 device/host golden 向量保持不变。

* 桌面：`remote/gateway.ts` 增加 peer 平面（同一 relay 连接、解密 / 密封、`peerRequest`、密钥钉扎）；`peer/policy.ts` 独立白名单与超时；`peer/peer-service.ts` 实现 `peer.ping|fs.stat|fs.read`（M1 起再加 `fs.list|fs.grep|fs.find`），含 root 内路径校验、读取上限与遍历上限；`controller.ts` 按配置装配 peer 平面。

* 配置：`contract/desktop.ts` 增加 `PeerPlaneConfig`；`main/peer-plane-config.ts` 读取 `<userData>/peer-plane.json`（严格解析、非法即关闭），main 只把该段注入 host-bound 配置，不写入 uiState、不下发渲染器。`main/host-remote-config.ts` 与 `controller.applyConfig` 都转发该段，且 peer 条目 / 暴露根目录的变化会被视为身份变化、触发网关重建（运行中的网关不会被就地放宽）。

* 测试：`server/test/peer.test.ts`（7 例）、`src/agent-host/remote/cipher.test.mjs`（新增 2 例）、`src/main/host-remote-config.test.mjs`（新增 2 例）、`src/agent-host/remote/controller-peer.test.mjs`（1 例，主进程转发→控制器→网关→peer 服务全链路）、`src/agent-host/peer/peer-service.test.mjs`（13 例，含 M2 写/编辑/命令/审批/审计）、`src/agent-host/peer/peer-shell.test.mjs`（5 例）、`src/agent-host/peer/peer-plane.test.mjs`（5 例）、`src/agent-host/peer/peer-tools.test.mjs`（3 例跨机工具路由）、`src/main/peer-plane-config.test.mjs`（6 例）、`src/agent-host/peer/peer-link-e2e.test.mjs`（1 例真链路）。

### 13.1 真链路验证（两台主机互读与互搜）

`src/agent-host/peer/peer-link-e2e.test.mjs` 不 mock 网络：起一个真实 relay 进程（`server/src/index.ts`，`cipherRequired=true`），再起两个独立 host 进程（`scripts/peer-host-probe.ts`），各自不同 `hostId`、不同 X25519 密钥、不同暴露目录，断言：



1. 未配对时 A 读 B 超时 ——relay 无绑定，帧根本不被路由；

2. A 发一次性 token、B 提交后绑定成功；

3. A 读 B 的文件、B 读 A 的文件都返回原文（双向密封）；

4. 远端 `grep` 与 `ls` 同样经链路返回结果；

5. 读 B 暴露目录之外的同级文件被 `PEER_OUTSIDE_ROOT` 拒绝；

6. 双方的 `peers` 列表互相可见；

7. M2：A 在 B 上写一个文件，B 的磁盘上确实出现该内容（`created: true`）；

8. M2：A 在 B 上跑一条真实命令——对端先回 `PEER_APPROVAL_REQUIRED` 与 ticket，带 ticket 重试后返回 stdout 与 `exitCode: 0`，`cwd` 为 B 的暴露目录；

9. M2：B 的审计里能看到这次 write 与经审批的 shell（`outcome: "ok"`）。

同一脚本可用于真跨机验证：两台机器各写一份 `peer-plane.json`（`peers` 填对方 `hostId` + 对方 hello 里的 `e2eePublicKey`，`roots` 填本机绝对路径），把同一份 JSON 作为 `PEER_PROBE_CONFIG` 传给



```
node --experimental-transform-types scripts/peer-host-probe.ts
```

然后在一侧执行 `pair-create`、另一侧 `pair-submit <token>`，再用 `read` / `grep` / `ls` / `find` 互读；写入用 `write <peer> <绝对路径> <base64 内容>`，执行命令用 `shell <peer> <bash|powershell> <cwd|-> <命令>`（被要求审批时先 `approve <ticket>` 再重发），审计用 `audit <peer> [条数]`。

配对 / 主机组 UI 与 `peer-plane.json` 的生成入口已在 13.6 落地。跨机写入 / 编辑 / shell 已在 M2 打通（13.3），项目 owner/revision 同步与弹窗选成员主机已在 M3 打通（13.4）。手机端改造按 2026-12-07 决定本期不做。

### 13.2 会话工具跨机（M1）

同一会话现在可以同时操作两台机器的目录：



* `read` / `grep` / `find` / `ls` 增加可选 `host` 参数。省略或等于本机 `hostId` 走本地工具；等于已配对主机则经 peer 平面远程执行（`peer.fs.read|grep|find|list`），结果以 `<hostId:path>` 抬头标注来源主机。

* 远端搜索有界：列表 2000 项、grep 200 条且单文件 1MiB、find 500 条、遍历 20k 项 / 深度 16，跳过 `.git`/`node_modules` 等目录且不跟随符号链接。

* `read` 支持 `offset`/`limit` 行切片，远端大文件仍只回元数据。

* 跨机项目：`ProjectRoot` 增加可选 `hostId`；远程 root 不做本机磁盘校验，重复判定按 `(hostId, path)`，主 root 必须是本机目录；会话快照与 fork 只对本机 root 做 canonicalize；项目执行上下文只在本地 root 上做可用性断言与指令文件加载，远程 root 进入清单并提示用 `host`。

* 测试：`peer-service.test.mjs`（新增 list/grep/find/ 分页）、`peer-tools.test.mjs`（本地直通、远端读 / 搜 / 列、未知主机拒绝、远端越界错误透出）、`project-registry.test.mjs` 与 `projects.test.mjs`（远程 root 存储 / 去重 / 主 root 约束 / 快照保留）。

### 13.3 跨机写入、命令与审批（M2）

同一会话现在可以在对端机器上真正改文件、跑命令：

* **工具**：`write` / `edit` / `bash` / `powershell` 与 `read` / `grep` / `find` / `ls` 共用同一套 `host` 参数。`write` 直接传 `content`；`edit` 传 `edits: [{oldText, newText}]`（重复匹配默认报 `PEER_EDIT_NOT_UNIQUE`，`replaceAll: true` 才全替换）；`bash` / `powershell` 的 `timeout` 单位是秒，换算成远端毫秒后仍受对端上限约束。

* **对端服务**（`peer/peer-service.ts`）：新增 `peer.fs.write`（4MiB 上限、按需建父目录、返回 created/bytes）、`peer.fs.edit`（顺序应用，失败即整次拒绝且不落盘）、`peer.shell.exec`、`peer.shell.abort`、`peer.audit.list`。写/改路径用「最近的已存在祖先做 realpath 再拼尾段」判定，符号链接父目录指向 root 之外时同样拒绝；命令的 `cwd` 必须是 root 内的已存在目录。

* **执行器**（`peer/peer-shell.ts`）：Windows 走 `powershell.exe` / `bash.exe -lc`，POSIX 走 `pwsh` / `bash -lc`；每条输出最多留 256KiB（超出标记 truncated），超时按 `taskkill /T`（Windows）或进程组 SIGTERM→SIGKILL（POSIX）杀整棵树；`abort` 按 tool call id 定位运行中的进程。缺 shell 二进制返回 `PEER_SHELL_UNAVAILABLE` 而不是挂起。

* **审批（挑战-应答）**：默认 `requireApproval = { write: false, shell: true }`。需要审批时对端不执行，先返回 `PEER_APPROVAL_REQUIRED` 并下发一次性的 `ticket`：ticket 绑定「方法 + 内容/路径/命令/cwd」的摘要（`requestId` / `sessionId` 不参与），60s 过期、只可用一次、换了内容即失效。会话宿主收到该错误后走本机已有的 UI 确认卡（因此手机经由现有单链路同样能看到这一张卡），用户同意后带 ticket 重试；无 UI（headless）时一律拒绝（fail closed）。

* **中止**：会话侧 `AbortSignal` 触发时立即向对端发 `peer.shell.abort`，并以本地 aborted 错误结束工具调用，不再等远端回复；对端杀进程后仍会把 `aborted: true` 的结果回写。

* **审计**：参与变更的请求（write/edit/shell/abort）在对端写入 `<userData>/peer-audit.jsonl`（一行一条：时间、来源 hostId、方法、目标、结果、耗时、是否经审批），并在内存保留最近 200 条供 `peer.audit.list` 查询；审计写盘失败不影响工具调用。

* **配置**：`peer-plane.json` 增加两项可选开关。`allow: {write, shell}` 是**本机硬下限**（默认均开，关掉即直接 `PEER_WRITE_DISABLED` / `PEER_SHELL_DISABLED`，不看调用方预设）；`requireApproval: {write, shell}` 决定哪些变更类调用要审批。两者都参与 peer 平面指纹，改动会触发网关重建而不是就地放宽。

* **本地钩子兼容**：`project-execution-context` 的 tool_call 检查遇到带 `host` 的调用直接跳过——远端路径由对端按自己的 root 校验，不能再用本机 cwd / 指令文件去解释。

* **测试**：`peer-service.test.mjs`（新增 6 例：write 创建/覆盖/越界/超限、write 下限、edit 唯一性、审批 ticket 一次性与内容绑定、shell 下限/cwd 越界/abort 转发、审计 sink 与列表）、`peer-shell.test.mjs`（5 例：真实输出与退出码、非零退出、abort 杀树、超时杀树、缺二进制）、`peer-tools.test.mjs`（新增 2 例：write/edit/shell 路由 + 审批确认/拒绝/headless、abort 透传）、`peer-link-e2e.test.mjs`（真 relay 双进程新增写入、审批后执行命令、审计三条断言）、`peer-plane-config.test.mjs`（开关解析）。

已知边界（M2 有意保留）：

* 输出非流式：命令结束才回一次结果，长任务看不到中间输出；要流式需要另开事件通道。

* `cwd` 只约束起始目录，命令内部仍可 `cd` 到别处——shell 本来就是这样的能力，所以默认要求审批。

* 审批只要求**会话宿主**这一侧有人确认，对端不弹自己的窗，只在审计里留 `pending → ok` 记录。两端都可作答需要给对端加一个「远端会话正在本机执行」的本地提示层，留到 UI 阶段。

* `peer.audit.list` 只回本机内存最近 200 条；历史在 JSONL 里，UI 尚未提供读取入口。

仍受限的部分（M3 之后）：成员主机离线时跨机项目仍显示，但远端 root 不可用；手机端本期不改造，仍是单链路、按 `projectRoot` 分组的现状，跨机项目在手机上只显示当前所连主机。

已知限制（M0/M1 阶段有意保留）：host 仍以自报 `hostId` 识别，无凭据（与现状一致，仅在凭绑定门禁上收紧）；peer 只暴露显式声明目录；远端 root 的可用性由对端在真正调用时判定，本机不缓存其存在性。

### 13.4 项目定义跨机（M3）

项目不再只是「本机的一个 json 条目」，而是可以在创建时就指定成员主机：

* **schema v3**（`project-registry.ts`）：`StoredProject` 增加 `ownerHostId?`、`revision`、`primaryRootByHost?`，`StoredRoot` 增加 `label?` / `role?`（`frontend | backend | shared | other`）；`SCHEMA_VERSION = 3`。它仍是由单一 owner 定义的**多机项目**：A、B 各自把自己的文件夹放进项目，任一端都能起会话。v1/v2 文档读取即按 v3 解释（`primaryRootByHost`、角色缺省），首次写入才落 v3 —— 惰性迁移，不在启动时批量改写用户数据。`assertValidRoots` 仍要求 `primaryRootId` 引用存在的 root；副本的 `primaryRootId` 在 apply 时改成本机 root。

* **owner 权威**：`create(request, ownerHostId?)` 写入 `revision: 1`；本机项目 owner 缺省。新增 `ownedProjects(localHostId)`、`replicaProjects(ownerHostId)`、`applyRemoteProject(fromHostId, definition, localHostId?)`、`removeRemoteProject(fromHostId, projectId)`。副本只接受**严格更新**的 revision，等于或更旧一律 `stale`；本地项目和别人的副本永不被 peer 覆盖（`owned-elsewhere`）。不做自动合并——真正的并发编辑需要三方合并，当前 UI 也不提供。

* **副本本地化**：同步帧把每台主机自己的 root 改写为 `hostId=该主机`。收到副本时，`applyRemoteProject(..., localHostId)` 把 `hostId === 本机` 的 root 去掉 `hostId`，变回普通本地文件夹；其余 root 保持远端。`primaryRootByHost` 记录每个成员主机自己的主文件夹，副本优先取本机条目，缺省时取第一个本机 root。这样副本端 `projectSnapshot()` / `localPrimaryProjectPath()` 都能拿到本机 cwd，可以直接新建会话；没有本机 root 的纯远端副本仍只读。旧副本即使 `primaryRootId` 还指向 owner，`projectSnapshot()` 也会回落到第一个本机 root，不需要等下一次同步。

* **同步帧**（`peer/project-sync.ts`）：peer 白名单新增 `peer.project.list|upsert|delete|roots`，由 `peer-service` 的 `extras` 扩展点转交 agent host 的注册表处理；`peer.project.*` 不属于文件系统方法，因此不要求审批 ticket、也不做路径校验。发片时同时保留 `label` / `role` / `primaryRootByHost`，否则跨机同步会静默丢字段。

* **发布与收敛**：`projects.create` 成功后异步 push 给每个已配对主机（失败只记日志，不阻塞创建）；peer 平面第一次 `ready`（以及断线重连后）触发 `reconcile()`：先把本机定义推一遍，再向每个 peer 拉 `peer.project.list`，按 revision 应用新副本、剪掉 owner 已不再列出的副本。`RemoteControlController` 为此新增 `peerExtras` 与 `onPeerPlaneReady` 两个注入点，网关重建/断线会重新触发。

* **UI**（`CreateProjectDialog`）：已配对主机出现时，文件夹区多一行「电脑下拉 + 该机已授权目录下拉 + 添加」。远端目录来自新的 `projects.hostRoots` → `peer.project.roots`，只列对方**已经授权**的项目文件夹（共享项目 + peer `roots`），不枚举对方全盘；对方离线/无目录时给出明确提示，添加按钮禁用。远端 root 不能设为本机主文件夹，只加远端文件夹时创建按钮保持禁用并提示。文件夹行内可设角色（前端 / 后端 / 共享 / 其他）。`projects.hosts` 返回 `[{hostId, label, online}]`，列表只在弹窗打开时拉取，行内「刷新」按钮按需重取；在线状态由 relay 的 `peer.pair.list` 现查（relay 不支持或查询失败时回落为离线）。`projects.changed` 事件让渲染层在副本到达后刷新项目列表。

* **会话提示**：`project-execution-context.ts` 的多机 manifest 会写明当前会话主机、其他成员主机（有 label 用 label）、每个文件夹的角色与本机/远端属性，并对远端文件夹强制 `host="..."`。远端 `AGENTS.md` 不会自动进入上下文，仍是已知缺口。

* **测试**：`project-registry.test.mjs`（v1→v3 惰性迁移、revision/owner、角色/标签、副本 apply/stale/owned-elsewhere/本机主 root 本地化）、`peer/project-sync.test.mjs`（序列化保留角色与 `primaryRootByHost`、只发布 owner 定义、四个 extras、push/pull/prune 与单主机失败隔离）、`peer-service.test.mjs`（extras 分派、未接线时 `PEER_UNSUPPORTED`、错误转结构化失败）、`handlers/projects.test.mjs`（hosts / hostRoots 与创建回调、远端主 root 拒绝）、`CreateProjectDialog.test.mjs`（远端目录下拉、空/失败提示、主 root 约束、重复、角色、未配对时无远端控件）。

已知边界（M3 有意保留）：

* 只同步**定义**，不同步文件内容；owner 与副本各自持有自己的磁盘，Git 状态不做对齐。

* 目前没有定义编辑/删除的 RPC，因此 revision 只会在创建时为 1；删除只在 owner 侧的将来入口补上后，副本才会经 `peer.project.delete` 立刻消失，当前靠 reconcile 剪枝。

* 副本只有在自己有本地 root 时才能新建会话；纯远端副本可见但只读。远端 root 的实际存在性与权限仍由对端在调用时判定。

* 两端都可以起会话，但目前没有跨机文件锁；产品上建议同一项目同一时间只保留一个活跃会话，不能假设两端安全并发写同一文件。

### 13.5 项目共享（项目级授权）

设备层只负责“可信”，项目层负责“范围”：

* **私有默认，多机例外**：`DesktopProject` 增加 `shared?`。纯本机项目仍按「共享给已关联设备」显式勾选，默认私有；只要项目里有任何远端 root，`create()` 就强制 `shared = true`，否则“一台电脑上的另一半”永远不可达，会留下半成品。弹窗在有远端文件夹时把共享复选框显示为勾选且禁用，并改名为「多机项目」。`CreateProjectRequest` 对应保留可选 `shared`；历史文档缺少该字段时按“已有远端文件夹即视为共享”解释（`projectIsShared`）。

* **只同步共享项目**：`publish` 跳过私有项目，`reconcile` 的推送集合、`peer.project.list` 的返回集合都过滤 `projectIsShared`；`applyRemoteProject` 拒绝 `shared !== true` 的定义，副本落盘时固定 `shared: true`。私有项目永远不出本机，副本在 owner 取消共享后由 reconcile 剪掉。

* **共享即授权**：peer 路径校验不再只看 `peer-plane.json` 的 `roots`，还会并入本机**共享项目**的本地文件夹（`DesktopProjectRegistry.sharedLocalRoots()`，经 `RemoteControlOptions.peerSharedRoots` 注入 `peer-service` 的 `sharedRoots`，每次请求现算）。因此把项目设为共享，等于把该项目本机文件夹加入对端可访问范围；私有项目即使被对端知道路径也会 `PEER_OUTSIDE_ROOT`。`allow` / `requireApproval` 的硬下限与审批逻辑不变。

* **UI**：创建弹窗在存在已关联设备时显示共享复选框；项目列表在共享项目名前追加「共享」标记（副本同样带标记，因为共享是 owner 的定义属性）。

* **测试**：`project-registry.test.mjs`（默认私有、sharedLocalRoots、缺省字段的 grandfather 规则）、`peer/project-sync.test.mjs`（私有不发布、序列化 `shared`、list 过滤）、`peer-service.test.mjs`（sharedRoots 动态扩权/撤销）、`CreateProjectDialog.test.mjs`（默认 false、勾选后 `shared: true`、未关联设备不显示复选框）。

已知边界（本期有意保留）：

* 粒度是“所有已绑定设备可见”，没有按设备勾选；要按人授权需要再加设备级 ACL。

* 只有创建时能设置共享，暂无编辑/取消共享的 RPC；取消共享后的副本要等下一次 reconcile 才剪掉。

* 共享授权的是项目里的**本地文件夹**；对端文件夹仍由对端自己的共享设置决定，两边各自授权，不存在“绑定即全盘”。

### 13.6 设置页「设备互联」

设备层配对入口已落地，复用现有 Relay 控制帧，自用版**服务端零改动**：

* **流程**：A 点「生成配对码」→ `peer.pair.create` 返回 192-bit 一次性 token（TTL 10 分钟）；B 点「输入配对码」→ `peer.pair.submit` 绑定两端并返回 `peerHostId`。A 在码有效期内每 2 秒 `peer.pair.list`，发现基线之外的新 candidate 就自动钉扎；B 提交成功后按 `peerHostId` 从 list 取公钥后钉扎。双方各自写本机 `peer-plane.json`，不依赖对端写文件。

* **不做 6 位数字码**：短码可被在线爆破或撞库，当前保持长 token；输入框只做去空白，复制时按 6 字符分组仅为可读性。

* **写入在 main**：renderer 只通过 `savePeerDevice` / `removePeerDevice` / `setPeerPlaneSecurity` 三个 bridge 方法请求，`main/peer-plane-config.ts` 负责严格读取、原子写入（临时文件 + rename）、同 hostId 换钥拒绝、最多 16 台；写完后 main 调 `hostManager.setRemoteControlConfig` 触发网关重建，公钥热生效。

* **配对不授权目录**：新增 peer 只写 `peers`，不写 `roots`；对端能访问什么仍由共享项目的 `sharedLocalRoots()` 决定（13.5）。这是“设备可信”和“项目授权”两层的分界。

* **能力开关是整机级**：`allow.write/shell`、`requireApproval.shell` 作用于本机所有已关联设备，当前 schema 不支持逐设备 ACL；UI 明确写出这一点。

* **移除**：先 best-effort `peer.pair.revoke` 断 relay 绑定（离线可忽略），再删本地 pin；删最后一个 peer 会直接删除 `peer-plane.json`，因此手写的 `roots` / `allow` 也会一起消失，需要重新配置。

* **已知取舍**：`peer.pair.list` 会把 `e2eePublicKey` 返回给 renderer（保存时要传给 main）。只暴露公钥，不暴露 `roots` / `allow`；信任锚点最终以本地文件为准，不信任 relay 的二次上报。

* **未来开放给非信任用户时**（当前不实施）：配对码改由本机生成，Relay 只存加密 slot（`peer.pair.open/join/collect`），不让 Relay 看到明文 token 或公钥；hostId 由 Ed25519 公钥派生或绑定账号，避免冒充；双方做指纹 / SAS 人工核对；Relay 加限流、短 TTL 与失败计数；届时应把 `peer.pair.list` 的公钥改为本地校验后再钉扎，不能直接信任。

* **测试**：`peer-plane-config.test.mjs`（新增写入 / 换钥拒绝 / 上限 / 删除最后一项 / 权限开关 5 例）、`controller-peer.test.mjs`（新增创建码 / 提交 / 列表 / 指纹 / 撤销 1 例）、`settings/peer-devices-settings.test.mjs`（列表、输码配对、权限开关 1 例）。

### 13.7 手动设置同步

设备互联之后，目标机可以主动从已配对设备拉取模型与可移植设置。仍然是**手动、单向、按类别**：

* **类别**：`models`（`models.json` 的 provider 定义与静态 `apiKey`）、`modelPrefs`（`settings.json` 的默认 provider/model、默认思考等级、启用模型）、`appearance`（语言、主题、聊天外观、会话列表模式）。`auth.json` 的 OAuth/refresh token、MCP env/headers、频道凭据、窗口布局、最近目录、设备身份与 `remoteControl` 一律不同步。

* **授权**：目标机发起 `peer.settings.export`；源机必须在设备页点「授权读取 5 分钟」，授权绑定发起方 `hostId`、一次性、消费后立即失效。没有授权时源机 fail closed。

* **密钥边界**：默认包含 provider 的静态 `apiKey`，走现有 host↔host E2EE；目标机 UI 在首次勾选「包含 API Key」时必须确认源机公钥指纹。OAuth 登录态不复制。预览与日志只显示 provider 名称、数量与 hash，不显示密钥值；目标和源机的 `.bak` 仍可能包含旧密钥，属于磁盘权限保护范围。

* **预览与覆盖**：目标机 host 把 bundle 留在内存，renderer 只拿到 sanitized diff；用户确认后一次性应用。models 是整份 provider 级覆盖，不做字段级合并；应用时用目标机 `models.json` 的内容 hash 做冲突保护，预览后被外部改动则拒绝。`settings.json` 按字段覆盖，写前留 `.bak`。外观设置经 main 写入 `ui-state.json`，重启应用后完全生效。

* **不做的部分**：不做自动后台同步、不做双向合并、不做逐设备 ACL；源机授权是临时窗口而非永久信任。服务端仍零改动。

* **测试**：`peer/settings-sync.test.mjs`（未授权拒绝、预览不含密钥、覆盖应用、授权一次性、无密钥模式脱敏）。

### 13.8 多机项目（对称会话）

13.4 的 M3 只解决了“定义怎么跨机”，但默认假设 owner 是唯一会话宿主。多机项目把使用面也做成对称：

* **每端都可发起**：A 是前端、B 是后端时，在 A 说「完成获取列表」，AI 在 A 会话里同时改 A 前端和 B 后端；在 B 说同一句话，B 也能起会话，同时改 B 后端和 A 前端。聊天记录不跨端：A 起的会话在 A，B 起的是新会话。AI 仍是**一个会话调用两台电脑**，不做两个对话共享上下文。

* **项目定义仍单 owner**：只有 owner 能改定义，副本只读，避免双 owner 的 revision 冲突。`primaryRootByHost` 只记录“每台成员主机自己的主文件夹”，不改变 owner 的权威。

* **目录授权**：`peer.project.roots` 只返回对端已经授权的目录——本机共享项目的本地 root + peer 配置里显式列出的 `roots`——不扫描全盘。发起端只能从这份列表里选，因此不会出现“A 单方面把 B 的任意路径塞进项目”。

* **会话提示**：多机 manifest 告诉模型当前会话在哪台电脑、哪个文件夹是什么角色、哪些文件夹必须带 `host`。远端文件夹的 `AGENTS.md` 暂不自动加载，属于已知缺口。

* **边界**：不同步文件内容或 Git 状态；peer 平面是文件/命令通道，不提供 HTTP 服务联通。A 的前端实际请求 B 的后端端口时，端口映射、隧道、CORS、监听地址是后续独立能力。

* **测试**：`project-registry.test.mjs`（副本本地化、每主机主文件夹）、`projects.test.mjs`（副本端 cwd 回落）、`project-execution-context.test.mjs`（角色与双主机提示）、`CreateProjectDialog.test.mjs`（远端目录下拉、自动共享）、`handlers/projects.test.mjs`（`hostRoots`）。

---

## 14. 实施状态（对等协同与远端浏览，截至 2026-12-08）

在 M3/多机项目基础上，已完成向**完全对等设备体验**的关键补齐（详细设计与边界见 [docs/mesh-project-edit-and-remote-context-design.md](./mesh-project-edit-and-remote-context-design.md)）：

* **纯远端项目直接开会话（空锚点执行）**：`projects.ts` 为纯远端副本分配隔离的本地空锚点目录（`sessionCwd`），`project-execution-context.ts` + `peer/peer-tools.ts` + `desktop-session-tools.ts` 将文件与 shell 工具自动路由至对端默认宿主执行，`AGENTS.md`（本地 + 远端根目录）自动加载进会话规则；已通过真实 `out/relay/relay.mjs` + 双 Host WebSocket E2EE 验证。
* **完全对等删除与防复活**：`project-registry.ts` / `project-sync.ts` / `handlers/projects.ts` 支持任意配对成员删除共享或纯远端项目时记录永久 tombstones（不删磁盘源码，清理各端项目与关联会话），`ProjectSessionGroup.tsx` 弹出高警示二次确认弹窗；私有项目继续受保护。
* **对等项目编辑（`projects.update`）**：采用项目元信息版本（`metaRevision`）与按主机切片目录版本（`rootsRevisionByHost`）独立合并，两端各自只修改本地目录、不互相覆盖；纯远端项目支持改名及追加本机目录直接升级为多机项目；取消共享走 `reason: "unshared"` 清理副本而不落永久 tombstone；副本编辑回推原创建者与重连 `reconcile` 均已通过真 Relay E2EE 实测。
* **远端文件浏览、只读预览与 `@[hostId]` 补全**：`handlers/files.ts`、`FileExplorer.tsx`、`FileViewer.tsx`、`useFileExplorer.ts`、`useFileSuggestions.ts` 支持纯远端与多机项目通过 `hostId` 代理浏览远端目录树（`peer.fs.list` 支持 `maxDepth`）、只读打开代码文件、`files.index` 45s TTL 缓存索引与 `@[hostId]<path>` 自动补全及目录钻取。

本轮之后的 P1/P2/P3 已把「主机在线态、远端 Git/Diff/预览/下载、并发提醒、会话只读/接力/镜像/写权」补齐，见 §16。

---

## 15. 下一阶段需求规划（Next Up · 已于 2026-12-08 实现）

已确认进入下一阶段的 **2 项核心能力**（按推荐优先级排序）。本节保留为需求原文；两项（含后续追加的 P3 会话跨机同步）均已实现并验证，落地状态、文件索引与待办见 §16 与 [docs/mesh-handoff.md](./mesh-handoff.md)。

### 15.1 【P1】跨设备状态感知与文件 / Git 体验补全

目标：消除“不知道对端是否在场、远端目录看不了 Git 改动、双端同时改同一个文件没人提醒”的体验断层。

1. **主机在线状态指示**：
   * 在侧栏项目列表与右侧 `FileExplorer` 远端根标题处直观标出远端主机的连接状态（**在线 / 离线 / 同步中**），避免对端关机或离线时点开远端文件或发消息后才报错。
   * 现状线索：`RemoteControlController.peerHosts()`（`src/agent-host/remote/controller.ts`）与 `projects.hosts` 已能向渲染层提供主机在线态，前端需打通事件订阅/状态刷新并渲染至 `ProjectSessionGroup.tsx` 与 `FileExplorer.tsx`。
2. **远端 Git 状态 & Diff、图片/文档预览与文件下载**：
   * 当前 `src/renderer/lib/file-explorer-data.ts`、`src/renderer/hooks/useFileExplorer.ts` 对带 `hostId` 的远端目录跳过了 `git.status`；`src/renderer/components/FileViewer.tsx` 和 `FileExplorer.tsx` 对远端文件统一走了只读文本预览并隐藏了下载按钮（`!hostId`）、跳过 Diff/图片/PDF 预览。
   * 需要扩展 `peer-service.ts` + `handlers/files.ts`（或增加受控只读 `peer.git.status` / `peer.fs.download` / base64 二进制传输上限控制）及前端 `FileViewer` / `FileExplorer`，让远端 Git 变更状态、Diff 查看、图片/PDF 预览及文件下载体验与本地保持一致。
3. **同项目多端并发提醒**：
   * 设备对等后两端均可独立发起会话，目前没有跨机活跃会话状态广播，同时开着的两个会话容易误改同一个远端文件。
   * 需要通过现有 Peer 控制/同步消息轻量同步“某个项目在某台对端主机当前有 N 个活跃（running）会话”，在侧栏或聊天顶部给出温和提醒（不硬锁、不阻塞操作）。

### 15.2 【P2】跨机会话历史查看与接力

目标：在“会话记录各自存在发起主机本地”的前提下，解决切换设备办公（例如家里用 A、公司用 B）时找不到同一项目过往对话的问题。

1. **同项目对端会话历史只读列表同步 / 按需拉取查看**：
   * 通过 Peer 协议暴露某项目下归属于对端主机的历史会话摘要与消息列表（只读，按需从对应在线主机拉取，Relay 保持零存储），在侧栏项目分组或历史面板中展示来自已配对设备的历史会话（标明来源主机，对端离线时提示或缓存最近目录）。
2. **基于摘要在本机新开会话接力**：
   * 查看对端某条历史会话后，支持一键“在本机继续/接力”：由本机（或摘要生成）将该会话的关键上下文/总结注入本机新会话（遵循本机模型与本地/远端目录视角），而非强行迁移原主机进程或复制完整 JSONL 冲突覆盖。

### 15.3 其他可顺手推进项（可选）

* **远端端口转发与远端托管进程 / 终端**：当前 `desktop-session-tools.ts` 在 `remoteOnly` 下禁用 Managed Process 与 Herdr 终端，且未做 HTTP/TCP 端口隧道；适合与上述 P1/P2 拆开独立排期。
* **安全门禁顺手修绿**：`scripts/check-desktop-security.mjs` 中既有 `browser_inspect` 校验（L801–L808）报错，修正后可恢复 `npm run verify` 全量通过。

---

## 16. 实施状态（状态感知与跨机会话同步，2026-12-08 完成）

在 §14 的对等协同基础上，本轮把「设备是否在场、远端文件能不能像本地一样看/下、双端同时动同一会话」三类断层补齐；全部复用 Relay 零存储 + E2EE peer 平面（`server/` 本轮零改动）。

* **P1 状态感知与文件 / Git 体验**：`remote/controller.ts` 聚合在线态（`online / offline / syncing`），经 `projects.hosts`（新增 `state`）与 `peers.changed` 流下发，前端 `usePeerPresence` 渲染侧栏与远端文件树根的状态点、离线守卫与上线自动刷新；新增 `peer.git.status / peer.git.diff / peer.fs.readBinary`，并让 `files.read / preview / download / git.diff` 接受 `hostId`，远端具备 Git 头、Diff（HEAD vs 工作区）、图片/文档预览与 ≤50 MiB 下载（单 peer 串行分块）；`peer/activity-sync.ts` 只广播**共享项目**的 running 计数（2s 防抖、90s TTL），侧栏徽章 + 可关闭横幅，**不做硬锁**。
* **P2 会话只读与摘要接力**：`peer/session-history.ts` 暴露共享项目会话摘要（≤200 条）与分页正文（≤2 MiB，工具输出不跨机）；`sessions.remoteList / remoteContext / remoteSummary` + `RemoteSessionViewer` 支持只读查看与「在本机继续」的草稿接力（不复制 JSONL、不迁移进程）。
* **P3 会话跨机同步（追加需求）**：`mesh-session-store.ts`（独立 `mesh-sessions/` 目录、`index.json` 水位、header 校验、50 MiB/1 MiB 上限）+ `peer/session-sync.ts` 增量镜像（`mirrorList / mirrorPull / mirrorChanged`，离线可读）；`peer/session-writer.ts` 单写者租约（`acquire / release / heartbeat / state`，TTL 30s、心跳 10s、`baseSize` 乐观锁、冲突保尾 fork、`desktop/writer` 审计行）；`useSessionWriter` + `SessionWriterBar` 处理禁用/接管/让出与冲突提示。设计见 [docs/mesh-session-sync-design.md](./mesh-session-sync-design.md)。
* **验证**：typecheck / lint / `eslint src/renderer --max-warnings=0` / `check:i18n`（1938 键 × 三语）/ `check:architecture`（719 文件）全绿；全量 `npm test` 2668 项 0 失败；真 Relay `peer-link-e2e` 单用例扩至写权互斥、审计、让出接力与 behind 补齐。
* **状态**：代码仍在工作树**未提交**（HEAD 仍为 `b343c57`）；双机真机验收未完成。总览、协议清单与待办见 [docs/mesh-handoff.md](./mesh-handoff.md)。