/** Shared domain types used by the IPC contract. */

import type {
  AgentMessage,
  DeferredContentRef,
  ExtensionStatusItem,
  ExtensionWidgetItem,
  GoalState,
  ImageContent,
  SessionTreeNode,
  TextContent,
  ThinkingContent,
  TodoPlanState,
  ToolCallContent,
} from "../shared/types";
import type { SessionStatsInfo } from "../shared/pi-types";
import type { SessionProjectBinding } from "./project-types";

/** Read-only summary of a session bound to a shared project on a paired host. */
export interface RemoteSessionSummary {
  id: string;
  name?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  parentSessionId?: string;
}

/** One simplified transcript message for cross-machine read-only viewing.
 *  Text is kept in full; tool calls collapse to name/state and raw tool
 *  output never crosses the link. */
export interface RemoteSessionMessage {
  role: "user" | "assistant";
  text: string;
  tools: Array<{ name: string; isError?: boolean }>;
  truncated?: boolean;
}

/** Sync state of a session replica mirrored from a paired host. */
export type MirrorSyncState = "syncing" | "synced" | "stale" | "conflict";

/** Single-writer lease currently held for a session (writer-lease phase). */
export interface SessionWriter {
  hostId: string;
  leaseId: string;
  baseSize: number;
  acquiredAt: string;
  expiresAt: string;
}

/** A session mirrored from a paired host into the local mesh store. */
export interface MirrorSessionInfo {
  sessionId: string;
  projectId: string;
  name?: string;
  originHostId: string;
  /** Bytes replicated so far (append watermark). */
  size: number;
  modified: string;
  state: MirrorSyncState;
  writer?: SessionWriter;
  firstMessage?: string;
  messageCount?: number;
}

/** Outcome of a writer-lease acquire (local orchestration or peer grant). */
export interface WriterAcquireResult {
  granted: boolean;
  baseSize?: number;
  reason?: "busy" | "behind" | "diverged" | "offline" | "disabled" | "not-shared" | "not-found";
  currentWriter?: SessionWriter;
  size?: number;
}

/** Current writer-lease state of a session as known by this host. */
export interface WriterStateResult {
  writer?: SessionWriter;
  size: number;
  updatedAt: string;
  held?: boolean;
}

export interface SessionInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  firstMessageImageCount?: number;
  parentSessionId?: string;
  projectRoot?: string;
  worktreeBranch?: string;
  /** Desktop project identity; independent of the Git project root. */
  projectId?: string;
  /** Immutable directory snapshot belonging to this session. */
  projectContext?: SessionProjectBinding["context"];
  originHostId?: string;
  mirrorState?: MirrorSyncState;
  isMirror?: boolean;
}

export interface SessionDetail {
  sessionId: string;
  /** Desktop-owned selection, available without starting a writable Agent session. */
  toolNames?: string[];
  filePath: string;
  info: SessionInfo | null;
  /** The saved cwd when the directory is currently unavailable. History remains readable. */
  unavailableWorkingDirectory?: string;
  tree: SessionTreeNode[];
  leafId: string | null;
  context: PagedContextInfo;
  /** Full-session totals, independent of the requested display page. */
  stats?: SessionStatsInfo;
  agentState?: {
    running: boolean;
    state?: SessionRuntimeState;
  };
  /** Persisted or live Multi-Agent Mode config for the session branch. */
  multiAgentState?: import("./model-settings").MultiAgentConfig | null;
  /** Branch-derived todo plan snapshot for initial session hydration. */
  todoPlan?: TodoPlanState | null;
}

export interface ContextInfo {
  messages: AgentMessage[];
  entryIds: string[];
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
  selectedModel?: { provider: string; modelId: string };
}

export interface HistoryWindow {
  maxTurns?: number;
  maxBytes?: number;
}

export interface PagedContextInfo extends ContextInfo {
  totalMessages: number;
  loadedMessages: number;
  truncatedBefore: boolean;
  previousCursor?: string;
  historyRevision: string;
}

export interface EntryContentResult {
  content: TextContent | ImageContent | ThinkingContent | ToolCallContent;
  deferredContent: DeferredContentRef;
}

export interface EntryDetailsResult {
  details: unknown;
  deferredContent: DeferredContentRef;
}

export type BashOutputPage =
  | { status: "ready"; text: string; offset: number; totalBytes: number; nextOffset?: number }
  | { status: "missing" | "untrusted" | "unavailable" };

export interface SessionRetryInfo {
  failedMessageTimestamp?: number;
  attempt: number;
  maxAttempts: number;
  errorMessage?: string;
  modelSwitch?: { from: string; to: string };
}

