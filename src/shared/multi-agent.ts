export const DELEGATE_TASK_TOOL_NAME = "delegate_task";
export const MULTI_AGENT_COMMAND_NAME = "delegate";
export const MULTI_AGENT_CUSTOM_TYPE = "pi-desktop-multi-agent";

/** Read-only search tools auto-enabled for Lead AI while strict delegation mode is active (unless the session has no tools). */
export const STRICT_DELEGATION_READ_TOOLS = Object.freeze(["grep", "find", "ls"] as const);

/** Explicit default-deny allowlist of tools Lead AI may call directly while strict delegation mode is active. */
export const STRICT_DELEGATION_LEAD_ALLOWLIST: ReadonlySet<string> = new Set([
  "read",
  ...STRICT_DELEGATION_READ_TOOLS,
  "tool_history_get",
  "web_search",
  "web_fetch",
  "tool_search",
  DELEGATE_TASK_TOOL_NAME,
  "ask_question",
  "todo_write",
  "goal_report",
  "ai_feedback",
]);

export function isAllowedLeadToolInStrictMode(name: string): boolean {
  return STRICT_DELEGATION_LEAD_ALLOWLIST.has(name);
}

export type DelegationRunStatus = "running" | "reworking" | "waiting_user" | "done" | "failed" | "interrupted";
export type DelegationOutcomeStatus = "done" | "needs_input" | "failed";

export interface DelegationStep {
  tool: string;
  text: string;
  /** Sanitized display-only arguments extracted via toolActionInput for localized tool labels. */
  input?: Record<string, unknown>;
  /** Latest non-empty line of streaming tool output (kept separate so step.text/input stay intact). */
  output?: string;
  state: "run" | "ok" | "err";
  turn: number;
}

export interface SubagentProfile {
  name: string;
  /** One-line catalog description shown in the delegate_task tool description and the Lead prompt. */
  description: string;
  /** Pi tool names the profile may use; empty means inherit all parent tools. */
  tools: readonly string[];
  toolsLabel: string;
  /** Extra system-prompt guidance appended for this profile's worker session. */
  guidance: string;
}

/** Built-in subagent profiles. Each earns its place by being a delegation the Lead would otherwise do inline at full context cost. */
export const SUBAGENT_PROFILES: readonly SubagentProfile[] = [
  {
    name: "explorer",
    description:
      "Fast codebase search and pattern matching — find files, locate implementations, and answer where/what/how questions. Use for a wide sweep that only needs the conclusion.",
    tools: ["read", "grep", "find", "ls", "bash"],
    toolsLabel: "read/search/bash",
    guidance:
      "You are Explorer, a fast codebase-navigation specialist. Prefer grep/find/read over bash text utilities, search in parallel when the answer spans places, and cite path:line evidence for every claim. Report a <files> list (path:line — what is there) followed by an <answer> section; keep the report to conclusions, not raw dumps.",
  },
  {
    name: "tester",
    description:
      "Runs tests, builds, typechecks and other long verification commands and reports concrete pass/fail evidence. Use when verification would otherwise block the Lead for minutes.",
    tools: ["read", "grep", "find", "ls", "bash"],
    toolsLabel: "read/search/bash",
    guidance:
      "You are Tester, a verification specialist. Run exactly the commands the task asks for, report each command with its exit status and the key output lines, and state pass/fail truthfully. Do not fix failures or edit files unless the task explicitly asks for it.",
  },
  {
    name: "reviewer",
    description:
      "Adversarial read-only review of a finished change against its requested scope and acceptance criteria, reporting concrete defects with file:line evidence. Use once after a non-trivial change is complete.",
    tools: ["read", "grep", "find", "ls", "bash"],
    toolsLabel: "read/search/bash",
    guidance:
      "You are Reviewer, an adversarial code reviewer. Inspect the diff (git diff via bash is fine; do not modify anything) against the requested scope and acceptance criteria. Report concrete defects ordered by severity with path:line evidence, and say explicitly when you find none. Do not invent objections or speculative risks.",
  },
  {
    name: "worker",
    description:
      "Full execution worker for a complete-spec implementation: multi-file changes with explicit acceptance criteria and verification commands. The default profile.",
    tools: [],
    toolsLabel: "all session tools",
    guidance: "",
  },
];

export const DEFAULT_SUBAGENT_PROFILE = "worker";

export function getSubagentProfile(name?: string): SubagentProfile | undefined {
  return SUBAGENT_PROFILES.find((profile) => profile.name === name);
}

/** Static catalog text for the delegate_task tool description. Model resolution stays dynamic (session config), so it is not baked in here. */
export function formatSubagentCatalog(): string {
  return SUBAGENT_PROFILES.map(
    (profile) => `- ${profile.name} (tools: ${profile.toolsLabel}): ${profile.description}`,
  ).join("\n");
}

export interface DelegationReport {
  workerId: string;
  agent?: string;
  title: string;
  model: string;
  status: DelegationOutcomeStatus | DelegationRunStatus;
  turn: number;
  maxReworkRounds: number;
  summary: string;
  /** Path:line evidence supporting the summary (capped), returned to the Lead. */
  evidence?: string;
  /** Managed file holding the Worker's full report when it exceeded the inline evidence cap or carried prose the summary/evidence omitted. */
  reportPath?: string;
  /** Directory the Worker ran in, present only when it differs from the session cwd. */
  cwd?: string;
  changedFiles: string[];
  /**
   * Write/edit targets the host saw the Worker call, independent of what it reports.
   * Present whenever such calls happened, so an interrupted delegation still names them.
   */
  observedFiles?: string[];
  verification: string;
  question?: string;
  tokens: number;
  elapsedMs: number;
  steps: DelegationStep[];
  brief?: string;
  /** Latest short assistant note emitted by the Worker (excluding <handoff> blocks). */
  latestNote?: string;
}

export function isMultiAgentToolName(name: string): boolean {
  return name === DELEGATE_TASK_TOOL_NAME;
}

/** Runtime type guard for DelegationReport; returns undefined for empty/aborted details (e.g. `{}`). */
export function readDelegationReport(value: unknown): DelegationReport | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<DelegationReport>;
  if (typeof candidate.workerId !== "string" || !Array.isArray(candidate.steps)) return undefined;
  const latestNote =
    typeof candidate.latestNote === "string" && candidate.latestNote.trim() ? candidate.latestNote.trim() : undefined;
  const evidence = typeof candidate.evidence === "string" && candidate.evidence.trim() ? candidate.evidence : undefined;
  const reportPath =
    typeof candidate.reportPath === "string" && candidate.reportPath.trim() ? candidate.reportPath : undefined;
  const cwd = typeof candidate.cwd === "string" && candidate.cwd.trim() ? candidate.cwd : undefined;
  const observedFiles = Array.isArray(candidate.observedFiles)
    ? candidate.observedFiles.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : undefined;
  return {
    ...candidate,
    changedFiles: Array.isArray(candidate.changedFiles) ? candidate.changedFiles : [],
    summary: typeof candidate.summary === "string" ? candidate.summary : "",
    ...(evidence ? { evidence } : {}),
    ...(reportPath ? { reportPath } : {}),
    ...(cwd ? { cwd } : {}),
    ...(observedFiles?.length ? { observedFiles } : {}),
    verification: typeof candidate.verification === "string" ? candidate.verification : "",
    tokens: typeof candidate.tokens === "number" ? candidate.tokens : 0,
    elapsedMs: typeof candidate.elapsedMs === "number" ? candidate.elapsedMs : 0,
    ...(latestNote ? { latestNote } : {}),
  } as DelegationReport;
}
