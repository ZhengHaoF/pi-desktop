import { pruneClearedProviders } from "../../shared/model-overrides";
import { validateModelEditorConfig } from "../model-editor-validation";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createDesktopModelRuntime } from "../model-credentials";
import { testCatalogModel } from "./model-settings";
import { discoverProviderModels } from "../model-discovery";
import type { ApiHandler } from "../../contract/rpc";
import { RpcError } from "../../contract/types";
import { reloadSharedModelRuntimeConfig, getSharedModelRuntime } from "../model-runtime";
import {
  buildModelInfoFill,
  loadModelsDevCatalog,
  matchBuiltinModelFacts,
  matchModelFacts,
  type CatalogLoadResult,
} from "../models-dev-catalog";
import { ensureAzureUpgrade } from "../azure-upgrade";
import { withLockedJsonFile } from "../../shared/node/locked-json-file";
import {
  builtinChatProviders,
  inspectModelsConfig,
  inspectModelsConfigCompatibility,
  parseModelsConfig,
} from "../models-config-validation";
import { ensureProviderRenameSettings, withProviderRenames } from "../provider-renames";
import { diffModelReferences, migrateModelReferenceSettingsFile } from "../model-reference-migration";

export function modelsFilePath(agentDir: string = getAgentDir()): string {
  return path.join(agentDir, "models.json");
}

type ModelsFileSnapshot = { raw: string | null; version: string };

export function modelsContentVersion(raw: string | null): string {
  return raw === null ? "missing" : `sha256:${createHash("sha256").update(raw, "utf8").digest("hex")}`;
}

export function readModelsFileSnapshot(modelsPath: string = modelsFilePath()): ModelsFileSnapshot {
  if (!existsSync(modelsPath)) return { raw: null, version: modelsContentVersion(null) };
  const raw = readFileSync(modelsPath, "utf8");
  return { raw, version: modelsContentVersion(raw) };
}

function readModelsJsonSnapshot(): { config: Record<string, unknown>; version: string } {
  const snapshot = readModelsFileSnapshot();
  if (snapshot.raw === null) return { config: { providers: {} }, version: snapshot.version };
  try {
    return { config: parseModelsConfig(snapshot.raw), version: snapshot.version };
  } catch (e) {
    // ISSUE-009: never silently return empty and allow overwrite of corrupt file
    throw new RpcError({
      code: "PARSE_ERROR",
      message: e instanceof Error ? e.message : "models.json contains invalid JSON",
    });
  }
}

function modelsConfigConflict(expectedVersion: string, currentVersion: string): RpcError {
  return new RpcError({
    code: "CONFLICT",
    message: "models.json changed outside this editor; current edits were not saved",
    detail: { expectedVersion, currentVersion },
  });
}

/**
 * Loads the payload through the SDK exactly like the runtime does. The SDK drops
 * the whole file when a single entry is invalid, so a config it would reject must
 * never reach the disk. Only the user's own providers are checked, so unrelated
 * built-in catalog noise cannot block a save.
 */