export type ModelKind = "chat" | "classifier" | "image";
export interface RadiusBilling {
  provider: string;
  modelId: string;
  pool: "plan" | "payg";
}
export interface SessionRuntimeState {
  billing?: RadiusBilling | null;
  retryInfo?: SessionRetryInfo | null;
  pendingDialogs?: import("../shared/types").ExtensionDialogRequest[];
  pendingEditorEdit?: import("../shared/extension-editor").PendingEditorEdit;
  model?: { provider: string; id: string };
  agentSettled?: { aborted: boolean };
  modelSelectionNotice?: ModelSelectionNotice;
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isCompacting?: boolean;
  /** Top-level tool calls of the current turn that have not settled yet. */
  activeToolCalls?: { toolCallId: string; toolName: string }[];
  /** Latest live delegation snapshot per running delegate_task, keyed by parent toolCallId. */
  liveDelegations?: { toolCallId: string; report: import("../shared/multi-agent").DelegationReport }[];
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  /** Plan written by `todo_write` on this branch; omitted when there is none. */
  todoPlan?: TodoPlanState | null;
  /** Goal-mode state on this branch; omitted when there is no goal. */
  goalState?: GoalState | null;
  /** Effective multi-agent configuration for this session. */
  multiAgentState?: import("./model-settings").MultiAgentConfig | null;
  queuedMessages?: {
    steering?: string[];
    followUp?: string[];
    steeringImageCounts?: number[];
    followUpImageCounts?: number[];
  } | null;
  [key: string]: unknown;
}

export interface WorktreeInfo {
  path: string;
  branch?: string | null;
  isMain?: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  isDir: boolean;
  size: number;
  mtime: number;
}

export interface FileContent {
  content: string;
  language?: string;
  size?: number;
  truncated?: boolean;
  encoding?: string;
  [key: string]: unknown;
}

export interface FileMeta {
  size: number;
  mtime: number;
  language?: string;
  kind?: string;
  mime?: string;
  [key: string]: unknown;
}

export interface FuzzyMatch {
  path: string;
  score: number;
  [key: string]: unknown;
}

export interface ModelInfo {
  label?: string;
  rank?: number;
  virtual?: boolean;
  id: string;
  name: string;
  provider: string;
}

export interface ModelCatalogWarning {
  provider: string;
  code:
    "PROVIDER_CONFIG_INVALID" | "PROVIDER_REFRESH_FAILED" | "PROVIDER_AVAILABILITY_FAILED" | "MODEL_REFRESH_TIMEOUT";
  message: string;
}

export interface ModelCatalogStatus {
  source: "network" | "cache" | "offline";
  refreshed: boolean;
  aborted: boolean;
  warnings: ModelCatalogWarning[];
}

export type ModelImageInput = "image" | "text" | "routed";

export interface ModelsListResult {
  defaultSource?: "saved" | "scope" | "recommendation" | "builtin";
  selectionNotice?: ModelSelectionNotice;
  retiredRadiusDefault?: boolean;
  radiusReplacementAvailable?: boolean;
  imageInputs?: Record<string, ModelImageInput>;
  models: ModelInfo[];
  defaultModel: { provider: string; modelId: string } | null;
  thinkingLevels: Record<string, string[]>;
  thinkingLevelMaps: Record<string, Record<string, string | null>>;
  nameMap: Record<string, string>;
  catalog: ModelCatalogStatus;
}

export interface ModelPreferencesResult {
  /** Exact IDs matched by each CLI alias, case variant or glob, without rewriting shared settings. */
  enabledMatches?: Record<string, string[]>;
  unavailableRefs?: string[];
  unavailableProviders?: string[];
  unavailableDefault?: { provider: string; modelId: string; scope: "global" | "project"; version: string };
  retiredRadiusDefault?: { scope: "global" | "project"; version: string };
  models: ModelInfo[];
  /** null means every available model is enabled, including models added later. */
  enabledModels: string[] | null;
  /**
   * Persisted default model for new conversations (Pi global settings).
   * null when unset or when the saved default is filtered out of the picker.
   */
  defaultModel: { provider: string; modelId: string } | null;
  /**
   * Persisted default thinking level for new conversations (Pi global settings).
   * null when unset, in which case the agent keeps its built-in default.
   */
  defaultThinkingLevel: string | null;
  /**
   * Persisted per-model default thinking levels, keyed by "provider/modelId"
   * (Pi global settings). An entry wins over defaultThinkingLevel.
   */
  modelThinkingLevels: Record<string, string>;
  /**
   * Thinking levels each available model accepts, keyed by "provider:id"
   * (same key shape as ModelsListResult.thinkingLevels). Projected here so
   * clients that may only call models.preferences.get (the mobile app)
   * can offer a per-session level picker without models.list.
   */
  thinkingLevels: Record<string, string[]>;
}

export interface DiscoveredModel {
  id: string;
  name?: string;
}

export type ModelDiscoveryResult =
  | { ok: true; models: DiscoveredModel[]; baseUrl: string }
  | { ok: false; error: string; status?: number; unsupported?: boolean };

export interface ModelsConfig {
  [key: string]: unknown;
}

