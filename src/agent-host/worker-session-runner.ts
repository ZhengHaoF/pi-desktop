import {
  AgentSession,
  createAgentSessionFromServices,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type { ModelReference, MultiAgentConfig } from "../contract/model-settings";
import { AI_FEEDBACK_TOOL_NAME } from "../shared/ai-feedback";
import {
  DELEGATE_TASK_TOOL_NAME,
  DEFAULT_SUBAGENT_PROFILE,
  SUBAGENT_PROFILES,
  getSubagentProfile,
  type DelegationOutcomeStatus,
  type DelegationReport,
  type DelegationStep,
} from "../shared/multi-agent";
import { toolActionInput } from "../shared/tool-action-input";
import { excludedPiTools } from "../shared/pi-tool-policy";
import type { AgentSessionLike } from "../shared/pi-types";
import { HANDOFF_TAG_RE, stripWorkerHandoff, tryParseHandoffJson } from "../shared/worker-handoff";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Usage as PiAiUsage } from "@earendil-works/pi-ai";
import type { Usage } from "../shared/types";
import { desktopDataRoot } from "./desktop-data-root";
import { createDesktopAgentSessionServices } from "./desktop-session-services";
import { createDesktopSessionTools } from "./desktop-session-tools";
import { retiredRadiusSelection } from "./radius-retirement";
import { disposeSdkSession } from "./session-dispose";
import { scheduleAbortedTurnOmission } from "./aborted-turn-omission";
import { SessionExecutionHistory } from "./session-execution-history";
import { installRetryClassification } from "./session-retry-classification";
import { getAgentSessionSource, setAgentSessionSource } from "./session-source";
import {
  DEFAULT_SESSION_STOP_TIMING,
  installToolCancellation,
  type SessionStopTiming,
} from "./session-tool-cancellation";
import { SessionToolPolicy } from "./session-tool-policy";
import { getGlobalDisabledTools } from "./tool-permission-settings";
import type { ToolchainRuntime } from "./toolchain-runtime";

const EXCLUDED_WORKER_TOOLS = new Set([DELEGATE_TASK_TOOL_NAME, "ask_question", "goal_report", AI_FEEDBACK_TOOL_NAME]);

/**
 * Strip globally disabled tools from a Worker's inherited tool list so they never
 * reach its declarations. Fails closed (no tools) when the deny list is unreadable,
 * matching SessionToolPolicy.isGloballyDisabled; execution-time deny checks in the
 * Worker's policy remain as defense-in-depth.
 */
function withoutGloballyDisabledTools(names: readonly string[]): string[] {
  let disabled: readonly string[];
  try {
    disabled = getGlobalDisabledTools();
  } catch {
    return [];
  }
  if (disabled.length === 0) return [...names];
  const disabledSet = new Set(disabled);
  return names.filter((name) => !disabledSet.has(name));
}
/**
 * A Worker's own stop budget, derived from the parent session's tool cancellation grace
 * (`DEFAULT_SESSION_STOP_TIMING.toolGraceMs`, 10s). The parent wraps delegate_task in a
 * cancellation wrapper and records an unknown outcome once that grace expires, so the
 * Worker must stop and the runner must report inside it — never a literal that can drift.
 */
export const WORKER_STOP_BUDGET_MS = Math.max(1_000, DEFAULT_SESSION_STOP_TIMING.toolGraceMs - 2_000);
const WORKER_TOOL_GRACE_MS = Math.max(250, Math.min(5_000, WORKER_STOP_BUDGET_MS - 3_000));
export const WORKER_STOP_TIMING: SessionStopTiming = Object.freeze({
  abortResponseMs: Math.min(DEFAULT_SESSION_STOP_TIMING.abortResponseMs, WORKER_STOP_BUDGET_MS),
  toolGraceMs: WORKER_TOOL_GRACE_MS,
  nestedToolGraceMs: Math.max(125, Math.floor(WORKER_TOOL_GRACE_MS * 0.6)),
  modelGraceMs: Math.max(125, Math.floor(WORKER_TOOL_GRACE_MS * 0.2)),
});
/**
 * Ephemeral Worker execution-history journals live under the OS temp directory and are
 * removed when the Worker handle disposes; this is separate from the persisted Worker
 * conversation JSONL under `<desktopDataRoot>/worker-sessions/<parent>/`.
 */
const WORKER_HISTORY_ROOT = path.join(tmpdir(), "pi-desktop-worker-history");
const WORKER_STOP_TIMEOUT = "WORKER_STOP_TIMEOUT";
const MAX_REPORT_STEPS = 40;
/** Hard ceiling for retained write/edit steps; read-only steps are trimmed first. */
const MAX_MUTATING_STEPS = 200;
/** Tools whose target path is the only host-side record of what the Worker changed. */
const MUTATING_TOOL_NAMES = new Set(["write", "edit"]);
export const MAX_EVIDENCE_CHARS = 6000;

// The handoff tag regex, strip helper, and JSON payload parsing live in
// `shared/worker-handoff.ts` (also used by the renderer's handoff card);
// `parseWorkerHandoff` below keeps its original semantics on top of them.
export { stripWorkerHandoff };

