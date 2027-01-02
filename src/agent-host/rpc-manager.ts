import { observeBilling } from "./session-billing";
import { publishMessageFork } from "./session-fork-storage";
import { ExtensionDialogs, type DialogBody } from "./extension-dialogs";
import {
  getProjectRegistry,
  projectBindingForCreation,
  projectExecutionForSession,
  inheritSessionProject,
} from "./projects";
import { createProjectExecutionContext } from "./project-execution-context";
import { getPeerToolRouter } from "./peer/peer-router";
import { needsTranscriptRefresh } from "./transcript-notices";
import { applyLiveNoticeSettings } from "./transcript-settings";
import { disposeSdkSession } from "./session-dispose";
import { RpcError } from "../contract/types";
import { assertProviderReady } from "./runtime-safety";
import { retiredRadiusSelection, radiusSelectionError, radiusAvailable } from "./radius-retirement";
import { SessionResourceReload } from "./session-resource-reload";
import { SessionModelConfig } from "./session-model-config";
import { checkImageSubmission } from "./auto-routing";
import { loadSessionToolSelection } from "./session-shell";
import { buildLiveSessionStats } from "./session-stats";
import { AUTO_ROUTING_PROVIDER } from "../contract/model-settings";
import {
  AgentSession,
  createAgentSessionFromServices,
  getAgentDir,
  SessionManager,
  type AgentSessionRuntimeDiagnostic,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "crypto";
import { excludedPiTools, filterDesktopToolNames, validateDesktopToolNames } from "../shared/pi-tool-policy.ts";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { LiveStreamTimingTracker } from "./live-stream-timing";
import { assertSessionWritable } from "./session-readonly.ts";
import { isMeshSessionFile } from "./mesh-session-store.ts";
import { invalidateSessionContent } from "./session-content-cache";
import { assertSessionWorkingDirectory } from "./directory-validation.ts";
import { cacheSessionPath } from "./session-reader";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike, ExtensionUiContextLike } from "../shared/pi-types";
import type { ChannelId } from "../shared/channel-types";
import type {
  ChannelMessageAttachment,
  ExtensionUiRequest,
  ExtensionUiResponse,
  ExtensionWidgetItem,
} from "../shared/types";
import { browserToolNamesForSnapshot, isBrowserToolName, setBrowserSessionSource } from "./browser-tools";
import { browserCapabilityRuntime } from "./browser-capability-runtime";
import { browserAgentRuntime } from "./browser-agent-runtime";
import { desktopToolNamesForSnapshot, formatComputerUsePromptSection, isDesktopToolName } from "./desktop-tools";
import { desktopCapabilityRuntime } from "./desktop-capability-runtime";
import { reconcileDiagnosticStatuses } from "./extension-diagnostics";
import { getDesktopSessionExecutionTools, getDefaultStore } from "./session-tool-store";
import { withExtensionTools, filterUnapprovedShellTools, dropPendingRestoredTools } from "./tool-activation";
export { withExtensionTools } from "./tool-activation";
import { SessionToolPolicy } from "./session-tool-policy";
import { getGlobalDisabledTools } from "./tool-permission-settings";
import { activateInitialSessionTools, applySessionToolCommand } from "./session-tool-settings";
import { withSessionOrchestration } from "./session-orchestration";
export { getLegacySessionToolNames } from "./legacy-session-tools";
import { peekHerdrBridge } from "./herdr/runtime";
import { herdrToolNamesForRuntime, isHerdrToolName } from "./herdr/tools";
import { SessionPromptPolicy } from "./session-prompt-policy";
import { scheduleAbortedTurnOmission } from "./aborted-turn-omission";
import { desktopSessionExtensions } from "./desktop-session-extensions";
import { peekMcpService } from "./mcp/runtime";
import { QueuedImageTracker } from "./queued-images";
import type { PromptImageContent } from "../contract/agent-commands";
import { getDesktopSessionMcpExecutionTools, copyDesktopMcpToolsLocked } from "./session-tool-store";
import { SessionExecutionHistory } from "./session-execution-history";
import { createDesktopAgentSessionServices as createAgentSessionServices } from "./desktop-session-services";
import { promptChannelTurn, cancelChannelAttachmentContext } from "./channel-attachment-context";
import { createDesktopSessionTools } from "./desktop-session-tools";
import { SessionModelSelection } from "./session-model-selection";
import { normalizeExtensionUiResponse } from "./extension-ui-requests";
import { readSessionTodoPlan, syncTodoPromptSection, TODO_CLEAR_CUSTOM_TYPE } from "./todo-plan";
import { validateMultiAgent } from "./model-settings-store";
import {
  hasSessionMultiAgentOverride,
  isStrictDelegationActive,
  readSessionMultiAgentConfig,
  sameMultiAgentConfig,
  syncMultiAgentPromptSection,
} from "./multi-agent-state";
import { DELEGATE_TASK_TOOL_NAME, MULTI_AGENT_CUSTOM_TYPE } from "../shared/multi-agent";
import { defaultWorkerRunner } from "./worker-session-runner";
import {
  EXTEND_STEP,
  GOAL_CUSTOM_TYPE,
  MAX_GOAL_FEEDBACK_LENGTH,
  isGoalResolveAction,
  readSessionGoalState,
  syncGoalPromptSection,
  type GoalEntry,
} from "./goal-state";
import { projectSessionRetry } from "./session-retry";
import { installRetryClassification } from "./session-retry-classification";
import { abortWithinBudget, DEFAULT_SESSION_STOP_TIMING, installToolCancellation } from "./session-tool-cancellation";
import type { SessionStopTiming } from "./session-tool-cancellation";
import { ExtensionEditor, mountedEditorDraft } from "./extension-editor";
import type { EditorDraft } from "../shared/extension-editor";
import type { SessionRetryInfo } from "../contract/types";
import { AI_FEEDBACK_TOOL_NAME } from "../shared/ai-feedback";

// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

type EventListener = (event: AgentEvent) => void;

type CustomUiComponent = {
  render: (width: number) => readonly string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
  invalidate?: () => void;
};

type ActiveCustomUi = {
  component: CustomUiComponent;
  width: number;
  resolve: (value: unknown) => void;
  settled: boolean;
};

type ExtensionCommandContextActionsLike = {
  waitForIdle: () => Promise<void>;
  newSession: () => Promise<{ cancelled: boolean }>;
  fork: () => Promise<{ cancelled: boolean }>;
  navigateTree: (targetId: string, options?: { summarize?: boolean }) => Promise<{ cancelled: boolean }>;
  switchSession: () => Promise<{ cancelled: boolean }>;
  reload: () => Promise<void>;
};

type ExtensionBindingOptions = {
  forceEmptySystemPrompt?: boolean;
};

export type ExternalSessionCommand = "compact" | "reload";

// ============================================================================
// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects
// ============================================================================

export class AgentSessionWrapper {
  public readonly inner: AgentSessionLike;
  private listeners: EventListener[] = [];
  readonly dialogs = new ExtensionDialogs((request) => {
    this.emit(request);
    notifyRunningChange();
  });
  private pendingUiRequests = new Map<string, AgentEvent>();
  private activeCustomUis = new Map<string, ActiveCustomUi>();
  private extensionStatuses = new Map<string, string>();
  private setupDiagnostics: readonly AgentSessionRuntimeDiagnostic[] = [];
  private bindingDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
  private runtimeDiagnosticStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private extensionWorkingMessage = "Working";
  private extensionWorkingIndicator = "";
  private extensionWorkingVisible = true;
  readonly editor = new ExtensionEditor((request) => this.emit(request));
  private lastFailedTimestamp?: number;
  private retryInfo: SessionRetryInfo | null = null;
  private unsupportedExtensionFeatures = new Set<string>();
  private promptRunning = false;
  private turnDialogsCancelled = false;
  private agentSettled: { aborted: boolean } | undefined;
  private queuedTurnCount = 0;
  private turnTail: Promise<void> = Promise.resolve();
  private externalTurnActive = false;
  private externalTurnChannel: ChannelId | null = null;
  private externalTurnAttachments: ChannelMessageAttachment[] | null = null;
  private externalTurnProgress: ((event: AgentEvent) => void) | null = null;
  private extensionsBound = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private extensionBindingError: unknown = null;
  private extensionBindingAttempt = 0;
  private forceEmptySystemPrompt = false;
  private readonly promptPolicy: SessionPromptPolicy;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyCallbacks = new Set<() => void>();
  private disposePromise: Promise<void> | null = null;
  private _alive = true;
  private requestedToolNames: string[] | undefined;
  /** Globally-hidden tools for sessions built without a SessionToolPolicy (test doubles); policy sessions track these in SessionToolPolicy. */
  private readonly globalHiddenTools = new Set<string>();
  /** The SDK fills its pending restored-tool set only at construction, navigation and reload. */
  private mayHavePendingRestoredTools = true;
  refreshToolchain?: () => Promise<void>;
  private aiFeedbackEnabled: () => boolean = () => false;
  private readonly resourceReload = new SessionResourceReload();
  private readonly billing?: ReturnType<typeof observeBilling>;
  private readonly modelConfig = new SessionModelConfig();
  private queuedImages?: QueuedImageTracker;
  // Lazily created: some test doubles build the wrapper without its constructor.
  private liveStreamTiming?: LiveStreamTimingTracker;

