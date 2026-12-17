import { getAgentDir, type SessionManager } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_REWORK_ROUNDS,
  MAX_REWORK_ROUNDS,
  MIN_REWORK_ROUNDS,
  type MultiAgentAskPolicy,
  type MultiAgentConfig,
  type ModelReference,
} from "../contract/model-settings";
import { MULTI_AGENT_CUSTOM_TYPE } from "../shared/multi-agent";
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
  return {
    enabled: raw.enabled,
    ...(lead ? { lead } : {}),
    ...(worker ? { worker } : {}),
    askPolicy,
    autoRework,
    maxReworkRounds: rounds,
  };
}

/** Read global default multi-agent config safely, falling back to defaults if disk JSON is unreadable. */
export function readDefaultMultiAgentConfig(agentDir = getAgentDir()): MultiAgentConfig {
  try {
    return readMultiAgentSettings(agentDir).config;
  } catch {
    return { ...DEFAULT_MULTI_AGENT };
  }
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
  if (!config.enabled || !config.worker) return null;
  const workerLabel = `${config.worker.provider}/${config.worker.modelId}`;
  const askRule =
    config.askPolicy === "relay"
      ? "When the Worker returns status 'needs_input', call ask_question to get the user's decision, then pass their answer back to the same workerId via delegate_task."
      : "When the Worker returns status 'needs_input', resolve the ambiguity yourself using the conversation context if safe and resume the same workerId via delegate_task; only use ask_question for destructive or genuinely subjective user choices.";
  const reworkRule = config.autoRework
    ? `If verification fails or acceptance criteria are unmet, you may send follow-up instructions to the same workerId up to ${config.maxReworkRounds} rework round(s). Once the rework limit is reached, stop delegating and summarize the remaining issues truthfully.`
    : "Auto-rework is disabled: if the Worker fails or misses criteria, do not retry automatically; report the exact state and errors to the user.";
  return [
    `Multi-Agent Mode is active. You are the Lead AI conversing with the user, paired with a Worker AI (${workerLabel}) that runs in an isolated execution context via delegate_task.`,
    "Route intelligently:",
    "- Answer greetings, simple explanations, or quick lookups directly yourself without calling delegate_task.",
    "- Delegate multi-file implementation, refactoring, debugging, test runs, or long research to the Worker via delegate_task so noisy intermediate tool output stays out of this main conversation.",
    "- Always provide clear task goals, constraints, and concrete acceptance criteria when calling delegate_task.",
    `- ${askRule}`,
    `- ${reworkRule}`,
    "Before replying to the user after a Worker finishes, verify that the Worker's report covers the requested changes and test/command evidence.",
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
