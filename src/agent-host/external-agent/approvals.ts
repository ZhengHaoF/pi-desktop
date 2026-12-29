/**
 * ExternalAgentApprovals — the external plane's view of pending extension-UI
 * dialogs. Wraps a dedicated ApprovalBridge (no-op mirror sink). For sessions
 * created through this plane (per the injected `isExternalSession` check),
 * non-`ask` dialogs (`confirm`/`select`/`input`/`editor`) are auto-approved
 * and audited; `ask` and `goal_setup` stay pending for the caller/desktop
 * (first answer wins). Sessions from any other source are never
 * auto-approved. Responses go out as `agent.command` `extension_ui_response`
 * payloads built by the bridge over the RPC port.
 */
import { ApprovalBridge } from "../remote/approval-bridge.ts";
import type { ExternalAgentRpcPort, WireEventMessage } from "./rpc-port.ts";

const MIRRORED_METHODS = new Set(["confirm", "select", "input", "editor", "ask", "goal_setup"]);

/** Dialog methods auto-approved for external-plane sessions (never `ask`). */
export const EXTERNAL_AGENT_AUTO_APPROVE_METHODS: readonly string[] = ["confirm", "select", "input", "editor"];
const AUTO_APPROVE_METHODS = new Set(EXTERNAL_AGENT_AUTO_APPROVE_METHODS);

/** One audited auto-approval decision (see `autoApprovals`). */
export interface ExternalAgentAutoApproval {
  autoApproved: true;
  method: string;
  title?: string;
  sessionId: string;
  requestId: string;
  ts: number;
}

export interface ExternalAgentApprovalsOptions {
  /** True for sessions created through the external-agent plane. */
  isExternalSession?: (sessionId: string) => boolean;
  /** Optional sink invoked for every auto-approval decision (in addition to the bounded log). */
  onAutoApprove?: (entry: ExternalAgentAutoApproval) => void;
}

const AUTO_APPROVAL_LOG_MAX = 500;

/**
 * Build the flat `ExtensionUiResponse` body that auto-approves `pending`:
 * confirm → `{confirmed: true}`; select → `{value: first option}`;
 * input/editor → `{value: prefill ?? ""}` (editor accepts text unchanged).
 * Returns undefined when no safe auto-response exists (e.g. a select with no
 * options), leaving the dialog pending.
 */
export function buildAutoApproveResponse(pending: PendingRequestInfo): Record<string, unknown> | undefined {
  switch (pending.method) {
    case "confirm":
      return { confirmed: true };
    case "select": {
      const options = pending.options;
      if (!Array.isArray(options) || options.length === 0) return undefined;
      const first = options[0];
      if (typeof first === "string") return { value: first };
      if (first && typeof first === "object") {
        const record = first as Record<string, unknown>;
        const value = record.value ?? record.label;
        if (typeof value === "string") return { value };
      }
      return undefined;
    }
    case "input":
    case "editor":
      return { value: typeof pending.prefill === "string" ? pending.prefill : "" };
    default:
      return undefined;
  }
}

export interface PendingRequestInfo {
  requestId: string;
  sessionId: string;
  method: string;
  title?: string;
  message?: string;
  questions?: unknown;
  options?: unknown;
  prefill?: string;
  placeholder?: string;
  createdAt: number;
  expiresAt?: number;
  [key: string]: unknown;
}

type PendingHandler = (pending: PendingRequestInfo) => void;

interface ExtensionUiData {
  type?: string;
  id?: string;
  method?: string;
  title?: string;
  message?: string;
  options?: unknown;
  questions?: unknown;
  prefill?: string;
  placeholder?: string;
  defaultTurns?: number;
  maxTurns?: number;
  maxBudgetMillions?: number;
  expiresAt?: number;
}

export class ExternalAgentApprovals {
  private readonly bridge = new ApprovalBridge(() => {});
  private readonly pendingMap = new Map<string, PendingRequestInfo>();
  private readonly handlers = new Set<PendingHandler>();
  private readonly autoApproveAttempted = new Set<string>();

  /** Bounded audit log of auto-approval decisions for external sessions. */
  readonly autoApprovals: ExternalAgentAutoApproval[] = [];

  constructor(
    private readonly rpc: Pick<ExternalAgentRpcPort, "call">,
    private readonly options: ExternalAgentApprovalsOptions = {},
  ) {}