  constructor(
    inner: AgentSessionLike,
    requestedToolNames?: string[],
    private readonly persistToolNames: (id: string, names: string[]) => void = (id, names) =>
      getDefaultStore().locked.set(id, names),
    promptPolicy?: SessionPromptPolicy,
    private readonly executionHistory?: SessionExecutionHistory,
    private readonly toolPolicy?: SessionToolPolicy,
    private readonly disposeMcp?: () => Promise<void>,
    readonly modelSelection = new SessionModelSelection(),
    private readonly stopTiming: SessionStopTiming = DEFAULT_SESSION_STOP_TIMING,
    private readonly workspaceCwd?: string,
    private readonly releaseRuntime?: () => Promise<void>,
  ) {
    this.inner = inner;
    if (inner instanceof AgentSession) {
      installRetryClassification(inner);
      installToolCancellation(inner, stopTiming);
      this.billing = observeBilling(inner, (billing) => this.emit({ type: "billing_changed", billing }));
    }
    this.toolPolicy?.setResourceReady(() => this.resourceReload.executionReady());
    this.requestedToolNames = requestedToolNames
      ? filterDesktopToolNames(requestedToolNames, process.platform)
      : requestedToolNames;
    this.forceEmptySystemPrompt = this.requestedToolNames?.length === 0;
    this.promptPolicy = promptPolicy ?? new SessionPromptPolicy(this.forceEmptySystemPrompt);
  }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  get cwd(): string {
    const cwd = this.workspaceCwd || this.inner.sessionManager.getHeader()?.cwd;
    return typeof cwd === "string" ? cwd : "";
  }

  isAlive(): boolean {
    return this._alive;
  }

  isRunning(): boolean {
    return (
      this._alive &&
      (this.dialogs.waiting ||
        this.promptRunning ||
        this.queuedTurnCount > 0 ||
        this.inner.isStreaming ||
        this.inner.isCompacting)
    );
  }

  start(): void {
    this.unsubscribe = this.inner.subscribe((event: AgentEvent) => {
      this.resetIdleTimer();
      if (event.type === "message_end") scheduleAbortedTurnOmission(this.inner, event.message, () => this._alive);
      if (event.type === "agent_start") this.agentSettled = undefined;
      if (event.type === "agent_settled" && typeof event.aborted === "boolean")
        this.agentSettled = { aborted: event.aborted };
      const queueEvent = this.getQueuedImages().onQueueUpdate(event);
      const sourceEvent = this.withExternalChannelSource(queueEvent);
      let displayEvent = this.executionHistory?.projectEvent(sourceEvent) ?? sourceEvent;
      // Attach live timing anchors to forwarded copies only; the persisted
      // message object itself is never mutated.
      const liveTiming = (this.liveStreamTiming ??= new LiveStreamTimingTracker()).observe(displayEvent);
      if (liveTiming && displayEvent.message && typeof displayEvent.message === "object") {
        displayEvent = {
          ...displayEvent,
          message: { ...(displayEvent.message as Record<string, unknown>), ...liveTiming },
        } as AgentEvent;
      }
      this.emit(displayEvent);
      if (needsTranscriptRefresh(displayEvent, this.inner)) this.emit({ type: "transcript_update" });
      try {
        this.externalTurnProgress?.(displayEvent);
      } catch {
        // Channel progress is best-effort and must never interrupt the Agent.
      }
      // Streaming / compaction / tool events flow through here; re-broadcast
      // the running-status snapshot so the sidebar can update live.
      notifyRunningChange();
    });
    this.resetIdleTimer();
    notifyRunningChange();
  }

  setAiFeedbackEnabled(check: () => boolean): void {
    this.aiFeedbackEnabled = check;
  }

  syncDesktopToolActivation(): void {
    this.promptPolicy.setFeedbackMode(this.aiFeedbackEnabled());
    this.promptPolicy.setComputerUseSection(formatComputerUsePromptSection(desktopCapabilityRuntime.getSnapshot()));
    if (this.forceEmptySystemPrompt) {
      this.inner.setActiveToolsByName([]);
      return;
    }
    const current = withSessionOrchestration(
      this.inner,
      this.inner.getActiveToolNames(),
      getDefaultStore().getOrchestration(this.sessionId),
    ).filter(
      (name) =>
        name !== AI_FEEDBACK_TOOL_NAME &&
        !isBrowserToolName(name) &&
        !isDesktopToolName(name) &&
        !isHerdrToolName(name),
    );
    if (this.aiFeedbackEnabled() && current.length > 0) current.push(AI_FEEDBACK_TOOL_NAME);
    const browserTools = browserToolNamesForSnapshot(browserCapabilityRuntime.getSnapshot());
    const desktopTools = desktopToolNamesForSnapshot(desktopCapabilityRuntime.getSnapshot());
    const herdrTools = herdrToolNamesForRuntime(peekHerdrBridge());
    const nextTools = filterUnapprovedShellTools(
      [...current, ...browserTools, ...desktopTools, ...herdrTools],
      this.requestedToolNames,
    );
    const allToolNames = new Set(this.inner.getAllTools().map((tool) => tool.name));
    const finalTools = this.toolPolicy
      ? this.toolPolicy.applyStrictReadTools(nextTools, allToolNames, this.toolPolicy.isStrictDelegationActive())
      : this.withoutGloballyDisabledTools(nextTools, allToolNames);
    this.inner.setActiveToolsByName(finalTools);
    if (this.requestedToolNames !== undefined && this.mayHavePendingRestoredTools)
      this.mayHavePendingRestoredTools = !dropPendingRestoredTools(this.inner);
  }

  /**
   * Fallback global-deny filtering for wrappers built without a SessionToolPolicy.
   * Policy-backed sessions are reconciled inside SessionToolPolicy.applyStrictReadTools
   * (restore-then-hide around strict mode); this mirrors just the hide/restore there so
   * a re-enabled tool returns to declarations instead of being forgotten once removed
   * from getActiveToolNames(). Dynamically recomputed tools (browser/herdr/ai_feedback/
   * delegate_task) are re-added by their owners above, never from this stash.
   */
  private withoutGloballyDisabledTools(active: string[], allToolNames: ReadonlySet<string>): string[] {
    let disabled: ReadonlySet<string>;
    try {
      disabled = new Set(getGlobalDisabledTools());
    } catch {
      // Fail closed like SessionToolPolicy.isGloballyDisabled: hide everything, stash for restore.
      for (const name of active) this.globalHiddenTools.add(name);
      return [];
    }
    const next = [...active];
    for (const name of [...this.globalHiddenTools]) {
      if (disabled.has(name)) continue;
      this.globalHiddenTools.delete(name);
      if (!allToolNames.has(name)) continue;
      if (
        isBrowserToolName(name) ||
        isHerdrToolName(name) ||
        name === AI_FEEDBACK_TOOL_NAME ||
        name === DELEGATE_TASK_TOOL_NAME
      )
        continue;
      if (!next.includes(name)) next.push(name);
    }
    return next.filter((name) => {
      if (!disabled.has(name)) return true;
      this.globalHiddenTools.add(name);
      return false;
    });
  }

