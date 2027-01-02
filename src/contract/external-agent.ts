/**
 * External-agent MCP plane (Stage 1+2): shared types for the loopback
 * Streamable HTTP MCP server that lets a same-machine external agent
 * (Google Antigravity / Gemini CLI) drive Pi Desktop. See
 * docs/external-agent-mcp-design.md.
 */

/** Lifecycle state of the external-agent MCP server. */
export type ExternalAgentState = "disabled" | "running" | "starting" | "port-conflict" | "error";

/** A physical model reference used by the external-agent fallback switch. */
export interface ExternalAgentModelTarget {
  provider: string;
  modelId: string;
}

/** Host-side configuration (mirrors the remote-control enablement shape). */
export interface ExternalAgentConfig {
  enabled: boolean;
  /** Loopback TCP port; default 8789 (the hosted relay uses 8788). */
  port: number;
  /**
   * Switch a delegated `pi_delegate_*` task to `fallbackModel` when its turn
   * ends in a retryable model error after Pi's auto-retry budget is exhausted.
   * Default false; external-agent tasks only, never ordinary desktop sessions.
   */
  fallbackEnabled?: boolean;
  /**
   * Target used by the fallback; null/absent means disabled. Persisted as-is.
   * The session's current thinking level is inherited (no separate override).
   */
  fallbackModel?: ExternalAgentModelTarget | null;
}

/** Live status pushed to the renderer over the `externalAgent.status` stream. */
export interface ExternalAgentStatus {
  state: ExternalAgentState;
  port: number;
  /** Full MCP endpoint URL when enabled, empty while disabled. */
  url: string;
  detail?: string;
}

/**
 * Renderer-facing snapshot: status plus the enablement config and the bearer
 * token. The token lives only in `<desktopDataRoot>/external-agent.json` on
 * disk; it is never written into uiState and never included in settings
 * exports (mesh/remote). It is returned here solely so the trusted local
 * renderer can display/copy it into the external agent's MCP config.
 */
export interface ExternalAgentSnapshot extends ExternalAgentStatus {
  enabled: boolean;
  token: string;
  fallbackEnabled?: boolean;
  fallbackModel?: ExternalAgentModelTarget | null;
}

/** One audit row for the settings page (never contains the token). */
export interface ExternalAgentAuditEntry {
  ts: number;
  kind: "call" | "autoApproval" | "modelFallback";
  tool?: string;
  method?: string;
  mutating?: boolean;
  allowed?: boolean;
  ok?: boolean;
  ms?: number;
  error?: string;
  title?: string;
  sessionId?: string;
  /** `provider/modelId` that failed, for `kind: "modelFallback"`. */
  fromModel?: string;
  /** `provider/modelId` that continued the task, for `kind: "modelFallback"`. */
  toModel?: string;
}
