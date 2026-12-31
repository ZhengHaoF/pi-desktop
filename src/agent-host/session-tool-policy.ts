import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike, ToolInfo } from "../shared/pi-types";
import { excludedPiTools, filterDesktopToolNames } from "../shared/pi-tool-policy";
import { getAgentSessionSource } from "./session-source";
import { isBrowserToolName } from "./browser-tools";
import { isDesktopToolName } from "./desktop-tools";
import { desktopCapabilityRuntime } from "./desktop-capability-runtime";
import { isHerdrToolName } from "./herdr/tool-names";
import { isManagedProcessToolName } from "./managed-process/tool-names";
import { isStaticHostingToolName } from "./static-hosting/tool-names";
import { CODING_TOOL_NAMES } from "./tool-activation";
import { isMcpManagedTool } from "../shared/mcp-tool-policy";
import { isOrchestrationTool } from "../shared/orchestration-tools";
import { AI_FEEDBACK_TOOL_NAME } from "../shared/ai-feedback";
import {
  DELEGATE_TASK_TOOL_NAME,
  STRICT_DELEGATION_READ_TOOLS,
  isAllowedLeadToolInStrictMode,
} from "../shared/multi-agent";

/** A Desktop grant is independent from SDK declaration/callable membership. */
export class SessionToolPolicy {
  private session?: AgentSessionLike;
  private initialActive = new Set<string>();
  private availability?: (name: string) => boolean;
  private resourceReady?: () => boolean;
  private aiFeedbackEnabled?: () => boolean;
  private multiAgentEnabled?: () => boolean;
  private globalDisabledTools?: () => readonly string[];
  private strictDelegation?: () => boolean;
  private readonly strictAddedTools = new Set<string>();
  private readonly strictHiddenTools = new Set<string>();
  /** Tools removed from declarations solely by the global deny list; restored when re-enabled (see applyStrictReadTools). */
  private readonly globalHiddenTools = new Set<string>();
  setAiFeedbackEnabled(check: () => boolean): void {
    this.aiFeedbackEnabled = check;
  }
  setMultiAgentEnabled(check: () => boolean): void {
    this.multiAgentEnabled = check;
  }
  /** Live reader for the desktop-wide tool deny list; consulted on every check so changes apply immediately. */
  setGlobalDisabledTools(check: () => readonly string[]): void {
    this.globalDisabledTools = check;
  }
  isGloballyDisabled(name: string): boolean {
    if (!this.globalDisabledTools) return false;
    try {
      return this.globalDisabledTools().includes(name);
    } catch {
      // An unreadable deny list must fail closed, never throw into tool execution.
      return true;
    }
  }
  setStrictDelegation(check: () => boolean): void {
    this.strictDelegation = check;
  }
  isStrictDelegationActive(): boolean {
    return !this.isEmpty() && this.strictDelegation?.() === true;
  }
  isToolAvailable(name: string): boolean {
    return !this.availability || this.availability(name);
  }
  private isSessionActive(name: string): boolean {
    return Boolean(this.session?.getActiveToolNames().includes(name)) || this.strictHiddenTools.has(name);
  }
  /** Clear temporary strict/global-hide tracking before reapplying a brand-new user tool selection. */
  resetStrictDelegationTracking(): void {
    this.strictAddedTools.clear();
    this.strictHiddenTools.clear();
    this.globalHiddenTools.clear();
  }
  /** Return the full active tool set that Workers may inherit, including tools hidden from Lead AI in strict mode. */
  getWorkerInheritableTools(leadActive: readonly string[]): string[] {
    const visibleLeadTools = leadActive.filter((name) => !this.isGloballyDisabled(name));
    if (!this.isStrictDelegationActive() || this.strictHiddenTools.size === 0) return visibleLeadTools;
    const merged = new Set(visibleLeadTools);
    for (const name of this.strictHiddenTools) {
      if (this.resourceReady && !this.resourceReady()) continue;
      if (this.isGloballyDisabled(name)) continue;
      if (excludedPiTools(this.platform).includes(name)) continue;
      if (name === "powershell" && !this.requested?.includes("powershell")) continue;
      merged.add(name);
    }
    return [...merged];
  }
  /**
   * Tools whose declarations are recomputed by their owner on every sync (browser
   * snapshot, Herdr bridge, ai_feedback feature gate, delegate_task multi-agent
   * sync). They are still hidden while globally disabled, but never restored from
   * the global-hide stash: the owner's recomputation re-adds them when re-enabled
   * and still offered, and must not be overridden by a stale stash entry.
   */
  private isDynamicallyRecomputedTool(name: string): boolean {
    return (
      isBrowserToolName(name) ||
      isDesktopToolName(name) ||
      isHerdrToolName(name) ||
      name === AI_FEEDBACK_TOOL_NAME ||
      name === DELEGATE_TASK_TOOL_NAME
    );
  }
  /**
   * Re-add tools hidden solely by the global deny list that are enabled again.
   * Only stash entries are restored (tools that were in the candidate when hidden),
   * so a user-deselected tool - including an orchestration deselection, which
   * clears this stash via resetStrictDelegationTracking - is never resurrected.
   */
  private restoreGloballyHiddenTools(active: readonly string[], allToolNames: ReadonlySet<string>): string[] {
    if (this.isEmpty() || this.globalHiddenTools.size === 0) return [...active];
    const next = [...active];
    for (const name of [...this.globalHiddenTools]) {
      if (this.isGloballyDisabled(name)) continue;
      this.globalHiddenTools.delete(name);
      if (!allToolNames.has(name) || excludedPiTools(this.platform).includes(name)) continue;
      if (name === "powershell" && !this.requested?.includes(name)) continue;
      if (this.isDynamicallyRecomputedTool(name)) continue;
      if (!next.includes(name)) next.push(name);
    }
    return next;
  }
  /** Strip globally disabled tools from declarations, stashing them for restore on re-enable. */
  private hideGloballyDisabledTools(active: readonly string[]): string[] {
    if (!this.globalDisabledTools) return [...active];
    const next: string[] = [];
    for (const name of active) {
      if (this.isGloballyDisabled(name)) this.globalHiddenTools.add(name);
      else next.push(name);
    }
    return next;
  }
  /**
   * Reconcile Lead AI's active tool declarations for strict delegation mode:
   * - When ON: hide non-allowlisted tools from Lead (recorded in strictHiddenTools so Workers still inherit them
   *   and UI grants stay intact) and temporarily add available grep/find/ls (recorded in strictAddedTools).
   * - When OFF: drop auto-added read tools (unless explicitly requested) and restore hidden tools.
   * The global deny list is layered around the strict reconciliation (restore first,
   * hide last) so this single reconciler - used by both the rpc-manager sync and the
   * multi-agent before_agent_start sync - also keeps globally disabled tools out of
   * the model's declarations, in strict mode and out of it.
   */
  applyStrictReadTools(active: readonly string[], allToolNames: ReadonlySet<string>, strictActive: boolean): string[] {
    const working = this.restoreGloballyHiddenTools(active, allToolNames);
    let next: string[];
    if (strictActive && working.length > 0) {
      next = [];
      for (const name of working) {
        if (isAllowedLeadToolInStrictMode(name)) {
          next.push(name);
          this.strictHiddenTools.delete(name);
        } else {
          this.strictHiddenTools.add(name);
        }
      }
      for (const name of [...this.strictHiddenTools]) {
        if (!allToolNames.has(name) || excludedPiTools(this.platform).includes(name)) {
          this.strictHiddenTools.delete(name);
        }
      }
      for (const name of STRICT_DELEGATION_READ_TOOLS) {
        if (
          allToolNames.has(name) &&
          this.isToolAvailable(name) &&
          !this.isGloballyDisabled(name) &&
          !next.includes(name)
        ) {
          next.push(name);
          this.strictAddedTools.add(name);
        } else if (this.strictAddedTools.has(name) && this.requested?.includes(name)) {
          this.strictAddedTools.delete(name);
        }
      }
      return this.hideGloballyDisabledTools(next);
    }
    if (this.strictAddedTools.size === 0 && this.strictHiddenTools.size === 0) {
      return this.hideGloballyDisabledTools(working);
    }
    next = working.filter((name) => !this.strictAddedTools.has(name) || this.requested?.includes(name) === true);
    for (const name of this.strictHiddenTools) {
      if (
        allToolNames.has(name) &&
        !excludedPiTools(this.platform).includes(name) &&
        (name !== "powershell" || this.requested?.includes("powershell")) &&
        !next.includes(name)
      ) {
        next.push(name);
      }
    }
    // Auto-added strict read tools that were never requested are forgotten here, so a
    // globally hidden auto-added tool must not be resurrected by a later re-enable.
    for (const name of this.strictAddedTools) {
      if (!this.requested?.includes(name)) this.globalHiddenTools.delete(name);
    }
    this.strictAddedTools.clear();
    this.strictHiddenTools.clear();
    return this.hideGloballyDisabledTools(next);
  }
  setResourceReady(check: () => boolean): void {
    this.resourceReady = check;
  }
  setAvailability(check: (name: string) => boolean): void {
    this.availability = check;
  }
  private mcpGrantGuard?: (name: string) => boolean;
  private mcpPreparation?: (name: string, input: unknown, ctx: ExtensionContext, callId: string) => Promise<void>;
  setMcpPreparation(prepare: NonNullable<SessionToolPolicy["mcpPreparation"]>): void {
    this.mcpPreparation = prepare;
  }
  setMcpGrantGuard(guard: (name: string) => boolean): void {
    this.mcpGrantGuard = guard;
  }
  private mcpAuthorizer?: (
    name: string,
    input: unknown,
    ctx: ExtensionContext,
    valid: () => boolean,
  ) => Promise<boolean>;
  setMcpAuthorizer(authorizer: typeof this.mcpAuthorizer): void {
    this.mcpAuthorizer = authorizer;
  }
  constructor(
    private readonly manager: object,
    private requested?: string[],
    private execution?: string[],
    private mcpExecution?: string[],
    private readonly platform: string = process.platform,
  ) {}
  bind(session: AgentSessionLike): void {
    this.session = session;
    if (!this.requested?.includes("powershell") && session.getActiveToolNames().includes("powershell"))
      session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== "powershell"));
    this.initialActive = new Set(session.getActiveToolNames());
  }
  setRequested(names: string[]): void {
    const wasEmpty = this.requested?.length === 0;
    this.requested = [...names];
    if (names.length === 0) this.execution = [];
    else if (wasEmpty) this.execution = undefined;
    if (names.length === 0) this.mcpExecution = [];
    else if (wasEmpty) this.mcpExecution = undefined;
    if (names.length === 0) this.resetStrictDelegationTracking();
  }
  isEmpty(): boolean {
    return this.requested?.length === 0;
  }
  restoreSelection(requested: string[] | undefined, execution: string[] | undefined, mcp: string[] | undefined): void {
    this.requested = requested;
    this.execution = execution;
    this.mcpExecution = mcp;
  }
  setMcpExecution(names: string[]): void {
    this.mcpExecution = [...names];
  }
  getMcpExecution(): string[] | undefined {
    return this.mcpExecution ? [...this.mcpExecution] : undefined;
  }
  setExecution(names: string[]): void {
    this.execution = filterDesktopToolNames(names, this.platform);
    this.mcpExecution = undefined;
  }
  getExecution(): string[] | undefined {
    return this.execution ? [...this.execution] : undefined;
  }
  isAllowed(name: string): boolean {
    // The global deny list trumps every other grant (session selection, MCP
    // execution, feature gates); all existing source/feature checks below
    // still apply to tools that are not globally disabled.
    if (this.isGloballyDisabled(name)) return false;
    if (this.resourceReady && !this.resourceReady()) return false;
    if (!this.session || this.requested?.length === 0 || excludedPiTools(this.platform).includes(name)) return false;
    if (name === "powershell" && !this.requested?.includes(name)) return false;
    const source = getAgentSessionSource(this.manager);
    if (source === "unknown") return false;
    if (
      source === "channel" &&
      (isHerdrToolName(name) ||
        isManagedProcessToolName(name) ||
        isStaticHostingToolName(name) ||
        isDesktopToolName(name))
    ) {
      return false;
    }
    if (isDesktopToolName(name)) {
      const snapshot = desktopCapabilityRuntime.getSnapshot();
      if (!snapshot.enabled || !snapshot.ready) return false;
    }
    const tool =
      this.session.getToolDefinition?.(name) ?? this.session.getAllTools().find((entry) => entry.name === name);
    if (!tool || tool.exposure === "hidden") return false;
    if (name === AI_FEEDBACK_TOOL_NAME) {
      return this.aiFeedbackEnabled?.() === true && this.session.getActiveToolNames().includes(name);
    }
    if (name === DELEGATE_TASK_TOOL_NAME) {
      return this.multiAgentEnabled?.() === true && this.session.getActiveToolNames().includes(name);
    }
    if (source === "local" && isOrchestrationTool(name)) return this.isSessionActive(name);
    if (isOrchestrationTool(name))
      return (
        (this.mcpExecution ?? this.execution ?? this.requested)?.includes(name) === true && this.isSessionActive(name)
      );
    if (isMcpManagedTool(name)) {
      if (this.mcpGrantGuard && !this.mcpGrantGuard(name)) return false;
      if (this.mcpExecution !== undefined) return this.mcpExecution.includes(name);
      if (this.execution !== undefined) return this.execution.includes(name);
      return this.requested?.includes(name) === true && this.isSessionActive(name);
    }
    if (CODING_TOOL_NAMES.has(name))
      return (
        (this.requested ? this.requested.includes(name) : this.initialActive.has(name)) && this.isSessionActive(name)
      );
    if (this.execution !== undefined) return this.execution.includes(name);
    if (tool.exposure === "codemode" || tool.exposure === "deferred") return false;
    const explicit = this.requested?.includes(name) === true;
    return this.isSessionActive(name) && (explicit || this.session.getToolDefinition?.(name)?.defaultActive !== false);
  }
  describe(): ToolInfo[] {
    if (!this.session) return [];
    const active = new Set([...this.session.getActiveToolNames(), ...this.strictHiddenTools]);
    const callable = new Set(this.session.getCallableToolNames?.() ?? this.session.getActiveToolNames());
    return this.session
      .getAllTools()
      .filter((tool) => tool.exposure !== "hidden")
      .map((tool) => ({
        // SDK metadata also contains functions and private extension paths. Only project the wire contract.
        name: tool.name,
        description: tool.description,
        ...(this.availability ? { available: this.availability(tool.name) } : {}),
        exposure: tool.exposure,
        ...(tool.namespace
          ? {
              namespace: {
                name: tool.namespace.name,
                aliases: tool.namespace.aliases ? [...tool.namespace.aliases] : undefined,
                description: tool.namespace.description,
                instructions: tool.namespace.instructions,
              },
            }
          : {}),
        ...(tool.annotations
          ? {
              annotations: {
                readOnlyHint: tool.annotations.readOnlyHint,
                destructiveHint: tool.annotations.destructiveHint,
                idempotentHint: tool.annotations.idempotentHint,
                openWorldHint: tool.annotations.openWorldHint,
              },
            }
          : {}),
        active: active.has(tool.name),
        callable: callable.has(tool.name),
        executionAllowed: this.isAllowed(tool.name),
      }));
  }
  extension() {
    return {
      name: "pi-desktop-tool-execution-policy",
      hidden: true,
      factory: (pi: ExtensionAPI) => {
        pi.on("tool_call", async (event, ctx) => {
          if (this.isGloballyDisabled(event.toolName)) {
            return {
              block: true,
              reason: `TOOL_PERMISSION_DENIED: ${event.toolName} is disabled in Settings`,
            };
          }
          if (this.isStrictDelegationActive()) {
            if (!isAllowedLeadToolInStrictMode(event.toolName)) {
              return {
                block: true,
                reason: `STRICT_DELEGATION_ONLY: Lead AI has read-only and coordination permissions in strict delegation mode. Delegate "${event.toolName}" work to a subagent via ${DELEGATE_TASK_TOOL_NAME} (profiles: explorer, tester, reviewer, worker).`,
              };
            }
            if (
              (STRICT_DELEGATION_READ_TOOLS as readonly string[]).includes(event.toolName) &&
              getAgentSessionSource(this.manager) !== "unknown" &&
              this.isToolAvailable(event.toolName)
            ) {
              const readTool =
                this.session?.getToolDefinition?.(event.toolName) ??
                this.session?.getAllTools().find((entry) => entry.name === event.toolName);
              if (
                readTool &&
                readTool.exposure !== "hidden" &&
                this.session?.getActiveToolNames().includes(event.toolName)
              ) {
                return;
              }
            }
          }
          if (!this.isEmpty()) await this.mcpPreparation?.(event.toolName, event.input, ctx, event.toolCallId);
          if (this.isAllowed(event.toolName)) return;
          const tool = this.session?.getAllTools().find((entry) => entry.name === event.toolName);
          if (
            !this.isEmpty() &&
            getAgentSessionSource(this.manager) === "local" &&
            ctx.hasUI &&
            tool &&
            tool.exposure !== "hidden" &&
            isMcpManagedTool(event.toolName)
          ) {
            const approved = await this.mcpAuthorizer?.(
              event.toolName,
              event.input,
              ctx,
              () => !this.isEmpty() && getAgentSessionSource(this.manager) === "local",
            );
            if (approved && getAgentSessionSource(this.manager) === "local" && this.isAllowed(event.toolName)) return;
          }
          return {
            block: true,
            reason: `TOOL_PERMISSION_DENIED: ${event.toolName} is not authorized for this session/source`,
          };
        });
      },
    };
  }
}
