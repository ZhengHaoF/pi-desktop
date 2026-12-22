# Worker 报告证据回传与跨项目 cwd 设计

- 状态：已实施（三步方案均已落地；§9 决策点按推荐项执行：evidence 上限 6000 字符、项目外目录不注入指令、异目录 Worker 强制不信任、Evidence/Dir 本期展示）
- 日期：2026-12-18
- 来源：AI 反馈记录《delegate_task Worker 的完整报告在回传时被压缩成一句话 summary……》
  （2026 年 12 月 18 日 16:35，Lead 调查 `D:\work\other-pi\PI-Desktop` 架构时触发）
- 本次交付：三个子问题的根源定位、推荐方案、兼容性、实施步骤与验收场景

## 1. 背景与问题陈述

反馈包含两个症状，实际拆为三个子问题：

1. **报告证据丢失（问题 1）**：Worker 的完整报告回传 Lead 时被压缩成一句话 `summary`，Lead 拿不到 Worker 引用的文件路径证据，只能绕过委派、直查目标文件复核，委派失去意义。
2. **Lead 工具的 cwd 被拒（问题 2a）**：`bash` 带项目外绝对 `cwd`（`D:\work\other-pi\PI-Desktop`）被拒绝，必须改用命令内绝对路径绕行，流程不一致。
3. **Worker 无法锚定目标项目（问题 2b）**：`delegate_task` 无目标目录参数，Worker 固定锚定在 Lead 会话的 cwd，跨仓库任务的相对命令（`git`、`rg`、`npm test`）会跑错仓库。

典型场景：用户在 `D:\work\pi-desktop` 会话中要求 Lead 调查另一个本地仓库 `D:\work\other-pi\PI-Desktop` 的架构。Lead 委派 explorer 后，报告无证据、复核要直查；且自己跑 `bash(cwd=目标目录)` 也被拒。

## 2. 根源定位

### 2.1 问题 1：证据在三层管道中丢失

| 层 | 位置 | 行为 |
|---|---|---|
| 提示词契约 | `src/agent-host/worker-session-runner.ts` `buildWorkerInitialPrompt` / `buildWorkerFollowUpPrompt` | `<handoff>` JSON 示例只有 `status / summary / changedFiles / verification / question`，没有证据/发现字段 |
| 解析 | `worker-session-runner.ts` `parseWorkerHandoff` | JSON 中有 `summary` 时，handoff 之前的正文（Worker 真正写的 path:line 证据）被直接丢弃；仅当无 handoff 或 JSON 损坏时才把正文当 summary——守规矩的 Worker 反而丢证据 |
| 回传格式化 | `src/agent-host/multi-agent-mode.ts` `formatReportForLead` | 写入 tool result `content`（Lead 模型实际可见）的只有 Summary / Changed files / Verification；完整报告（含 steps）只进 `details`，供 UI 渲染，模型不可见 |

同时存在设计矛盾：explorer 的 guidance（`src/shared/multi-agent.ts` `SUBAGENT_PROFILES`）明确要求 "cite path:line evidence for every claim. Report a `<files>` list followed by an `<answer>` section"，Lead 提示（`src/agent-host/multi-agent-state.ts` `formatMultiAgentPromptSection` 末尾核验行）也假设报告里有证据、不足再复核。上下游都按"有证据"设计，中间管道把它扔掉。原取舍意图是"隔离噪音、保 Lead 上下文"，对 tester/worker 合理，对 explorer/reviewer 的调研型任务不成立。

### 2.2 问题 2a：cwd 限制不构成安全边界

- 拦截点：`src/agent-host/project-execution-context.ts` `toolCwd()`——不在项目 roots 内即抛错；`adaptTools` 执行路径与 tool_call guard 两层拦截（只读工具 guard 放行、执行层仍拒，本身不一致）。
- 权限层 `src/agent-host/session-tool-policy.ts` 只按工具名授权，不按路径做 containment；`read/write/grep` 的绝对 `path` 参数、bash `command` 内的绝对路径与 `cd` 均不受检查——问题 2a 的"绕行成功"本身即证明该限制不是安全边界，仅是路由/指令加载约束。
- 且与 manifest 承诺矛盾：`project-execution-context.ts` `buildManifest` 写明 "Use an explicit cwd when operating in another local directory"，执法却只认项目文件夹。
- 现成机制可复用：选非默认 cwd 时已创建 `trusted: false` 执行上下文并注明"项目成员身份不继承主文件夹信任"（`src/agent-host/desktop-session-tools.ts` `adaptTools` 路由处），放宽校验不需要新增信任逻辑。

### 2.3 问题 2b：委派无处安放目标目录

