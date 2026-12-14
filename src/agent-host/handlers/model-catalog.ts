import { implicitSessionModel } from "../new-session-default";
import path from "node:path";
import { radiusDefaultVersion, replaceRadiusDefault } from "../model-settings-store";
import { retiredRadius, retiredRadiusSelection, radiusAvailable } from "../radius-retirement";
import { assertSessionWorkingDirectory } from "../directory-validation";
import { getAgentDir, type ModelRuntime, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ApiHandler } from "../../contract/rpc";
import {
  RpcError,
  type ModelInfo,
  type ModelCatalogStatus,
  type ModelCatalogWarning,
  type ModelPreferencesResult,
  type ModelsListResult,
} from "../../contract/types";
import { modelCatalogRefreshCoordinator } from "../model-runtime";
import { createDesktopAgentSessionServices as createAgentSessionServices } from "../desktop-session-services";
import { stripThinkingSuffix } from "../../shared/thinking-levels";

/** Thinking levels the desktop editor offers; the SDK also accepts "max". */
const THINKING_LEVEL_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

type PersistedThinkingLevel = Parameters<SettingsManager["setDefaultThinkingLevel"]>[0];

function normalizeThinkingLevelInput(value: unknown): PersistedThinkingLevel | null {
  if (value === null) return null;
  if (typeof value !== "string" || !THINKING_LEVEL_VALUES.includes(value as (typeof THINKING_LEVEL_VALUES)[number])) {
    throw new RpcError({
      code: "BAD_REQUEST",
      message: `level must be one of ${THINKING_LEVEL_VALUES.join(", ")}, or null`,
    });
  }
  return value as PersistedThinkingLevel;
}

function projectModel(model: ModelInfo & { api?: string }): ModelInfo {
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    ...(model.api === "pi-virtual" ? { virtual: true } : {}),
    ...(model.label ? { label: model.label } : {}),
    ...(typeof model.rank === "number" && Number.isFinite(model.rank) ? { rank: model.rank } : {}),
  };
}

function resolveDefaultModel(
  settings: Pick<SettingsManager, "getDefaultProvider" | "getDefaultModel">,
): { provider: string; modelId: string } | null {
  const provider = settings.getDefaultProvider();
  const modelId = settings.getDefaultModel();
  if (!provider || !modelId) return null;
  // A default whose provider lost its credentials or was renamed by an Azure
  // migration is still projected: dropping it would silently authorize a
  // replacement the user never chose.
  return { provider, modelId };
}

/**
 * Mirrors Pi's own persisted-default handling: Pi's picker and model cycling
 * still honor enabledModels, so a default outside that scope is added back.
 */
export function includeDefaultModelInEnabled(
  enabledModels: string[] | undefined,
  provider: string,
  modelId: string,
): string[] | undefined {
  if (!enabledModels || enabledModels.length === 0) return enabledModels;
  const reference = `${provider}/${modelId}`.toLowerCase();
  if (enabledModels.some((entry) => stripThinkingSuffix(entry).toLowerCase() === reference)) return enabledModels;
  return [...enabledModels, `${provider}/${modelId}`];
}

export function projectModelPreferences<
  T extends ModelInfo & {
    api?: string;
    reasoning?: boolean;
    thinkingLevelMap?: Record<string, string | null>;
  },
>(
  available: readonly T[],
  enabledModels: string[] | undefined,
  settings: Pick<
    SettingsManager,
    "getDefaultProvider" | "getDefaultModel" | "getDefaultThinkingLevel" | "getAllModelThinkingLevels"
  >,
): ModelPreferencesResult {
  const models = available.map(projectModel);
  const normalized = [...new Set((enabledModels ?? []).map(stripThinkingSuffix).filter(Boolean))];
  // Level capability comes from the same SDK rule models.list uses. Only the
  // capability fields are consulted, so the widened stub type is safe here.
  const thinkingLevels: Record<string, string[]> = {};
  for (const model of available) {
    thinkingLevels[`${model.provider}:${model.id}`] = getSupportedThinkingLevels(model as unknown as Model<Api>);
  }
  return {
    models,
    // Still reported for Pi's own scoped picker and model cycling; the desktop
    // model picker itself shows every available model.
    enabledModels: normalized.length > 0 ? normalized : null,
    defaultModel: resolveDefaultModel(settings),
    defaultThinkingLevel: settings.getDefaultThinkingLevel() ?? null,
    modelThinkingLevels: settings.getAllModelThinkingLevels(),
    thinkingLevels,
  };
}

