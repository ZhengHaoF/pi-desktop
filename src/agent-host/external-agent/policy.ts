/**
 * External-agent MCP policy — deny-by-default enforcement for the loopback
 * MCP server (Stage 1+2). Two tiers reach Host RPC:
 *
 * 1. ~15 core MCP tools exposed directly (Stage 3).
 * 2. The long tail of Host RPC methods reachable via `pi_tools(query)` ->
 *    `pi_call(name, args)` through the explicit allowlist below.
 *
 * Application-management methods (auth.*, channels.*, remote.*, transfer.*,
 * settings.*, modelsConfig.*, model-default/routing writes, models.test,
 * herdr.runtime.*, host toolchain mutations, system.allowRoot,
 * sessions.writerAcquire/Release) are deliberately absent: an external
 * agent must never rewire credentials, pairing, or application settings.
 * There are no wildcards — an unknown method string is denied.
 */

export const EXTERNAL_AGENT_ALLOWED_METHODS: readonly string[] = [
  "host.ping",
  "system.home",
  "system.validateCwd",
  "system.defaultCwd",
  "system.runningCount",
  "sessions.list",
  "sessions.get",
  "sessions.context",
  "sessions.contextPage",
  "sessions.entryContent",
  "sessions.entryDetails",
  "sessions.executions",
  "sessions.executionContent",
  "sessions.bashOutput",
  "sessions.searchMessages",
  "sessions.forkToDirectory",
  "sessions.export",
  "sessions.rename",
  "sessions.delete",
  "sessions.mirrorList",
  "sessions.mirrorContext",
  "sessions.writerState",
  "agent.new",
  "agent.command",
  "agent.state",
  "agent.editorDraft",
  "files.list",
  "files.read",
  "files.meta",
  "files.preview",
  "files.index",
  "files.download",
  "projects.list",
  "projects.get",
  "projects.validateRoots",
  "projects.create",
  "projects.update",
  "projects.delete",
  "worktrees.list",
  "worktrees.create",
  "worktrees.remove",
  "git.status",
  "git.diff",
  "processes.list",
  "processes.get",
  "processes.read",
  "processes.wait",
  "processes.write",
  "processes.stop",
  "processes.stopAll",
  "processes.restart",
  "processes.dismiss",
  "processes.export",
  "staticHosting.list",
  "staticHosting.refresh",
  "staticHosting.restart",
  "staticHosting.stop",
  "staticHosting.stopAll",
  "models.list",
  "models.refresh",
  "models.refreshCancel",
  "models.preferences.get",
  "models.routing.get",
  "models.multiAgent.get",
  "models.catalog",
  "skills.list",
  "skills.search",
  "skills.install",
  "skills.set",
  "skills.getContent",
  "plugins.list",
  "plugins.set",
  "mcp.config.get",
  "mcp.snapshot",
  "mcp.resources",
  "mcp.resource.read",
  "mcp.resource.content",
  "herdr.diagnostics",
  "herdr.snapshot",
  "herdr.pane.read",
  "herdr.workspace.create",
  "herdr.pane.split",
  "herdr.agent.start",
  "herdr.agent.prompt",
  "herdr.agent.sendKeys",
  "herdr.agent.wait",
  "herdr.agent.waitCancel",
  "herdr.terminal.open",
  "herdr.terminal.resize",
  "herdr.terminal.ack",
  "herdr.terminal.close",
  "scheduledTasks.list",
  "scheduledTasks.upsert",
  "scheduledTasks.delete",
  "scheduledTasks.setEnabled",
  "scheduledTasks.runNow",
];

/**
 * Best-effort mutating classification for audit. This is an audit aid, not a
 * security boundary (the allowlist is): a method that only reads local state
 * stays false, everything state-changing is true.
 */
const EXTERNAL_AGENT_MUTATING_METHODS = new Set([
  "sessions.forkToDirectory",
  "sessions.export",
  "sessions.rename",
  "sessions.delete",
  "agent.new",
  "agent.command",
  "agent.editorDraft",
  "files.download",
  "projects.create",
  "projects.update",
  "projects.delete",
  "worktrees.create",
  "worktrees.remove",
  "processes.write",
  "processes.stop",
  "processes.stopAll",
  "processes.restart",
  "processes.dismiss",
  "processes.export",
  "staticHosting.refresh",
  "staticHosting.restart",
  "staticHosting.stop",
  "staticHosting.stopAll",
  "models.refresh",
  "models.refreshCancel",
  "skills.install",
  "skills.set",
  "plugins.set",
  "herdr.workspace.create",
  "herdr.pane.split",
  "herdr.agent.start",
  "herdr.agent.prompt",
  "herdr.agent.sendKeys",
  "herdr.agent.waitCancel",
  "herdr.terminal.open",
  "herdr.terminal.resize",
  "herdr.terminal.ack",
  "herdr.terminal.close",
  "scheduledTasks.upsert",
  "scheduledTasks.delete",
  "scheduledTasks.setEnabled",
  "scheduledTasks.runNow",
]);

/** Default cap on concurrently running delegated tasks (used from Stage 3). */
export const EXTERNAL_AGENT_MAX_CONCURRENT_TASKS = 4;

/** Audit ring kept in memory, mirroring the peer plane's bounded ring. */
export const EXTERNAL_AGENT_AUDIT_MAX_ENTRIES = 500;

export function isExternalAgentMethodAllowed(method: unknown): method is string {
  return typeof method === "string" && EXTERNAL_AGENT_ALLOWED_METHODS.includes(method);
}

export function isExternalAgentMutatingMethod(method: string): boolean {
  return EXTERNAL_AGENT_MUTATING_METHODS.has(method);
}

export interface ExternalAgentAuditEntry {
  ts: number;
  /** MCP tool name that carried the call (e.g. "pi_call"), when known. */
  tool?: string;
  /** Host RPC method targeted, when the call reached the policy gate. */
  method?: string;
  mutating: boolean;
  allowed: boolean;
  ok?: boolean;
  ms?: number;
  error?: string;
}

/** In-memory bounded audit ring for external-agent calls (no secrets logged). */
export class ExternalAgentAudit {
  private readonly entries: ExternalAgentAuditEntry[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries: number = EXTERNAL_AGENT_AUDIT_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  record(entry: Omit<ExternalAgentAuditEntry, "ts" | "mutating"> & { mutating?: boolean }): void {
    this.entries.push({
      ...entry,
      ts: Date.now(),
      mutating: entry.mutating ?? (entry.method ? isExternalAgentMutatingMethod(entry.method) : false),
    });
    while (this.entries.length > this.maxEntries) this.entries.shift();
  }

  list(): ExternalAgentAuditEntry[] {
    return [...this.entries];
  }
}
