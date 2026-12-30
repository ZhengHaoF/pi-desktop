import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DELEGATE_TASK_TOOL_NAME,
  MULTI_AGENT_COMMAND_NAME,
  MULTI_AGENT_CUSTOM_TYPE,
  STRICT_DELEGATION_READ_TOOLS,
  SUBAGENT_PROFILES,
  formatSubagentCatalog,
  isAllowedLeadToolInStrictMode,
  type DelegationReport,
} from "../shared/multi-agent";
import {
  isStrictDelegationActive,
  readSessionMultiAgentConfig,
  syncMultiAgentPromptSection,
} from "./multi-agent-state";
import type { SessionPromptPolicy } from "./session-prompt-policy";
import { defaultWorkerRunner, type WorkerSessionRunner } from "./worker-session-runner";

type StrictReadToolsReconciler = (
  active: readonly string[],
  allToolNames: ReadonlySet<string>,
  strictActive: boolean,
) => string[];

function sameToolList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, idx) => name === b[idx]);
}

export function syncMultiAgentActiveTools(
  pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "setActiveTools">,
  prompt: SessionPromptPolicy,
  sessionManager: ExtensionContext["sessionManager"],
  agentDir?: string,
  applyStrictReadTools?: StrictReadToolsReconciler,
) {
  const config = syncMultiAgentPromptSection(prompt, sessionManager, agentDir);
  if (prompt.isForceEmpty()) return config;
  const active = pi.getActiveTools();
  const allToolNames = new Set(pi.getAllTools().map((tool) => tool.name));
  const hasTool = allToolNames.has(DELEGATE_TASK_TOOL_NAME);
  let next = [...active];
  if (hasTool) {
    const shouldEnable = Boolean(config.enabled && config.worker);
    const isActive = next.includes(DELEGATE_TASK_TOOL_NAME);
    if (shouldEnable && !isActive) next.push(DELEGATE_TASK_TOOL_NAME);
    else if (!shouldEnable && isActive) next = next.filter((name) => name !== DELEGATE_TASK_TOOL_NAME);
  }
  if (applyStrictReadTools) {
    next = applyStrictReadTools(next, allToolNames, isStrictDelegationActive(config));
  }
  if (!sameToolList(active, next)) pi.setActiveTools(next);
  return config;
}

export function formatReportForLead(report: DelegationReport, askPolicy: "relay" | "lead-decide"): string {
  const lines = [
    `[Worker ${report.workerId}${report.agent ? ` · ${report.agent}` : ""} · ${report.model} · Turn ${report.turn} · status=${report.status}]`,
    `Summary: ${report.summary}`,
  ];
  if (report.cwd) lines.push(`Dir: ${report.cwd}`);
  if (report.evidence && report.evidence !== report.summary) lines.push(`Evidence:\n${report.evidence}`);
  if (report.reportPath)
    lines.push(`Full report: ${report.reportPath} (use read with offset/limit to inspect the full text)`);
  if (report.changedFiles.length) lines.push(`Changed files: ${report.changedFiles.join(", ")}`);
  if (report.observedFiles?.length) {
    const undeclared = report.observedFiles.filter((file) => !report.changedFiles.includes(file));
    lines.push(
      undeclared.length
        ? `Observed writes not in the report: ${undeclared.join(", ")}`
        : `Observed writes: ${report.observedFiles.join(", ")}`,
    );
  }
  if (report.verification) lines.push(`Verification: ${report.verification}`);
  if (report.status === "needs_input") {
    lines.push(`Question from Worker: ${report.question ?? report.summary}`);
    lines.push(
      askPolicy === "relay"
        ? `Next step: Call ask_question to get the user's decision, then resume workerId="${report.workerId}" with their answer.`
        : `Next step: Resolve this decision from conversation context if safe and resume workerId="${report.workerId}", or call ask_question if it requires user confirmation.`,
    );
  } else if (report.status === "interrupted") {
    const hasObserved = Boolean(report.observedFiles?.length || report.changedFiles.length);
    const resumeNote =
      "Resuming continues the interrupted task, so it does not use a rework round and is allowed even when auto-rework is off. Do not report this task as done.";
    lines.push(
      hasObserved
        ? `Next step: The Worker was interrupted before it reported, so its work is unverified and may be partial. Inspect the observed writes above (and git status) before continuing, then resume workerId="${report.workerId}" with the remaining work or clean up the partial changes yourself. ${resumeNote}`
        : `Next step: The Worker was interrupted before it reported, so its work is unverified and may be partial. No write/edit calls were observed, but it may still have changed files in other ways (for example shell commands): check git status or the workspace before continuing, then resume workerId="${report.workerId}" with the remaining work or clean up the partial changes yourself. ${resumeNote}`,
    );
  } else if (report.status === "failed") {
    lines.push(
      `Next step: Inspect the failure above. If auto-rework is enabled (limit ${report.maxReworkRounds}), you can pass workerId="${report.workerId}" with fix instructions, or explain the failure to the user.`,
    );
  }
  return lines.join("\n");
}

