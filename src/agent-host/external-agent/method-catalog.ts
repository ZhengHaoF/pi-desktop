/**
 * Curated hints for allowlisted Host RPC methods, backing `pi_tools(query)`.
 * Unknown (but allowed) methods fall back to a generic description so the
 * catalog never blocks discovery of a newly allowlisted method.
 */
import { EXTERNAL_AGENT_ALLOWED_METHODS, isExternalAgentMutatingMethod } from "./policy.ts";

export interface MethodHint {
  name: string;
  description: string;
  params: string;
  mutating: boolean;
}

type Hint = { description: string; params: string };

const CATALOG: Record<string, Hint> = {
  "host.ping": { description: "Liveness probe", params: "void" },
  "system.home": { description: "User home directory", params: "void" },
  "system.validateCwd": { description: "Check a directory exists and is a folder", params: "{ path: string }" },
  "system.defaultCwd": { description: "Default working directory", params: "void" },
  "system.runningCount": { description: "Running session count and ids", params: "void" },

  "sessions.list": { description: "List sessions (optionally for one cwd)", params: "{ cwd?: string }" },
  "sessions.get": {
    description: "Session detail, optionally with runtime state",
    params: "{ id: string; includeState?: boolean; historyWindow? }",
  },
  "sessions.context": {
    description: "Paged transcript context for a session",
    params: "{ id: string; leafId?: string|null; historyWindow? }",
  },
  "sessions.contextPage": {
    description: "Next transcript page by cursor",
    params: "{ id: string; cursor: string; maxTurns?: number; maxBytes?: number }",
  },
  "sessions.entryContent": {
    description: "Full content of one transcript entry/block",
    params: "{ id: string; entryId: string; blockIndex?: number }",
  },
  "sessions.entryDetails": {
    description: "Details of one transcript entry",
    params: "{ id: string; entryId: string }",
  },
  "sessions.executions": {
    description: "Execution/tool history page for a session",
    params: "{ id: string; leafId?: string } & ExecutionQuery",
  },
  "sessions.executionContent": {
    description: "Chunked content of one execution",
    params: "{ id: string; executionId: string; offset?: number }",
  },
  "sessions.bashOutput": {
    description: "Paged bash tool output",
    params: "{ id: string; entryId: string; offset: number }",
  },
  "sessions.searchMessages": {
    description: "Full-text search over session messages",
    params: "{ ids: string[]; query: string }",
  },
  "sessions.rename": { description: "Rename a session", params: "{ id: string; name: string }" },
  "sessions.delete": {
    description: "Delete a session (force skips running checks)",
    params: "{ id: string; force?: boolean }",
  },
  "sessions.forkToDirectory": {
    description: "Fork a session into another directory",
    params: "{ id: string; cwd: string; confirmedIncompleteTail?: string }",
  },
  "sessions.export": {
    description: "Export a session transcript",
    params: "{ id: string; format?: 'md'|'json'|'bundle' }",
  },
  "sessions.mirrorList": { description: "List local mirror replicas", params: "void" },
  "sessions.mirrorContext": {
    description: "Transcript page from a mirror replica",
    params: "{ sessionId: string; cursor?: string; maxTurns?: number; maxBytes?: number }",
  },
  "sessions.writerState": { description: "Single-writer lease state", params: "{ sessionId: string }" },

  "agent.new": {
    description: "Create a new agent session (cwd required)",
    params:
      "{ cwd: string; projectId?: string; message?: string; provider?: string; modelId?: string; toolNames?: string[]; thinkingLevel?: string }",
  },
  "agent.command": {
    description: "Send an agent command (prompt/steer/follow_up/abort/get_state/...)",
    params: "{ sessionId: string; command: AgentCommand }",
  },
  "agent.state": { description: "Runtime state of a running session", params: "{ sessionId: string }" },
  "agent.editorDraft": {
    description: "Sync a pending editor draft edit",
    params: "{ sessionId: string } & EditorDraftSync",
  },

  "files.list": { description: "List a directory", params: "{ path: string }" },
  "files.read": {
    description: "Read a file's text content",
    params: "{ path: string; sourceSessionId?: string }",
  },
  "files.preview": {
    description: "Preview a file (text or base64 payload)",
    params: "{ path: string; sourceSessionId?: string }",
  },
  "files.meta": {
    description: "File metadata (size, language, mtime)",
    params: "{ path: string; sourceSessionId?: string }",
  },
  "files.download": {
    description: "Download a file as base64",
    params: "{ path: string; sourceSessionId?: string }",
  },
  "files.index": {
    description: "Index/search files under a root",
    params: "{ root: string; query?: string }",
  },

  "projects.list": { description: "List projects", params: "void" },
  "projects.get": { description: "One project by id (or null)", params: "{ projectId: string }" },
  "projects.create": {
    description: "Create a project (createDirectory:true mkdirs missing local roots first)",
    params: "CreateProjectRequest { requestId, name, roots[], primaryRootId, shared?, createDirectory? }",
  },
  "projects.update": {
    description: "Update a project",
    params: "UpdateProjectRequest { projectId, name?, localRoots?, ... }",
  },
  "projects.delete": { description: "Delete a project", params: "{ projectId: string }" },
  "projects.validateRoots": { description: "Validate project root paths", params: "{ paths: string[] }" },

  "worktrees.list": { description: "List git worktrees for a root", params: "{ projectRoot: string }" },
  "worktrees.create": {
    description: "Create a git worktree/branch",
    params: "{ projectRoot: string; branch: string; cwd?: string }",
  },
  "worktrees.remove": {
    description: "Remove a git worktree",
    params: "{ path: string; cwd?: string; force?: boolean }",
  },

  "git.status": { description: "Git status for a path", params: "{ path: string }" },
  "git.diff": { description: "Git diff for one file vs HEAD", params: "{ path: string }" },

  "processes.list": { description: "List managed background processes", params: "{ includeExited?: boolean }" },
  "processes.get": { description: "One managed process by id", params: "{ processId: string }" },
  "processes.read": {
    description: "Read a window of process output",
    params: "ManagedProcessReadParams { processId, ... }",
  },
  "processes.wait": {
    description: "Wait for process output/termination",
    params: "ManagedProcessWaitParams { processId, ... }",
  },
  "processes.write": {
    description: "Write to a process's stdin",
    params: "ManagedProcessWriteParams { processId, ... }",
  },
  "processes.stop": {
    description: "Stop one process run",
    params: "{ processId: string; runId: string; mode?: 'graceful'|'force' }",
  },
  "processes.stopAll": { description: "Stop all managed processes", params: "{ mode?: 'graceful'|'force' }" },
  "processes.restart": { description: "Restart one process run", params: "{ processId: string; runId: string }" },
  "processes.dismiss": { description: "Dismiss a finished process record", params: "{ processId: string }" },
  "processes.export": {
    description: "Export process logs to a file",
    params: "{ processId: string; runId: string; streams?: string[] }",
  },

  "staticHosting.list": { description: "List statically hosted sites", params: "void" },
  "staticHosting.refresh": { description: "Refresh a hosted site", params: "{ siteId: string }" },
  "staticHosting.restart": { description: "Restart a hosted site", params: "{ siteId: string }" },
  "staticHosting.stop": { description: "Stop a hosted site", params: "{ siteId: string }" },
  "staticHosting.stopAll": { description: "Stop all hosted sites", params: "void" },

  "models.list": { description: "List available models for a cwd", params: "{ cwd?: string }" },
  "models.refresh": { description: "Refresh the model catalog", params: "{ cwd?: string; requestId: string }" },
  "models.refreshCancel": { description: "Cancel a catalog refresh", params: "{ requestId: string }" },
  "models.preferences.get": { description: "Read model preferences (read-only)", params: "{ cwd?: string }" },
  "models.routing.get": { description: "Read auto-routing config (read-only)", params: "void" },
  "models.multiAgent.get": { description: "Read multi-agent config (read-only)", params: "void" },
  "models.catalog": { description: "Full model catalog", params: "{ cwd?: string }" },

  "skills.list": { description: "List installed skills", params: "{ cwd?: string }" },
  "skills.search": { description: "Search the skill registry", params: "{ query: string }" },
  "skills.install": {
    description: "Install a skill package",
    params: "{ package: string; scope?: 'global'|'project'; cwd?: string }",
  },
  "skills.set": { description: "Enable/disable or update a skill", params: "SkillUpdateParams" },
  "skills.getContent": { description: "Read a skill's content file", params: "{ cwd: string; filePath: string }" },

  "plugins.list": { description: "List plugins", params: "{ cwd?: string }" },
  "plugins.set": { description: "Enable/disable a plugin", params: "PluginActionParams" },

  "mcp.config.get": { description: "Read MCP configuration snapshot", params: "{ scope: McpScope; cwd?: string }" },
  "mcp.snapshot": { description: "MCP panel snapshot for a session", params: "{ sessionId: string }" },
  "mcp.resources": { description: "List MCP resources (paged)", params: "McpTarget & { cursor?: string }" },
  "mcp.resource.read": { description: "Read one MCP resource", params: "McpTarget & { uri: string }" },
  "mcp.resource.content": { description: "Chunked MCP resource content", params: "{ hash: string; offset: number }" },

  "herdr.diagnostics": { description: "Herdr runtime diagnostics", params: "void" },
  "herdr.snapshot": { description: "Herdr fleet snapshot", params: "void" },
  "herdr.pane.read": { description: "Read a herdr pane's text", params: "{ paneId: string; maxBytes?: number }" },
  "herdr.workspace.create": { description: "Create a herdr workspace", params: "{ cwd: string; name?: string }" },
  "herdr.pane.split": {
    description: "Split a herdr pane",
    params: "{ paneId: string; direction: 'horizontal'|'vertical'; cwd?: string }",
  },
  "herdr.agent.start": {
    description: "Start an agent in a herdr pane",
    params: "{ paneId: string; kind: HerdrAgentKind }",
  },
  "herdr.agent.prompt": {
    description: "Send a prompt to a herdr pane agent",
    params: "{ paneId: string; prompt: string }",
  },
  "herdr.agent.sendKeys": {
    description: "Send keys to a herdr pane agent",
    params: "{ paneId: string; keys: HerdrAgentKey[] }",
  },
  "herdr.agent.wait": {
    description: "Wait for a herdr pane agent state",
    params: "{ paneId: string; states: string[]; timeoutMs: number; requestId: string }",
  },
  "herdr.agent.waitCancel": { description: "Cancel a herdr agent wait", params: "{ requestId: string }" },
  "herdr.terminal.open": {
    description: "Open a herdr terminal",
    params: "{ paneId: string; mode: 'observe'|'control'; cols: number; rows: number }",
  },
  "herdr.terminal.resize": {
    description: "Resize a herdr terminal",
    params: "{ terminalId: string; cols: number; rows: number }",
  },
  "herdr.terminal.ack": { description: "Ack herdr terminal frames", params: "{ terminalId: string; seq: number }" },
  "herdr.terminal.close": { description: "Close a herdr terminal", params: "{ terminalId: string; release: boolean }" },

  "scheduledTasks.list": {
    description: "List scheduled tasks for a project",
    params: "{ projectId: string; cwd: string }",
  },
  "scheduledTasks.upsert": { description: "Create or update a scheduled task", params: "{ task: ScheduledTaskDraft }" },
  "scheduledTasks.delete": {
    description: "Delete a scheduled task",
    params: "{ projectId: string; cwd: string; taskId: string }",
  },
  "scheduledTasks.setEnabled": {
    description: "Enable/disable a scheduled task",
    params: "{ projectId: string; cwd: string; taskId: string; enabled: boolean }",
  },
  "scheduledTasks.runNow": {
    description: "Run a scheduled task now",
    params: "{ projectId: string; cwd: string; taskId: string }",
  },
};