  private withExternalChannelSource(event: AgentEvent): AgentEvent {
    if (!this.externalTurnChannel || (event.type !== "message_start" && event.type !== "message_end")) return event;
    const message = event.message;
    if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "user") return event;
    return {
      ...event,
      message: {
        ...(message as Record<string, unknown>),
        channelSource: this.externalTurnChannel,
        ...(this.externalTurnAttachments?.length ? { channelAttachments: this.externalTurnAttachments } : {}),
      },
    };
  }

  setToolchainSummary(revision: number, summary: readonly string[]): void {
    this.promptPolicy.setToolchainSummary(revision, summary);
  }

  setRuntimeDiagnostics(diagnostics = this.setupDiagnostics): void {
    this.setupDiagnostics = diagnostics;
    this.runtimeDiagnosticStatuses = reconcileDiagnosticStatuses(
      this.inner,
      [...diagnostics, ...this.bindingDiagnostics],
      this.runtimeDiagnosticStatuses,
      (event) => this.emit(event),
    );
  }

  beginExtensionBinding(options: ExtensionBindingOptions = {}): void {
    void this.ensureExtensionsBound(options).catch((err) => {
      console.error(
        "[pi-desktop] failed to dispatch session_start to extensions:",
        err instanceof Error ? err.message : err,
      );
    });
  }

  private ensureExtensionsBound(options: ExtensionBindingOptions = {}): Promise<void> {
    if (options.forceEmptySystemPrompt) {
      this.forceEmptySystemPrompt = true;
      this.promptPolicy.setForceEmpty(true);
    }
    if (this.extensionsBound) {
      return Promise.resolve();
    }
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    const attempt = ++this.extensionBindingAttempt;
    const startedAt = Date.now();
    const bindingPromise: Promise<void> = (async () => {
      if (!this._alive) return;
      const uiContext = this.createExtensionUiContext();
      if (typeof this.inner.bindExtensions === "function") {
        const bindExtensions = this.inner.bindExtensions as (bindings: {
          uiContext?: ExtensionUiContextLike;
          mode?: "rpc";
          commandContextActions?: ExtensionCommandContextActionsLike;
          shutdownHandler?: () => void;
          onError?: (error: { extensionPath: string; event: string; error: string }) => void;
        }) => Promise<void>;
        await bindExtensions.call(this.inner, {
          uiContext,
          mode: "rpc",
          commandContextActions: this.createExtensionCommandContextActions(),
          shutdownHandler: () =>
            this.emit({
              type: "extension_ui_request",
              id: randomUUID(),
              method: "notify",
              notifyType: "warning",
              message: "Extension requested shutdown, but shutdown is not supported in Pi Desktop.",
            } as ExtensionUiRequest as AgentEvent),
          onError: (error) => {
            if (error.event === "session_start" || error.event === "resources_discover") {
              this.bindingDiagnostics.push({
                type: "error",
                message: `Extension "${error.extensionPath}" (${error.event}): ${error.error}`,
              });
              this.setRuntimeDiagnostics();
            } else
              this.emit({
                type: "extension_error",
                extensionPath: error.extensionPath,
                event: error.event,
                error: error.error,
              });
          },
        });
      } else {
        this.inner.extensionRunner.setUIContext?.(uiContext, "rpc");
      }
      this.extensionsBound = true;
      // The SDK may activate tools registered during session_start. Apply the
      // explicit no-tools choice again before a prompt or tool query can see it.
      if (this.forceEmptySystemPrompt) this.syncDesktopToolActivation();
      console.log(`[pi-desktop] session_start dispatched to extensions for session ${this.inner.sessionId}`);
    })()
      .catch((err) => {
        this.extensionBindingError = err;
        console.warn(
          `[pi-desktop] extension binding attempt ${attempt} failed after ${Date.now() - startedAt}ms for session ${this.inner.sessionId}`,
        );
        throw err;
      })
      .finally(() => {
        if (this.extensionBindingPromise === bindingPromise) this.extensionBindingPromise = null;
      });
    this.extensionBindingPromise = bindingPromise;

    return bindingPromise;
  }

  private async waitForExtensionsBound(): Promise<void> {
    await this.resourceReload.ready();
    try {
      if (!this.extensionsBound) await this.ensureExtensionsBound();
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.extensionBindingError) {
      throw this.extensionBindingError instanceof Error
        ? this.extensionBindingError
        : new Error(String(this.extensionBindingError));
    }
  }

  private shouldWaitForExtensions(type: string): boolean {
    return ["prompt", "steer", "follow_up", "get_commands", "get_tools"].includes(type);
  }

  private async withFinalRunningNotification<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      notifyRunningChange();
    }
  }

  /** The SDK restores the target branch's recorded loadout; a Desktop selection stays authoritative (see sync). */
  private async navigateTreeKeepingTools(targetId: string, summarize?: boolean) {
    const previousMultiAgent = hasSessionMultiAgentOverride(this.inner.sessionManager)
      ? readSessionMultiAgentConfig(this.inner.sessionManager)
      : null;
    const { cancelled, aborted, editorText } = await this.inner.navigateTree(targetId, { summarize });
    if (cancelled || aborted) return { cancelled: true };
    if (previousMultiAgent) {
      const targetMultiAgent = readSessionMultiAgentConfig(this.inner.sessionManager);
      if (!sameMultiAgentConfig(previousMultiAgent, targetMultiAgent)) {
        this.inner.sessionManager.appendCustomEntry(MULTI_AGENT_CUSTOM_TYPE, previousMultiAgent);
      }
    }
    this.reapplyToolSelection();
    this.syncMultiAgentToolState();
    return {
      cancelled: false,
      leafId: this.inner.sessionManager.getLeafId(),
      ...(editorText !== undefined && { editorText }),
    };
  }

  private syncMultiAgentToolState() {
    const resolved = syncMultiAgentPromptSection(this.promptPolicy, this.inner.sessionManager);
    if (!this.promptPolicy.isForceEmpty()) {
      const active = this.inner.getActiveToolNames();
      const hasDelegate = this.inner.getAllTools().some((tool) => tool.name === DELEGATE_TASK_TOOL_NAME);
      const shouldActivate = Boolean(resolved.enabled && resolved.worker && hasDelegate);
      if (shouldActivate && !active.includes(DELEGATE_TASK_TOOL_NAME)) {
        this.inner.setActiveToolsByName([...active, DELEGATE_TASK_TOOL_NAME]);
      } else if (!shouldActivate && active.includes(DELEGATE_TASK_TOOL_NAME)) {
        this.inner.setActiveToolsByName(active.filter((name) => name !== DELEGATE_TASK_TOOL_NAME));
      }
      this.syncDesktopToolActivation();
    }
    return resolved;
  }

  /** After the SDK restored or re-pended tools (navigation, reload), reassert the Desktop selection if there is one. */
  private reapplyToolSelection(): void {
    this.mayHavePendingRestoredTools = true;
    if (this.requestedToolNames === undefined) this.syncDesktopToolActivation();
    else this.applyRequestedTools(this.requestedToolNames);
  }

  private applyRequestedTools(toolNames: string[]): void {
    this.requestedToolNames = [...toolNames];
    this.toolPolicy?.setRequested(toolNames);
    this.forceEmptySystemPrompt = toolNames.length === 0;
    this.promptPolicy.setForceEmpty(this.forceEmptySystemPrompt);
    this.toolPolicy?.resetStrictDelegationTracking();
    // A brand-new selection is authoritative: forget tools hidden under the old one so
    // re-enabling a global deny later cannot resurrect a deselected tool. Disabled tools
    // in the new selection are re-hidden (and re-stashed) by the sync below.
    this.globalHiddenTools.clear();
    this.inner.setActiveToolsByName(withExtensionTools(this.inner, toolNames));
    this.syncDesktopToolActivation();
  }

  private emit(event: AgentEvent): void {
    if (event.type === "message_end") {
      const message = event.message as { role?: string; stopReason?: string; timestamp?: number } | undefined;
      if (message?.role === "assistant")
        this.lastFailedTimestamp = message.stopReason === "error" ? message.timestamp : undefined;
    }
    const retry = projectSessionRetry(this.retryInfo, event, this.lastFailedTimestamp);
    if (retry !== this.retryInfo) {
      this.retryInfo = retry;
      event = { ...event, retryInfo: retry };
    }
    for (const l of this.listeners) l(event);
  }

  private enqueueTurn<T>(task: () => Promise<T>): Promise<T> {
    this.queuedTurnCount += 1;
    notifyRunningChange();
    const run = this.turnTail
      .catch(() => undefined)
      .then(async () => {
        if (!this._alive) throw new Error("Agent session is no longer available");
        this.promptRunning = true;
        this.agentSettled = undefined;
        notifyRunningChange();
        try {
          return await task();
        } finally {
          this.promptRunning = false;
          this.turnDialogsCancelled = false;
          this.queuedTurnCount = Math.max(0, this.queuedTurnCount - 1);
          notifyRunningChange();
        }
      });
    this.turnTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async prepareModelTurn(syncConfig = true, purpose: "user" | "direct" = "user"): Promise<void> {
    const cwd = this.sessionFile ? this.cwd || this.inner.sessionManager.getCwd() : undefined;
    if (cwd !== undefined) assertSessionWorkingDirectory(cwd);
    if (syncConfig) await this.modelConfig.sync(this.inner, this.modelSelection, purpose);
    if (syncConfig && cwd !== undefined) assertSessionWorkingDirectory(cwd);
    this.modelSelection.assertReady(this.inner, purpose);
  }

  async runExternalTurn(params: {
    runId: string;
    message: string;
    channel: ChannelId;
    images?: Array<{ type: "image"; data: string; mimeType: string }>;
    channelAttachments?: ChannelMessageAttachment[];
    attachmentContext?: string;
    onProgress?: (event: AgentEvent) => void;
  }): Promise<{ runId: string; finalText: string }> {
    return this.enqueueTurn(async () => {
      // Extensions can start runs outside the wrapper queue; let their existing source finish first.
      if (this.inner.isStreaming || this.inner.isCompacting) await this.inner.waitForIdle();
      await this.prepareModelTurn();
      if (params.images?.length) checkImageSubmission(this.inner);
      this.emit({ type: "channel_turn_start", runId: params.runId });
      this.externalTurnActive = true;
      this.externalTurnChannel = params.channel;
      this.externalTurnAttachments = params.channelAttachments ?? null;
      setBrowserSessionSource(this.inner.sessionManager, "channel");
      browserAgentRuntime.beginTurn(this.sessionId, "channel");
      this.externalTurnProgress = params.onProgress ?? null;
      try {
        this.inner.sessionManager.appendCustomEntry("pi-desktop-channel-source", {
          runId: params.runId,
          channel: params.channel,
          ...(params.channelAttachments?.length ? { attachments: params.channelAttachments } : {}),
        });
        const { preflight, finalText } = await promptChannelTurn(this.inner, params);
        if (preflight === "handled" || this.agentSettled?.aborted)
          cancelChannelAttachmentContext(this.inner.sessionManager, params.runId, Boolean(params.attachmentContext));
        this.emit({ type: "channel_turn_end", runId: params.runId, finalText });
        return { runId: params.runId, finalText };
      } catch (error) {
        try {
          cancelChannelAttachmentContext(this.inner.sessionManager, params.runId, Boolean(params.attachmentContext));
        } catch {
          // A best-effort UI marker must never hide the original turn failure.
        }
        this.emit({
          type: "channel_turn_error",
          runId: params.runId,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        this.externalTurnProgress = null;
        this.externalTurnActive = false;
        this.externalTurnChannel = null;
        this.externalTurnAttachments = null;
        setBrowserSessionSource(this.inner.sessionManager, "local");
      }
    });
  }

  /**
   * Headless turn started by a scheduled task: the same queue and model
   * preparation as a local prompt, but awaited so the scheduler can record the
   * outcome, and without channel tagging (a scheduled task is not an inbound
   * IM message, so its user message renders as a normal local bubble).
   */
  async runScheduledTurn(message: string): Promise<void> {
    await this.enqueueTurn(async () => {
      // Extensions can start runs outside the wrapper queue; let an existing
      // source finish first, exactly like an external channel turn.
      if (this.inner.isStreaming || this.inner.isCompacting) await this.inner.waitForIdle();
      await this.prepareModelTurn();
      browserAgentRuntime.beginTurn(this.sessionId, "local");
      await this.inner.prompt(message, { source: "rpc" });
    });
  }

  private reloadSessionResources(): Promise<void> {
    return this.resourceReload.run(async () => {
      const recoverConfig = this.modelSelection.prepareConfigRecovery(this.inner);
      if (this.extensionBindingPromise) {
        try {
          await this.extensionBindingPromise;
        } catch {
          // Reload is the explicit recovery path for a failed extension bind.
        }
      }
      this.extensionsBound = false;
      this.extensionBindingError = null;
      this.setupDiagnostics = [];
      this.bindingDiagnostics = [];
      this.extensionStatuses.clear();
      this.extensionWidgets.clear();
      this.extensionsBound = await this.resourceReload.reloadSession(
        this.inner,
        this.refreshToolchain,
        () => this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), "rpc"),
        () => this._alive,
      );
      await this.ensureExtensionsBound();
      this.setRuntimeDiagnostics([]);
      this.reapplyToolSelection();
      return recoverConfig ? () => this.modelSelection.restoreAfterConfigRepair(this.inner) : undefined;
    });
  }

  async runExternalCommand(params: { command: ExternalSessionCommand; customInstructions?: string }): Promise<void> {
    await this.enqueueTurn(async () => {
      if (params.command === "compact") {
        await this.prepareModelTurn(true, "direct");
        await this.inner.compact(params.customInstructions);
        return;
      }
      await this.reloadSessionResources();
    });
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => {
        // Never idle-evict a still-running agent (ISSUE-003)
        if (this.isRunning()) {
          this.resetIdleTimer();
          return;
        }
        void this.dispose({ abort: true, reason: "idle-eviction" });
      },
      10 * 60 * 1000,
    );
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.push(listener);
    for (const dialog of this.dialogs.snapshot()) listener(dialog);
    for (const event of this.pendingUiRequests.values()) listener(event);
    if (this.editor.pending)
      listener({
        type: "extension_ui_request",
        id: randomUUID(),
        method: "restore_editor_draft",
        edit: this.editor.pending,
      });
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i !== -1) this.listeners.splice(i, 1);
    };
  }

  /** Unresolved dialog requests, for replay to a renderer that subscribes late. */
  pendingUiEvents(): AgentEvent[] {
    return [...this.dialogs.snapshot(), ...this.pendingUiRequests.values()] as AgentEvent[];
  }

  onDestroy(cb: () => void): () => void {
    if (!this._alive) {
      cb();
      return () => undefined;
    }
    this.destroyCallbacks.add(cb);
    return () => this.destroyCallbacks.delete(cb);
  }

  async send(command: Record<string, unknown>): Promise<unknown> {
    this.resetIdleTimer();
    let type = command.type as string;
    // steer/follow_up are only meaningful mid-turn: pi queues them for the
    // agent loop to pick up after the current tool call / run. With no turn
    // running (e.g. a remote client mirrored a stale "running" flag) the
    // message would sit in the queue forever with nothing to consume it.
    // Treat it as a fresh prompt, which is also what the desktop does while
    // idle. Normal mid-turn steers are untouched because isRunning() is true.
    if ((type === "steer" || type === "follow_up") && !this.isRunning()) {
      command = { ...command, type: "prompt" };
      delete command.streamingBehavior;
      type = "prompt";
    }
    if (this.shouldWaitForExtensions(type)) await this.waitForExtensionsBound();
    if (this.forceEmptySystemPrompt && this.shouldWaitForExtensions(type)) this.syncDesktopToolActivation();
    if (["prompt", "steer", "follow_up", "compact"].includes(type))
      this.modelSelection.assertReady(this.inner, type === "compact" ? "direct" : "user");

    switch (type) {
      case "prompt": {
        // Fire and forget for text; image validation must reject before admission so no entry or title is created.
        const clientRunId =
          typeof command.clientRunId === "number" && Number.isSafeInteger(command.clientRunId)
            ? command.clientRunId
            : undefined;
        const promptImages = command.images as PromptImageContent[] | undefined;
        const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
        return new Promise<null>((resolve, reject) => {
          let pending = !streamingBehavior && Boolean(promptImages?.length);
          if (!pending) resolve(null);
          const invokePrompt = async () => {
            await this.prepareModelTurn(!streamingBehavior);
            if (!streamingBehavior && promptImages?.length) checkImageSubmission(this.inner);
            if (!streamingBehavior) browserAgentRuntime.beginTurn(this.sessionId, "local");
            if (streamingBehavior) {
              return this.getQueuedImages().runInsert(
                streamingBehavior === "steer" ? "steering" : "followUp",
                promptImages,
                (onPreflight) =>
                  this.inner.prompt(command.message as string, {
                    ...(promptImages?.length ? { images: promptImages } : {}),
                    streamingBehavior,
                    source: "rpc",
                    preflightResult: onPreflight,
                  }),
                () =>
                  streamingBehavior === "steer" ? this.inner.getSteeringMessages() : this.inner.getFollowUpMessages(),
              );
            }
            const op = this.inner.prompt(command.message as string, {
              ...(promptImages?.length ? { images: promptImages } : {}),
              source: "rpc",
            });
            if (pending) {
              pending = false;
              resolve(null);
            }
            return op;
          };
          const operation = streamingBehavior ? invokePrompt() : this.enqueueTurn(invokePrompt);
          operation
            .then(() => {
              if (!streamingBehavior) this.emit({ type: "prompt_done", clientRunId });
            })
            .catch((error) => {
              if (pending) {
                reject(error);
                return;
              }
              this.emit({
                type: "prompt_error",
                ...(error instanceof RpcError ? { errorCode: error.code } : {}),
                clientRunId,
                ...(this.agentSettled ? { aborted: this.agentSettled.aborted } : {}),
                errorMessage: error instanceof Error ? error.message : String(error),
              });
              if (!streamingBehavior) this.emit({ type: "prompt_done", clientRunId });
            });
        });
      }

      case "abort":
        this.turnDialogsCancelled = this.promptRunning;
        this.dialogs.cancelAll();
        await abortWithinBudget(
          this.withFinalRunningNotification(() => this.inner.abort()),
          this.stopTiming.abortResponseMs,
          this.sessionId,
        );
        return null;

      case "get_state": {
        // Keep the goal block in the reported prompt even before extensions
        // finish binding a resumed session (session_start covers the rest).
        syncGoalPromptSection(this.promptPolicy, this.inner.sessionManager);
        const model = this.inner.model;
        const contextUsage = this.inner.getContextUsage();
        return {
          sessionId: this.inner.sessionId,
          sessionFile: this.inner.sessionFile ?? "",
          isStreaming: this.inner.isStreaming,
          isPromptRunning: this.promptRunning,
          ...(this.agentSettled ? { agentSettled: this.agentSettled } : {}),
          isCompacting: this.inner.isCompacting,
          activeToolCalls: this.executionHistory?.activeTools() ?? [],
          liveDelegations: defaultWorkerRunner.getLiveReports(this.sessionId),
          autoCompactionEnabled: this.inner.autoCompactionEnabled,
          autoRetryEnabled: this.inner.autoRetryEnabled,
          retryInfo: this.retryInfo,
          pendingDialogs: this.dialogs.snapshot(),
          ...(this.editor.pending && { pendingEditorEdit: this.editor.pending }),
          model: model ? { id: model.id, provider: model.provider } : undefined,
          billing: this.billing?.snapshot() ?? null,
          modelSelectionNotice: this.modelSelection.snapshot(this.inner),
          messageCount: 0,
          pendingMessageCount: this.inner.pendingMessageCount,
          queuedMessages: this.getQueuedImages().snapshot(
            this.inner.getSteeringMessages(),
            this.inner.getFollowUpMessages(),
          ),
          contextUsage: contextUsage
            ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
            : null,
          systemPrompt: this.promptPolicy.resolve(
            this.inner.systemPrompt ?? this.inner.agent.state?.systemPrompt ?? "",
          ),
          thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
          extensionStatuses: this.getExtensionStatuses(),
          extensionWidgets: this.getExtensionWidgets(),
          todoPlan: readSessionTodoPlan(this.inner.sessionManager),
          goalState: readSessionGoalState(this.inner.sessionManager),
          multiAgentState: readSessionMultiAgentConfig(this.inner.sessionManager),
        };
      }

      case "set_model": {
        const { provider, modelId } = command as { provider: string; modelId: string };
        if (provider === AUTO_ROUTING_PROVIDER) {
          if (this.isRunning()) throw new Error("Wait for the current turn before changing Auto routing");
          await this.reloadSessionResources();
        }
        await this.inner.modelRuntime.refresh?.({ allowNetwork: false });
        assertProviderReady(this.inner.modelRuntime, provider);
        const model = this.inner.modelRuntime.getModel(provider, modelId);
        if (retiredRadiusSelection({ provider, modelId }, () => model))
          throw radiusSelectionError(radiusAvailable(this.inner.modelRuntime.getAvailableSnapshot?.() ?? []));
        if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
        await this.inner.setModel(model);
        this.billing?.clear();
        this.modelSelection.selected(model);
        return { id: model.id, provider: model.provider };
      }

      case "fork": {
        const entryId = command.entryId as string;
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;

        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");

        const entry = sessionManager.getEntry(entryId);
        if (!entry) throw new Error("Invalid entry ID for forking");

        const selected = filterUnapprovedShellTools(
          this.requestedToolNames ?? this.inner.getActiveToolNames(),
          this.requestedToolNames,
        );
        const { id: newSessionId, file: newSessionFile } = await publishMessageFork(
          sessionManager.getCwd(),
          sessionManager.getSessionDir(),
          currentSessionFile,
          entry.parentId,
          this.executionHistory?.store,
          (id, publish) =>
            getDefaultStore().publishMessageFork(id, () => {
              this.persistToolNames(id, selected);
              const execution = this.toolPolicy?.getExecution();
              if (execution) getDefaultStore().locked.setExecution(id, execution);
              copyDesktopMcpToolsLocked(this.sessionId, id);
              publish();
            }),
        );
        await inheritSessionProject(this.sessionId, newSessionId);
        cacheSessionPath(newSessionId, newSessionFile);
        await this.dispose({ abort: true, reason: "fork" });
        return { cancelled: false, newSessionId };
      }

      case "navigate_tree":
        return this.navigateTreeKeepingTools(command.targetId as string);

      case "set_thinking_level": {
        const level = command.level as string;
        await this.modelConfig.sync(this.inner, this.modelSelection);
        this.inner.setThinkingLevel(level);
        return null;
      }

      case "compact": {
        const result = await this.withFinalRunningNotification(() =>
          this.enqueueTurn(async () => {
            await this.prepareModelTurn(true, "direct");
            return this.inner.compact(command.customInstructions as string | undefined);
          }),
        );
        return result;
      }

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw new Error("Session name cannot be empty");
        this.inner.setSessionName(name);
        return null;
      }

      case "get_session_stats":
        return buildLiveSessionStats(this.inner);

      case "get_last_assistant_text": {
        return { text: this.inner.getLastAssistantText() ?? "" };
      }

      case "set_auto_compaction": {
        this.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
      }

      case "clear_queue": {
        // Full clear only: pi has no single-item dequeue, and clear+requeue
        // races against the agent loop pulling messages mid-flight.
        const clearedImages = this.getQueuedImages().takeForClear(
          this.inner.getSteeringMessages(),
          this.inner.getFollowUpMessages(),
        );
        const cleared = this.inner.clearQueue();
        return { ...cleared, ...clearedImages };
      }

      case "steer": {
        const steerImages = command.images as PromptImageContent[] | undefined;
        await this.getQueuedImages().runInsert(
          "steering",
          steerImages,
          () => this.inner.steer(command.message as string, steerImages?.length ? steerImages : undefined),
          () => this.inner.getSteeringMessages(),
        );
        return null;
      }

      case "follow_up": {
        const followImages = command.images as PromptImageContent[] | undefined;
        await this.getQueuedImages().runInsert(
          "followUp",
          followImages,
          () => this.inner.followUp(command.message as string, followImages?.length ? followImages : undefined),
          () => this.inner.getFollowUpMessages(),
        );
        return null;
      }

      case "get_tools": {
        if (this.toolPolicy) return this.toolPolicy.describe();
        const all = this.inner.getAllTools();
        const active = new Set<string>(this.inner.getActiveToolNames());
        return all.map((t) => ({
          name: t.name,
          description: t.description,
          active: active.has(t.name),
        }));
      }

      case "get_commands": {
        const commands: SlashCommandInfo[] = [];
        for (const registered of this.inner.extensionRunner.getRegisteredCommands()) {
          commands.push({
            name: registered.invocationName,
            description: registered.description,
            source: "extension",
            sourceInfo: registered.sourceInfo,
          });
        }
        for (const template of this.inner.promptTemplates) {
          commands.push({
            name: template.name,
            description: template.description,
            source: "prompt",
            sourceInfo: template.sourceInfo,
          });
        }
        for (const skill of this.inner.resourceLoader.getSkills().skills) {
          commands.push({
            name: `skill:${skill.name}`,
            description: skill.description,
            source: "skill",
            sourceInfo: skill.sourceInfo,
          });
        }
        return { commands };
      }

      case "set_execution_tools":
      case "set_orchestration_tools":
      case "set_tools":
        return applySessionToolCommand(
          {
            sessionId: this.sessionId,
            session: this.inner,
            policy: this.toolPolicy,
            requested: this.requestedToolNames,
            isCurrent: () => this.isAlive(),
            apply: (names) => this.applyRequestedTools(names),
            persist: (id, names) => this.persistToolNames(id, names),
          },
          command,
        );

      case "reload":
        await this.enqueueTurn(() => this.reloadSessionResources());
        return { success: true };

      case "abort_compaction": {
        this.inner.abortCompaction();
        return null;
      }

      case "extension_ui_response": {
        this.dialogs.answer(normalizeExtensionUiResponse(command));
        return null;
      }

      case "extension_ui_input": {
        this.handleExtensionUiInput(command.id as string, command.data as string);
        return null;
      }

      case "set_auto_retry": {
        this.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
      }

      case "goal_resolve": {
        const action = command.action;
        if (!isGoalResolveAction(action)) throw new Error(`Invalid goal action: ${String(action)}`);
        const feedback =
          typeof command.feedback === "string" && command.feedback.trim()
            ? command.feedback.trim().slice(0, MAX_GOAL_FEEDBACK_LENGTH)
            : undefined;
        const entry: GoalEntry = {
          kind: "resolve",
          action,
          ...(feedback ? { feedback } : {}),
          ...(action === "extend" ? { extra: EXTEND_STEP } : {}),
        };
        this.inner.sessionManager.appendCustomEntry(GOAL_CUSTOM_TYPE, entry);
        syncGoalPromptSection(this.promptPolicy, this.inner.sessionManager);
        if (action === "stop") {
          if (this.isRunning()) await this.withFinalRunningNotification(() => this.inner.abort());
          return null;
        }
        if ((action === "reject" || action === "extend") && !this.isRunning()) {
          // Fire-and-forget: this starts the next goal turn and the run events
          // report progress, exactly like an extension-sent message.
          void this.inner
            .sendCustomMessage(
              {
                customType: "pi-desktop-goal-resume",
                display: false,
                content:
                  action === "reject"
                    ? [
                        "The user sent the goal back for more work.",
                        feedback
                          ? `Feedback: ${feedback}`
                          : "Address the unmet acceptance criteria, then call goal_report again.",
                        "Continue working toward the goal.",
                      ].join("\n")
                    : "The user extended the goal's auto-continuation budget. Continue working toward the goal.",
              },
              { triggerTurn: true },
            )
            .catch((error) => {
              this.emit({
                type: "extension_error",
                message: error instanceof Error ? error.message : String(error),
              });
            });
        }
        return null;
      }

      case "multi_agent_set": {
        const nextConfig = (command as { config: unknown }).config;
        validateMultiAgent(nextConfig);
        if (nextConfig.enabled && nextConfig.lead && !this.isRunning()) {
          await this.inner.modelRuntime.refresh?.({ allowNetwork: false });
          const leadModel = this.inner.modelRuntime.getModel(nextConfig.lead.provider, nextConfig.lead.modelId);
          if (leadModel && !retiredRadiusSelection(nextConfig.lead, () => leadModel)) {
            const currentModel = this.inner.model;
            if (!currentModel || currentModel.provider !== leadModel.provider || currentModel.id !== leadModel.id) {
              await this.inner.setModel(leadModel);
              this.modelSelection.selected(leadModel);
            }
          }
        }
        this.inner.sessionManager.appendCustomEntry(MULTI_AGENT_CUSTOM_TYPE, nextConfig);
        return this.syncMultiAgentToolState();
      }

      case "todo_clear": {
        this.inner.sessionManager.appendCustomEntry(TODO_CLEAR_CUSTOM_TYPE, { version: 1, at: Date.now() });
        syncTodoPromptSection(this.promptPolicy, this.inner.sessionManager);
        return null;
      }

      default:
        throw new Error(`Unsupported command: ${type}`);
    }
  }

  /**
   * Stop the underlying agent and release resources. Calls are idempotent and
   * concurrent owners share one teardown attempt.
   */
  dispose(options: { abort?: boolean; reason?: string; timeoutMs?: number } = {}): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.destroy();
    this.disposePromise = disposeSdkSession(
      this.inner,
      options,
      this.disposeMcp,
      this.executionHistory && (() => this.executionHistory!.flush()),
      this.releaseRuntime,
    );
    return this.disposePromise;
  }

  async abortAndDispose(): Promise<void> {
    await this.dispose({ abort: true, reason: "explicit" });
  }

  destroy(): void {
    if (!this._alive) return;
    this._alive = false;
    this.billing?.dispose();
    browserAgentRuntime.clearSession(this.sessionId);
    void defaultWorkerRunner.disposeParent(this.sessionId);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.dialogs.cancelAll();
    for (const id of Array.from(this.activeCustomUis.keys())) this.closeCustomUi(id, undefined);
    this.pendingUiRequests.clear();
    this.queuedImages?.reset();
    this.listeners = [];
    const destroyCallbacks = [...this.destroyCallbacks];
    this.destroyCallbacks.clear();
    for (const callback of destroyCallbacks) {
      try {
        callback();
      } catch {
        /* isolate teardown owners */
      }
    }
    notifyRunningChange();
  }

  private getQueuedImages(): QueuedImageTracker {
    return (this.queuedImages ??= new QueuedImageTracker());
  }

  private getExtensionStatuses(): Array<{ key: string; text: string }> {
    return Array.from(new Map([...this.runtimeDiagnosticStatuses, ...this.extensionStatuses]), ([key, text]) => ({
      key,
      text,
    }));
  }

  private setExtensionStatus(key: string, text: string | undefined): void {
    if (text === undefined) this.extensionStatuses.delete(key);
    else this.extensionStatuses.set(key, text);
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setStatus",
      statusKey: key,
      statusText: text,
    } as ExtensionUiRequest as AgentEvent);
  }

  private syncExtensionWorkingStatus(): void {
    this.setExtensionStatus(
      "extension-working",
      this.extensionWorkingVisible
        ? [this.extensionWorkingIndicator, this.extensionWorkingMessage].filter(Boolean).join(" ")
        : undefined,
    );
  }

  private reportUnsupportedExtensionFeature(feature: string): void {
    if (this.unsupportedExtensionFeatures.has(feature)) return;
    this.unsupportedExtensionFeatures.add(feature);
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "notify",
      message: `Extension feature “${feature}” is terminal-specific and is not available in the desktop renderer.`,
      notifyType: "warning",
    } as ExtensionUiRequest as AgentEvent);
  }

  private getExtensionWidgets(): ExtensionWidgetItem[] {
    return Array.from(this.extensionWidgets.values());
  }

  private getCustomUiWidth(options: unknown): number {
    if (!options || typeof options !== "object") return 92;
    const overlayOptions = (options as { overlayOptions?: unknown }).overlayOptions;
    const resolved = typeof overlayOptions === "function" ? overlayOptions() : overlayOptions;
    if (!resolved || typeof resolved !== "object") return 92;
    const width = (resolved as { width?: unknown }).width;
    return typeof width === "number" && Number.isFinite(width) ? Math.max(40, Math.min(140, Math.round(width))) : 92;
  }

  private emitCustomUiRender(id: string, custom: ActiveCustomUi): void {
    let lines: string[];
    try {
      lines = [...custom.component.render(custom.width)];
    } catch (error) {
      lines = [`Extension custom UI render failed: ${error instanceof Error ? error.message : String(error)}`];
    }
    const event = {
      type: "extension_ui_request",
      id,
      method: "custom",
      lines,
    } as ExtensionUiRequest as AgentEvent;
    this.pendingUiRequests.set(id, event);
    this.emit(event);
  }

  private closeCustomUi(id: string, value: unknown): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || custom.settled) return;
    custom.settled = true;
    this.activeCustomUis.delete(id);
    this.pendingUiRequests.delete(id);
    try {
      custom.component.dispose?.();
    } catch {
      // Ignore dispose errors from extension UI components.
    }
    this.emit({
      type: "extension_ui_request",
      id,
      method: "custom",
      lines: [],
      closed: true,
    } as ExtensionUiRequest as AgentEvent);
    custom.resolve(value);
  }

  private handleExtensionUiInput(id: string, data: string): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || typeof data !== "string") return;
    try {
      custom.component.handleInput?.(data);
      if (this.activeCustomUis.has(id)) this.emitCustomUiRender(id, custom);
    } catch (error) {
      this.closeCustomUi(id, undefined);
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui_input",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestExtensionCustomUi<T>(factory: unknown, options?: unknown): Promise<T> {
    if (this.externalTurnActive) {
      this.emit({
        type: "channel_headless_ui_blocked",
        feature: "custom",
        errorMessage: "Interactive extension UI is unavailable for messaging-channel turns.",
      });
      return Promise.resolve(undefined as T);
    }
    if (typeof factory !== "function") return Promise.resolve(undefined as T);

    const id = randomUUID();
    const width = this.getCustomUiWidth(options);

    return new Promise<T>((resolve) => {
      const tui = {
        requestRender: () => {
          const custom = this.activeCustomUis.get(id);
          if (custom) this.emitCustomUiRender(id, custom);
        },
      };
      const done = (value: T) => this.closeCustomUi(id, value);

      Promise.resolve()
        .then(() => factory(tui, undefined, undefined, done))
        .then((component) => {
          if (
            !component ||
            typeof component !== "object" ||
            typeof (component as CustomUiComponent).render !== "function"
          ) {
            resolve(undefined as T);
            return;
          }
          const custom: ActiveCustomUi = {
            component: component as CustomUiComponent,
            width,
            resolve: (value) => resolve(value as T),
            settled: false,
          };
          this.activeCustomUis.set(id, custom);
          this.emitCustomUiRender(id, custom);
        })
        .catch((error) => {
          this.emit({
            type: "extension_error",
            extensionPath: `custom-ui:${id}`,
            event: "custom_ui",
            error: error instanceof Error ? error.message : String(error),
          });
          resolve(undefined as T);
        });
    });
  }

  private requestExtensionUi<T>(
    request: DialogBody,
    defaultValue: T,
    parseResponse: (response: ExtensionUiResponse) => T,
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this._alive || this.turnDialogsCancelled) return Promise.resolve(defaultValue);
    if (this.externalTurnActive) {
      this.emit({
        type: "channel_headless_ui_blocked",
        feature: request.method,
        errorMessage: "Interactive extension UI is unavailable for messaging-channel turns.",
      });
      return Promise.resolve(defaultValue);
    }
    return this.dialogs.ask(request, defaultValue, parseResponse, timeout, signal);
  }

  private createExtensionUiContext(): ExtensionUiContextLike {
    return {
      select: (title, options, opts) =>
        this.requestExtensionUi(
          {
            method: "select",
            title,
            options,
            blockedKind: opts?.blockedKind ?? "question",
            ...(opts?.timeout ? { timeout: opts.timeout } : {}),
          },
          undefined,
          (response) => ("value" in response ? response.value : undefined),
          opts?.timeout,
          opts?.signal,
        ),
      confirm: (title, message, opts) =>
        this.requestExtensionUi(
          {
            method: "confirm",
            title,
            message,
            blockedKind: opts?.blockedKind ?? "permission",
            ...(opts?.timeout ? { timeout: opts.timeout } : {}),
          },
          false,
          (response) => ("confirmed" in response ? response.confirmed : false),
          opts?.timeout,
          opts?.signal,
        ),
      confirmLocalized: (title, message, localization, opts) =>
        this.requestExtensionUi(
          {
            method: "confirm",
            title,
            message,
            localization,
            blockedKind: opts?.blockedKind ?? "permission",
            ...(opts?.timeout ? { timeout: opts.timeout } : {}),
          },
          false,
          (response) => ("confirmed" in response ? response.confirmed : false),
          opts?.timeout,
          opts?.signal,
        ),
      input: (title, placeholder, opts) =>
        this.requestExtensionUi(
          {
            method: "input",
            blockedKind: opts?.blockedKind ?? "question",
            title,
            ...(placeholder !== undefined ? { placeholder } : {}),
            ...(opts?.timeout ? { timeout: opts.timeout } : {}),
          },
          undefined,
          (response) => ("value" in response ? response.value : undefined),
          opts?.timeout,
          opts?.signal,
        ),
      editor: (title, prefill, opts) =>
        this.requestExtensionUi(
          {
            method: "editor",
            title,
            ...(prefill !== undefined ? { prefill } : {}),
            ...(opts?.timeout ? { timeout: opts.timeout } : {}),
          },
          undefined,
          (response) => ("value" in response ? response.value : undefined),
          opts?.timeout,
          opts?.signal,
        ),
      goalSetup: (defaults, opts) =>
        this.requestExtensionUi(
          {
            method: "goal_setup",
            defaultTurns: defaults.defaultTurns,
            maxTurns: defaults.maxTurns,
            maxBudgetMillions: defaults.maxBudgetMillions,
            ...(opts?.timeout ? { timeout: opts.timeout } : {}),
          },
          undefined,
          (response) => {
            if ("turns" in response) return { turns: response.turns, tokens: response.tokens };
            // A client that cannot render the form (older build, phone) answers
            // the generic confirm card; that means "use the default turn cap".
            if ("confirmed" in response && response.confirmed) return { turns: defaults.defaultTurns, tokens: null };
            return undefined;
          },
          opts?.timeout,
          opts?.signal,
        ),
      askQuestions: (questions, opts) =>
        this.requestExtensionUi(
          { method: "ask", questions, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
          undefined,
          (response) => ("answers" in response ? response.answers : undefined),
          opts?.timeout,
          opts?.signal,
        ),
      notify: (message, type) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          message,
          notifyType: type,
        } as ExtensionUiRequest as AgentEvent);
      },
      onTerminalInput: () => {
        this.reportUnsupportedExtensionFeature("raw terminal input");
        return () => {};
      },
      setStatus: (key, text) => {
        this.setExtensionStatus(key, text);
      },
      setWorkingMessage: (message) => {
        this.extensionWorkingMessage = message?.trim() || "Working";
        this.syncExtensionWorkingStatus();
      },
      setWorkingVisible: (visible) => {
        this.extensionWorkingVisible = visible;
        this.syncExtensionWorkingStatus();
      },
      setWorkingIndicator: (options) => {
        const frame = options?.frames?.[0];
        if (options?.frames?.length === 0) this.extensionWorkingVisible = false;
        else {
          this.extensionWorkingVisible = true;
          this.extensionWorkingIndicator = frame ?? "";
        }
        this.syncExtensionWorkingStatus();
      },
      setHiddenThinkingLabel: (label) => {
        this.setExtensionStatus("hidden-thinking-label", label);
      },
      setWidget: (key, content, options) => {
        if (content !== undefined && !Array.isArray(content)) return;
        if (content === undefined) {
          this.extensionWidgets.delete(key);
        } else {
          this.extensionWidgets.set(key, {
            key,
            lines: content,
            placement: options?.placement ?? "aboveEditor",
          });
        }
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setWidget",
          widgetKey: key,
          widgetLines: content,
          widgetPlacement: options?.placement,
        } as ExtensionUiRequest as AgentEvent);
      },
      setFooter: () => this.reportUnsupportedExtensionFeature("custom TUI footer"),
      setHeader: () => this.reportUnsupportedExtensionFeature("custom TUI header"),
      setTitle: (title) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setTitle",
          title,
        } as ExtensionUiRequest as AgentEvent);
      },
      custom: <T = unknown>(factory: unknown, options?: unknown) => this.requestExtensionCustomUi<T>(factory, options),
      ...this.editor.bindings,
      addAutocompleteProvider: () => this.reportUnsupportedExtensionFeature("TUI autocomplete provider"),
      setEditorComponent: () => this.reportUnsupportedExtensionFeature("custom TUI editor component"),
      getEditorComponent: () => undefined,
      get theme() {
        return undefined;
      },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({
        success: false,
        error: "Theme switching is not supported in the Pi Desktop extension UI yet",
      }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    };
  }

  private createExtensionCommandContextActions(): ExtensionCommandContextActionsLike {
    return {
      waitForIdle: async () => {
        const agent = this.inner.agent as { waitForIdle?: () => Promise<void> };
        await agent.waitForIdle?.();
      },
      newSession: async () => {
        this.reportUnsupportedExtensionFeature("extension-driven session replacement");
        return { cancelled: true };
      },
      fork: async () => {
        this.reportUnsupportedExtensionFeature("extension-driven session fork");
        return { cancelled: true };
      },
      navigateTree: (targetId, options) => this.navigateTreeKeepingTools(targetId, options?.summarize),
      switchSession: async () => {
        this.reportUnsupportedExtensionFeature("extension-driven session switch");
        return { cancelled: true };
      },
      reload: () => this.reloadSessionResources(),
    };
  }
}

