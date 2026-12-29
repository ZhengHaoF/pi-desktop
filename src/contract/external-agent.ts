/**
 * External-agent MCP plane (Stage 1+2): shared types for the loopback
 * Streamable HTTP MCP server that lets a same-machine external agent
 * (Google Antigravity / Gemini CLI) drive Pi Desktop. See
 * docs/external-agent-mcp-design.md.
 */

/** Lifecycle state of the external-agent MCP server. */
export type ExternalAgentState = "disabled" | "running" | "starting" | "port-conflict" | "error";

/** Host-side configuration (mirrors the remote-control enablement shape). */
export interface ExternalAgentConfig {
  enabled: boolean;
  /** Loopback TCP port; default 8789 (the hosted relay uses 8788). */
  port: number;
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
}

/** One audit row for the settings page (never contains the token). */
export interface ExternalAgentAuditEntry {
  ts: number;
  kind: "call" | "autoApproval";
  tool?: string;
  method?: string;
  mutating?: boolean;
  allowed?: boolean;
  ok?: boolean;
  ms?: number;
  error?: string;
  title?: string;
  sessionId?: string;
}