function normalizeEnabledModelsInput(value: unknown): string[] | undefined {
  if (value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 2000) {
    throw new RpcError({
      code: "BAD_REQUEST",
      message: "enabledModels must be null or a non-empty array with at most 2000 entries",
    });
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const valueEntry of value) {
    if (typeof valueEntry !== "string") {
      throw new RpcError({ code: "BAD_REQUEST", message: "Every enabled model reference must be a string" });
    }
    const modelReference = stripThinkingSuffix(valueEntry);
    if (!modelReference || modelReference.length > 512) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Invalid enabled model reference" });
    }
    if (!seen.has(modelReference)) {
      seen.add(modelReference);
      normalized.push(modelReference);
    }
  }
  return normalized;
}

function hasMatchingEnabledModel<T extends { id: string; provider: string }>(
  available: readonly T[],
  enabledModels: string[],
): boolean {
  const refs = new Set(enabledModels);
  return available.some((model) => refs.has(`${model.provider}/${model.id}`) || refs.has(model.id));
}

function resolveModelsCwd(params: { cwd?: string } | void): string {
  const cwd = params?.cwd || process.cwd();
  assertSessionWorkingDirectory(cwd);
  return cwd;
}

export type AvailableModel = Awaited<ReturnType<ModelRuntime["getAvailable"]>>[number];

