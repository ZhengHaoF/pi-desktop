import {
  createBashToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  createEditToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
  type CreateAgentSessionFromServicesOptions,
  type SessionManager,
  type SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { toolchainRuntime, type ToolchainRuntime } from "./toolchain-runtime";
import type { createProjectExecutionContext } from "./project-execution-context";
import { createToolchainBashOptions } from "./toolchain-bash";
import { createDesktopPowerShellTool } from "./toolchain-powershell";
import { codingToolAvailability } from "../shared/tool-presets";
import type { AgentSessionWrapper } from "./rpc-manager";
import type { SessionToolPolicy } from "./session-tool-policy";
import { createDesktopSearchToolDefinitions } from "./toolchain-search";
import { createBrowserToolDefinitions } from "./browser-tools";
import { createDesktopToolDefinitions } from "./desktop-tools";
import { browserAgentRuntime } from "./browser-agent-runtime";
import { peekHerdrBridge } from "./herdr/runtime";
import { createHerdrToolDefinitions } from "./herdr/tools";
import { peekManagedProcessService } from "./managed-process/runtime";
import { createManagedProcessToolDefinitions } from "./managed-process/tools";
import { peekStaticHostingService } from "./static-hosting/runtime";
import { createStaticHostingToolDefinitions } from "./static-hosting/tools";
import { createPdfPreviewToolDefinitions } from "./pdf-preview-tools";
import { createWebSearchToolDefinitions } from "./web-search/tools";
import { peekWebSearchRuntime, webSearchToolNamesForAvailability } from "./web-search/runtime";
import { isWebSearchToolName } from "../shared/web-search.ts";
import { createAskQuestionTool } from "./ask-tool";
import { createTodoWriteTool } from "./todo-tool";
import {
  GIT_BASH_GUIDELINES,
  WSL_SCRIPT_GUIDELINES,
  withShellToolDescriptionParameter,
  withShellToolGuidance,
} from "./shell-tool-description";
import type { SessionExecutionHistory } from "./session-execution-history";
import type { ToolExecutionContext } from "../shared/toolchains/types";
import type { AgentShell } from "../shared/agent-shell";
import { AI_FEEDBACK_TOOL_NAME } from "../shared/ai-feedback";
import { aiFeedbackStore, aiFeedbackTool } from "./ai-feedback/runtime";
import { withPeerHostRouting } from "./peer/peer-tools.ts";
import { peekFileTransferService } from "./transfer/transfer-service.ts";
import { createTransferFileTool } from "./transfer/transfer-tool.ts";

export async function createDesktopSessionTools(
  cwd: string,
  manager: SessionManager,
  settings: SettingsManager,
  history: SessionExecutionHistory,
  {
    runtime = toolchainRuntime,
    platform = process.platform,
    shell,
    projectContext,
  }: {
    runtime?: ToolchainRuntime;
    platform?: NodeJS.Platform;
    shell?: AgentShell;
    projectContext?: ReturnType<typeof createProjectExecutionContext>;
  } = {},
) {
  const resolve = () =>
    runtime.createExecutionContext({
      cwd,
      intent: "agent-shell",
      trusted: settings.isProjectTrusted(),
    });
  let executionContext = await resolve();
  let policy: SessionToolPolicy | undefined;
  const assertPowerShellAuthorized = () => {
    if (!policy?.isAllowed("powershell"))
      throw new Error("TOOL_PERMISSION_DENIED: powershell is not authorized for this session/source");
  };
  const definitions = (context: ToolExecutionContext, directory = cwd) => {
    const bashOptions = createToolchainBashOptions(context, runtime, settings.getShellCommandPrefix(), (command) =>
      browserAgentRuntime.guardBash(manager.getSessionId(), command),
    );
    return [
      history.tool(),
      createAskQuestionTool(),
      createTodoWriteTool(),
      aiFeedbackTool,
      withShellToolGuidance(
        withShellToolDescriptionParameter(createBashToolDefinition(directory, bashOptions)),
        // MSYS argument rewriting only exists in the Windows Git Bash runtime.
        platform === "win32" ? GIT_BASH_GUIDELINES : [],
      ),
      ...(projectContext
        ? [
            createReadToolDefinition(directory),
            createWriteToolDefinition(directory),
            createEditToolDefinition(directory),
            createGrepToolDefinition(directory),
            createFindToolDefinition(directory),
            createLsToolDefinition(directory),
          ]
        : []),
      ...(platform === "win32"
        ? [
            withShellToolGuidance(
              withShellToolDescriptionParameter(
                createDesktopPowerShellTool(
                  directory,
                  context,
                  runtime,
                  (command) => browserAgentRuntime.guardBash(manager.getSessionId(), command),
                  assertPowerShellAuthorized,
                ),
              ),
              WSL_SCRIPT_GUIDELINES,
            ),
          ]
        : []),
      ...createDesktopSearchToolDefinitions(directory, context, runtime),
      ...createBrowserToolDefinitions({
        cwd: directory,
        allowedRoots: [
          directory,
          ...(projectContext
            ? projectContext.folders.filter((folder) => folder.hostId === undefined).map((folder) => folder.path)
            : []),
        ],
        canWriteFiles: () => policy?.isAllowed("write") ?? false,
        remoteOnly: projectContext?.remoteOnly,
      }),
      ...createDesktopToolDefinitions(),
      ...createWebSearchToolDefinitions(),
      ...(peekHerdrBridge() && !projectContext?.remoteOnly
        ? [...createHerdrToolDefinitions(cwd, peekHerdrBridge()!)]
        : []),
      ...(peekManagedProcessService() && !projectContext?.remoteOnly
        ? createManagedProcessToolDefinitions(cwd, settings.isProjectTrusted(), peekManagedProcessService()!)
        : []),
      ...(peekStaticHostingService() && !projectContext?.remoteOnly
        ? createStaticHostingToolDefinitions(
            directory,
            [
              directory,
              ...(projectContext
                ? projectContext.folders.filter((folder) => folder.hostId === undefined).map((folder) => folder.path)
                : []),
            ],
            peekStaticHostingService()!,
          )
        : []),
      ...(!projectContext?.remoteOnly ? createPdfPreviewToolDefinitions(directory) : []),
      ...(peekFileTransferService() ? [createTransferFileTool(peekFileTransferService()!)] : []),
    ] as ToolDefinition[];
  };
  const routedDefinitions = (context: ToolExecutionContext) => {
    const tools = definitions(context);
    const adapted = projectContext
      ? projectContext.adaptTools(tools, async (directory) => {
          const selected =
            directory === cwd
              ? executionContext
              : await runtime.createExecutionContext({
                  cwd: directory,
                  intent: "agent-shell",
                  // Membership in a project never inherits trust from its primary folder.
                  trusted: false,
                });
          return definitions(selected, directory);
        })
      : tools;
    // Outermost: a `host` call must reach the peer plane before any local cwd
    // validation, because the remote path does not exist on this machine.
    return withPeerHostRouting(
      adapted,
      projectContext?.remoteOnly
        ? {
            remoteOnly: true,
            defaultHostId: projectContext.defaultRemoteTarget?.hostId,
            defaultCwd: projectContext.defaultRemoteTarget?.cwd,
            anchorCwd: cwd,
          }
        : undefined,
    );
  };
  let current = new Map(routedDefinitions(executionContext).map((tool) => [tool.name, tool]));
  let refreshInFlight: Promise<void> | undefined;
  let refreshQueued = false;
  // Each invocation captures its definition; reload replaces only future invocations' immutable context.
  const customTools = [...current.values()].map((tool) => ({
    ...tool,
    execute: (...args: Parameters<ToolDefinition["execute"]>) =>
      refreshInFlight
        ? refreshInFlight.catch(() => undefined).then(() => current.get(tool.name)!.execute(...args))
        : current.get(tool.name)!.execute(...args),
  })) as NonNullable<CreateAgentSessionFromServicesOptions["customTools"]>;
  return {
    executionContext,
    customTools,
    attach(wrapper: AgentSessionWrapper, executionPolicy: SessionToolPolicy) {
      policy = executionPolicy;
      const feedbackEnabled = () => aiFeedbackStore.getSettings().enabled;
      wrapper.setAiFeedbackEnabled?.(feedbackEnabled);
      executionPolicy.setAiFeedbackEnabled?.(feedbackEnabled);
      const publish = () => {
        wrapper.setToolchainSummary(executionContext.inventoryRevision, executionContext.summary);
        executionPolicy.setAvailability((name) => {
          if (name === AI_FEEDBACK_TOOL_NAME) return feedbackEnabled();
          // Web tools are always registered; availability reflects the global switch and key resolution.
          if (isWebSearchToolName(name))
            return webSearchToolNamesForAvailability(peekWebSearchRuntime()?.getAvailability()).includes(name);
          return (
            codingToolAvailability(platform, executionContext.commands, shell).find((tool) => tool.name === name)
              ?.available !== false
          );
        });
      };
      publish();
      const runRefresh = async () => {
        try {
          do {
            refreshQueued = false;
            const nextContext = await resolve();
            const next = new Map(routedDefinitions(nextContext).map((tool) => [tool.name, tool]));
            executionContext = nextContext;
            current = next;
            publish();
          } while (refreshQueued);
        } catch (error) {
          refreshQueued = false;
          throw error;
        }
      };
      wrapper.refreshToolchain = () => {
        if (refreshInFlight) {
          refreshQueued = true;
          return refreshInFlight;
        }
        const pending = runRefresh().finally(() => {
          if (refreshInFlight === pending) refreshInFlight = undefined;
        });
        refreshInFlight = pending;
        return pending;
      };
      if (typeof runtime.subscribeRevision === "function") {
        const unsubscribe = runtime.subscribeRevision(() => {
          void wrapper.refreshToolchain?.().catch(() => undefined);
        });
        wrapper.onDestroy?.(unsubscribe);
        if (typeof runtime.getSnapshot === "function") {
          try {
            if (runtime.getSnapshot().revision !== executionContext.inventoryRevision) {
              void wrapper.refreshToolchain().catch(() => undefined);
            }
          } catch {
            // Snapshot may be uninitialized in isolated fixtures.
          }
        }
      }
    },
  };
}
