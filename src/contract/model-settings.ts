export interface ModelReference {
  provider: string;
  modelId: string;
}

export interface AutoRoutingConfig {
  enabled: boolean;
  strategy: "thinking" | "classifier";
  fast?: ModelReference;
  strong?: ModelReference;
  classifier?: ModelReference;
  fastThinking: string;
  strongThinking: string;
  retryFallback: boolean;
}

export interface AdvancedModelSettings {
  compaction?: {
    enabled?: boolean;
    reserveTokens?: number;
    keepRecentTokens?: number;
    modelOverrides?: Record<string, { reserveTokens?: number; keepRecentTokens?: number }>;
  };
  retry?: {
    enabled?: boolean;
    maxRetries?: number;
    baseDelayMs?: number;
    maxAgentDelayMs?: number;
    provider?: { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs?: number };
  };
  transport?: "auto" | "sse" | "websocket" | "websocket-cached";
}

export interface ModelSettingsSnapshot<T> {
  config: T;
  version: string;
}

export interface CatalogModel extends ModelReference {
  name: string;
  type: "chat" | "classifier" | "image";
  virtual: boolean;
  available: boolean;
}

export type MultiAgentAskPolicy = "relay" | "lead-decide";

export const DEFAULT_MAX_REWORK_ROUNDS = 2;
export const MIN_REWORK_ROUNDS = 1;
export const MAX_REWORK_ROUNDS = 10;

export interface MultiAgentConfig {
  enabled: boolean;
  lead?: ModelReference;
  worker?: ModelReference;
  /** Optional per-profile model overrides keyed by subagent profile name (src/shared/multi-agent.ts). Missing profiles inherit `worker`. */
  profileModels?: Partial<Record<string, ModelReference>>;
  askPolicy: MultiAgentAskPolicy;
  autoRework: boolean;
  maxReworkRounds: number;
  /** When true (and enabled with a worker model), Lead AI is restricted to read-only and coordination tools and must delegate execution. */
  strictDelegation?: boolean;
}

export const AUTO_ROUTING_PROVIDER = "pi-desktop-router";
export const AUTO_ROUTING_MODEL = "auto";
