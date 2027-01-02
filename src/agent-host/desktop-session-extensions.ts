import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { createDesktopPromptExtension } from "./session-prompt-policy";
import type { SessionPromptPolicy } from "./session-prompt-policy";
import type { SessionToolPolicy } from "./session-tool-policy";
import type { SessionExecutionHistory } from "./session-execution-history";
import { createLegacyChannelContextExtension } from "./legacy-channel-context";
import { desktopMcpExtensions } from "./mcp/extensions";
import { sessionOrchestrationExtensions } from "./session-orchestration";
import { createAgentSettlementExtension } from "./agent-settlement";
import { createComputerUseDiscoveryExtension } from "./desktop-tools";
import { createGoalModeExtension } from "./goal-mode";
import { createMultiAgentExtension } from "./multi-agent-mode";
import { createTodoExtension } from "./todo-tool";

export function desktopSessionExtensions(
  policy: SessionToolPolicy,
  history: SessionExecutionHistory,
  prompt: SessionPromptPolicy,
  running: () => boolean,
  isProjectTrusted: () => boolean = () => true,
): InlineExtension[] {
  return [
    createAgentSettlementExtension(),
    policy.extension(),
    history.extension(),
    ...sessionOrchestrationExtensions(undefined, {
      isAllowed: () => policy.isAllowed("codemode") && !policy.isStrictDelegationActive(),
      history,
    }),
    ...desktopMcpExtensions(policy, running, history),
    createLegacyChannelContextExtension(),
    createGoalModeExtension(prompt),
    createTodoExtension(prompt),
    createMultiAgentExtension(prompt, {
      isProjectTrusted,
      applyStrictReadTools: (active, allToolNames, strictActive) =>
        policy.applyStrictReadTools(active, allToolNames, strictActive),
      getWorkerActiveTools: (leadActive) => policy.getWorkerInheritableTools(leadActive),
    }),
    createDesktopPromptExtension(prompt),
    createComputerUseDiscoveryExtension(),
  ];
}