export interface ModelsConfigSnapshot {
  builtinChatProviders?: string[];
  capabilities?: { typedModelWrite: boolean; typedDraftTest: boolean };
  config: ModelsConfig;
  version: string;
  azureUpgrade?: AzureUpgradeReport;
  issues?: ModelsConfigIssue[];
  /** Non-blocking compatibility notes for schema-valid settings; the configuration stays active. */
  warnings?: ModelsConfigIssue[];
}

export type OpenRouterImageSetting =
  | { provider: string; scope: "provider" }
  | { provider: string; scope: "model"; index: number; modelId: string }
  | { provider: string; scope: "override"; modelId: string };

export interface ModelsConfigIssue {
  code?:
    | "MODEL_API_REQUIRED"
    | "MODEL_BASE_URL_REQUIRED"
    | "PROVIDER_CONFIG_INVALID"
    | "MODEL_API_TYPE"
    | "MODEL_SCHEMA"
    | "MODEL_DUPLICATE";
  provider?: string;
  modelType?: ModelKind;
  repair?: { index: number; api: string; modelId: string; type: "classifier" | "image" };
  openRouterImage?: OpenRouterImageSetting;
  path: string;
  message: string;
}

export interface AzureUpgradeReport {
  status: "unchanged" | "migrated" | "review";
  files: string[];
  backups: string[];
  issues: string[];
}

export interface ModelSelectionNotice {
  requiresChoice: boolean;
  reason:
    | "provider-invalid"
    | "scope-unavailable"
    | "route-unavailable"
    | "azure-renamed"
    | "restore-fallback"
    | "azure-review"
    | "config-invalid"
    | "radius-retired";
  radiusReplacementAvailable?: boolean;
  requested?: { provider: string; modelId: string };
  actual?: { provider: string; modelId: string };
}

export interface TestResult {
  ok: boolean;
  error?: string;
  latencyMs?: number;
  status?: number;
  responseText?: string;
}

/** Model metadata ready to merge into a models.json model entry. */
export interface ModelInfoFillFields {
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: true;
  input?: string[];
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

export interface ModelInfoFillResult {
  ok: boolean;
  error?: string;
  fields?: ModelInfoFillFields;
  /** Field names whose values actually differ from the current entry. */
  filled?: string[];
  /** True when the answer came from an expired local cache (offline refresh failed). */
  stale?: boolean;
  source?: {
    kind: "models-dev" | "builtin";
    providerName: string;
    matchedBy: "baseUrl" | "host" | "global" | "builtin";
    /** Present when pricing came from a different provider entry than the metadata. */
    priceProviderName?: string;
  };
}

export interface ProviderStatus {
  id: string;
  name: string;
  authenticated?: boolean;
  usesCallbackServer: boolean;
  loggedIn: boolean;
  storedAuthType?: "api_key" | "oauth" | null;
  credentialVersion?: string;
}

export interface ApiKeyProviderStatus {
  id: string;
  displayName: string;
  configured: boolean;
  source?: string;
  modelCount: number;
  chatModelCount?: number;
  auxiliaryModels?: Array<{ id: string; name: string; type: "image" | "classifier" }>;
  storedAuthType?: "api_key" | "oauth" | null;
  credentialVersion?: string;
}

export interface SkillInfo {
  name: string;
  description?: string;
  path?: string;
  [key: string]: unknown;
}

export interface AgentCommand {
  type: string;
  [key: string]: unknown;
}

export interface AgentEvent {
  type: string;
  retryInfo?: SessionRetryInfo | null;
  [key: string]: unknown;
}

export interface RunningStateEvent {
  waitingSessionIds?: string[];
  type: "running";
  sessionIds: string[];
}

export interface CredentialMutationWarning {
  code: "MODEL_SYNC_FAILED";
  message: string;
}

export interface CredentialMutationResult {
  ok: true;
  synchronized: boolean;
  warning?: CredentialMutationWarning;
}

export type LoginProgressEvent =
  | { type: "auth"; url: string; instructions: string | null; token: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      verificationUriComplete?: string;
      intervalSeconds: number | null;
      expiresInSeconds: number | null;
    }
  | { type: "progress"; message: string; links?: Array<{ label: string; url: string }> }
  | { type: "select_request"; message: string; options: Array<{ id: string; label: string }>; token: string }
  | { type: "prompt_request"; message: string; placeholder: string | null; token: string; secret: boolean }
  | { type: "success"; warning?: CredentialMutationWarning }
  | { type: "error"; message: string }
  | { type: "cancelled" };

export interface RpcErrorShape {
  code: string;
  message: string;
  detail?: unknown;
}

export class RpcError extends Error {
  code: string;
  detail?: unknown;

  constructor(shape: RpcErrorShape) {
    super(shape.message);
    this.name = "RpcError";
    this.code = shape.code;
    this.detail = shape.detail;
  }
}
