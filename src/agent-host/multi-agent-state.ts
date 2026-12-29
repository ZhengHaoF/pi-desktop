import { getAgentDir, type SessionManager } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_REWORK_ROUNDS,
  MAX_REWORK_ROUNDS,
  MIN_REWORK_ROUNDS,
  type MultiAgentAskPolicy,
  type MultiAgentConfig,
  type ModelReference,
} from "../contract/model-settings";
import { MULTI_AGENT_CUSTOM_TYPE, SUBAGENT_PROFILES, getSubagentProfile } from "../shared/multi-agent";
import type { SessionEntry } from "../shared/types";
import { DEFAULT_MULTI_AGENT, readMultiAgentSettings } from "./model-settings-store";
import { migrateMultiAgentSettings, readProviderRenames } from "./provider-renames";
import type { SessionPromptPolicy } from "./session-prompt-policy";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readModelRef(value: unknown): ModelReference | undefined {
  if (!isRecord(value)) return undefined;
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  const modelId = typeof value.modelId === "string" ? value.modelId.trim() : "";
  if (!provider || !modelId) return undefined;
  return { provider, modelId };
}

function normalizeMultiAgentEntry(raw: unknown): MultiAgentConfig | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.enabled !== "boolean") return null;
  const askPolicy: MultiAgentAskPolicy = raw.askPolicy === "lead-decide" ? "lead-decide" : "relay";
  const autoRework = typeof raw.autoRework === "boolean" ? raw.autoRework : DEFAULT_MULTI_AGENT.autoRework;
  const rounds =
    typeof raw.maxReworkRounds === "number" && Number.isSafeInteger(raw.maxReworkRounds)
      ? Math.min(MAX_REWORK_ROUNDS, Math.max(MIN_REWORK_ROUNDS, raw.maxReworkRounds))
      : DEFAULT_MAX_REWORK_ROUNDS;
  const lead = readModelRef(raw.lead);
  const worker = readModelRef(raw.worker);
  const profileModels: Record<string, ModelReference> = {};
  if (isRecord(raw.profileModels)) {
    for (const [name, ref] of Object.entries(raw.profileModels)) {
      const parsed = getSubagentProfile(name) ? readModelRef(ref) : undefined;
      if (parsed) profileModels[name] = parsed;
    }
  }
  const strictDelegation = raw.strictDelegation === true;
  return {
    enabled: raw.enabled,
    ...(lead ? { lead } : {}),
    ...(worker ? { worker } : {}),
    ...(Object.keys(profileModels).length ? { profileModels } : {}),
    askPolicy,
    autoRework,
    maxReworkRounds: rounds,
    strictDelegation,
  };
}

/** True only when strict delegation can enforce safely (multi-agent enabled and a Worker model is configured). */
export function isStrictDelegationActive(config: MultiAgentConfig): boolean {
  return Boolean(config.enabled && config.worker && config.strictDelegation === true);
}

/** Read global default multi-agent config safely, falling back to defaults if disk JSON is unreadable. */
export function readDefaultMultiAgentConfig(agentDir = getAgentDir()): MultiAgentConfig {
  try {
    return readMultiAgentSettings(agentDir).config;
  } catch {
    return { ...DEFAULT_MULTI_AGENT };
  }
}

function sameModelRef(a?: ModelReference, b?: ModelReference): boolean {
  return a?.provider === b?.provider && a?.modelId === b?.modelId;
}

/** True when the current branch contains at least one valid session-level multi-agent override entry. */
export function hasSessionMultiAgentOverride(sessionManager: Pick<SessionManager, "getBranch">): boolean {
  const branch = sessionManager.getBranch() as unknown as SessionEntry[];
  return branch.some(
    (entry) =>
      entry.type === "custom" &&
      entry.customType === MULTI_AGENT_CUSTOM_TYPE &&
      normalizeMultiAgentEntry(entry.data) !== null,
  );
}

/** Value-equal comparison for two normalized MultiAgentConfig objects. */
export function sameMultiAgentConfig(a: MultiAgentConfig, b: MultiAgentConfig): boolean {
  if (
    a.enabled !== b.enabled ||
    a.askPolicy !== b.askPolicy ||
    a.autoRework !== b.autoRework ||
    a.maxReworkRounds !== b.maxReworkRounds ||
    Boolean(a.strictDelegation) !== Boolean(b.strictDelegation) ||
    !sameModelRef(a.lead, b.lead) ||
    !sameModelRef(a.worker, b.worker)
  ) {
    return false;
  }
  const aProfiles = a.profileModels ?? {};
  const bProfiles = b.profileModels ?? {};
  const aKeys = Object.keys(aProfiles);
  const bKeys = Object.keys(bProfiles);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => sameModelRef(aProfiles[key], bProfiles[key]));
}

/**
 * Resolve the effective multi-agent configuration for a session branch.
 * Session-level custom entries override the global default from `desktop-multi-agent.json`.
 */
export function readSessionMultiAgentConfig(
  sessionManager: Pick<SessionManager, "getBranch">,
  agentDir = getAgentDir(),
): MultiAgentConfig {
  const branch = sessionManager.getBranch() as unknown as SessionEntry[];
  let override: MultiAgentConfig | null = null;
  let overrideTimestamp = 0;
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== MULTI_AGENT_CUSTOM_TYPE) continue;
    const parsed = normalizeMultiAgentEntry(entry.data);
    if (!parsed) continue;
    override = parsed;
    overrideTimestamp = Date.parse(entry.timestamp) || 0;
  }
  const base = override ?? readDefaultMultiAgentConfig(agentDir);
  if (!override) return base;
  const renames = readProviderRenames(agentDir).filter((event) => event.at > overrideTimestamp);
  return renames.length ? migrateMultiAgentSettings(base, renames) : base;
}

