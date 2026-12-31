/**
 * Manual, one-way settings sync over the peer plane.
 *
 * Target machine pulls; source machine grants a five-minute one-shot window
 * from its Devices page. Secrets never leave the encrypted peer channel and
 * never reach a renderer: the target host keeps the bundle in memory and
 * returns only a sanitized diff.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  PortableAppearanceSettings,
  SettingsSyncChange,
  SettingsSyncPreview,
  SettingsSyncCategory,
} from "../../contract/desktop.ts";
import { isSelectableToolPreset, type SelectableToolPreset } from "../../shared/tool-presets.ts";
import { normalizeWebSearchSettings, WEB_SEARCH_LIMITS, type WebSearchSettings } from "../../shared/web-search.ts";
import {
  modelsFilePath,
  readModelsFileSnapshot,
  validateModelsConfig,
  writeModelsJson,
} from "../handlers/models-config.ts";
import { inspectModelsConfig, parseModelsConfig } from "../models-config-validation.ts";
import { validateModelEditorConfig } from "../model-editor-validation.ts";
import { reloadSharedModelRuntimeConfig } from "../model-runtime.ts";
import { toolPresetPreferences } from "../tool-preset-settings.ts";
import { cacheWarmingSettings, isCacheWarmingMode, type CacheWarmingMode } from "../cache-warming-settings.ts";
import { aiFeedbackStore } from "../ai-feedback/runtime.ts";
import { webSearchSettings } from "../web-search/settings.ts";
import { peekWebSearchRuntime } from "../web-search/runtime.ts";
import { withLockedJsonFile, type JsonRecord } from "../../shared/node/locked-json-file.ts";
import { callMain } from "../parent-rpc.ts";

const GRANT_TTL_MS = 5 * 60_000;
const MAX_GRANT_TTL_MS = 10 * 60_000;
const PREVIEW_TTL_MS = 10 * 60_000;
const MAX_PENDING = 4;
const MAX_MODELS_BYTES = 2 * 1024 * 1024;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const CATEGORY_VALUES: SettingsSyncCategory[] = ["models", "modelPrefs", "appearance", "agentPrefs", "webSearch"];

export interface AgentBehaviorPrefs {
  defaultToolPreset: SelectableToolPreset;
  cacheWarming: CacheWarmingMode;
  aiFeedbackEnabled: boolean;
}

type ModelConfig = Record<string, unknown>;
type ModelPrefs = {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  enabledModels?: string[];
};

export interface SettingsBundle {
  version: 1;
  sourceHostId: string;
  exportedAt: number;
  categories: SettingsSyncCategory[];
  includeSecrets: boolean;
  models?: {
    config: ModelConfig;
    contentVersion: string;
    providerCount: number;
    secretCount: number;
  };
  modelPrefs?: ModelPrefs;
  appearance?: PortableAppearanceSettings;
  agentPrefs?: AgentBehaviorPrefs;
  webSearch?: {
    settings: WebSearchSettings;
    secretCount: number;
  };
}

type PeerResponse = {
  ok?: boolean;
  result?: unknown;
  error?: { message?: string; code?: string };
};

export interface SettingsSyncOptions {
  agentDir?: string;
  request: (
    hostId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<PeerResponse>;
  selfHostId?: () => string;
  isPeer?: (hostId: string) => boolean;
  /**
   * Official-mode trust: return true when this host may export settings to
   * `fromHostId` without a manual five-minute grant (same-account host that
   * the account service already vouched for). Manual grants stay untouched.
   */
  allowAutoGrant?: (fromHostId: string) => boolean;
  callMain?: typeof callMain;
  validateModels?: (config: Record<string, unknown>) => Promise<string | undefined>;
  reloadModels?: () => Promise<void>;
  readAgentPrefs?: () => Promise<AgentBehaviorPrefs>;
  writeAgentPrefs?: (prefs: AgentBehaviorPrefs) => Promise<void>;
  readWebSearch?: () => WebSearchSettings;
  writeWebSearch?: (settings: WebSearchSettings, includeSecrets: boolean) => Promise<void>;
  onDesktopToolsChanged?: () => void;
  now?: () => number;
  log?: (message: string) => void;
}