/** The path a write/edit call targets, or undefined for any other tool or malformed args. */
function mutatingTarget(toolName: string, args: unknown): string | undefined {
  if (!MUTATING_TOOL_NAMES.has(toolName) || !args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  const target = record.path ?? record.file_path;
  return typeof target === "string" && target.trim() ? target.trim() : undefined;
}

/**
 * Keep the report bounded without losing the record of what the Worker changed:
 * read-only steps are dropped first, and mutating steps are only dropped once
 * they alone exceed the hard ceiling.
 */
function trimReportSteps(steps: DelegationStep[]): void {
  if (steps.length <= MAX_REPORT_STEPS) return;
  // Read-only steps are always sacrificed first: settled reads, then pending ones.
  const settledRead = steps.findIndex((step) => !MUTATING_TOOL_NAMES.has(step.tool) && step.state !== "run");
  const read = settledRead >= 0 ? settledRead : steps.findIndex((step) => !MUTATING_TOOL_NAMES.has(step.tool));
  if (read >= 0) {
    steps.splice(read, 1);
    return;
  }
  // Only mutating steps remain: keep them all up to their own ceiling, then drop the oldest.
  if (steps.length > MAX_MUTATING_STEPS) steps.shift();
}

/** Resolves once the signal aborts; never settles when the signal never aborts. */
function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * Wait for an operation to settle, giving up after `budgetMs`. Never rejects, and
 * reports whether the operation actually settled.
 */
async function settleWithin(operation: Promise<unknown>, budgetMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), budgetMs);
  });
  try {
    return await Promise.race([
      operation.then(
        () => true,
        () => true,
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How a Worker's newest assistant message ended, as the provider reported it.
 *
 * `stopReason: "error"` means the model stream itself failed (for example
 * "Upstream response stream ended before completion"), so whatever text arrived
 * is a fragment cut off mid-turn and never a finished report.
 */
export interface WorkerFinalTurn {
  /** Provider stop reason of the newest assistant message ("stop", "error", "length"…). */
  stopReason?: string;
  /** Provider error text when that message ended in `error`. */
  errorMessage?: string;
  /**
   * Whether that newest message carried assistant text of its own. When false, the
   * text handed to `parseWorkerHandoff` came from an earlier message of the same run
   * and must not be presented as this turn's partial output.
   */
  hasText: boolean;
}

export interface WorkerSessionHandle {
  prompt: (text: string) => Promise<void>;
  abort: () => Promise<void>;
  subscribe: (listener: (event: WorkerAgentEvent) => void) => () => void;
  getLastAssistantText: () => string;
  /** Outcome of the newest assistant message; omitted handles never report a failed turn. */
  getFinalAssistantTurn?: () => WorkerFinalTurn | undefined;
  dispose: () => Promise<void>;
  getSessionFile?: () => string | undefined;
}

export type WorkerAgentEvent =
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args?: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; partialResult?: unknown }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; isError?: boolean }
  | {
      type: "message_end";
      message?: {
        role?: string;
        provider?: string;
        model?: string;
        usage?: Usage;
        content?: unknown;
        stopReason?: string;
        errorMessage?: string;
      };
    };

export interface WorkerTaskInput {
  parentSessionId: string;
  parentSessionManager: SessionManager;
  cwd: string;
  agentDir?: string;
  modelRegistry: ModelRegistry;
  config: MultiAgentConfig;
  parentActiveTools: string[];
  parentProjectTrusted: boolean;
  title: string;
  task: string;
  constraints?: string;
  acceptanceCriteria?: string[];
  workerId?: string;
  /** Parent toolCallId of the delegate_task invocation, used to key live snapshots for state recovery. */
  toolCallId?: string;
  /** Subagent profile name; omitted means the default profile (or the existing worker's profile on continuation). */
  agent?: string;
  /** Absolute directory the Worker runs in. Omitted means the session cwd; rejected on continuation when it differs from the Worker's directory. */
  workerCwd?: string;
  signal?: AbortSignal;
  onUpdate?: (report: DelegationReport) => void;
  onUsage?: (provider: string, model: string, usage: PiAiUsage, note: string) => void;
}

/**
 * What the Worker's last turn ended as. `interrupted` is host-side only (it never
 * appears in a Worker handoff) and marks a turn whose stop was requested, so the
 * next delegation resumes that same work instead of counting as a rework round.
 */
type WorkerLastStatus = DelegationOutcomeStatus | "interrupted";

interface WorkerRecord {
  workerId: string;
  cwd: string;
  agent: string;
  modelKey: string;
  handle: WorkerSessionHandle;
  reworkCount: number;
  turnCount: number;
  lastStatus: WorkerLastStatus;
  totalTokens: number;
  sessionFile?: string;
  liveToolCallId?: string;
  liveReport?: DelegationReport;
  liveStartedAt?: number;
  /** Settles when the in-flight prompt ends; stays set if an interrupted run gave up waiting, blocking concurrent resumes. */
  unsettledRun?: Promise<unknown>;
}

export type WorkerFactory = (params: {
  cwd: string;
  agentDir: string;
  modelRegistry: ModelRegistry;
  workerRef: ModelReference;
  allowedTools: string[];
  parentSource: "local" | "channel";
  parentProjectTrusted: boolean;
  systemPromptExtra?: string;
  sessionDir?: string;
  sessionFile?: string;
}) => Promise<WorkerSessionHandle>;

function truncateText(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return toolName;
  const record = args as Record<string, unknown>;
  const description = record.description;
  if (typeof description === "string" && description.trim()) return truncateText(description.trim(), 96);
  const pathVal = record.path ?? record.file_path ?? record.target ?? record.directory;
  if (typeof pathVal === "string" && pathVal.trim()) return `${toolName} ${pathVal.trim()}`;
  const command = record.command;
  if (typeof command === "string" && command.trim()) {
    return truncateText(command.trim(), 72);
  }
  const pattern = record.pattern ?? record.query;
  if (typeof pattern === "string" && pattern.trim()) return `${toolName} "${pattern.trim()}"`;
  return toolName;
}

function extractLatestWorkerNote(content: unknown): string {
  const cleaned = extractTextFromMessageContent(content).replace(HANDOFF_TAG_RE, "").trim();
  if (!cleaned) return "";
  const firstLine = cleaned
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .find(Boolean);
  return firstLine ? truncateText(firstLine, 96) : "";
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block && typeof block === "object" && (block as { type?: unknown }).type === "text"
        ? [String((block as { text?: unknown }).text ?? "")]
        : [],
    )
    .join("\n")
    .trim();
}

/**
 * How one assistant `message_end` payload ended. Returns undefined for any other
 * message kind, so a handler can overwrite its tracked turn only on real assistant
 * messages — the newest one decides what the Worker's turn actually delivered.
 */
export function assistantTurnOutcome(
  message: Extract<WorkerAgentEvent, { type: "message_end" }>["message"],
): WorkerFinalTurn | undefined {
  if (!message || message.role !== "assistant") return undefined;
  return {
    ...(typeof message.stopReason === "string" ? { stopReason: message.stopReason } : {}),
    ...(typeof message.errorMessage === "string" ? { errorMessage: message.errorMessage } : {}),
    hasText: extractTextFromMessageContent(message.content).length > 0,
  };
}

function truncateEvidence(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_EVIDENCE_CHARS
    ? `${trimmed.slice(0, MAX_EVIDENCE_CHARS)}\n… (evidence truncated)`
    : trimmed;
}

export interface WorkerHandoff {
  status: DelegationOutcomeStatus;
  summary: string;
  evidence: string;
  /** Untruncated full report: stripped prose when non-empty, otherwise the untruncated parsed evidence. */
  fullReport: string;
  changedFiles: string[];
  verification: string;
  question?: string;
}

/** A path segment safe for delegate-reports directories: no separators, no traversal. */
function sanitizeReportPathSegment(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, "_");
  return sanitized && sanitized !== "." && sanitized !== ".." ? sanitized : "_";
}

/**
 * Whether the inline summary/evidence already carry the full report. A spill is
 * warranted when the full report was truncated for the Lead, or when distinct
 * prose (fullReport) is neither the summary nor contained in the evidence.
 * When prose is empty fullReport is the raw evidence, so a short inline report
 * has fullReport === evidence and needs no file.
 */
function shouldPreserveFullReport(handoff: WorkerHandoff): boolean {
  const { fullReport, summary, evidence } = handoff;
  if (!fullReport) return false;
  if (fullReport.length > MAX_EVIDENCE_CHARS) return true;
  if (evidence.endsWith("… (evidence truncated)")) return true;
  if (fullReport === summary) return false;
  if (evidence.includes(fullReport)) return false;
  return fullReport !== evidence;
}

/**
 * Best-effort spill of the full report under the desktop data root so the Lead
 * can read it back with offset/limit. Never throws: a write failure must not
 * fail the delegation, and reports are kept for later inspection.
 */