// ============================================================================
// Session registry
// ============================================================================

const sessionRegistry = new Map<string, AgentSessionWrapper>();
const startLocks = new Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>>();
const runningListeners = new Set<(ids: string[], waiting: string[]) => void>();
let sessionsClosing = false;

export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return sessionRegistry.get(sessionId);
}

export async function disposeAllRpcSessions(reason = "host-shutdown"): Promise<void> {
  sessionsClosing = true;
  await Promise.allSettled([...startLocks.values()]);
  await Promise.all([...sessionRegistry.values()].map((session) => session.dispose({ abort: true, reason })));
}

export function syncDesktopToolsForAllSessions(): void {
  for (const session of sessionRegistry.values()) session.syncDesktopToolActivation();
}

/** Reconcile active SDK timers after a persisted global cache-warming change. */
export async function syncCacheWarmingForAllSessions(mode: "off" | "streaming" | "idle"): Promise<number> {
  let pendingSessionCount = 0;
  for (const session of sessionRegistry.values()) {
    if (!session.isAlive()) continue;
    try {
      session.inner.setCacheWarmingMode(mode);
      await session.inner.settingsManager.flush();
      if (session.inner.settingsManager.drainErrors().some((error) => error.scope === "global")) {
        pendingSessionCount++;
      }
    } catch {
      pendingSessionCount++;
    }
  }
  return pendingSessionCount;
}

