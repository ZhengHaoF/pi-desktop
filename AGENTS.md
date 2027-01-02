# AGENTS.md

面向在本仓库工作的 AI 编码助手的仓库约定。

## Renderer UI

写任何界面（新页面、面板、对话框、设置区块）前，先读
**[docs/ui-components.md](./docs/ui-components.md)**——`src/renderer/components/ui/`
下的共享组件（Button / Input / Textarea / SecretTextInput / Select）是唯一允许的
控件来源，ESLint 会拦截裸写对应原生元素的代码。

要点速记：

- 颜色一律走语义 token（`var(--text)`、`var(--bg-panel)`…），交互态交给组件的
  CSS class，不写 inline 颜色
- 用户可见文案走 `t("key", "English fallback")`，新 key 同步补
  `src/renderer/i18n-dictionaries.ts` 的中文
- React 19：ref 直接作为 prop 传，不用 forwardRef
- 新组件带同目录 `.test.mjs`；驱动 ui/Select 交互用
  `components/ui/dom-test-env.mjs`

## 验证命令

```bash
npm run typecheck                              # 两个 tsconfig
npm run lint                                    # 全仓 lint（src、scripts、根目录 TS/MJS）
npx eslint src/renderer --max-warnings=0        # renderer 全量 lint
npm run test:changed                           # 按 git 改动定向跑相关 node:test（常规开发默认）
npm test                                        # 全量 node:test（收口/跨模块边界变更时跑）
npm run check:architecture                      # 模块边界与依赖方向
```

- E2E 场景显式运行：`npm run test:e2e:<domain>` 或 `node scripts/smoke-electron.mjs --only <name>`（注册表 `src/smoke/scenario-registry.ts`）；新增场景/别名时同步更新 `scripts/README.md` 并跑 `npm run check:e2e-index`，不要把 Electron 场景加进 `test:changed` 自动执行。

## 验证范围策略（不要盲跑全量）

全量 `npm test` 有两千余条用例，耗时较长且须单独串行运行。按改动影响面分级验证：

- **纯文档 / 注释 / 非代码资源**：不跑 `npm test`；涉及文案增删时跑 `npm run check:i18n`。
- **常规开发迭代（默认）**：先跑 `npm run test:changed`（或针对受影响文件的 `node --test <file>`）+ 对应层级的 `typecheck` / `lint`。只改 renderer 时可仅运行 renderer 范围 lint；改动涉及 Peer / Relay 的 `peer-link-e2e.test.mjs` 时单独单文件运行，避免并发竞态。
- **仅以下情况跑全量 `npm test`**：
  1. 用户明确要求跑全量、提交/推送前总检或打包发版（完整提交前门禁见 `npm run verify`）；
  2. 修改了跨模块公共边界（`src/contract/*`、`src/shared/*`、`src/preload/*`、`package.json`、测试基础设施 `scripts/test*.mjs`）；
  3. 一组连续修复完成、准备阶段收口时统一做一次回归兜底。
- **汇报要求**：若本次仅跑了定向测试，在回复中明确写出实际运行的测试范围，并注明未跑全量 `npm test`。

## AI 反馈 CLI

处理用户在设置「AI 反馈」中收集的问题时，可直接通过本地 CLI 读取和回复，无需手动复制粘贴（底层复用 `withLockedJsonFile` 跨进程文件锁，桌面端运行时也可安全读写）：

```bash
pnpm feedback list                               # 默认列出待处理（status=open）反馈
pnpm feedback list --status all                  # 查看全部（支持 open|fixed|wontfix|invalid|all）
pnpm feedback show <序号|短ID|完整ID>             # 查看单条完整内容与历史回复
pnpm feedback reply <序号|短ID|完整ID> --status fixed --commit <sha> --author "<AI名>" --message "问题原因与修复方式"
```

- 序号（`#1`, `#2`…）按全部记录时间倒序编号，新反馈进来会偏移；`show`/`reply` 优先传 8 位短 ID。
- Windows PowerShell 下多行或含引号的回复建议用 `--message -`（stdin）或 `--message-file <path>`。
- 状态枚举：`open`（待处理）、`fixed`（已修复）、`wontfix`（无需处理）、`invalid`（无效）。默认数据文件优先读取 `PI_DESKTOP_USER_DATA` / `PI_CODING_AGENT_DIR`，否则自动定位 Electron `userData` 目录（Windows `%APPDATA%\Pi Agent Desktop\ai-feedback-records.json`、macOS `~/Library/Application Support/Pi Agent Desktop/ai-feedback-records.json`、Linux `${XDG_CONFIG_HOME:-~/.config}/Pi Agent Desktop/ai-feedback-records.json`），若不存在再回退 `~/.pi/desktop`；也可传 `--file <path>`。

### 反馈评估格式

评估本项目「AI 反馈」里的问题时，一律按以下字段给出结论，每条反馈单独一份：

```text
严重性（1-10）分：
是否建议处理：
是偶发问题还是必现问题：
是自身代码问题还是外部问题：
问题原因：
建议处理方式：（可以给出多个建议）
如果不修复这个问题，会造成什么影响：
```

- 结论要基于核实过的证据（原会话记录 `~/.pi/agent/sessions/`、主日志 `%APPDATA%\Pi Agent Desktop\logs\main.log`、复现结果），不要只凭反馈文字下结论；反馈里的"根因"只是当时 agent 的自述。
- 用户只要求评估时不要动手修改；标 `fixed` 前必须确有修复落地，仅补诊断或仅解释设计行为时要在回复里写明范围。

## 已知基线

`check:architecture` 不设逐文件行数预算或 renderer 组件行数基线，但会执行
`architecturePolicy.lineLimit`（当前 5000 行）的全局兜底检查。文件大小整体属于
评审范畴：为了凑行数去抽代码，通常比原来那个长文件更糟；也不要给单个文件重设行数上限。