function writeDelegateReportFile(input: {
  parentSessionId: string;
  workerId: string;
  turn: number;
  fullReport: string;
}): string | undefined {
  try {
    const dir = path.join(desktopDataRoot(), "delegate-reports", sanitizeReportPathSegment(input.parentSessionId));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const reportPath = path.join(dir, `${sanitizeReportPathSegment(input.workerId)}-turn-${input.turn}.md`);
    writeFileSync(reportPath, input.fullReport, { encoding: "utf8", mode: 0o600 });
    return reportPath;
  } catch {
    return undefined;
  }
}

/**
 * Persisted Worker metadata under `<desktopDataRoot>/worker-sessions/<parent>/index.json`.
 * The conversation JSONL itself lives in the same directory (via SessionManager), so a
 * Worker survives `disposeParent()` and agent-host restarts: its id (seq), profile,
 * directory, model, rework/turn counters, status and token total are restorable here.
 */
interface PersistedWorkerRecord {
  workerId: string;
  cwd: string;
  agent: string;
  modelKey: string;
  reworkCount: number;
  turnCount: number;
  lastStatus: WorkerLastStatus;
  totalTokens: number;
  sessionFile?: string;
}

interface PersistedWorkerIndex {
  version: 1;
  seq: number;
  workers: Record<string, PersistedWorkerRecord>;
}

let workerIndexTmpCounter = 0;

/** Directory holding one parent session's persisted Workers; resolved dynamically so tests can isolate via PI_DESKTOP_USER_DATA. */
function workerSessionsDir(parentSessionId: string): string {
  return path.join(desktopDataRoot(), "worker-sessions", sanitizeReportPathSegment(parentSessionId));
}

function emptyWorkerIndex(): PersistedWorkerIndex {
  return { version: 1, seq: 0, workers: {} };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parsePersistedWorkerRecord(value: unknown): PersistedWorkerRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.workerId !== "string" ||
    !record.workerId ||
    typeof record.cwd !== "string" ||
    !record.cwd ||
    typeof record.agent !== "string" ||
    !record.agent ||
    typeof record.modelKey !== "string" ||
    !record.modelKey ||
    !isFiniteNumber(record.reworkCount) ||
    !isFiniteNumber(record.turnCount) ||
    !isFiniteNumber(record.totalTokens) ||
    typeof record.lastStatus !== "string" ||
    !record.lastStatus
  ) {
    return undefined;
  }
  return {
    workerId: record.workerId,
    cwd: record.cwd,
    agent: record.agent,
    modelKey: record.modelKey,
    reworkCount: record.reworkCount,
    turnCount: record.turnCount,
    lastStatus: record.lastStatus as WorkerLastStatus,
    totalTokens: record.totalTokens,
    ...(typeof record.sessionFile === "string" && record.sessionFile ? { sessionFile: record.sessionFile } : {}),
  };
}

/**
 * Load the persisted index for a parent. Never throws: a missing, corrupt or
 * unwritable index degrades to an empty index so unrelated sessions keep working
 * (seq collision safety then relies on the in-memory counter for this process).
 */
