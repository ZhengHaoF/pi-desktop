/** Core external-agent tool set (Stage 3a+3b): pi_capabilities + direct pi_* tools. */
import type { ExternalAgentAudit } from "../policy.ts";
import type { ExternalAgentTool } from "../mcp-server.ts";
import type { ExternalAgentRpcPort } from "../rpc-port.ts";
import type { ExternalAgentApprovals } from "../approvals.ts";
import type { ExternalTaskRegistry } from "../tasks.ts";
import { createPiCapabilitiesTool } from "../capabilities.ts";
import { createRpcTools } from "./rpc-tools.ts";
import { createSessionTools } from "./session-tools.ts";
import { createFileProjectTools } from "./file-project-tools.ts";
import { createApprovalTools } from "./approval-tools.ts";
import { createDelegateTools, type DelegateToolDeps } from "./delegate-tools.ts";

export interface CoreExternalAgentToolDeps extends DelegateToolDeps {
  rpc: ExternalAgentRpcPort;
  approvals: ExternalAgentApprovals;
  audit: ExternalAgentAudit;
  /** Shared task registry (Stage 3b); created per factory call when omitted. */
  tasks?: ExternalTaskRegistry;
  /** External-session checker for approval-tool scoping (defaults to tasks). */
  isExternalSession?: (sessionId: string) => boolean;
}

export interface CoreExternalAgentToolsResult {
  tools: ExternalAgentTool[];
  dispose: () => void;
}

export function createCoreExternalAgentTools(deps: CoreExternalAgentToolDeps): CoreExternalAgentToolsResult {
  void deps.audit; // audit is recorded by the rpc port / MCP server layer
  const delegate = createDelegateTools(deps);
  const approvalDeps = {
    approvals: deps.approvals,
    isExternalSession:
      deps.isExternalSession ?? (deps.tasks ? (id: string) => deps.tasks!.isExternalSession(id) : undefined),
  };
  return {
    tools: [
      createPiCapabilitiesTool(),
      ...createRpcTools(deps),
      ...createSessionTools(deps),
      ...createFileProjectTools(deps),
      ...createApprovalTools(approvalDeps),
      ...delegate.tools,
    ],
    dispose: () => delegate.dispose(),
  };
}
