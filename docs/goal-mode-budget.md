# Goal 模式运行预算

状态：已实现（v0.7.0）· 上一版草案：2026-11-27 · 更新：2026-11-29
范围：`src/agent-host/goal-mode.ts`、`goal-state.ts`、`src/renderer/components/GoalPanel.tsx`、`GoalBudgetDialog.tsx`、i18n、`mobile/lib/widgets/{extension_ui_card,goal_panel}.dart`
未覆盖：循环熔断（见 §4、§5）

## 1. 现在的机制

### 1.1 命令

```
/goal <目标>                                   模型在首轮自提准则
/goal <目标> | <准则>; <准则>                    | 右侧是权威准则，可换行或分号分隔
/goal --turns N --tokens M <目标>               跳过弹窗，直接开跑
```

`|` 是可选后门：没有它，整段文本就是目标，准则由 `goal_report` 自证。`--turns` / `--tokens`
存在的原因是 rpc 模式或无 UI 客户端时弹窗无法应答，没有这条路在无头环境里启动不了 goal。

flag 只在参数最前面解析（`BUDGET_FLAG` 锚定 `^`），写在目标后面会被当成目标正文。
空参数（或只剩 flag）时回显的文案（`GOAL_USAGE`，info 级通知）：

```
Usage: /goal [--turns N] [--tokens M] <goal> [| <criterion>; <criterion>]
Flags go first and skip the run-budget form; --tokens is in millions (0.5 = 500k).
Criteria are optional — without them the model proposes its own.
```

旧的 "Acceptance criteria" 弹窗已删除 —— 自然语言目标 + 模型自提准则本来就是一等公民
（`goalPromptSection` 在无准则时给的就是这条指令），而那个 usage 文案写着
`/goal <goal and acceptance criteria>`，与实现矛盾，正是误解来源。

删除该弹窗时遗留的本地化映射（`localizedExtensionEditorCopy` 的 goal 特判、3 个
`goalCriteriaEditor*` i18n key 及其测试）已一并删除；手机端
`mobile/lib/widgets/extension_ui_card.dart` 仍保留按旧标题特判的卡片，仅作旧宿主兜底。

### 1.2 预算弹窗

发送命令后弹一个专用表单（扩展 UI 方法 `goal_setup`，渲染为 `GoalBudgetDialog`）：

```
Run budget
Set a turn cap, a token budget, or both. At least one is required.

Turn cap              [ 100 ]
  Empty = no turn limit
Token budget (millions) [ 0.5 ]
  = 500,000 tokens
```

轮数预填 100，因此常见路径是一次回车；清空轮数并填预算即改为按成本封顶。
不满足条件时「开始」禁用并在字段下方就地说明原因。

桌面与新版手机都会渲染该表单；无法渲染的旧客户端收到通用确认卡片，确认即表示
"使用默认轮数 100、不设 token 预算"，不会让 goal 无法启动。

| 规则 | 值 |
|---|---|
| 至少填一个 | 两者都空 → 拒绝启动并提示 |
| 轮数范围 | 1 ~ 10 000（`MAX_CONTINUATIONS`） |
| token 预算范围 | 1 000 ~ 1 000 000 000（1k ~ 1000M，`MIN_BUDGET_TOKENS` / `MAX_BUDGET_MILLIONS`） |
| 单位 | 弹窗填 M（百万），写入条目时换算成绝对 token 数 |
| 无 UI 宿主 | 自动使用轮数 100、不设 token 预算，保证自动化有界 |

### 1.3 判定（`decideGoalTurnEnd`）

每轮结束按"谁先撞谁停"：

```
spent    = tokensUsed + 本轮 assistant usage
tokenHit = budgetTokens !== null && spent >= budgetTokens
turnHit  = maxContinuations !== null && continuations >= maxContinuations
tokenHit || turnHit → budget_exhausted { reason: "tokens" | "turns" }
否则               → continue 条目（带本轮 tokens）
```

- 本轮用量取 `TurnEndEvent.message.usage`：优先 `totalTokens`，否则 `input+output+cacheRead+cacheWrite`。
- 撞线后写一条 `budget_exhausted` + 一条隐藏 `custom_message` 让模型收尾，再停。
- checkpoint 仍是每 4 轮（`CHECKPOINT_EVERY`），与预算无关。