export function describeMethod(name: string): MethodHint {
  const hint = CATALOG[name];
  return {
    name,
    description: hint?.description ?? `Host RPC method ${name} (allowlisted; no curated hint)`,
    params: hint?.params ?? "object (see Host contract)",
    mutating: isExternalAgentMutatingMethod(name),
  };
}

function score(name: string, description: string, tokens: string[]): number {
  const haystack = `${name} ${description}`.toLowerCase();
  let total = 0;
  for (const token of tokens) {
    if (name.toLowerCase().includes(token)) total += 3;
    if (name.toLowerCase().replace(".", " ").includes(token)) total += 1;
    if (haystack.includes(token)) total += 1;
  }
  if (tokens.length > 0 && tokens.every((token) => haystack.includes(token))) total += 2;
  return total;
}

/** Rank allowlisted methods by substring/token match; empty query = allowlist order. */
export function searchMethods(query?: string, limit = 20): MethodHint[] {
  const max = Math.max(1, Math.min(100, Math.floor(limit) || 20));
  const hints = EXTERNAL_AGENT_ALLOWED_METHODS.map(describeMethod);
  const tokens = (query ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.length === 0) return hints.slice(0, max);
  return hints
    .map((hint, index) => ({ hint, index, score: score(hint.name, hint.description, tokens) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, max)
    .map((entry) => entry.hint);
}