async function resolveAvailableModels(
  modelRuntime: ModelRuntime,
  signal?: AbortSignal,
): Promise<{ models: AvailableModel[]; warnings: ModelCatalogWarning[] }> {
  const snapshot = [...modelRuntime.getAvailableSnapshot()];
  const snapshotByProvider = new Map<string, AvailableModel[]>();
  for (const model of snapshot) {
    const models = snapshotByProvider.get(model.provider) ?? [];
    models.push(model);
    snapshotByProvider.set(model.provider, models);
  }

  const results = await Promise.all(
    [...modelRuntime.getProviders()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(async (provider) => {
        try {
          const models = [...(await modelRuntime.getAvailable(provider.id, { signal }))];
          return { models, warning: undefined };
        } catch (error) {
          if (signal?.aborted) throw signal.reason ?? error;
          return {
            models: snapshotByProvider.get(provider.id) ?? [],
            warning: {
              provider: provider.id,
              code: "PROVIDER_AVAILABILITY_FAILED" as const,
              message: `Unable to check ${provider.id} model availability; the last known state remains available.`,
            },
          };
        }
      }),
  );
  signal?.throwIfAborted();
  return {
    models: results.flatMap((result) => result.models).filter((m) => !retiredRadius(m)),
    warnings: results.flatMap((result) => (result.warning ? [result.warning] : [])),
  };
}

export async function projectModelsList(
  modelRuntime: ModelRuntime,
  settings: SettingsManager,
  catalog: ModelCatalogStatus,
  options: { signal?: AbortSignal; cachedOnly?: boolean } = {},
): Promise<ModelsListResult> {
  const availability = options.cachedOnly
    ? { models: [...modelRuntime.getAvailableSnapshot()], warnings: [] }
    : await resolveAvailableModels(modelRuntime, options.signal);
  const available = availability.models.filter((m) => !retiredRadius(m));
  // The desktop picker lists every available model (ff8c560) rather than
  // filtering through enabledModels.
  const models = available.map(projectModel);

  let defaultModel = resolveDefaultModel(settings);
  if (!defaultModel) {
    const model = await implicitSessionModel(modelRuntime, settings);
    if (model) defaultModel = { provider: model.provider, modelId: model.id };
  }

  const retiredDefault = retiredRadiusSelection(defaultModel ?? undefined, (p, id) => modelRuntime.getModel?.(p, id));
  const nameMap: Record<string, string> = {};
  const thinkingLevels: Record<string, string[]> = {};
  const thinkingLevelMaps: Record<string, Record<string, string | null>> = {};
  for (const model of available) {
    const key = `${model.provider}:${model.id}`;
    nameMap[key] = model.name;
    thinkingLevels[key] = getSupportedThinkingLevels(model);
    if (model.thinkingLevelMap) thinkingLevelMaps[key] = model.thinkingLevelMap;
  }

  return {
    models,
    imageInputs: Object.fromEntries(
      available.flatMap((m) => {
        const input =
          m.api === "pi-virtual"
            ? "routed"
            : Array.isArray(m.input)
              ? m.input.includes("image")
                ? "image"
                : "text"
              : undefined;
        return input ? [[`${m.provider}:${m.id}`, input]] : [];
      }),
    ),
    defaultModel,
    ...(retiredDefault ? { retiredRadiusDefault: true, radiusReplacementAvailable: radiusAvailable(available) } : {}),
    thinkingLevels,
    thinkingLevelMaps,
    nameMap,
    catalog: availability.warnings.length
      ? { ...catalog, warnings: [...catalog.warnings, ...availability.warnings] }
      : catalog,
  };
}

type ModelCatalogHandlers = {
  list: NonNullable<ApiHandler["models.list"]>;
  refresh: NonNullable<ApiHandler["models.refresh"]>;
  cancelRefresh: NonNullable<ApiHandler["models.refreshCancel"]>;
  getPreferences: NonNullable<ApiHandler["models.preferences.get"]>;
  setPreferences: NonNullable<ApiHandler["models.preferences.set"]>;
  setDefaultModel: NonNullable<ApiHandler["models.default.set"]>;
  setThinkingLevelDefault: NonNullable<ApiHandler["models.thinkingLevel.set"]>;
};

function retiredDefault(services: Awaited<ReturnType<typeof createAgentSessionServices>>, cwd: string) {
  const { settingsManager: settings, modelRuntime } = services;
  if (
    settings.getDefaultProvider() !== "radius" ||
    settings.getDefaultModel() !== "balanced" ||
    !retiredRadiusSelection({ provider: "radius", modelId: "balanced" }, (p, id) => modelRuntime.getModel(p, id))
  )
    return;
  const project = settings.getProjectSettings();
  const local = project.defaultProvider !== undefined || project.defaultModel !== undefined;
  if (local && !settings.isProjectTrusted()) return;
  const scope = local ? ("project" as const) : ("global" as const);
  const directory = local ? path.join(cwd, ".pi") : services.agentDir;
  return { directory, scope, version: radiusDefaultVersion(directory) };
}

function preferences(
  services: Awaited<ReturnType<typeof createAgentSessionServices>>,
  cwd: string,
  available: AvailableModel[],
) {
  const result = projectModelPreferences(
    available,
    services.settingsManager.getEnabledModels(),
    services.settingsManager,
  );
  const retired = retiredDefault(services, cwd);
  if (retired) result.retiredRadiusDefault = { scope: retired.scope, version: retired.version };
  return result;
}

export const modelCatalogHandlers = {
  list: async (params) => {
    const cwd = resolveModelsCwd(params as { cwd?: string } | void);
    const agentDir = getAgentDir();
    const services = await createAgentSessionServices({ cwd, agentDir });
    return projectModelsList(services.modelRuntime, services.settingsManager, {
      source: process.env.PI_OFFLINE === undefined ? "cache" : "offline",
      refreshed: false,
      aborted: false,
      warnings: [],
    });
  },

  refresh: async (params) => {
    const { requestId } = params as { cwd?: string; requestId: string };
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(requestId)) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Invalid model refresh request id" });
    }
    const cwd = resolveModelsCwd(params);
    const agentDir = getAgentDir();
    return modelCatalogRefreshCoordinator.refresh(
      cwd,
      requestId,
      (signal) => createAgentSessionServices({ cwd, agentDir, modelRuntimeSignal: signal }),
      ({ services, catalog }, signal) =>
        projectModelsList(services.modelRuntime, services.settingsManager, catalog, {
          signal,
          cachedOnly: catalog.aborted,
        }),
    );
  },

  cancelRefresh: (params) => {
    const { requestId } = params as { requestId: string };
    return { ok: true as const, cancelled: modelCatalogRefreshCoordinator.cancel(requestId) };
  },

  getPreferences: async (params) => {
    const cwd = resolveModelsCwd(params as { cwd?: string } | void);
    const services = await createAgentSessionServices({ cwd, agentDir: getAgentDir() });
    const { models: available } = await resolveAvailableModels(services.modelRuntime);
    return preferences(services, cwd, available);
  },

  setPreferences: async (params) => {
    const cwd = resolveModelsCwd(params);
    const services = await createAgentSessionServices({ cwd, agentDir: getAgentDir() });
    const { models: available } = await resolveAvailableModels(services.modelRuntime);
    if ("replaceRetiredDefault" in params) {
      const change = params.replaceRetiredDefault;
      const retired = retiredDefault(services, cwd);
      if (!retired || !change || change.scope !== retired.scope || change.expectedVersion !== retired.version)
        throw new RpcError({
          code: "CONFLICT",
          message: "Default model settings changed. Reload before choosing a replacement.",
        });
      if (
        "enabledModels" in params ||
        !available.some((m) => m.provider === change.provider && m.id === change.modelId && m.api !== "pi-virtual")
      )
        throw new RpcError({ code: "BAD_REQUEST", message: "Choose an available model to replace radius/balanced." });
      await replaceRadiusDefault(retired.directory, retired.version, change.provider, change.modelId);
      await services.settingsManager.reload();
      return preferences(services, cwd, available);
    }
    const enabledModels = normalizeEnabledModelsInput(params.enabledModels);
    if (enabledModels && !hasMatchingEnabledModel(available, enabledModels)) {
      throw new RpcError({ code: "BAD_REQUEST", message: "At least one available model must remain enabled" });
    }
    services.settingsManager.setEnabledModels(enabledModels);
    await services.settingsManager.flush();
    return preferences(services, cwd, available);
  },

  setDefaultModel: async (params) => {
    const body = params as { cwd?: string; provider?: unknown; modelId?: unknown };
    const cwd = resolveModelsCwd(body);
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
    if (!provider || !modelId) {
      throw new RpcError({ code: "BAD_REQUEST", message: "provider and modelId are required" });
    }
    const services = await createAgentSessionServices({ cwd, agentDir: getAgentDir() });
    const { models: available } = await resolveAvailableModels(services.modelRuntime);
    if (!available.some((model) => model.provider === provider && model.id === modelId)) {
      throw new RpcError({ code: "BAD_REQUEST", message: `Model is not available: ${provider}/${modelId}` });
    }
    const settings = services.settingsManager;
    settings.setDefaultModelAndProvider(provider, modelId);
    const enabledModels = includeDefaultModelInEnabled(settings.getEnabledModels(), provider, modelId);
    if (enabledModels) settings.setEnabledModels(enabledModels);
    await settings.flush();
    if (settings.drainErrors().some((error) => error.scope === "global")) {
      throw new RpcError({ code: "INTERNAL", message: "Global Pi settings could not be saved" });
    }
    return preferences(services, cwd, available);
  },

  setThinkingLevelDefault: async (params) => {
    const body = params as { cwd?: string; provider?: unknown; modelId?: unknown; level?: unknown };
    const cwd = resolveModelsCwd(body);
    const level = normalizeThinkingLevelInput(body.level);
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
    if (provider !== "" && modelId === "") {
      throw new RpcError({ code: "BAD_REQUEST", message: "modelId is required when provider is set" });
    }
    if (provider === "" && modelId !== "") {
      throw new RpcError({ code: "BAD_REQUEST", message: "provider is required when modelId is set" });
    }
    const services = await createAgentSessionServices({ cwd, agentDir: getAgentDir() });
    const { models: available } = await resolveAvailableModels(services.modelRuntime);
    const settings = services.settingsManager;
    if (provider && modelId) {
      if (!available.some((model) => model.provider === provider && model.id === modelId)) {
        throw new RpcError({ code: "BAD_REQUEST", message: `Model is not available: ${provider}/${modelId}` });
      }
      if (level === null) settings.removeModelThinkingLevel(provider, modelId);
      else settings.setModelThinkingLevel(provider, modelId, level);
    } else if (level === null) {
      // The SDK has no remove counterpart for the global default; assigning
      // undefined drops the persisted key and restores the built-in fallback.
      settings.setDefaultThinkingLevel(undefined as unknown as PersistedThinkingLevel);
    } else {
      settings.setDefaultThinkingLevel(level);
    }
    await settings.flush();
    if (settings.drainErrors().some((error) => error.scope === "global")) {
      throw new RpcError({ code: "INTERNAL", message: "Global Pi settings could not be saved" });
    }
    return preferences(services, cwd, available);
  },
} satisfies ModelCatalogHandlers;