export async function validateModelsConfig(config: Record<string, unknown>): Promise<string | undefined> {
  const providerIds = Object.keys((config.providers ?? {}) as Record<string, unknown>);
  if (providerIds.length === 0) return undefined;
  let tempDir: string | undefined;
  try {
    tempDir = mkdtempSync(path.join(tmpdir(), "pi-desktop-model-validate-"));
    const modelsPath = path.join(tempDir, "models.json");
    writeFileSync(modelsPath, JSON.stringify(config, null, 2), "utf8");
    const modelRuntime = await createDesktopModelRuntime({ modelsPath, allowModelNetwork: false });
    const rejected = providerIds.filter((providerId) => !modelRuntime.getProvider(providerId));
    if (rejected.length === 0) return undefined;
    const detail = modelRuntime.getError() ?? "";
    const reason = detail
      .split("\n")
      .filter((line) => !line.startsWith("File:"))
      .join("\n")
      .trim();
    return `models.json would be rejected by the model runtime (providers: ${rejected.join(", ")})${reason ? `:\n${reason}` : "."}`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  } finally {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

export async function writeModelsJson(
  data: Record<string, unknown>,
  expectedVersion: string,
  providerRenames?: unknown,
  modelsPath: string = modelsFilePath(),
): Promise<string> {
  const p = modelsPath;
  return withLockedJsonFile(
    p,
    async () => {
      mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
      const initial = readModelsFileSnapshot(p);
      if (initial.version !== expectedVersion) throw modelsConfigConflict(expectedVersion, initial.version);
      // ISSUE-009: atomic write via temp + rename; keep .bak of previous good file
      const tmp = `${p}.${randomUUID()}.tmp`;
      const bak = `${p}.bak`;
      const serialized = JSON.stringify(
        withProviderRenames(
          initial.raw === null ? { providers: {} } : parseModelsConfig(initial.raw),
          data,
          providerRenames,
        ),
        null,
        2,
      );
      writeFileSync(tmp, serialized, { flag: "wx", encoding: "utf8", mode: 0o600 });
      try {
        const beforeCommit = readModelsFileSnapshot(p);
        if (beforeCommit.version !== expectedVersion) throw modelsConfigConflict(expectedVersion, beforeCommit.version);
        if (beforeCommit.raw !== null) {
          const backup = tmp + ".bak";
          try {
            writeFileSync(backup, beforeCommit.raw, { flag: "wx", encoding: "utf8", mode: 0o600 });
            renameSync(backup, bak);
          } catch {
            try {
              unlinkSync(backup);
            } catch {
              /* no partial backup */
            }
            throw new RpcError({
              code: "BACKUP_FAILED",
              message: "Could not back up models.json. No changes were saved.",
            });
          }
        }
        const latest = readModelsFileSnapshot(p);
        if (latest.version !== expectedVersion) throw modelsConfigConflict(expectedVersion, latest.version);
        renameSync(tmp, p);
      } catch (e) {
        try {
          unlinkSync(tmp);
        } catch {
          /* ignore */
        }
        throw e;
      }
      return modelsContentVersion(serialized);
    },
    undefined,
    { parse: parseModelsConfig },
  );
}

function compatibilityWarnings(config: unknown) {
  const warnings = inspectModelsConfigCompatibility(config);
  return warnings.length ? { warnings } : {};
}

/** Blocking schema issues and non-blocking compatibility warnings, each omitted when empty. */
function configDiagnostics(config: unknown) {
  const issues = inspectModelsConfig(config);
  return {
    builtinChatProviders,
    capabilities: { typedModelWrite: true, typedDraftTest: true },
    ...(issues.length ? { issues } : {}),
    ...compatibilityWarnings(config),
  };
}

type ModelConfigHandlers = {
  get: NonNullable<ApiHandler["modelsConfig.get"]>;
  set: NonNullable<ApiHandler["modelsConfig.set"]>;
  test: NonNullable<ApiHandler["modelsConfig.test"]>;
  discover: NonNullable<ApiHandler["modelsConfig.discover"]>;
  fillModelInfo: NonNullable<ApiHandler["modelsConfig.fillModelInfo"]>;
};

/** Collapses concurrent "fill model info" clicks into one catalog download. */
let catalogLoadInFlight: Promise<CatalogLoadResult> | undefined;

async function loadCatalogOnce(): Promise<CatalogLoadResult> {
  if (!catalogLoadInFlight) {
    catalogLoadInFlight = loadModelsDevCatalog().finally(() => {
      catalogLoadInFlight = undefined;
    });
  }
  return catalogLoadInFlight;
}

export const modelConfigHandlers = {
  discover: async (params) => discoverProviderModels(params?.provider ?? {}, { providerName: params?.providerName }),
  get: async () => {
    // Inspect before migrations. An invalid SDK configuration must remain editable and byte-for-byte intact.
    const original = readModelsJsonSnapshot();
    const originalDiagnostics = configDiagnostics(original.config);
    if (originalDiagnostics.issues) return { ...original, ...originalDiagnostics };
    const azureUpgrade = await ensureAzureUpgrade();
    const snapshot = readModelsJsonSnapshot();
    return { ...snapshot, azureUpgrade, ...configDiagnostics(snapshot.config) };
  },

  set: async (params) => {
    const body = params as { config?: unknown; expectedVersion?: unknown; providerRenames?: unknown };
    const config = body?.config as Record<string, unknown> | undefined;
    // ISSUE-009: refuse to persist empty overwrite without explicit providers key from a real load
    if (!config || typeof config !== "object" || !("providers" in config)) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Invalid models config payload" });
    }
    if (typeof body.expectedVersion !== "string" || !body.expectedVersion) {
      throw new RpcError({ code: "BAD_REQUEST", message: "expectedVersion is required" });
    }
    const versionBeforeValidation = readModelsFileSnapshot().version;
    if (body.expectedVersion !== versionBeforeValidation)
      throw modelsConfigConflict(body.expectedVersion, versionBeforeValidation);
    validateModelEditorConfig(config);
    // Editor removals use undefined; validate exactly the JSON that will be persisted, not those sentinels.
    const persisted = pruneClearedProviders(JSON.parse(JSON.stringify(config)));
    const issues = inspectModelsConfig(persisted);
    if (issues.length)
      throw new RpcError({
        code: "BAD_REQUEST",
        message: `Invalid model configuration; no changes were saved: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
        detail: { issues },
      });
    // Schema-valid entries can still make the SDK drop every provider, so load the
    // payload through the runtime exactly like a restart would before persisting it.
    // Renames only move provider keys, so validating the pre-rename payload covers
    // exactly the entries that will reach the disk.
    const validationError = await validateModelsConfig(persisted);
    if (validationError) {
      throw new RpcError({ code: "BAD_REQUEST", message: validationError });
    }
    const previousConfig = readModelsJsonSnapshot().config;
    const version = await writeModelsJson(persisted, body.expectedVersion, body.providerRenames);
    // Migrate global references now, before other writers can make the settings look newer than the rename.
    if (body.providerRenames !== undefined) await ensureProviderRenameSettings();
    const providerRenames =
      body.providerRenames && typeof body.providerRenames === "object" && !Array.isArray(body.providerRenames)
        ? Object.fromEntries(
            Object.entries(body.providerRenames).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : {};
    const changes = diffModelReferences(previousConfig, readModelsJsonSnapshot().config, providerRenames);
    if (changes.renamed.length || changes.removed.length) {
      try {
        await migrateModelReferenceSettingsFile(getAgentDir(), changes);
      } catch (error) {
        console.warn(`[pi-desktop] model reference migration skipped: ${(error as Error).message}`);
      }
    }
    await reloadSharedModelRuntimeConfig();
    return { ok: true as const, version, ...compatibilityWarnings(persisted) };
  },

  test: async (params) => {
    const body = params;
    const providerName = typeof body.providerName === "string" ? body.providerName.trim() : "";
    if (!providerName) return { ok: false, error: "providerName is required" };
    if (!body.provider || typeof body.provider !== "object") {
      return { ok: false, error: "provider is required" };
    }
    if (!body.model || typeof body.model !== "object") {
      return { ok: false, error: "model is required" };
    }
    const modelId = typeof body.model.id === "string" ? body.model.id.trim() : "";
    if (!modelId) return { ok: false, error: "Model ID is required" };

    const type = body.model.type === undefined ? "chat" : body.model.type;
    if (type !== "chat" && type !== "classifier" && type !== "image")
      throw new RpcError({ code: "BAD_REQUEST", message: "Unknown model type" });
    let tempDir: string | undefined;
    let modelRuntime: Awaited<ReturnType<typeof createDesktopModelRuntime>> | undefined;
    try {
      tempDir = mkdtempSync(path.join(tmpdir(), "pi-desktop-model-test-"));
      const modelsPath = path.join(tempDir, "models.json");
      writeFileSync(
        modelsPath,
        JSON.stringify(
          {
            providers: {
              [providerName]: {
                ...body.provider,
                models: [{ ...body.model, id: modelId }],
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      modelRuntime = await createDesktopModelRuntime({ modelsPath, allowModelNetwork: false });
      const loadError = modelRuntime.getError();
      if (loadError) return { ok: false, error: loadError };

      const model = modelRuntime.getModelOfType(type, providerName, modelId);
      if (!model) return { ok: false, error: `Model not found: ${providerName}/${modelId}` };
      if (!(await modelRuntime.getAuth(model)))
        return { ok: false, error: `No authentication found for "${providerName}"` };
      return await testCatalogModel(modelRuntime, providerName, modelId, type, 20_000);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      await modelRuntime?.dispose();
      if (tempDir) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  },

  fillModelInfo: async (params) => {
    const body = params;
    const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
    if (!modelId) return { ok: false, error: "modelId is required" };
    const providerName = typeof body.providerName === "string" ? body.providerName.trim() : "";
    const provider = (body.provider ?? {}) as Record<string, unknown>;
    const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl : "";
    const model = (body.model ?? {}) as Record<string, unknown>;

    // Primary source: the models.dev database (disk cache first, network when stale).
    // Only the base URL is used, and only locally — nothing about the provider is uploaded.
    try {
      const { catalog, stale } = await loadCatalogOnce();
      const match = matchModelFacts(catalog, { modelId, providerName, baseUrl });
      if (match) {
        const fill = buildModelInfoFill(match, model);
        return {
          ok: true,
          fields: fill.fields,
          filled: fill.filled,
          stale,
          source: {
            kind: "models-dev" as const,
            providerName: match.providerName,
            matchedBy: match.matchedBy,
            ...(match.priceProviderName ? { priceProviderName: match.priceProviderName } : {}),
          },
        };
      }
    } catch {
      // Offline without a usable cache: fall through to the built-in catalogs.
    }

    // Fallback source: the SDK's built-in catalogs. The user's own providers are
    // excluded because metadata-less entries carry injected placeholder values.
    try {
      const snapshot = readModelsJsonSnapshot();
      const runtime = await getSharedModelRuntime();
      const builtin = matchBuiltinModelFacts(runtime, modelId, new Set(Object.keys(snapshot.config.providers ?? {})));
      if (builtin) {
        const fill = buildModelInfoFill(builtin, model);
        return {
          ok: true,
          fields: fill.fields,
          filled: fill.filled,
          source: {
            kind: "builtin" as const,
            providerName: builtin.providerName,
            matchedBy: builtin.matchedBy,
          },
        };
      }
    } catch {
      /* report the miss below */
    }

    return { ok: false, error: `No model information found for "${modelId}".` };
  },
} satisfies ModelConfigHandlers;