- `delegate_task` 参数（`multi-agent-mode.ts` 注册处）无 `cwd`；`WorkerTaskInput.cwd` 固定取 Lead `ctx.cwd`，Worker 会话以此锚定（`createSdkWorkerHandle`、`SessionManager.inMemory(cwd)`、`createDesktopSessionTools(cwd, ...)`，该链路本身已参数化）。
- Worker 侧 bash 无 cwd 参数：SDK bash schema 无 cwd 字段，Worker 又未走 `adaptTools`。Worker 只能靠任务文本中的绝对路径工作，相对命令跑错仓库。

## 3. 设计结论

三项独立实施，按以下顺序：

1. **问题 1**：给 handoff 增加可选 `evidence` 字段并全链路回传（上限截断），正文兜底保留。
2. **问题 2a**：放宽 `toolCwd` 为"绝对路径 + 存在的目录"，去掉 roots containment；项目外目录本期不加载其 AGENTS.md 指令。
3. **问题 2b**：给 `delegate_task` 增加可选 `cwd` 参数，Worker 记录锚定目录；异目录强制 `trusted=false`；续接时禁止变更目录。

## 4. 方案一：报告证据回传（问题 1）

### 4.1 契约变更

- handoff JSON 新增可选字段：`"evidence":"path:line — 结论；path:line2 — 结论2…"`（markdown 长文本）。
- `DelegationReport`（`src/shared/multi-agent.ts`）新增可选字段 `evidence?: string`；`readDelegationReport` 缺失时自然兼容旧快照。
- `parseWorkerHandoff`：优先取 JSON `evidence`；JSON 无该字段时，用 handoff 之前的正文（去标签、trim 后）作为 evidence；统一硬上限截断（建议 **6000 字符**，截断追加 `…（已截断，用 read 查看原文文件）`），避免 Lead 上下文被长报告淹没。
- `formatReportForLead`：输出 `Evidence:` 段（位于 Summary 之后、Changed files 之前）。
- 两处 prompt 示例（initial / followUp）同步加 `evidence` 字段说明，并提示 explorer/reviewer 必须填 path:line 证据，worker/tester 可填关键证据或留空字符串。

### 4.2 不做的事

- 不回传 Worker 全文原文：抵消委派隔离上下文的目的；`steps` 仍只进 `details` 供 UI。
- 不改 explorer guidance 的 `<files>/<answer>` 要求：它与新 `evidence` 字段是同一内容的两种载体（正文兜底路径保证不听话的 Worker 也不丢证据）。

### 4.3 UI（可选顺带）

`MessageView.tsx` 的 DelegationToolCard 展开区增加 Evidence 段展示，与回传 Lead 的内容一致，便于用户复核。纯文本展示，无新组件。

## 5. 方案二：放宽工具 cwd（问题 2a）

- `toolCwd()` 保留校验：必须为绝对路径、必须存在且为目录（含 realpath 后复核目录存在）；删除 `roots.some(contains)` 两处 containment 判断（selected 校验与 realpath allowed 校验）。
- `resolveCwd()`（历史上下文解析、未知 cwd 回退主目录）不动，它不参与工具执行校验。
- `unseenRules()` 对项目外目录本期保持返回 `[]`：不加载外部仓库 AGENTS.md，避免任意目录指令注入进入会话；工具描述（"Optional cwd selects an absolute directory within this project"）改为 "any absolute local directory"，manifest 已有表述保持。
- `toolsForCwd` 对异目录的 `trusted: false` 创建逻辑不变。
- 明确语义：项目外 cwd 只是执行定位，不获得任何额外权限；工具名授权仍由 `SessionToolPolicy` 决定。写类工具经绝对 `path` 本就可达项目外，本方案只是消除不一致。

## 6. 方案三：delegate_task 跨项目 cwd（问题 2b）

### 6.1 备选与选择

| 方案 | 内容 | 结论 |
|---|---|---|
| A. `delegate_task.cwd` 参数 | Lead 显式指定 Worker 锚定目录 | **推荐**：相对命令在目标仓库正确执行，信任可控 |
| B. 仅提示词声明 | 在 Lead 提示中说明"跨项目请在 task 写绝对路径" | 零代码缓解，但相对命令仍跑错仓库，作为 A 落地前临时文案可顺带加上 |
| C. 引导加入项目/另开会话 | 用户把目标目录加为项目文件夹，或在目标仓库开新会话 | 摩擦最大且 Lead 无法自理；保留为用户习惯路径，不作为程序方案 |

### 6.2 详细设计（方案 A）

- **参数**：`delegate_task` 新增可选 `cwd: string`，描述 "Absolute directory the Worker runs in. Omit to use the session cwd. Ignored/rejected on continuation if different from the Worker's existing directory."
- **校验**（runner 层，与现有 `UNKNOWN_AGENT_PROFILE` / `WORKER_MODEL_CHANGED` 同风格错误码）：
  - 非绝对路径或不存在/非目录 → 报错拒绝，不回退会话 cwd；
  - 续接同一 `workerId` 且传入的 cwd 与记录目录不同 → `WORKER_DIR_CHANGED` 错误，提示 omit workerId 新开 Worker（中途换目录等于换会话数据，无续接语义）；
  - 续接且未传 cwd → 沿用记录目录。