### 1.4 会话条目（分支即真相，不变量未变）

```ts
| { kind: "start"; goal; criteria; maxContinuations: number | null; budgetTokens?: number | null; checkpointEvery }
| { kind: "continue"; tokens?: number }
| { kind: "budget_exhausted"; reason?: "tokens" | "turns" }
| { kind: "resolve"; action; feedback?; extra? }
```

- `maxContinuations: null` = 只设了 token 预算，轮数不限。
- 旧会话兼容：缺 `budgetTokens` 读作 `null`（不按 token 熔断）；旧条目的轮数以存下来的数字为准，
  不会被新默认值覆盖。

### 1.5 追加预算

`goal_resolve: extend` 同时抬高两套上限：

| 上限 | 步进 |
|---|---|
| 轮数 | `EXTEND_STEP` = +4 |
| token 预算 | 原始预算的 25%（`EXTEND_BUDGET_FRACTION`），按 extend 次数累加 |

步进可推导、不新增条目字段，因此旧客户端读到的 `resolve` 结构不变。

### 1.6 面板口径

```
旧：2/8 次自动续跑
新：12.3k tokens · turn 2/8
     12.3k / 250.0k tokens · turn 2/8        （有 token 预算时）
```

状态文案区分撞线原因：`预算已用尽`（轮数）/ `token 预算已用尽`。
token 数用 `950 / 12.3k / 1.4M` 紧凑格式。桌面与手机（`goal_panel.dart`）同一口径。

## 2. 与上一版草案的差异

草案主张"删除 turn 预算、token 预算默认不限、靠循环熔断兜底"。最终按实际需求调整为：

| 草案 | 实现 | 原因 |
|---|---|---|
| 删除轮数上限 | 保留轮数上限，默认 100 | 先要一个确定的硬上限，不让失控跑在无预算下无限烧 |
| 预算可选、默认不限 | 轮数与 token **至少填一个** | 避免"什么都没填就开跑" |
| 准则由 `/goal` 弹窗单收 | 删除该弹窗，内联或模型自提 | 弹窗与 usage 文案矛盾；自然语言目标已足够 |
| checkpoint 按预算百分比 | 仍按每 4 轮 | 无预算场景下百分比没有定义，保持简单 |

代价（接受）：只填轮数时，成本没有上限；只填 token 预算时，唯一的自动停止点就是预算。

## 3. 安全阀现状

- **有**：轮数上限（默认 100）、token 预算（可选）、撞线后强制收尾。
- **无**：循环熔断。若预算给得很大而模型原地打转（todo 不推进、同工具同参数反复调用），
  当前只能等预算耗尽或用户手动停止。

## 4. 已知缺口

1. **没有预算的 goal 不显示上限**：`maxContinuations` 与 `budgetTokens` 都是 `null` 时，
   面板只显示"已用 N tokens · 第 M 轮"，不提示"当前无上限"。
2. **旧移动端仍按轮数渲染**：已发布的旧手机版本读到 `maxContinuations: null` 会回退成 8；
   新版本（本次改动）已按 token 口径显示。
3. **token 口径是估算**：`usage.totalTokens` 由 provider 决定，cacheRead/cacheWrite 权重因
   provider 而异，未折算成金额。
4. **`|` 无转义**：目标文本本身含 `|` 时会被当作准则分隔符。

## 5. 后续（按优先级）

1. **循环熔断**：连续 `LOOP_STALL_TURNS`(3) 轮 todo 已完成数不增，或同工具同参数指纹连续
   命中 ≥5 次 → 熔断并写 `budget_exhausted { reason: "loop" }`。无预算场景下这是唯一兜底，
   阈值应硬编码而非设置项。
2. **无上限提示**：面板与手机在没有任何上限时明确标注"当前无上限"，避免误解为被静默限制。

## 6. 为什么不是别的方案

- **纯无预算（对齐 ZCode）**：ZCode 是交互式 harness，用户在场；goal 的核心场景是无人值守
  长跑，需要一个确定的停止点。
- **时间预算**：需要持久化计时器与暂停/恢复语义，且 5 分钟和 5 小时都可能是合法任务，
  不约束成本。
- **工具调用次数**：比轮数好，但一次 `bash` 与一次 `browser` 成本差三个量级，仍不是成本度量。