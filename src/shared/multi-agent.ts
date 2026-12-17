export const DELEGATE_TASK_TOOL_NAME = "delegate_task";
export const MULTI_AGENT_COMMAND_NAME = "delegate";
export const MULTI_AGENT_CUSTOM_TYPE = "pi-desktop-multi-agent";

export type DelegationRunStatus = "running" | "reworking" | "waiting_user" | "done" | "failed";
export type DelegationOutcomeStatus = "done" | "needs_input" | "failed";

export interface DelegationStep {
  tool: string;
  text: string;
  state: "run" | "ok" | "err";
  turn: number;
}

export interface DelegationReport {
  workerId: string;
  title: string;
  model: string;
  status: DelegationOutcomeStatus | DelegationRunStatus;
  turn: number;
  maxReworkRounds: number;
  summary: string;
  changedFiles: string[];
  verification: string;
  question?: string;
  tokens: number;
  elapsedMs: number;
  steps: DelegationStep[];
  brief?: string;
}

export function isMultiAgentToolName(name: string): boolean {
  return name === DELEGATE_TASK_TOOL_NAME;
}

/** Runtime type guard for DelegationReport; returns undefined for empty/aborted details (e.g. `{}`). */
export function readDelegationReport(value: unknown): DelegationReport | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<DelegationReport>;
  if (typeof candidate.workerId !== "string" || !Array.isArray(candidate.steps)) return undefined;
  return {
    ...candidate,
    changedFiles: Array.isArray(candidate.changedFiles) ? candidate.changedFiles : [],
    summary: typeof candidate.summary === "string" ? candidate.summary : "",
    verification: typeof candidate.verification === "string" ? candidate.verification : "",
    tokens: typeof candidate.tokens === "number" ? candidate.tokens : 0,
    elapsedMs: typeof candidate.elapsedMs === "number" ? candidate.elapsedMs : 0,
  } as DelegationReport;
}