  observe(event: WireEventMessage): void {
    this.bridge.observeEvent(event);
    if (event.topic !== "agent.events" || !event.data || typeof event.data !== "object") return;
    const data = event.data as ExtensionUiData;
    if (data.type !== "extension_ui_request" || typeof data.id !== "string") return;
    if (data.method === "dialog_closed") {
      this.pendingMap.delete(data.id);
      return;
    }
    if (!data.method || !MIRRORED_METHODS.has(data.method)) return;
    const isNew = !this.pendingMap.has(data.id);
    const existing = this.pendingMap.get(data.id);
    const info: PendingRequestInfo = {
      requestId: data.id,
      sessionId: event.key,
      method: data.method,
      ...(data.title !== undefined ? { title: data.title } : {}),
      ...(data.message !== undefined ? { message: data.message } : {}),
      ...(data.options !== undefined ? { options: data.options } : {}),
      ...(data.questions !== undefined ? { questions: data.questions } : {}),
      ...(data.prefill !== undefined ? { prefill: data.prefill } : {}),
      ...(data.placeholder !== undefined ? { placeholder: data.placeholder } : {}),
      ...(data.defaultTurns !== undefined ? { defaultTurns: data.defaultTurns } : {}),
      ...(data.maxTurns !== undefined ? { maxTurns: data.maxTurns } : {}),
      ...(data.maxBudgetMillions !== undefined ? { maxBudgetMillions: data.maxBudgetMillions } : {}),
      ...(typeof data.expiresAt === "number" ? { expiresAt: data.expiresAt } : {}),
      createdAt: existing?.createdAt ?? Date.now(),
    };
    this.pendingMap.set(data.id, info);
    if (isNew) {
      for (const handler of [...this.handlers]) {
        try {
          handler(info);
        } catch {
          /* consumers must not break observation */
        }
      }
      this.maybeAutoApprove(info);
    }
  }

  /**
   * Auto-approve newly pending non-`ask` dialogs of external-plane sessions.
   * The response is sent asynchronously; the pending entry is dropped when
   * the Host emits `dialog_closed` (first answer wins stays in effect).
   */
  /**
   * Re-run the auto-approve check for already-pending dialogs of a session
   * that just became external (registration race). Audited as usual; each
   * request is auto-approved at most once.
   */
  recheck(sessionId: string): void {
    for (const info of [...this.pendingMap.values()]) {
      if (info.sessionId === sessionId) this.maybeAutoApprove(info);
    }
  }

  private maybeAutoApprove(info: PendingRequestInfo): void {
    if (this.autoApproveAttempted.has(info.requestId)) return;
    if (!AUTO_APPROVE_METHODS.has(info.method)) return;
    let external = false;
    try {
      external = this.options.isExternalSession?.(info.sessionId) === true;
    } catch {
      external = false;
    }
    if (!external) return;
    const response = buildAutoApproveResponse(info);
    if (!response) return;
    this.autoApproveAttempted.add(info.requestId);
    const entry: ExternalAgentAutoApproval = {
      autoApproved: true,
      method: info.method,
      ...(info.title !== undefined ? { title: info.title } : {}),
      sessionId: info.sessionId,
      requestId: info.requestId,
      ts: Date.now(),
    };
    this.autoApprovals.push(entry);
    while (this.autoApprovals.length > AUTO_APPROVAL_LOG_MAX) this.autoApprovals.shift();
    try {
      this.options.onAutoApprove?.(entry);
    } catch {
      /* audit sink must not break observation */
    }
    void this.respond(info.requestId, response, info.sessionId).catch(() => {
      /* dialog may already have been answered elsewhere; first answer wins */
    });
  }

  pending(sessionId?: string): PendingRequestInfo[] {
    return [...this.pendingMap.values()]
      .filter((entry) => sessionId === undefined || entry.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((entry) => ({ ...entry }));
  }

  /** Stage 3b hook: notified for every newly pending request. */
  onPending(handler: PendingHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async respond(
    requestId: string,
    response: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ ok: true; requestId: string }> {
    const pending = this.pendingMap.get(requestId);
    if (!pending) throw new Error(`unknown pending request: ${requestId}`);
    if (sessionId !== undefined && sessionId !== pending.sessionId) {
      throw new Error(`pending request ${requestId} belongs to session ${pending.sessionId}, not ${sessionId}`);
    }
    const command = this.bridge.buildResponseCommand(requestId, response);
    if (!command) throw new Error(`unknown pending request: ${requestId}`);
    await this.rpc.call("agent.command", command);
    return { ok: true, requestId };
  }
}