type Grant = { expiresAt: number; includeSecrets: boolean };
type Pending = {
  id: string;
  hostId: string;
  categories: SettingsSyncCategory[];
  includeSecrets: boolean;
  expiresAt: number;
  bundle: SettingsBundle;
  expectedModelsVersion: string;
};

function normalizeCategories(value: unknown): SettingsSyncCategory[] {
  if (!Array.isArray(value)) throw new Error("categories must be an array");
  const categories = [...new Set(value)];
  if (
    categories.length === 0 ||
    categories.length > CATEGORY_VALUES.length ||
    categories.some((category) => !CATEGORY_VALUES.includes(category as SettingsSyncCategory))
  ) {
    throw new Error("categories contains an unsupported entry");
  }
  return categories as SettingsSyncCategory[];
}

function settingsPath(agentDir: string): string {
  return path.join(agentDir, "settings.json");
}

function readSettingsRecord(agentDir: string): JsonRecord {
  const file = settingsPath(agentDir);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("settings.json must be an object");
    return parsed as JsonRecord;
  } catch (error) {
    throw new Error(`settings.json is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function modelPrefs(agentDir: string): ModelPrefs {
  const settings = readSettingsRecord(agentDir);
  const result: ModelPrefs = {};
  if (typeof settings.defaultProvider === "string" && settings.defaultProvider) {
    result.defaultProvider = settings.defaultProvider;
  }
  if (typeof settings.defaultModel === "string" && settings.defaultModel) result.defaultModel = settings.defaultModel;
  if (typeof settings.defaultThinkingLevel === "string" && THINKING_LEVELS.has(settings.defaultThinkingLevel)) {
    result.defaultThinkingLevel = settings.defaultThinkingLevel;
  }
  if (Array.isArray(settings.enabledModels)) {
    const enabled = settings.enabledModels.filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    if (enabled.length !== settings.enabledModels.length)
      throw new Error("settings.json contains invalid enabledModels");
    result.enabledModels = enabled;
  }
  return result;
}

function readModelConfig(agentDir: string): { config: ModelConfig; version: string } {
  const snapshot = readModelsFileSnapshot(modelsFilePath(agentDir));
  if (snapshot.raw === null) return { config: { providers: {} }, version: snapshot.version };
  if (snapshot.raw.length > MAX_MODELS_BYTES) throw new Error("models.json is too large to sync");
  const config = parseModelsConfig(snapshot.raw);
  delete config._desktopProviderRenames;
  return { config, version: snapshot.version };
}

function providersOf(config: ModelConfig): Record<string, unknown> {
  const providers = config.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return {};
  return providers as Record<string, unknown>;
}

/** Remove provider-level credentials for the "without secrets" mode. */
function redactModels(config: ModelConfig): { config: ModelConfig; secretCount: number } {
  const copy = structuredClone(config);
  const providers = providersOf(copy);
  let secretCount = 0;
  for (const provider of Object.values(providers)) {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) continue;
    const record = provider as Record<string, unknown>;
    let secret = false;
    if (typeof record.apiKey === "string" && record.apiKey.trim()) {
      delete record.apiKey;
      secret = true;
    }
    if (record.headers && typeof record.headers === "object" && !Array.isArray(record.headers)) {
      delete record.headers;
      secret = true;
    }
    if (secret) secretCount += 1;
  }
  return { config: copy, secretCount };
}

function countSecrets(config: ModelConfig): number {
  let count = 0;
  for (const provider of Object.values(providersOf(config))) {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) continue;
    const record = provider as Record<string, unknown>;
    if (
      (typeof record.apiKey === "string" && record.apiKey.trim()) ||
      (record.headers && typeof record.headers === "object" && !Array.isArray(record.headers))
    ) {
      count += 1;
    }
  }
  return count;
}

function compact(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

function changed(field: string, before: unknown, after: unknown): boolean {
  return !isDeepStrictEqual(before, after);
}

function modelChanges(source: ModelConfig, target: ModelConfig) {
  const sourceProviders = providersOf(source);
  const targetProviders = providersOf(target);
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  let unchanged = 0;
  for (const [name, provider] of Object.entries(sourceProviders)) {
    if (!Object.hasOwn(targetProviders, name)) added.push(name);
    else if (isDeepStrictEqual(provider, targetProviders[name])) unchanged += 1;
    else modified.push(name);
  }
  for (const name of Object.keys(targetProviders)) {
    if (!Object.hasOwn(sourceProviders, name)) removed.push(name);
  }
  added.sort();
  modified.sort();
  removed.sort();
  return { added, modified, removed, unchanged };
}

function modelPrefChanges(source: ModelPrefs, target: ModelPrefs) {
  const fields: Array<keyof ModelPrefs> = ["defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels"];
  return fields
    .filter((field) => changed(field, target[field], source[field]))
    .map((field) => ({
      field,
      ...(target[field] !== undefined ? { before: compact(target[field]) } : {}),
      ...(source[field] !== undefined ? { after: compact(source[field]) } : {}),
    }));
}

const APPEARANCE_FIELDS = ["language", "theme", "chatAppearance", "sessionListMode"] as const;

function appearanceChanges(source: PortableAppearanceSettings, target: PortableAppearanceSettings) {
  return APPEARANCE_FIELDS.filter((field) => changed(field, target[field], source[field])).map((field) => ({
    field,
    ...(target[field] !== undefined ? { before: compact(target[field]) } : {}),
    ...(source[field] !== undefined ? { after: compact(source[field]) } : {}),
  }));
}

const AGENT_PREF_FIELDS = ["defaultToolPreset", "cacheWarming", "aiFeedbackEnabled"] as const;

function agentPrefChanges(source: AgentBehaviorPrefs, target: AgentBehaviorPrefs) {
  return AGENT_PREF_FIELDS.filter((field) => changed(field, target[field], source[field])).map((field) => ({
    field,
    before: compact(target[field]),
    after: compact(source[field]),
  }));
}

const WEB_SEARCH_FIELDS = ["enabled", "providerId", "maxResults", "timeoutMs"] as const;

function describeApiKeys(keys: Record<string, string>): string {
  const providers = Object.entries(keys)
    .filter(([, value]) => value.trim().length > 0)
    .map(([id]) => id)
    .sort();
  return providers.length > 0 ? `${providers.length} (${providers.join(", ")})` : "0";
}

function webSearchChanges(
  source: WebSearchSettings,
  target: WebSearchSettings,
  includeSecrets: boolean,
): SettingsSyncChange[] {
  const changes: SettingsSyncChange[] = WEB_SEARCH_FIELDS.filter((field) =>
    changed(field, target[field], source[field]),
  ).map((field) => ({
    field,
    before: compact(target[field]),
    after: compact(source[field]),
  }));
  if (includeSecrets && !isDeepStrictEqual(target.apiKeys, source.apiKeys)) {
    changes.push({
      field: "apiKeys",
      before: describeApiKeys(target.apiKeys),
      after: describeApiKeys(source.apiKeys),
    });
  }
  return changes;
}

function validateAgentPrefs(value: unknown): AgentBehaviorPrefs {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("agentPrefs must be an object");
  const record = value as Record<string, unknown>;
  if (!isSelectableToolPreset(record.defaultToolPreset)) throw new Error("Invalid defaultToolPreset");
  if (!isCacheWarmingMode(record.cacheWarming)) throw new Error("Invalid cacheWarming");
  if (typeof record.aiFeedbackEnabled !== "boolean") throw new Error("Invalid aiFeedbackEnabled");
  return {
    defaultToolPreset: record.defaultToolPreset,
    cacheWarming: record.cacheWarming,
    aiFeedbackEnabled: record.aiFeedbackEnabled,
  };
}

function validateWebSearchBundle(
  value: unknown,
  includeSecrets: boolean,
): { settings: WebSearchSettings; secretCount: number } {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("webSearch bundle must be an object");
  const record = value as Record<string, unknown>;
  if (!record.settings || typeof record.settings !== "object" || Array.isArray(record.settings)) {
    throw new Error("webSearch bundle is missing settings");
  }
  const raw = record.settings as Record<string, unknown>;
  if (typeof raw.enabled !== "boolean") throw new Error("Invalid webSearch.enabled");
  if (typeof raw.providerId !== "string" || !raw.providerId.trim() || raw.providerId.length > 64) {
    throw new Error("Invalid webSearch.providerId");
  }
  if (
    typeof raw.maxResults !== "number" ||
    !Number.isInteger(raw.maxResults) ||
    raw.maxResults < WEB_SEARCH_LIMITS.maxResults.min ||
    raw.maxResults > WEB_SEARCH_LIMITS.maxResults.max
  ) {
    throw new Error("Invalid webSearch.maxResults");
  }
  if (
    typeof raw.timeoutMs !== "number" ||
    !Number.isInteger(raw.timeoutMs) ||
    raw.timeoutMs < WEB_SEARCH_LIMITS.timeoutMs.min ||
    raw.timeoutMs > WEB_SEARCH_LIMITS.timeoutMs.max
  ) {
    throw new Error("Invalid webSearch.timeoutMs");
  }
  if (!raw.apiKeys || typeof raw.apiKeys !== "object" || Array.isArray(raw.apiKeys)) {
    throw new Error("Invalid webSearch.apiKeys");
  }
  for (const [id, key] of Object.entries(raw.apiKeys as Record<string, unknown>)) {
    if (!id.trim() || typeof key !== "string" || key.length > WEB_SEARCH_LIMITS.apiKeyOverrideMaxLength) {
      throw new Error("Invalid webSearch.apiKeys entry");
    }
  }
  const normalized = normalizeWebSearchSettings(raw);
  if (!includeSecrets && Object.keys(normalized.apiKeys).length > 0) {
    throw new Error("webSearch bundle unexpectedly included apiKeys");
  }
  if (typeof record.secretCount !== "number" || !Number.isSafeInteger(record.secretCount) || record.secretCount < 0) {
    throw new Error("Invalid webSearch.secretCount");
  }
  return { settings: normalized, secretCount: record.secretCount };
}

function validateAppearance(value: unknown): PortableAppearanceSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("appearance must be an object");
  const record = value as Record<string, unknown>;
  const result: PortableAppearanceSettings = {};
  if ("language" in record) {
    if (!["en-US", "zh-CN", "zh-TW"].includes(String(record.language))) throw new Error("Invalid language");
    result.language = record.language as PortableAppearanceSettings["language"];
  }
  if ("theme" in record) {
    if (!["light", "dark", "system"].includes(String(record.theme))) throw new Error("Invalid theme");
    result.theme = record.theme as PortableAppearanceSettings["theme"];
  }
  if ("chatAppearance" in record)
    result.chatAppearance = record.chatAppearance as PortableAppearanceSettings["chatAppearance"];
  if ("sessionListMode" in record) {
    if (!["independent", "aggregated"].includes(String(record.sessionListMode)))
      throw new Error("Invalid session list mode");
    result.sessionListMode = record.sessionListMode as PortableAppearanceSettings["sessionListMode"];
  }
  return result;
}

function validateModelPrefs(value: unknown): ModelPrefs {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("modelPrefs must be an object");
  const record = value as Record<string, unknown>;
  const result: ModelPrefs = {};
  for (const field of ["defaultProvider", "defaultModel"] as const) {
    if (field in record) {
      const raw = record[field];
      if (typeof raw !== "string" || !raw.trim() || raw.length > 256) throw new Error(`Invalid ${field}`);
      result[field] = raw;
    }
  }
  if ((result.defaultProvider && !result.defaultModel) || (!result.defaultProvider && result.defaultModel)) {
    throw new Error("defaultProvider and defaultModel must be supplied together");
  }
  if ("defaultThinkingLevel" in record) {
    if (!THINKING_LEVELS.has(String(record.defaultThinkingLevel))) throw new Error("Invalid defaultThinkingLevel");
    result.defaultThinkingLevel = String(record.defaultThinkingLevel);
  }
  if ("enabledModels" in record) {
    const raw = record.enabledModels;
    if (!Array.isArray(raw) || raw.length > 200) throw new Error("Invalid enabledModels");
    result.enabledModels = raw.map((item) => {
      if (typeof item !== "string" || !item.trim() || item.length > 512) throw new Error("Invalid enabledModels");
      return item;
    });
  }
  return result;
}

/**
 * SettingsSyncService is host-local. It owns source grants and target previews;
 * neither API carries secret values back to the renderer.
 */
export class SettingsSyncService {
  private readonly agentDir: string;
  private readonly now: () => number;
  private readonly grants = new Map<string, Grant>();
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly options: SettingsSyncOptions) {
    this.agentDir = options.agentDir ?? getAgentDir();
    this.now = options.now ?? Date.now;
  }

  /** Source side: allow one paired host to read for a short window. */
  authorize(hostId: string, ttlMs = GRANT_TTL_MS): { expiresAt: number } {
    if (typeof hostId !== "string" || !hostId.trim() || hostId.length > 128) throw new Error("hostId is required");
    if (this.options.isPeer && !this.options.isPeer(hostId)) throw new Error("host is not a paired peer");
    if (!Number.isFinite(ttlMs) || ttlMs < 60_000 || ttlMs > MAX_GRANT_TTL_MS) {
      throw new Error("grant lifetime must be between 1 and 10 minutes");
    }
    const expiresAt = this.now() + ttlMs;
    this.grants.set(hostId, { expiresAt, includeSecrets: true });
    this.options.log?.(`settings grant issued for ${hostId}, expires in ${Math.round(ttlMs / 1000)}s`);
    return { expiresAt };
  }

  /** Peer extras served by the source machine. */
  get extras(): Record<string, (fromHostId: string, params: Record<string, unknown>) => Promise<unknown>> {
    return {
      "peer.settings.export": async (fromHostId, params) => this.exportBundle(fromHostId, params),
    };
  }

  /** Target side: pull a bundle, build a sanitized diff, and keep it pending. */
  async pull(
    hostId: string,
    categoriesValue: unknown,
    includeSecretsValue: unknown,
  ): Promise<{ preview: SettingsSyncPreview }> {
    if (this.options.isPeer && !this.options.isPeer(hostId)) throw new Error("host is not a paired peer");
    const categories = normalizeCategories(categoriesValue);
    if (typeof includeSecretsValue !== "boolean") throw new Error("includeSecrets must be a boolean");
    const includeSecrets = includeSecretsValue;
    const response = await this.options.request(hostId, "peer.settings.export", { categories, includeSecrets }, 60_000);
    if (!response.ok) throw new Error(response.error?.message ?? "the source computer refused this request");
    const bundle = this.parseBundle(response.result, hostId, categories, includeSecrets);
    const targetModels = readModelConfig(this.agentDir);
    const targetModelPrefs = modelPrefs(this.agentDir);
    const targetAppearance = categories.includes("appearance")
      ? await this.readAppearance()
      : ({} satisfies PortableAppearanceSettings);
    const targetAgentPrefs = categories.includes("agentPrefs") ? await this.readAgentPrefs() : undefined;
    const targetWebSearch = categories.includes("webSearch") ? this.readWebSearch() : undefined;

    const previewId = randomUUID();
    const expiresAt = this.now() + PREVIEW_TTL_MS;
    this.prunePending();
    this.pending.set(previewId, {
      id: previewId,
      hostId,
      categories,
      includeSecrets,
      expiresAt,
      bundle,
      expectedModelsVersion: targetModels.version,
    });

    const preview: SettingsSyncPreview = {
      previewId,
      hostId,
      expiresAt,
      categories,
      includeSecrets,
      secretCount: (bundle.models?.secretCount ?? 0) + (bundle.webSearch?.secretCount ?? 0),
      requiresRestart: categories.includes("appearance"),
      ...(bundle.models ? { models: modelChanges(bundle.models.config, targetModels.config) } : {}),
      ...(bundle.modelPrefs ? { modelPrefs: { changes: modelPrefChanges(bundle.modelPrefs, targetModelPrefs) } } : {}),
      ...(bundle.appearance ? { appearance: { changes: appearanceChanges(bundle.appearance, targetAppearance) } } : {}),
      ...(bundle.agentPrefs && targetAgentPrefs
        ? { agentPrefs: { changes: agentPrefChanges(bundle.agentPrefs, targetAgentPrefs) } }
        : {}),
      ...(bundle.webSearch && targetWebSearch
        ? {
            webSearch: {
              changes: webSearchChanges(bundle.webSearch.settings, targetWebSearch, includeSecrets),
              secretCount: bundle.webSearch.secretCount,
            },
          }
        : {}),
    };
    return { preview };
  }

  /** Target side: apply exactly the previewed bundle, once. */
  async apply(previewId: unknown): Promise<{
    applied: boolean;
    requiresRestart: boolean;
    modelsVersion?: string;
    settingsChanged: boolean;
    appearanceChanged: boolean;
  }> {
    if (typeof previewId !== "string" || !previewId) throw new Error("previewId is required");
    const pending = this.pending.get(previewId);
    if (!pending) throw new Error("this preview expired; pull it again");
    if (pending.expiresAt <= this.now()) {
      this.pending.delete(previewId);
      throw new Error("this preview expired; pull it again");
    }
    // A preview is one-use even if a later write fails, so a stale model version
    // can never be replayed over a changed file.
    this.pending.delete(previewId);
    const bundle = pending.bundle;
    let modelsVersion: string | undefined;
    let settingsChanged = false;
    let appearanceChanged = false;

    if (bundle.models) {
      const config = bundle.models.config;
      validateModelEditorConfig(config);
      const issues = inspectModelsConfig(config);
      if (issues.length) {
        throw new Error(
          `Invalid model configuration; nothing was applied: ${issues
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join("; ")}`,
        );
      }
      const validationError = await (this.options.validateModels ?? validateModelsConfig)(config);
      if (validationError) throw new Error(`The model runtime rejected this configuration: ${validationError}`);
      modelsVersion = await writeModelsJson(
        config,
        pending.expectedModelsVersion,
        undefined,
        modelsFilePath(this.agentDir),
      );
      await (this.options.reloadModels ?? reloadSharedModelRuntimeConfig)();
    }

    if (bundle.modelPrefs) {
      await this.writeModelPrefs(bundle.modelPrefs);
      settingsChanged = true;
    }

    if (bundle.appearance) {
      await (this.options.callMain ?? callMain)("settingsSync.applyGeneral", { settings: bundle.appearance }, 10_000);
      appearanceChanged = true;
    }

    if (bundle.agentPrefs) {
      await this.writeAgentPrefs(bundle.agentPrefs);
      settingsChanged = true;
    }

    if (bundle.webSearch) {
      await this.writeWebSearch(bundle.webSearch.settings, pending.includeSecrets);
      settingsChanged = true;
    }

    if (bundle.agentPrefs || bundle.webSearch) {
      this.options.onDesktopToolsChanged?.();
    }

    this.options.log?.(
      `settings applied from ${pending.hostId}: categories=${pending.categories.join(",")} secrets=${pending.includeSecrets} modelsHash=${
        bundle.models?.contentVersion.slice(0, 18) ?? "none"
      } providers=${bundle.models?.providerCount ?? 0}`,
    );
    return {
      applied: true,
      requiresRestart: pending.categories.includes("appearance"),
      ...(modelsVersion ? { modelsVersion } : {}),
      settingsChanged,
      appearanceChanged,
    };
  }

  dispose(): void {
    this.grants.clear();
    this.pending.clear();
  }

  private async exportBundle(fromHostId: string, params: Record<string, unknown>): Promise<SettingsBundle> {
    const autoGrant = this.options.allowAutoGrant?.(fromHostId) === true;
    const grant = this.grants.get(fromHostId);
    const grantActive = grant !== undefined && grant.expiresAt > this.now();
    if (!autoGrant && !grantActive) {
      this.grants.delete(fromHostId);
      throw new Error("this device is not authorized to read settings; authorize it on the source computer first");
    }
    const categories = normalizeCategories(params.categories);
    if (typeof params.includeSecrets !== "boolean") throw new Error("includeSecrets must be a boolean");
    const includeSecrets = params.includeSecrets;
    if (includeSecrets && !autoGrant && grant?.includeSecrets !== true) {
      throw new Error("the source grant does not include secrets");
    }

    const bundle: SettingsBundle = {
      version: 1,
      sourceHostId: this.options.selfHostId?.() ?? "",
      exportedAt: this.now(),
      categories,
      includeSecrets,
    };
    if (categories.includes("models")) {
      const snapshot = readModelConfig(this.agentDir);
      const providerCount = Object.keys(providersOf(snapshot.config)).length;
      const secrets = countSecrets(snapshot.config);
      const config = includeSecrets ? snapshot.config : redactModels(snapshot.config).config;
      bundle.models = {
        config,
        contentVersion: snapshot.version,
        providerCount,
        secretCount: secrets,
      };
    }
    if (categories.includes("modelPrefs")) bundle.modelPrefs = modelPrefs(this.agentDir);
    if (categories.includes("appearance")) {
      bundle.appearance = await (this.options.callMain ?? callMain)("settingsSync.exportGeneral", undefined, 10_000);
    }
    if (categories.includes("agentPrefs")) {
      bundle.agentPrefs = await this.readAgentPrefs();
    }
    if (categories.includes("webSearch")) {
      const current = normalizeWebSearchSettings(this.readWebSearch());
      const secretCount = Object.values(current.apiKeys).filter((value) => value.trim().length > 0).length;
      bundle.webSearch = {
        settings: includeSecrets ? current : { ...current, apiKeys: {} },
        secretCount,
      };
    }
    this.options.log?.(
      `settings exported to ${fromHostId}: categories=${categories.join(",")} providers=${
        bundle.models?.providerCount ?? 0
      } secrets=${bundle.models?.secretCount ?? 0}`,
    );
    // A manual grant is one export window; consuming it keeps the
    // authorization short-lived. Official-mode auto-grants are not consumed —
    // the account session is the trust anchor.
    if (!autoGrant) this.grants.delete(fromHostId);
    return bundle;
  }

  private parseBundle(
    value: unknown,
    expectedSourceHostId: string,
    expectedCategories: SettingsSyncCategory[],
    includeSecrets: boolean,
  ): SettingsBundle {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("the source returned an invalid bundle");
    const bundle = value as SettingsBundle;
    if (bundle.version !== 1) throw new Error("unsupported settings bundle version");
    if (typeof bundle.sourceHostId !== "string" || bundle.sourceHostId !== expectedSourceHostId) {
      throw new Error("settings bundle came from an unexpected host");
    }
    if (bundle.includeSecrets !== includeSecrets) throw new Error("the source returned an unexpected secrets mode");
    const categories = normalizeCategories(bundle.categories);
    if (expectedCategories.some((category) => !categories.includes(category))) {
      throw new Error("the source did not return all requested categories");
    }
    if (categories.includes("models")) {
      if (!bundle.models || typeof bundle.models !== "object") throw new Error("settings bundle is missing models");
      if (!bundle.models.config || typeof bundle.models.config !== "object") {
        throw new Error("settings bundle has an invalid model config");
      }
      if (typeof bundle.models.contentVersion !== "string")
        throw new Error("settings bundle has an invalid model version");
    }
    if (categories.includes("modelPrefs")) bundle.modelPrefs = validateModelPrefs(bundle.modelPrefs);
    if (categories.includes("appearance")) bundle.appearance = validateAppearance(bundle.appearance);
    if (categories.includes("agentPrefs")) bundle.agentPrefs = validateAgentPrefs(bundle.agentPrefs);
    if (categories.includes("webSearch")) bundle.webSearch = validateWebSearchBundle(bundle.webSearch, includeSecrets);
    return bundle;
  }

  private async readAppearance(): Promise<PortableAppearanceSettings> {
    const result = await (this.options.callMain ?? callMain)("settingsSync.exportGeneral", undefined, 10_000);
    return validateAppearance(result);
  }

  private async readAgentPrefs(): Promise<AgentBehaviorPrefs> {
    if (this.options.readAgentPrefs) return validateAgentPrefs(await this.options.readAgentPrefs());
    const [warming] = await Promise.all([cacheWarmingSettings.get()]);
    return validateAgentPrefs({
      defaultToolPreset: toolPresetPreferences().get().preset,
      cacheWarming: warming.mode,
      aiFeedbackEnabled: aiFeedbackStore.getSettings().enabled,
    });
  }

  private async writeAgentPrefs(prefs: AgentBehaviorPrefs): Promise<void> {
    if (this.options.writeAgentPrefs) {
      await this.options.writeAgentPrefs(prefs);
      return;
    }
    toolPresetPreferences().set(prefs.defaultToolPreset);
    await cacheWarmingSettings.set(prefs.cacheWarming);
    await aiFeedbackStore.setEnabled(prefs.aiFeedbackEnabled);
  }

  private readWebSearch(): WebSearchSettings {
    if (this.options.readWebSearch) return normalizeWebSearchSettings(this.options.readWebSearch());
    return webSearchSettings.get();
  }

  private async writeWebSearch(settings: WebSearchSettings, includeSecrets: boolean): Promise<void> {
    if (this.options.writeWebSearch) {
      await this.options.writeWebSearch(settings, includeSecrets);
      return;
    }
    await webSearchSettings.patch({
      enabled: settings.enabled,
      providerId: settings.providerId,
      maxResults: settings.maxResults,
      timeoutMs: settings.timeoutMs,
      ...(includeSecrets ? { apiKeys: settings.apiKeys } : {}),
    });
    await peekWebSearchRuntime()?.refresh();
  }

  private async writeModelPrefs(prefs: ModelPrefs): Promise<void> {
    const file = settingsPath(this.agentDir);
    await withLockedJsonFile(
      file,
      async (current, save, text) => {
        const next: JsonRecord = { ...current };
        for (const field of ["defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels"] as const) {
          if (prefs[field] === undefined) delete next[field];
          else next[field] = prefs[field];
        }
        if (text !== null) {
          try {
            writeFileSync(`${file}.bak`, text, { encoding: "utf8", mode: 0o600 });
          } catch {
            /* a backup must never block the requested edit */
          }
        }
        await save(next);
      },
      undefined,
      { allowEmpty: true },
    );
  }

  private prunePending(): void {
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt <= this.now()) this.pending.delete(id);
    }
    while (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (typeof oldest !== "string") break;
      this.pending.delete(oldest);
    }
  }
}

export function createSettingsSync(options: SettingsSyncOptions): SettingsSyncService {
  return new SettingsSyncService(options);
}
