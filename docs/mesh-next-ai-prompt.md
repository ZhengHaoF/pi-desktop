# 交接提示词（可直接粘贴给下一个 AI 开发）

> 用法：整段复制到新会话首条消息即可。若换了机器或改了路径，只需改「仓库」一行。
> 配套文档：`docs/mesh-handoff.md`（总览）、`docs/mesh-session-sync-design.md`（P3 设计）。

---

我是这个仓库的开发者，现在把项目交接给你继续开发。请先读文档和关键代码，再动手。

## 仓库与当前状态

- 仓库：`D:\work\pi-desktop`（Windows，Shell 用 **git-bash**）。技术栈：Electron 桌面 + `agent-host` utilityProcess（tsup）+ Vite/React 渲染层 + 独立 Relay 服务（`server/`）。
- `main` HEAD = `b343c57`（已推送）。**P1 / P2 / P3 三个阶段的改动全部还在工作树未提交**（37 个文件修改 + 23 个新增源码/测试，`+2356 / -152`）。
- 已交付免安装包：`dist\Pi-Agent-Desktop-0.7.2-win-x64-portable-mesh.zip`（≈208 MiB）。
- 双机真机验收**尚未完成**，这是当前唯一的功能性待办。

## 先读这些（按顺序）

1. `docs/mesh-handoff.md` — **主入口**。架构地图、能力清单与文件索引、协议表、开关与常量、门禁命令、坑位、真机验收清单、未完成项。
2. `AGENTS.md` 与 `docs/ui-components.md` — UI 控件唯一来源、语义 token、i18n、检查门禁约定。
3. `docs/mesh-project-design.md` §13–§16 — 多机项目总设计与已落地状态。
4. `docs/mesh-project-edit-and-remote-context-design.md` — 上一期对等编辑 / 远端上下文与文件浏览。
5. `docs/mesh-session-sync-design.md` — P3 会话跨机同步 + 单写者租约设计，§17 是实施状态与差异。
6. 代码重点：
   - peer 平面：`src/agent-host/peer/{policy,peer-service,project-sync,activity-sync,session-history,session-sync,session-writer}.ts`
   - 存储与索引：`src/agent-host/mesh-session-store.ts`、`src/agent-host/session-index.ts`
   - 处理器与契约：`src/agent-host/handlers/{files,worktrees,sessions,projects}.ts`、`src/contract/{api,types,desktop}.ts`
   - 前端：`src/renderer/components/{FileExplorer,FileViewer,ChatWindow,ChatInput}.tsx`、`src/renderer/components/sidebar/{ProjectSessionGroup,PeerSessionSection,MirrorSessionSection}.tsx`、`src/renderer/hooks/use{PeerPresence,PeerActivity,MirrorSessions,SessionWriter}.ts`

## 硬性约束（不要推翻现有架构）

- **Relay 零存储**：跨机数据只走已配对的 E2EE peer 连接，`server/` 本轮零改动，不要加服务端接口。
- 新能力只通过 `src/agent-host/peer/policy.ts` 白名单 + `peer-service.ts` 的 `extras` 扩展点实现，不新开通道。
- 并发提醒是"礼貌信号"，**不做硬锁**；唯一互斥是共享会话的写权租约（可让出、可接管）。
- UI 约定：`src/renderer/components/ui/` 是唯一控件来源（ESLint 拦裸元素）；颜色走语义 token；文案 `t(key, "fallback")`，新增键同步补 `src/renderer/i18n/*.ts`（按模块拆分，如 `session.ts`、`files.ts`，由 `i18n-dictionaries.ts` 合并）的 en-US / zh-CN / zh-TW 三语；新组件带同目录 `.test.mjs`。
- 私有项目永不出本机；会话/文件跨机前都要过共享项目判定。

## 验证纪律（能省你半天）

- 门禁：`npm run typecheck`、`npm run lint && npx eslint src/renderer --max-warnings=0`、`npm run check:i18n`、`npm run check:architecture`、`npm test`。
- **全量 `npm test` 必须单独跑**，不要和 lint / i18n 等重型命令并行（会出现超时或 `EBUSY` 假失败）。
- `node --test` 传多个文件默认并行，会让真 Relay e2e 出现 gateway 启动竞态 → 取证时**单文件跑**（`node --test <file>`）。
- Windows 偶发 `EBUSY`（`peer-service` / `peer-shell` 的 `after` 钩子清理临时目录）单独重跑即绿，不是回归。
- 新增 hook / 组件导入链会让渲染夹具崩（esbuild 或 katex 无 loader），按仓库惯例在夹具里桩掉：`usePeerPresence`、`usePeerActivity`、`useMirrorSessions`、`useSessionWriter`、`MarkdownBody`（已有 `session-sidebar-bulk`、`use-session-list`、`sidebar-menus`、`file-explorer` 先例）。
- 当前基线：全量 `npm test` **2668 项 0 失败**；`check:i18n` **1938 键** × 三语；`check:architecture` **719 文件**。

## 待办（按优先级）

1. 先跑四条静态门禁 + 全量 `npm test`，确认工作树健康；然后**先问我**是否提交（提交信息按仓库惯例 `feat(mesh): …`，不要擅自提交或 amend）。
2. 等我双机真机验收反馈，按 `docs/mesh-handoff.md` §11 清单定位修复：
   - 在线态（离线提示 / 恢复刷新）
   - 远端 Git 标记、Diff、图片/docx 预览、≤50 MiB 下载
   - 并发提醒（徽章 + 可关闭横幅，无阻塞）
   - 对端会话只读查看 + 摘要在本机接力
   - 镜像增量跟随、离线可读
   - 写权互斥 / 申请接管 / 让出 / 冲突保尾提示
3. 可选增强：`allow.sessionHistory` / `allow.sessionWrite` 的设置页开关（当前只有配置级地板）；冲突 fork 的人工处理体验；修绿 `check:desktop-security` 既有 `browser_inspect` 报错以恢复 `npm run verify`。
4. 长尾（未定，先别自己开工）：远端音频内嵌播放、远端端口转发/托管进程/终端、会话摘要改模型压缩、真正的双向实时共写（不建议短期做）。

## 已知边界

- 会话归属严格按 `session.projectId === projectId` 匹配；**旧会话未绑定共享项目的数据不做迁移**（用户已决定，不要回头处理）。
- P3 只做**两机点对点**；协议留了 participants/quorum 字段但未启用。
- 镜像副本在 `desktopDataRoot()/mesh-sessions/`，**不进入会话索引**、不可在本机直接续写；续写靠"在本机接力"或写权租约。
- 单会话镜像上限 50 MiB、单块 1 MiB；Relay 逐帧限流 **240 帧/60s/连接**，任何新循环拉取都要算帧预算并串行分块。

## 工作方式

- 新需求先给方案（协议、涉及文件、安全与性能边界、待确认的产品细节），我确认后再分阶段实现并跑完验证。
- 改动就地修改、不建副本；不要顺手重构无关代码；不要提交未经我同意的内容。
- 遇到测试失败先区分"改动回归"和"环境 flaky"，再决定修代码还是重跑。