export function createMultiAgentExtension(
  prompt: SessionPromptPolicy,
  {
    runner = defaultWorkerRunner,
    agentDir,
    isProjectTrusted = () => true,
    applyStrictReadTools,
    getWorkerActiveTools,
  }: {
    runner?: WorkerSessionRunner;
    agentDir?: string;
    isProjectTrusted?: () => boolean;
    applyStrictReadTools?: StrictReadToolsReconciler;
    getWorkerActiveTools?: (leadActive: readonly string[]) => string[];
  } = {},
): InlineExtension {
  const strictAdded = new Set<string>();
  const strictHidden = new Set<string>();
  const reconcileStrictReadTools: StrictReadToolsReconciler =
    applyStrictReadTools ??
    ((active, allToolNames, strictActive) => {
      if (strictActive && active.length > 0) {
        const next: string[] = [];
        for (const name of active) {
          if (isAllowedLeadToolInStrictMode(name)) {
            next.push(name);
            strictHidden.delete(name);
          } else {
            strictHidden.add(name);
          }
        }
        for (const name of STRICT_DELEGATION_READ_TOOLS) {
          if (allToolNames.has(name) && !next.includes(name)) {
            next.push(name);
            strictAdded.add(name);
          }
        }
        return next;
      }
      if (strictAdded.size === 0 && strictHidden.size === 0) return [...active];
      const next = active.filter((name) => !strictAdded.has(name));
      for (const name of strictHidden) {
        if (allToolNames.has(name) && !next.includes(name)) next.push(name);
      }
      strictAdded.clear();
      strictHidden.clear();
      return next;
    });
  const resolveWorkerActiveTools =
    getWorkerActiveTools ?? ((leadActive: readonly string[]) => [...new Set([...leadActive, ...strictHidden])]);
  return {
    name: "pi-desktop-multi-agent",
    builtin: true,
    factory(pi) {
      pi.registerCommand(MULTI_AGENT_COMMAND_NAME, {
        description: "Configure or toggle Multi-Agent Mode (Lead AI + Worker AI)",
        handler: async (args, ctx) => {
          const trimmed = args.trim().toLowerCase();
          const current = readSessionMultiAgentConfig(ctx.sessionManager, agentDir);
          if (trimmed === "on" || trimmed === "off") {
            const enabled = trimmed === "on";
            if (enabled && !current.worker) {
              if (ctx.hasUI) ctx.ui.notify("Select a Worker AI model in Multi-Agent settings first.", "warning");
              return;
            }
            const next = { ...current, enabled };
            pi.appendEntry(MULTI_AGENT_CUSTOM_TYPE, next);
            syncMultiAgentActiveTools(pi, prompt, ctx.sessionManager, agentDir, reconcileStrictReadTools);
            if (ctx.hasUI) {
              ctx.ui.notify(
                enabled
                  ? `Multi-Agent Mode enabled (Worker: ${next.worker!.provider}/${next.worker!.modelId})`
                  : "Multi-Agent Mode disabled",
                "info",
              );
            }
            return;
          }
          if (ctx.hasUI) {
            ctx.ui.notify(
              current.enabled && current.worker
                ? `Multi-Agent Mode is ON (Worker: ${current.worker.provider}/${current.worker.modelId}). Use /delegate off or the toolbar button to edit.`
                : "Multi-Agent Mode is OFF. Use /delegate on or the Multi-Agent Mode button below the composer.",
              "info",
            );
          }
        },
      });

      pi.registerTool(
        defineTool({
          name: DELEGATE_TASK_TOOL_NAME,
          label: "Delegate to Worker AI",
          description: [
            "Delegate a bounded task to a subagent running in an isolated session and converge on its report.",
            "Scenarios: a wide search/survey that only needs the conclusion (explorer); independent sub-questions run in parallel in the same message, one call per direction; long tests/builds/typechecks (tester); one adversarial review pass after a non-trivial finished change (reviewer); a multi-file implementation from a complete spec with acceptance criteria (worker, the default).",
            "Follow the session's active Multi-Agent Mode policy in the system prompt for when delegation is required versus optional. Omit workerId for a new task; pass an existing workerId to send follow-up instructions, rework fixes, or user answers to the same Worker — continuing a worker keeps its original profile, so omit `agent` then. Pass `cwd` (absolute) when the task targets another local repository or directory; omit it for the session directory and on continuation.",
            `Available subagents:\n${formatSubagentCatalog()}\nDefault model for every profile: the session Worker model (per-profile overrides may be configured in Multi-Agent settings).`,
          ].join("\n\n"),
          promptSnippet:
            "delegate_task: delegate bounded searches, parallel explorations, long verification, post-change review, and implementations to the matching subagent profile following the active Multi-Agent Mode policy",
          executionMode: "parallel",
          parameters: Type.Object({
            title: Type.String({ minLength: 1, maxLength: 160, description: "Short task title shown on the UI card" }),
            task: Type.String({
              minLength: 1,
              maxLength: 16_000,
              description: "Clear task instructions for the Worker AI",
            }),
            constraints: Type.Optional(
              Type.String({ maxLength: 4000, description: "Boundaries or files not to touch" }),
            ),
            acceptanceCriteria: Type.Optional(
              Type.Array(Type.String({ minLength: 1, maxLength: 500 }), {
                maxItems: 12,
                description: "Concrete checks or tests the Worker must satisfy before returning",
              }),
            ),
            cwd: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: 4096,
                description:
                  "Absolute directory the Worker runs in. Omit to use the session cwd. On continuation the Worker keeps its original directory; passing a different cwd is rejected.",
              }),
            ),
            workerId: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: 64,
                description: "Existing workerId from an earlier delegate_task result to continue or rework",
              }),
            ),
            agent: Type.Optional(
              Type.Union(
                SUBAGENT_PROFILES.map((profile) => Type.Literal(profile.name)),
                {
                  description:
                    "Subagent profile to run. Omit for the default worker profile (full execution). When continuing a workerId, omit agent to keep its original profile.",
                },
              ),
            ),
          }),
          async execute(toolCallId, params, signal, onUpdate, ctx) {
            const config = readSessionMultiAgentConfig(ctx.sessionManager, agentDir);
            if (!config.enabled) {
              throw new Error(
                "MULTI_AGENT_DISABLED: Multi-Agent Mode is off for this session. Ask the user to enable Multi-Agent Mode in settings (or run /delegate on) and select a Worker model before delegating.",
              );
            }
            if (!config.worker) {
              throw new Error(
                "MULTI_AGENT_DISABLED: Multi-Agent Mode is enabled but no Worker model is configured. Ask the user to choose a Worker model in Multi-Agent settings before delegating.",
              );
            }
            const report = await runner.runTask({
              parentSessionId: ctx.sessionManager.getSessionId(),
              parentSessionManager: ctx.sessionManager as never,
              cwd: ctx.cwd,
              agentDir,
              modelRegistry: ctx.modelRegistry,
              config,
              parentActiveTools: resolveWorkerActiveTools(pi.getActiveTools()),
              parentProjectTrusted: isProjectTrusted(),
              title: params.title,
              task: params.task,
              constraints: params.constraints,
              acceptanceCriteria: params.acceptanceCriteria,
              workerId: params.workerId,
              workerCwd: params.cwd,
              agent: params.agent,
              toolCallId,
              signal,
              onUpdate: (snapshot) => {
                onUpdate?.({
                  content: [{ type: "text", text: snapshot.steps.at(-1)?.text ?? "Worker running…" }],
                  details: snapshot,
                });
              },
              onUsage: (provider, model, usage, note) => {
                pi.appendUsage({ kind: "subagent", provider, model, usage, note });
              },
            });

            return {
              content: [{ type: "text", text: formatReportForLead(report, config.askPolicy) }],
              details: report,
              ...(report.status === "failed" || report.status === "interrupted" ? { isError: true } : {}),
            };
          },
        }),
      );

      pi.on("session_start", (_event, ctx) => {
        syncMultiAgentActiveTools(pi, prompt, ctx.sessionManager, agentDir, reconcileStrictReadTools);
      });

      pi.on("before_agent_start", (_event, ctx) => {
        syncMultiAgentActiveTools(pi, prompt, ctx.sessionManager, agentDir, reconcileStrictReadTools);
      });

      pi.on("session_shutdown", async (_event, ctx) => {
        await runner.disposeParent(ctx.sessionManager.getSessionId());
      });
    },
  };
}