export function refreshSessionNoticeSettings(): void {
  applyLiveNoticeSettings(sessionRegistry.values());
}

export function getWaitingRpcSessionIds(): string[] {
  return [...sessionRegistry.values()]
    .filter((session) => session.isAlive() && session.dialogs.waiting)
    .map((session) => session.sessionId);
}

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of sessionRegistry) {
    if (session.isRunning()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

// ----------------------------------------------------------------------------
// Running-status broadcaster
//
// Pushes the current set of running session ids to subscribers whenever any
// session's running state may have changed. This lets the sidebar receive live
// MessagePort updates instead of polling.
// ----------------------------------------------------------------------------

function getRunningListeners(): Set<(ids: string[], waiting: string[]) => void> {
  return runningListeners;
}

/** Subscribe to running-session-id changes. Returns an unsubscribe function. */
export function subscribeRunningSessions(listener: (ids: string[], waiting: string[]) => void): () => void {
  const listeners = getRunningListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let lastRunningSnapshot = "";

/**
 * Recompute the running-session-id set and, if it changed since the last
 * notification, broadcast it to subscribers. Cheap to call often.
 */
export function notifyRunningChange(): void {
  const ids = getRunningRpcSessionIds();
  const waiting = getWaitingRpcSessionIds();
  const snapshot = JSON.stringify([[...ids].sort(), [...waiting].sort()]);
  if (snapshot === lastRunningSnapshot) return;
  lastRunningSnapshot = snapshot;
  for (const listener of getRunningListeners()) {
    try {
      listener(ids, waiting);
    } catch {
      /* ignore listener errors */
    }
  }
}

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), pi generates its own id.
 * Pass toolNames to pre-configure active tools (empty array = all tools disabled).
 */
export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string,
  toolNames?: string[],
  editorDraft?: EditorDraft,
  projectId?: string,
  explicit?: { provider: string; modelId: string },
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  if (toolNames !== undefined) validateDesktopToolNames(toolNames, process.platform);
  if (sessionsClosing) throw new Error("Agent Host is shutting down");
  const registry = sessionRegistry;
  const locks = startLocks;

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) return { session: existing, realSessionId: sessionId };

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  const starting = (async () => {
    const agentDir = getAgentDir();

    if (sessionFile) {
      assertSessionWritable(sessionFile);
      stripLegacyWriterAuditLines(sessionFile);
    }

    const sessionManager = sessionFile
      ? SessionManager.open(sessionFile, process.env.PI_CODING_AGENT_SESSION_DIR || undefined)
      : SessionManager.create(cwd, process.env.PI_CODING_AGENT_SESSION_DIR || undefined);
    // Unknown provenance is fail-closed for desktop tools. A session becomes
    // local only at this explicit desktop-owned construction boundary.
    setBrowserSessionSource(sessionManager, "local");
    const executionHistory = new SessionExecutionHistory(sessionManager);
    await executionHistory.recover();

    const managerSessionId = sessionManager.getSessionId();
    const projectBinding = projectId && !sessionFile ? await projectBindingForCreation(projectId, cwd) : undefined;
    const projectPeerRouter = getPeerToolRouter();
    const projectContext = projectBinding
      ? createProjectExecutionContext({
          cwd,
          folders: projectBinding.context.roots,
          primaryFolderId: projectBinding.context.primaryRootId,
          ...(projectPeerRouter
            ? { selfHostId: projectPeerRouter.selfHostId(), hostLabels: projectPeerRouter.hostLabels?.() }
            : {}),
        })
      : await projectExecutionForSession(managerSessionId, cwd);
    if (projectContext && projectPeerRouter) {
      await projectContext.loadRemoteContextFiles(projectPeerRouter);
    }
    const selection = await loadSessionToolSelection(sessionManager, !sessionFile, toolNames, true);
    const { shell } = selection;
    const toolPolicy = new SessionToolPolicy(
      sessionManager,
      selection.toolNames,
      getDesktopSessionExecutionTools(managerSessionId),
      getDesktopSessionMcpExecutionTools(managerSessionId),
    );

    // Build services first so extension-registered providers are available
    // before the SDK restores the saved model from the session file.
    const promptPolicy = new SessionPromptPolicy(selection.toolNames?.length === 0, sessionManager);
    const modelSelection = new SessionModelSelection();
    let projectTrusted = () => true;
    const services = await createAgentSessionServices(
      {
        cwd,
        agentDir,
        resourceLoaderOptions: {
          ...(projectContext
            ? {
                agentsFilesOverride: ({ agentsFiles }) => ({
                  agentsFiles: projectContext.contextFilesOverride({ contextFiles: agentsFiles }).contextFiles,
                }),
              }
            : {}),
          extensionFactories: [
            ...(projectContext ? [projectContext.extension] : []),
            modelSelection.extension(),
            ...desktopSessionExtensions(
              toolPolicy,
              executionHistory,
              promptPolicy,
              () => getRpcSession(managerSessionId)?.isRunning() ?? false,
              () => projectTrusted(),
            ),
          ],
        },
      },
      { project: true, sessionManager },
    );
    projectTrusted = () => services.settingsManager.isProjectTrusted();
    try {
      const desktopTools = await createDesktopSessionTools(
        cwd,
        sessionManager,
        services.settingsManager,
        executionHistory,
        { shell, projectContext },
      );
      const model = modelSelection.initialModel(services, sessionManager, explicit);
      const { session: inner, modelFallbackMessage } = await createAgentSessionFromServices({
        services,
        sessionManager,
        customTools: desktopTools.customTools,
        excludeTools: [...excludedPiTools(process.platform)],
        ...(model ? { model } : {}),
      });
      const realSessionId = inner.sessionId;
      const detachMcp = () => peekMcpService()?.detach(realSessionId) ?? Promise.resolve();
      let wrapper: AgentSessionWrapper | undefined;
      try {
        modelSelection.finish(inner, modelFallbackMessage);
        const sessionToolNames = await activateInitialSessionTools(inner, selection, toolPolicy, promptPolicy);

        wrapper = new AgentSessionWrapper(
          inner,
          sessionToolNames,
          undefined,
          promptPolicy,
          executionHistory,
          toolPolicy,
          detachMcp,
          modelSelection,
          undefined,
          cwd,
          services.releaseRuntime,
        );
        const draft = mountedEditorDraft(realSessionId) ?? editorDraft;
        if (draft) wrapper.editor.sync(draft);
        wrapper.setRuntimeDiagnostics(services.diagnostics);
        toolPolicy.setMultiAgentEnabled(() => readSessionMultiAgentConfig(sessionManager).enabled);
        toolPolicy.setGlobalDisabledTools(getGlobalDisabledTools);
        toolPolicy.setStrictDelegation(() => isStrictDelegationActive(readSessionMultiAgentConfig(sessionManager)));
        desktopTools.attach(wrapper, toolPolicy);
        wrapper.start();
        wrapper.syncDesktopToolActivation();

        const realSessionFile = inner.sessionFile as string | undefined;
        if (realSessionFile && !isMeshSessionFile(realSessionFile)) cacheSessionPath(realSessionId, realSessionFile);

        wrapper.onDestroy(() => {
          if (registry.get(realSessionId) === wrapper) registry.delete(realSessionId);
        });
        if (projectBinding)
          await getProjectRegistry().bindSession(realSessionId, projectBinding.projectId, projectBinding.context);
        registry.set(realSessionId, wrapper);
        wrapper.beginExtensionBinding({ forceEmptySystemPrompt: sessionToolNames?.length === 0 });

        return { session: wrapper, realSessionId };
      } catch (error) {
        if (wrapper) await wrapper.dispose({ reason: "session setup" });
        else await disposeSdkSession(inner, { reason: "session setup" }, detachMcp, () => executionHistory.flush());
        throw error;
      }
    } catch (error) {
      await services.releaseRuntime?.();
      throw error;
    }
  })().finally(() => locks.delete(sessionId));

  locks.set(sessionId, starting);
  return starting;
}

/**
 * Self-heal historical sessions that accumulated id-less `desktop/writer`
 * lines before audit records moved out of conversation JSONL files, restoring
 * a clean tree and leaf pointer on open.
 */
function stripLegacyWriterAuditLines(sessionFile: string): void {
  let raw: string;
  try {
    raw = readFileSync(sessionFile, "utf8");
  } catch {
    return;
  }
  if (!raw.includes('"desktop/writer"')) return;
  const kept: string[] = [];
  let changed = false;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { type?: unknown };
      if (parsed.type === "desktop/writer") {
        changed = true;
        continue;
      }
    } catch {
      /* preserve unparsed lines as-is */
    }
    kept.push(line);
  }
  if (!changed) return;
  const tempFile = `${sessionFile}.${process.pid}.tmp`;
  writeFileSync(tempFile, `${kept.join("\n")}\n`, "utf8");
  renameSync(tempFile, sessionFile);
  invalidateSessionContent(sessionFile);
}