- **Worker 记录**：`WorkerRecord` 保存 `cwd`；创建子会话时以该目录调用既有参数化链路（`SessionManager.inMemory(cwd)`、`createDesktopSessionTools(cwd, ...)` 不变）。
- **信任**：当 `path.resolve(cwd) !== path.resolve(会话 cwd)` 时，强制 `parentProjectTrusted=false` 传入 `settingsManager.setProjectTrusted(false)`，使目标仓库的项目扩展/设置不被自动加载；不区分"同项目子目录 vs 项目外"，一期从严（子目录场景失去项目信任影响小，语义简单）。
- **指令文件**：Worker 子会话经 SDK 资源加载器读取锚定目录的上下文文件（如目标仓库 AGENTS.md）——调研场景需要仓库约定，一期接受；其风险面限于隔离子会话，Lead 仅见截断后的 evidence，不直接执行 Worker 结论。
- **报告**：`DelegationReport` 新增可选 `cwd?: string`（与会话 cwd 不同时才写），`formatReportForLead` 输出 `Dir:` 行；UI 卡片顺带展示（可选）。
- **Lead 提示**：`formatMultiAgentPromptSection` 增加一行——任务目标在其他本地仓库/目录时传绝对 `cwd`，同目录省略，续接省略。
- **范围外**：单个 Worker 中途换目录；多工作目录并行目录切换（并行用多个 Worker 实现）；远程主机 cwd（`host` 路由不变）；自动把目录加入项目文件夹。

### 6.3 与方案二的关系

方案二解决 Lead 直查工具的 cwd；方案三解决委派执行体锚定。两者校验规则同源（绝对+存在目录），但信任处理不同：2a 走 `toolsForCwd` 既有路径，2b 走 Worker 创建参数。互不依赖，可独立交付；建议顺序 1 → 2a → 2b。

## 7. 兼容性

- handoff `evidence` 为新增可选字段：旧解析忽略、未填该字段的 Worker 走正文兜底；模型不读新示例时行为不变（仅正文证据从此保留）。
- `DelegationReport.evidence / cwd` 均为可选字段：会话快照恢复（`readDelegationReport`）、UI 旧渲染、移动端历史记录均不受影响。
- `toolCwd` 放宽为纯放宽：原有合法调用行为不变；原被拒的项目外 cwd 调用从报错变为可执行（这是本方案的目的）。
- `delegate_task.cwd` 为新增可选参数：现有调用（不传）行为不变；并行多调用互不影响。

## 8. 实施步骤与验收

| 步骤 | 内容 | 验证 |
|---|---|---|
| 1 | 方案一：schema + 解析 + 格式化 + prompt 示例；补 `multi-agent-mode.test.mjs` 解析/截断/回传用例 | 定向测试 + typecheck |
| 2 | 方案二：`toolCwd` 放宽 + 工具描述文案；改 `project-execution-context.test.mjs` 的 invalid cwd 用例（父目录 `base` 由拒绝改为允许，相对路径/不存在仍拒），补项目外 bash pwd 用例 | 定向测试 + typecheck |
| 3 | 方案三：`delegate_task.cwd` + runner 记录/校验/信任强制 + Lead 提示 + 报告 Dir 行；补续接同目录、换目录拒绝、非绝对/不存在拒绝用例 | 定向测试 + typecheck |
| 收口 | 动到 `src/shared/*` 与 `src/agent-host/*` 公共边界，按仓库策略跑一次全量 `npm test`（单独串行）；如改 UI 再跑 renderer lint 与相关 `.test.mjs` | 全量回归 |

验收场景（复刻反馈现场）：在 `D:\work\pi-desktop` 会话以多智能体模式要求 Lead 调查 `D:\work\other-pi\PI-Desktop` 架构且委派 explorer——报告应含 Evidence 段的 path:line、Lead 无需直查即可复核；`bash(cwd=该目录)` 的 `pwd`/`git status` 在目标仓库执行；续接同一 workerId 不传 cwd 沿用目标目录，传另一目录被拒。

## 9. 待审阅决策点

- [ ] `evidence` 截断上限 6000 字符是否合适？（更长更保真，但更耗 Lead 上下文）
- [ ] 项目外目录是否加载其 AGENTS.md？本方案建议一期不加载（2a 直查工具）；2b Worker 子会话经 SDK 加载，两处口径不同，是否统一为"不加载"？
- [ ] 2b 信任规则：`cwd ≠ 会话 cwd` 即 `trusted=false`（含同项目子目录），是否接受此从严口径？
- [ ] UI 展示（Evidence 段、Dir 行）本期顺带做，还是只做模型回传文本？