export function formatMultiAgentPromptSection(config: MultiAgentConfig): string | null {
  if (!config.enabled) {
    return [
      "Multi-Agent Mode is OFF for this session, so delegate_task is unavailable and is not in your tool list — do not look for it with tool_search or codemode.",
      "If the user asks to delegate work, use delegate_task, or run a Worker/subagent, tell them to enable Multi-Agent Mode first (Multi-Agent settings or /delegate on) and select a Worker model; delegate_task becomes available once that is done.",
    ].join("\n");
  }
  if (!config.worker) {
    return [
      "Multi-Agent Mode is enabled for this session but no Worker model is configured, so delegate_task is unavailable.",
      "If the user asks to delegate work, ask them to select a Worker model in Multi-Agent settings before delegating.",
    ].join("\n");
  }
  const workerLabel = `${config.worker.provider}/${config.worker.modelId}`;
  const askRule =
    config.askPolicy === "relay"
      ? "When the Worker returns status 'needs_input', call ask_question to get the user's decision, then pass their answer back to the same workerId via delegate_task."
      : "When the Worker returns status 'needs_input', resolve the ambiguity yourself using the conversation context if safe and resume the same workerId via delegate_task; only use ask_question for destructive or genuinely subjective user choices.";
  const reworkRule = config.autoRework
    ? `If verification fails or acceptance criteria are unmet, you may send follow-up instructions to the same workerId up to ${config.maxReworkRounds} rework round(s). Once the rework limit is reached, stop delegating and summarize the remaining issues truthfully.`
    : "Auto-rework is disabled: if the Worker fails or misses criteria, do not retry automatically; report the exact state and errors to the user.";
  const profileLine = (name: string) => {
    const ref = config.profileModels?.[name] ?? config.worker!;
    return `${ref.provider}/${ref.modelId}`;
  };
  const strictDelegation = config.strictDelegation === true;
  const delegationPolicyLines = strictDelegation
    ? [
        "STRICT DELEGATION MODE is active. You (Lead AI) have READ-ONLY and coordination permissions only (read, grep, find, ls, tool_history_get, web_search, web_fetch, tool_search, delegate_task, ask_question, todo_write, goal_report, ai_feedback). All edits, writes, shell commands (bash/powershell), browser, process/hosting, MCP, and codemode calls are blocked on Lead AI and MUST be delegated via delegate_task (including any blocked tool discovered via tool_search).",
        "Always delegate execution, verification, and any side-effecting action to the matching subagent profile. Only read/search files, inspect history/web, ask the user, manage the plan, review Worker evidence, and report directly.",
        "No recursive delegation and no duplicate work: never delegate the same task twice in parallel.",
      ]
    : [
        "Do the work yourself by default. Delegate only bounded, independent tasks with a clear benefit over direct execution — not trivial single-location edits or quick lookups, anything that needs the user's decision mid-task (a subagent cannot ask), or work you have already started exploring yourself (finish it instead of handing off leftovers).",
        "No recursive delegation and no duplicate work: never delegate a task you are already doing yourself in parallel.",
      ];
  const closingVerificationLine = strictDelegation
    ? "Before replying to the user after a Worker finishes, verify that the Worker's report covers the requested changes and test/command evidence; if the evidence is missing or thin, inspect changed files with read tools or delegate verification to tester/reviewer before reporting success."
    : "Before replying to the user after a Worker finishes, verify that the Worker's report covers the requested changes and test/command evidence; if the evidence is missing or thin, inspect the changed files yourself before reporting success.";
  return [
    `Multi-Agent Mode is active. You are the Lead AI conversing with the user, paired with a Worker AI (${workerLabel}) that runs in an isolated execution context via delegate_task. You own conversation, planning, and review; the Worker owns heavy execution. Delegating keeps noisy intermediate tool output and failed attempts out of this conversation and preserves your context for the user's ongoing thread.`,
    "Delegate by scenario — pick the matching subagent profile when one of these fits:",
    "- Wide search / survey: the answer needs a sweep over many files and you only want the conclusion → agent=explorer.",
    "- Parallel independent directions: split one problem into independent sub-questions and call delegate_task once per direction in the same message.",
    "- Long verification: tests/builds/typechecks likely to run for minutes → agent=tester.",
    "- Post-change review: after a non-trivial change you finished, one adversarial review pass → agent=reviewer. Fix concrete findings; do not loop reviews.",
    "- Complete-spec implementation: a multi-file change with a clear spec and acceptance criteria → agent=worker (the default).",
    ...delegationPolicyLines,
    `Available subagents:\n${SUBAGENT_PROFILES.map((profile) => `- ${profile.name} (tools: ${profile.toolsLabel}): ${profile.description} Model: ${profileLine(profile.name)}.`).join("\n")}`,
    "- When delegating, always provide clear task goals, the relevant files/context, constraints, concrete acceptance criteria, and the exact verification commands the Worker must run.",
    "- Cross-directory delegation: when the task targets another local repository or directory, pass `cwd` with its absolute path to delegate_task so the Worker runs there; omit `cwd` for the session directory and when continuing an existing workerId.",
    `- ${askRule}`,
    `- ${reworkRule}`,
    closingVerificationLine,
  ].join("\n");
}

export function syncMultiAgentPromptSection(
  prompt: SessionPromptPolicy,
  sessionManager: Pick<SessionManager, "getBranch">,
  agentDir = getAgentDir(),
): MultiAgentConfig {
  const config = readSessionMultiAgentConfig(sessionManager, agentDir);
  prompt.setMultiAgentSection(formatMultiAgentPromptSection(config));
  return config;
}