function loadWorkerIndex(parentSessionId: string): PersistedWorkerIndex {
  try {
    const raw = readFileSync(path.join(workerSessionsDir(parentSessionId), "index.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return emptyWorkerIndex();
    const seq = isFiniteNumber(parsed.seq) ? Math.max(0, Math.floor(parsed.seq)) : 0;
    const workers: Record<string, PersistedWorkerRecord> = {};
    if (parsed.workers && typeof parsed.workers === "object") {
      for (const entry of Object.values(parsed.workers as Record<string, unknown>)) {
        const record = parsePersistedWorkerRecord(entry);
        if (record) workers[record.workerId] = record;
      }
    }
    return { version: 1, seq, workers };
  } catch {
    return emptyWorkerIndex();
  }
}

/** Atomically replace `index.json` (temp file + rename, mode 0o600). Never throws. */
function saveWorkerIndex(parentSessionId: string, index: PersistedWorkerIndex): void {
  let tmpFile: string | undefined;
  try {
    const dir = workerSessionsDir(parentSessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    workerIndexTmpCounter += 1;
    tmpFile = path.join(dir, `index.json.tmp-${process.pid}-${Date.now()}-${workerIndexTmpCounter}`);
    writeFileSync(tmpFile, JSON.stringify(index, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmpFile, path.join(dir, "index.json"));
    tmpFile = undefined;
  } catch {
    // Best-effort persistence: never fail a delegation because the index could not be written.
    if (tmpFile) {
      try {
        rmSync(tmpFile, { force: true });
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
}

function sameDirectory(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function resolveWorkerDir(requested: string | undefined, fallback: string): string {
  if (requested === undefined) return path.resolve(fallback);
  if (!path.isAbsolute(requested)) {
    throw new Error(`WORKER_CWD_INVALID: Worker cwd must be an absolute directory: ${requested}`);
  }
  const resolved = path.resolve(requested);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(resolved);
  } catch {
    throw new Error(`WORKER_CWD_INVALID: Worker cwd does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) throw new Error(`WORKER_CWD_INVALID: Worker cwd is not a directory: ${resolved}`);
  return resolved;
}

/** Reason text for a failed turn when the provider supplied no error message. */
const UNKNOWN_TURN_FAILURE = "the model stream ended in an error";

/** Summary for a turn that ended in `error`, quoting the provider's exact error text. */
function failedTurnSummary(finalTurn: WorkerFinalTurn, hasPartialText: boolean): string {
  const detail = finalTurn.errorMessage?.trim() || UNKNOWN_TURN_FAILURE;
  return hasPartialText
    ? `Worker turn failed before it produced a complete <handoff> block: ${detail}. The partial assistant text is kept as evidence and may be cut off mid-response, so do not treat it as a finished report.`
    : `Worker turn failed before it produced a report: ${detail}.`;
}

/**
 * Classify a Worker's final assistant text as a delegation outcome.
 *
 * `finalTurn` carries how that text's turn ended. It is optional so callers that
 * only have text (and fake handles in tests) keep the historical behaviour.
 */
export function parseWorkerHandoff(rawText: string, finalTurn?: WorkerFinalTurn): WorkerHandoff {
  const prose = stripWorkerHandoff(rawText);
  const match = HANDOFF_TAG_RE.exec(rawText);
  if (match?.[1]) {
    const parsedJson = tryParseHandoffJson(match[1]);
    // A JSON `null` payload threw on property access in the original
    // try/catch and fell back to prose; keep that fallback for null.
    if (parsedJson.ok && parsedJson.value !== null && parsedJson.value !== undefined) {
      const parsed = parsedJson.value as Record<string, unknown>;
      const status: DelegationOutcomeStatus =
        parsed.status === "needs_input" || parsed.status === "failed" ? parsed.status : "done";
      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : prose || "Worker finished.";
      const parsedEvidence =
        typeof parsed.evidence === "string" && parsed.evidence.trim() ? parsed.evidence.trim() : "";
      const evidence = parsedEvidence ? truncateEvidence(parsedEvidence) : truncateEvidence(prose);
      // Preserve the untruncated report for spill-to-file: the prose before
      // <handoff> when present, otherwise the raw parsed evidence.
      const fullReport = prose || parsedEvidence || "";
      const changedFiles = Array.isArray(parsed.changedFiles)
        ? parsed.changedFiles.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : [];
      const verification = typeof parsed.verification === "string" ? parsed.verification.trim() : "";
      const question =
        typeof parsed.question === "string" && parsed.question.trim() ? parsed.question.trim() : undefined;
      return {
        status,
        summary,
        evidence,
        fullReport,
        changedFiles,
        verification,
        ...(question ? { question } : {}),
      };
      // Fall back to plain prose if JSON inside <handoff> was malformed.
    }
  }
  // A turn whose stream failed before closing a <handoff> block produced a truncated
  // fragment, not a report. Calling that `done` handed the Lead a silent false success
  // (a real handoff reported "done" with text ending mid-word at "→ the ab").
  //
  // A *complete* <handoff> block is still authoritative and was returned above: the
  // payload arrived whole, so only the stream ending after it failed, and the Worker's
  // own report stands. An unterminated/partial block never reaches here as a handoff
  // (HANDOFF_TAG_RE requires the closing tag), so it fails as a truncated turn.
  // `aborted`/`length` keep their previous behaviour: a Worker stop requested by the
  // Lead surfaces as `interrupted` through the runner's abort path, and widening this
  // to every non-`stop` reason would reclassify cases outside this bug.
  if (finalTurn?.stopReason === "error") {
    // Only the failing message's own text is partial output; with none, the text in
    // hand belongs to an earlier message and must not pass as this turn's evidence.
    const partial = finalTurn.hasText ? prose : "";
    return {
      status: "failed",
      summary: failedTurnSummary(finalTurn, Boolean(partial)),
      evidence: truncateEvidence(partial),
      fullReport: partial,
      changedFiles: [],
      verification: "",
    };
  }
  // No usable handoff and no prose: the Worker ended without reporting anything.
  // Treating that as done would hand the Lead a silent false success.
  if (!prose) {
    return {
      status: "failed",
      summary: "Worker ended without a final report: no assistant text and no complete <handoff> block.",
      evidence: "",
      fullReport: "",
      changedFiles: [],
      verification: "",
    };
  }
  return {
    status: "done",
    summary: prose,
    evidence: truncateEvidence(prose),
    fullReport: prose,
    changedFiles: [],
    verification: "",
  };
}

export function buildWorkerInitialPrompt(input: WorkerTaskInput): string {
  const sections = [`Task Title: ${input.title}`, `Task Instructions:\n${input.task}`];
  if (input.constraints?.trim()) sections.push(`Constraints:\n${input.constraints.trim()}`);
  if (input.acceptanceCriteria?.length) {
    sections.push(`Acceptance Criteria:\n${input.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}`);
  }
  sections.push(
    [
      "Execution rules:",
      "- Execute the task thoroughly using your workspace tools and verify changes with tests/checks whenever applicable.",
      "- Do NOT ask the user directly. If you hit an ambiguity or design choice that genuinely requires a user or Lead decision, stop and report status 'needs_input' with the concrete options in 'question'.",
      '- End your final reply with a single <handoff>{"status":"done"|"needs_input"|"failed","summary":"...","evidence":"path:line evidence supporting the summary (required for explorer/reviewer; keep concise)","changedFiles":["..."],"verification":"...","question":"optional"}</handoff> JSON block.',
    ].join("\n"),
  );
  return sections.join("\n\n");
}

export function buildWorkerFollowUpPrompt(
  input: WorkerTaskInput,
  resumeMode: "needs_input" | "interrupted" | "rework",
): string {
  const header =
    resumeMode === "needs_input"
      ? "Continuing with clarification / decision from Lead AI:"
      : resumeMode === "interrupted"
        ? "Resuming an interrupted run (your previous turn was stopped before you reported; first re-check the files you had already written, then finish the task and re-verify):"
        : "Follow-up / rework request from Lead AI (address all items and re-verify):";
  const parts = [header, input.task];
  if (input.acceptanceCriteria?.length) {
    parts.push(`Acceptance Criteria:\n${input.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}`);
  }
  parts.push(
    'Remember to end with <handoff>{"status":"done"|"needs_input"|"failed","summary":"...","evidence":"path:line evidence supporting the summary","changedFiles":["..."],"verification":"...","question":"optional"}</handoff>.',
  );
  return parts.join("\n\n");
}

export async function createSdkWorkerHandle(params: {
  cwd: string;
  agentDir: string;
  modelRegistry: ModelRegistry;
  workerRef: ModelReference;
  allowedTools: string[];
  parentSource: "local" | "channel";
  parentProjectTrusted: boolean;
  toolchainRuntime?: ToolchainRuntime;
  systemPromptExtra?: string;
  sessionDir?: string;
  sessionFile?: string;
  onSessionCreated?: (session: AgentSession) => void;
}): Promise<WorkerSessionHandle> {
  const precheckModel = params.modelRegistry.find(params.workerRef.provider, params.workerRef.modelId);
  if (
    !precheckModel ||
    retiredRadiusSelection(params.workerRef, () => precheckModel) ||
    precheckModel.api === "pi-virtual"
  ) {
    throw new Error(
      `WORKER_MODEL_UNAVAILABLE: Worker model ${params.workerRef.provider}/${params.workerRef.modelId} is unavailable. Review Multi-Agent settings.`,
    );
  }
  // Persisted Workers reopen their conversation JSONL under the parent's
  // worker-sessions directory; without a sessionDir (direct/test callers) the
  // Worker stays in-memory as before.
  let workerManager: SessionManager;
  if (params.sessionFile) {
    workerManager = SessionManager.open(params.sessionFile, params.sessionDir);
  } else if (params.sessionDir) {
    mkdirSync(params.sessionDir, { recursive: true, mode: 0o700 });
    workerManager = SessionManager.create(params.cwd, params.sessionDir);
  } else {
    workerManager = SessionManager.inMemory(params.cwd);
  }
  setAgentSessionSource(workerManager, params.parentSource);
  const workerPolicy = new SessionToolPolicy(workerManager, params.allowedTools);
  workerPolicy.setGlobalDisabledTools(getGlobalDisabledTools);
  const workerHistory = new SessionExecutionHistory(workerManager, WORKER_HISTORY_ROOT);
  await workerHistory.recover();
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
  settingsManager.setProjectTrusted?.(params.parentProjectTrusted);

  const workerPromptExtension = {
    name: "pi-desktop-worker-role",
    hidden: true,
    factory(pi: {
      on: (ev: "before_agent_start", fn: (e: { systemPrompt: string }) => { systemPrompt: string }) => void;
    }) {
      pi.on("before_agent_start", (event) => ({
        systemPrompt: [
          event.systemPrompt,
          "<pi-desktop-worker>",
          "You are the Worker AI operating inside an isolated sub-session for a Lead AI.",
          "Focus on accurate research, edits, and verification in the workspace. Never claim a command or test passed unless you actually ran it and observed it pass.",
          "</pi-desktop-worker>",
          ...(params.systemPromptExtra ? [params.systemPromptExtra] : []),
        ]
          .filter(Boolean)
          .join("\n\n"),
      }));
    },
  };

  // Let Desktop services build a real ModelRuntime (never pass ModelRegistry,
  // which lacks checkAuth and causes `this._modelRuntime.checkAuth is not a function`).
  const services = await createDesktopAgentSessionServices(
    {
      cwd: params.cwd,
      agentDir: params.agentDir,
      settingsManager,
      resourceLoaderOptions: {
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [workerPolicy.extension(), workerHistory.extension(), workerPromptExtension as never],
      },
    },
    { project: false, sessionManager: workerManager },
  );

  const model = services.modelRuntime.getModel(params.workerRef.provider, params.workerRef.modelId) ?? precheckModel;
  if (!model || retiredRadiusSelection(params.workerRef, () => model) || model.api === "pi-virtual") {
    throw new Error(
      `WORKER_MODEL_UNAVAILABLE: Worker model ${params.workerRef.provider}/${params.workerRef.modelId} is unavailable. Review Multi-Agent settings.`,
    );
  }

  const desktopTools = await createDesktopSessionTools(
    params.cwd,
    workerManager,
    services.settingsManager,
    workerHistory,
    params.toolchainRuntime ? { runtime: params.toolchainRuntime } : undefined,
  );

  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: workerManager,
    model,
    customTools: desktopTools.customTools,
    excludeTools: [...excludedPiTools(process.platform), ...EXCLUDED_WORKER_TOOLS],
  });
  // Without this a Worker tool that ignores its signal keeps running after the Lead has
  // already been told the delegation stopped, so the two race over the same workspace.
  if (session instanceof AgentSession) {
    installRetryClassification(session);
    installToolCancellation(session, WORKER_STOP_TIMING);
  }

  const cleanupCallbacks: Array<() => void> = [];
  desktopTools.attach(
    {
      setToolchainSummary() {},
      onDestroy(cb: () => void) {
        cleanupCallbacks.push(cb);
      },
    } as never,
    workerPolicy,
  );
  workerPolicy.bind(session as unknown as AgentSessionLike);
  const available = new Set(session.getAllTools().map((tool) => tool.name));
  const active = withoutGloballyDisabledTools(
    params.allowedTools.filter((name) => available.has(name) && !EXCLUDED_WORKER_TOOLS.has(name)),
  );
  session.setActiveToolsByName(active);
  await session.bindExtensions({ mode: "rpc" });
  // session_start may activate extension-registered tools; reassert the filtered set
  // so globally disabled tools stay out of the Worker's declarations.
  session.setActiveToolsByName(active);

  let lastAssistantText = "";
  let finalAssistantTurn: WorkerFinalTurn | undefined;
  let alive = true;
  const inner = session as unknown as AgentSession;
  params.onSessionCreated?.(inner);
  const unsubTracker = inner.subscribe((event) => {
    const ev = event as WorkerAgentEvent;
    if (ev.type === "message_end") {
      // An interrupted turn leaves an empty aborted assistant message in the Worker's
      // context; omit it so a later resume does not re-deliver the previous conclusion.
      scheduleAbortedTurnOmission(inner, ev.message, () => alive);
      if (ev.message?.role === "assistant") {
        const text = extractTextFromMessageContent(ev.message.content);
        // The newest assistant message decides the turn: an attempt pi retried after a
        // provider error is overwritten by the attempt that actually finished, so only a
        // failure that ends the run is reported as one.
        finalAssistantTurn = assistantTurnOutcome(ev.message);
        if (text) lastAssistantText = text;
      }
    }
  });

  return {
    prompt: async (text: string) => {
      lastAssistantText = "";
      finalAssistantTurn = undefined;
      await inner.prompt(text, { source: "rpc" });
    },
    abort: async () => {
      await inner.abort();
    },
    subscribe: (listener) => inner.subscribe((event) => listener(event as WorkerAgentEvent)),
    getLastAssistantText: () => lastAssistantText,
    getFinalAssistantTurn: () => finalAssistantTurn,
    getSessionFile: () => workerManager.getSessionFile(),
    dispose: async () => {
      alive = false;
      unsubTracker();
      for (const cleanup of cleanupCallbacks) cleanup();
      await disposeSdkSession(
        inner as unknown as AgentSessionLike,
        { abort: true, reason: "worker teardown" },
        undefined,
        () => workerHistory.flush(),
      );
      // The ephemeral execution history (under WORKER_HISTORY_ROOT) is removed here;
      // the persisted conversation JSONL under worker-sessions/ is NOT touched, so
      // the Worker can be lazily restored after disposeParent() or a host restart.
      await workerHistory.store.remove().catch(() => undefined);
    },
  };
}

export class WorkerSessionRunner {
  private readonly workersByParent = new Map<string, Map<string, WorkerRecord>>();
  private readonly seqByParent = new Map<string, number>();
  private readonly workerLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly createWorker: WorkerFactory = createSdkWorkerHandle) {}

  private parentMap(parentSessionId: string): Map<string, WorkerRecord> {
    let map = this.workersByParent.get(parentSessionId);
    if (!map) {
      map = new Map();
      this.workersByParent.set(parentSessionId, map);
    }
    return map;
  }

  /** Persist one Worker's metadata (and the parent seq high-water mark) to index.json. Never throws. */
  private persistWorkerRecord(parentSessionId: string, record: WorkerRecord): void {
    const sessionFile = record.handle.getSessionFile?.() ?? record.sessionFile;
    if (sessionFile) record.sessionFile = sessionFile;
    const index = loadWorkerIndex(parentSessionId);
    const inMemorySeq = this.seqByParent.get(parentSessionId) ?? 0;
    if (inMemorySeq > index.seq) index.seq = inMemorySeq;
    index.workers[record.workerId] = {
      workerId: record.workerId,
      cwd: record.cwd,
      agent: record.agent,
      modelKey: record.modelKey,
      reworkCount: record.reworkCount,
      turnCount: record.turnCount,
      lastStatus: record.lastStatus,
      totalTokens: record.totalTokens,
      ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
    };
    saveWorkerIndex(parentSessionId, index);
  }

  private runWithWorkerLock<T>(parentSessionId: string, workerId: string, fn: () => Promise<T>): Promise<T> {
    const key = `${parentSessionId}:${workerId}`;
    const prev = this.workerLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.workerLocks.set(key, settled);
    void settled.finally(() => {
      if (this.workerLocks.get(key) === settled) this.workerLocks.delete(key);
    });
    return run;
  }

  async runTask(input: WorkerTaskInput): Promise<DelegationReport> {
    if (input.workerId) {
      return this.runWithWorkerLock(input.parentSessionId, input.workerId, () => this.executeTask(input));
    }
    return this.executeTask(input);
  }

  /** Latest live snapshot per running delegation, keyed by the parent toolCallId. */
  getLiveReports(parentSessionId: string): { toolCallId: string; report: DelegationReport }[] {
    const workers = this.workersByParent.get(parentSessionId);
    if (!workers) return [];
    const reports: { toolCallId: string; report: DelegationReport }[] = [];
    for (const record of workers.values()) {
      if (record.liveToolCallId && record.liveReport) {
        // Snapshots only rebuild on Worker activity; recompute elapsed at read
        // time so a silent long-running Worker tool does not report stale time.
        const report =
          record.liveStartedAt === undefined
            ? record.liveReport
            : {
                ...record.liveReport,
                elapsedMs: Math.max(record.liveReport.elapsedMs, Date.now() - record.liveStartedAt),
              };
        reports.push({ toolCallId: record.liveToolCallId, report });
      }
    }
    return reports;
  }

  private async executeTask(input: WorkerTaskInput): Promise<DelegationReport> {
    if (!input.config.enabled || !input.config.worker) {
      throw new Error("MULTI_AGENT_DISABLED: Multi-agent mode or Worker model is not configured.");
    }
    const workers = this.parentMap(input.parentSessionId);
    if (input.agent !== undefined && !getSubagentProfile(input.agent)) {
      throw new Error(
        `UNKNOWN_AGENT_PROFILE: "${input.agent}". Available profiles: ${SUBAGENT_PROFILES.map((profile) => profile.name).join(", ")}.`,
      );
    }
    const workerRefFor = (name: string) => input.config.profileModels?.[name] ?? input.config.worker!;
    const modelKeyFor = (name: string) => {
      const ref = workerRefFor(name);
      return `${ref.provider}/${ref.modelId}`;
    };
    let agentName = input.agent ?? DEFAULT_SUBAGENT_PROFILE;
    let record: WorkerRecord;
    let isContinuation = false;
    let resumingFromNeedsInput = false;
    let resumingFromStopped = false;

    if (input.workerId) {
      const existing = workers.get(input.workerId);
      if (!existing) {
        // Lazy restore: the live handle was disposed (session_shutdown / host restart)
        // but the Worker was persisted. Reopen it only after validating the persisted
        // metadata against this request, and only mutate counters once creation succeeds.
        const sessionDir = workerSessionsDir(input.parentSessionId);
        const persistedIndex = loadWorkerIndex(input.parentSessionId);
        if (persistedIndex.seq > (this.seqByParent.get(input.parentSessionId) ?? 0)) {
          this.seqByParent.set(input.parentSessionId, persistedIndex.seq);
        }
        const meta = persistedIndex.workers[input.workerId];
        if (!meta || (meta.sessionFile && !existsSync(meta.sessionFile))) {
          throw new Error(
            `UNKNOWN_WORKER: Worker "${input.workerId}" was not found in this session and its persisted session is unavailable. Omit workerId to start a new Worker.`,
          );
        }
        if (input.agent && input.agent !== meta.agent) {
          throw new Error(
            `AGENT_MISMATCH: Worker "${input.workerId}" runs the "${meta.agent}" profile. Omit agent to continue it, or omit workerId to start a "${input.agent}" worker.`,
          );
        }
        if (input.workerCwd !== undefined) {
          const requestedDir = resolveWorkerDir(input.workerCwd, input.cwd);
          if (!sameDirectory(requestedDir, meta.cwd)) {
            throw new Error(
              `WORKER_DIR_CHANGED: Worker "${input.workerId}" runs in ${meta.cwd}, while cwd now selects ${requestedDir}. Omit cwd to continue it, or omit workerId to start a Worker in another directory.`,
            );
          }
        }
        agentName = meta.agent;
        const restoredModelKey = modelKeyFor(agentName);
        if (meta.modelKey !== restoredModelKey) {
          throw new Error(
            `WORKER_MODEL_CHANGED: Worker "${input.workerId}" uses ${meta.modelKey}, while config now selects ${restoredModelKey}. Omit workerId to start a Worker with the new model.`,
          );
        }
        isContinuation = true;
        resumingFromNeedsInput = meta.lastStatus === "needs_input";
        const restoredResumingFromInterrupt = meta.lastStatus === "interrupted";
        let nextReworkCount = meta.reworkCount;
        if (!resumingFromNeedsInput && !restoredResumingFromInterrupt) {
          if (!input.config.autoRework) {
            throw new Error(
              "REWORK_DISABLED: Auto-rework is turned off. Stop delegating this task and report the current result to the user.",
            );
          }
          if (meta.reworkCount >= input.config.maxReworkRounds) {
            throw new Error(
              `REWORK_LIMIT_REACHED: Reached the limit of ${input.config.maxReworkRounds} rework round(s) for ${meta.workerId}. Stop delegating this task and summarize the current progress and unresolved errors for the user.`,
            );
          }
          nextReworkCount = meta.reworkCount + 1;
        }
        resumingFromStopped = restoredResumingFromInterrupt;
        const restoredProfile = getSubagentProfile(agentName);
        if (!restoredProfile) {
          throw new Error(
            `UNKNOWN_WORKER: Worker "${input.workerId}" was not found in this session and its persisted session is unavailable. Omit workerId to start a new Worker.`,
          );
        }
        const restoredRawSource = getAgentSessionSource(input.parentSessionManager);
        const restoredParentSource = restoredRawSource === "channel" ? "channel" : "local";
        const restoredInheritable = restoredProfile.tools.length
          ? input.parentActiveTools.filter((name) => restoredProfile.tools.includes(name))
          : input.parentActiveTools;
        const restoredAllowedTools = withoutGloballyDisabledTools(
          restoredInheritable.filter((name) => !EXCLUDED_WORKER_TOOLS.has(name)),
        );
        const restoredHandle = await this.createWorker({
          cwd: meta.cwd,
          agentDir: input.agentDir ?? getAgentDir(),
          modelRegistry: input.modelRegistry,
          workerRef: workerRefFor(agentName),
          allowedTools: restoredAllowedTools,
          parentSource: restoredParentSource,
          parentProjectTrusted: sameDirectory(meta.cwd, input.cwd) ? input.parentProjectTrusted : false,
          systemPromptExtra: restoredProfile.guidance || undefined,
          sessionDir,
          sessionFile: meta.sessionFile,
        });
        record = {
          workerId: meta.workerId,
          cwd: meta.cwd,
          agent: meta.agent,
          modelKey: meta.modelKey,
          handle: restoredHandle,
          reworkCount: nextReworkCount,
          turnCount: meta.turnCount + 1,
          lastStatus: meta.lastStatus,
          totalTokens: meta.totalTokens,
          sessionFile: restoredHandle.getSessionFile?.() ?? meta.sessionFile,
        };
        workers.set(record.workerId, record);
        this.persistWorkerRecord(input.parentSessionId, record);
      } else {
        if (existing.unsettledRun) {
          throw new Error(
            `WORKER_BUSY: Worker "${existing.workerId}" did not stop after its previous run was interrupted and is still active. Wait for it to finish, or start a new Worker without workerId.`,
          );
        }
        if (input.agent && input.agent !== existing.agent) {
          throw new Error(
            `AGENT_MISMATCH: Worker "${input.workerId}" runs the "${existing.agent}" profile. Omit agent to continue it, or omit workerId to start a "${input.agent}" worker.`,
          );
        }
        if (input.workerCwd !== undefined) {
          const requestedDir = resolveWorkerDir(input.workerCwd, input.cwd);
          if (!sameDirectory(requestedDir, existing.cwd)) {
            throw new Error(
              `WORKER_DIR_CHANGED: Worker "${input.workerId}" runs in ${existing.cwd}, while cwd now selects ${requestedDir}. Omit cwd to continue it, or omit workerId to start a Worker in another directory.`,
            );
          }
        }
        agentName = existing.agent;
        const modelKey = modelKeyFor(agentName);
        if (existing.modelKey !== modelKey) {
          throw new Error(
            `WORKER_MODEL_CHANGED: Worker "${input.workerId}" uses ${existing.modelKey}, while config now selects ${modelKey}. Omit workerId to start a Worker with the new model.`,
          );
        }
        isContinuation = true;
        resumingFromNeedsInput = existing.lastStatus === "needs_input";
        // Resuming an interrupted Worker continues the same turn of work rather than
        // asking for a rework, so it must not consume the rework budget or be blocked
        // when auto-rework is off — otherwise the report we just returned is unusable.
        const resumingFromInterrupt = existing.lastStatus === "interrupted";
        if (!resumingFromNeedsInput && !resumingFromInterrupt) {
          if (!input.config.autoRework) {
            throw new Error(
              "REWORK_DISABLED: Auto-rework is turned off. Stop delegating this task and report the current result to the user.",
            );
          }
          if (existing.reworkCount >= input.config.maxReworkRounds) {
            throw new Error(
              `REWORK_LIMIT_REACHED: Reached the limit of ${input.config.maxReworkRounds} rework round(s) for ${existing.workerId}. Stop delegating this task and summarize the current progress and unresolved errors for the user.`,
            );
          }
          existing.reworkCount += 1;
        }
        resumingFromStopped = resumingFromInterrupt;
        existing.turnCount += 1;
        record = existing;
      }
    } else {
      const workerDir = resolveWorkerDir(input.workerCwd, input.cwd);
      const sessionDir = workerSessionsDir(input.parentSessionId);
      const persistedIndex = loadWorkerIndex(input.parentSessionId);
      const nextNum = Math.max(this.seqByParent.get(input.parentSessionId) ?? 0, persistedIndex.seq) + 1;
      this.seqByParent.set(input.parentSessionId, nextNum);
      persistedIndex.seq = nextNum;
      saveWorkerIndex(input.parentSessionId, persistedIndex);
      const workerId = `worker-${String(nextNum).padStart(2, "0")}`;
      const rawSource = getAgentSessionSource(input.parentSessionManager);
      const parentSource = rawSource === "channel" ? "channel" : "local";
      const profile = getSubagentProfile(agentName)!;
      const inheritable = profile.tools.length
        ? input.parentActiveTools.filter((name) => profile.tools.includes(name))
        : input.parentActiveTools;
      const allowedTools = withoutGloballyDisabledTools(inheritable.filter((name) => !EXCLUDED_WORKER_TOOLS.has(name)));
      const handle = await this.createWorker({
        cwd: workerDir,
        agentDir: input.agentDir ?? getAgentDir(),
        modelRegistry: input.modelRegistry,
        workerRef: workerRefFor(agentName),
        allowedTools,
        parentSource,
        // A Worker anchored outside the session directory must not inherit its trust.
        parentProjectTrusted: sameDirectory(workerDir, input.cwd) ? input.parentProjectTrusted : false,
        systemPromptExtra: profile.guidance || undefined,
        sessionDir,
      });
      record = {
        workerId,
        cwd: workerDir,
        agent: agentName,
        modelKey: modelKeyFor(agentName),
        handle,
        reworkCount: 0,
        turnCount: 1,
        lastStatus: "done",
        totalTokens: 0,
        sessionFile: handle.getSessionFile?.(),
      };
      workers.set(workerId, record);
      this.persistWorkerRecord(input.parentSessionId, record);
    }

    record.liveToolCallId = input.toolCallId;
    record.liveReport = undefined;
    record.liveStartedAt = undefined;
    const startedAt = Date.now();
    const steps: DelegationStep[] = [];
    const activeSteps = new Map<string, DelegationStep>();
    /** Write/edit targets seen on this turn, independent of what the Worker reports. */
    const observedFiles: string[] = [];
    let latestNote = "";
    const turn = record.turnCount;
    const briefParts = [input.task];
    if (input.constraints?.trim()) briefParts.push(`Constraints: ${input.constraints.trim()}`);
    if (input.acceptanceCriteria?.length) briefParts.push(`Criteria: ${input.acceptanceCriteria.join("; ")}`);
    const brief = briefParts.join(" · ");

    const makeSnapshot = (
      status: DelegationReport["status"],
      extra: Partial<
        Pick<DelegationReport, "summary" | "evidence" | "reportPath" | "changedFiles" | "verification" | "question">
      > & { fullReport?: string } = {},
    ): DelegationReport => {
      const snapshot: DelegationReport = {
        workerId: record.workerId,
        agent: record.agent,
        title: input.title,
        model: record.modelKey,
        status,
        turn,
        maxReworkRounds: input.config.maxReworkRounds,
        summary: extra.summary ?? "",
        ...(extra.evidence ? { evidence: extra.evidence } : {}),
        ...(extra.reportPath ? { reportPath: extra.reportPath } : {}),
        ...(sameDirectory(record.cwd, input.cwd) ? {} : { cwd: record.cwd }),
        changedFiles: extra.changedFiles ?? [],
        verification: extra.verification ?? "",
        ...(extra.question ? { question: extra.question } : {}),
        tokens: record.totalTokens,
        elapsedMs: Date.now() - startedAt,
        steps: [...steps],
        brief,
        ...(observedFiles.length ? { observedFiles: [...observedFiles] } : {}),
        ...(latestNote ? { latestNote } : {}),
      };
      record.liveReport = snapshot;
      record.liveStartedAt = startedAt;
      return snapshot;
    };

    const initialStatus: DelegationReport["status"] =
      isContinuation && !resumingFromNeedsInput && !resumingFromStopped ? "reworking" : "running";
    // Build the snapshot unconditionally: liveReport tracking must not depend
    // on the caller passing an onUpdate callback.
    const emitSnapshot = (status: DelegationReport["status"]) => {
      const snapshot = makeSnapshot(status);
      input.onUpdate?.(snapshot);
      return snapshot;
    };
    emitSnapshot(initialStatus);

    let lastProgressAt = 0;
    const unsubscribe = record.handle.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        const displayInput = toolActionInput(event.toolName, event.args);
        const step: DelegationStep = {
          tool: event.toolName,
          text: summarizeToolArgs(event.toolName, event.args),
          ...(displayInput ? { input: displayInput } : {}),
          state: "run",
          turn,
        };
        activeSteps.set(event.toolCallId, step);
        steps.push(step);
        trimReportSteps(steps);
        const target = mutatingTarget(event.toolName, event.args);
        if (target && !observedFiles.includes(target)) observedFiles.push(target);
        lastProgressAt = Date.now();
        emitSnapshot(initialStatus);
      } else if (event.type === "tool_execution_update") {
        const step = activeSteps.get(event.toolCallId);
        if (step) {
          const partial = event.partialResult as { content?: Array<{ type?: string; text?: string }> } | undefined;
          const text = partial?.content
            ?.filter((item) => item?.type === "text" && typeof item.text === "string")
            .map((item) => item.text ?? "")
            .join("\n");
          const lastLine = text
            ?.split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean)
            .at(-1);
          if (lastLine) {
            step.output = truncateText(lastLine, 96);
            const now = Date.now();
            if (now - lastProgressAt >= 350) {
              lastProgressAt = now;
              emitSnapshot(initialStatus);
            }
          }
        }
      } else if (event.type === "tool_execution_end") {
        const step = activeSteps.get(event.toolCallId);
        if (step) {
          step.state = event.isError ? "err" : "ok";
          activeSteps.delete(event.toolCallId);
          lastProgressAt = Date.now();
          emitSnapshot(initialStatus);
        }
      } else if (event.type === "message_end" && event.message?.role === "assistant") {
        const note = extractLatestWorkerNote(event.message.content);
        if (note) {
          latestNote = note;
          lastProgressAt = Date.now();
          emitSnapshot(initialStatus);
        }
        if (event.message.usage) {
          const u = event.message.usage;
          const msgTokens = u.totalTokens ?? u.input + u.output + u.cacheRead + u.cacheWrite;
          record.totalTokens += msgTokens;
          input.onUsage?.(
            event.message.provider ?? input.config.worker!.provider,
            event.message.model ?? input.config.worker!.modelId,
            { ...u, totalTokens: msgTokens },
            record.workerId,
          );
        }
      }
    });

    const onAbort = () => {
      void record.handle.abort().catch(() => undefined);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      input.signal?.throwIfAborted();
      const promptText = isContinuation
        ? buildWorkerFollowUpPrompt(
            input,
            resumingFromNeedsInput ? "needs_input" : resumingFromStopped ? "interrupted" : "rework",
          )
        : buildWorkerInitialPrompt(input);
      const running = record.handle.prompt(promptText);
      // Keep observing the run even when we stop waiting, so a late rejection is never unhandled.
      const settled = running.then(
        () => true,
        () => true,
      );
      // Only cleared once the prompt itself settles: a resume must not start while this
      // Worker is still active (e.g. after an interrupted run returned on timeout).
      record.unsettledRun = settled;
      void settled.then(() => {
        if (record.unsettledRun === settled) record.unsettledRun = undefined;
      });
      let workerStopped = true;
      if (input.signal) {
        await Promise.race([settled, whenAborted(input.signal)]);
        // Report only after the Worker has actually stopped: otherwise the Lead would
        // start reviewing a workspace this Worker is still writing to.
        if (input.signal.aborted) workerStopped = await settleWithin(settled, WORKER_STOP_BUDGET_MS);
      } else {
        await running;
      }
      // A Worker that never stopped must be reported as such, so check this before
      // the signal's own abort error would mask it.
      if (!workerStopped) throw new Error(WORKER_STOP_TIMEOUT);
      input.signal?.throwIfAborted();

      const parsed = parseWorkerHandoff(record.handle.getLastAssistantText(), record.handle.getFinalAssistantTurn?.());
      record.lastStatus = parsed.status;
      const reportPath = shouldPreserveFullReport(parsed)
        ? writeDelegateReportFile({
            parentSessionId: input.parentSessionId,
            workerId: record.workerId,
            turn,
            fullReport: parsed.fullReport,
          })
        : undefined;
      const report = makeSnapshot(parsed.status === "needs_input" ? "waiting_user" : parsed.status, {
        ...parsed,
        ...(reportPath ? { reportPath } : {}),
      });
      input.onUpdate?.(report);
      return { ...report, status: parsed.status };
    } catch (error) {
      // An interrupted delegation still returns a report: the Worker may already have
      // written files, and the Lead needs its id, trace and observed writes to recover.
      const aborted = input.signal?.aborted === true;
      const stopTimedOut = error instanceof Error && error.message === WORKER_STOP_TIMEOUT;
      // Only a Worker that actually stopped is safe to resume; one that timed out may
      // still be running, so its record stays `failed` and resume goes through rework.
      record.lastStatus = aborted && !stopTimedOut ? "interrupted" : "failed";
      const message = stopTimedOut
        ? "Worker execution was interrupted and did not stop in time. It may still be writing to the workspace; resuming it is blocked until it stops, so verify before touching those files."
        : aborted
          ? observedFiles.length
            ? "Worker execution was interrupted before it reported. The observed writes below may be incomplete."
            : "Worker execution was interrupted before it reported. No write/edit calls were observed, but it may still have changed files in other ways (for example shell commands). Check the workspace before continuing."
          : error instanceof Error
            ? error.message
            : String(error);
      const report = makeSnapshot(aborted ? "interrupted" : "failed", {
        summary: message,
        changedFiles: [...observedFiles],
        verification: "",
      });
      input.onUpdate?.(report);
      return report;
    } finally {
      // Persist counters/status/tokens/sessionFile on every outcome (done, failed,
      // needs_input, interrupted) so a later lazy restore sees the latest metadata.
      this.persistWorkerRecord(input.parentSessionId, record);
      if (record.liveToolCallId === input.toolCallId) {
        record.liveToolCallId = undefined;
        record.liveReport = undefined;
        record.liveStartedAt = undefined;
      }
      input.signal?.removeEventListener("abort", onAbort);
      unsubscribe();
    }
  }

  async disposeParent(parentSessionId: string): Promise<void> {
    const map = this.workersByParent.get(parentSessionId);
    this.workersByParent.delete(parentSessionId);
    this.seqByParent.delete(parentSessionId);
    if (!map) return;
    // Refresh persisted metadata (incl. sessionFile) before disposing; the
    // index.json and worker JSONL files intentionally survive disposeParent().
    for (const entry of map.values()) this.persistWorkerRecord(parentSessionId, entry);
    await Promise.allSettled([...map.values()].map((entry) => entry.handle.dispose()));
  }

  /** Dispose live Workers for a parent and delete their persisted worker-sessions directory. Best-effort. */
  async removeParentData(parentSessionId: string): Promise<void> {
    const map = this.workersByParent.get(parentSessionId);
    this.workersByParent.delete(parentSessionId);
    this.seqByParent.delete(parentSessionId);
    if (map) {
      await Promise.allSettled([...map.values()].map((entry) => entry.handle.dispose()));
    }
    try {
      rmSync(workerSessionsDir(parentSessionId), { recursive: true, force: true });
    } catch {
      // Best-effort cleanup: never fail the caller because removal failed.
    }
  }
}

export const defaultWorkerRunner = new WorkerSessionRunner();
