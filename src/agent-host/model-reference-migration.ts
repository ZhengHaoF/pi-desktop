import { existsSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stripThinkingSuffix } from "../shared/thinking-levels";
import { withLockedJsonFile, type JsonRecord } from "../shared/node/locked-json-file";

export type ModelRename = { provider: string; from: string; to: string };
export type ModelRemoval = { provider: string; id: string };
export type ModelReferenceChanges = { renamed: ModelRename[]; removed: ModelRemoval[] };

const record = (value: unknown): value is JsonRecord =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

type ModelEntryLike = { id: string; type: string; entry: JsonRecord };

function providerModels(config: JsonRecord | undefined, provider: string): ModelEntryLike[] {
  const providers = config?.providers;
  if (!record(providers)) return [];
  const providerConfig = providers[provider];
  if (!record(providerConfig) || !Array.isArray(providerConfig.models)) return [];
  const models: ModelEntryLike[] = [];
  for (const entry of providerConfig.models) {
    if (!record(entry) || typeof entry.id !== "string" || !entry.id) continue;
    models.push({ id: entry.id, type: typeof entry.type === "string" ? entry.type : "chat", entry });
  }
  return models;
}

function providerNames(config: JsonRecord | undefined): string[] {
  return config && record(config.providers) ? Object.keys(config.providers) : [];
}

function withoutIdentity(entry: JsonRecord): JsonRecord {
  const { id: _id, name: _name, ...rest } = entry;
  return rest;
}

function sameModelShape(previous: JsonRecord, next: JsonRecord): boolean {
  if (previous.name === next.name) return true;
  return isDeepStrictEqual(withoutIdentity(previous), withoutIdentity(next));
}

function ref(provider: string, id: string): string {
  return provider + "/" + id;
}

/**
 * Compare saved provider definitions before and after an edit. An in-place model
 * rename (same slot, same type, unchanged name or remaining fields) becomes a
 * rename; everything else that disappeared is reported as removed so stale
 * settings references can be pruned. Pairs are conservative: replacing one model
 * with a differently shaped model at the same index is not treated as a rename.
 */
export function diffModelReferences(
  previousConfig: JsonRecord | undefined,
  nextConfig: JsonRecord | undefined,
  providerRenames: Record<string, string> = {},
): ModelReferenceChanges {
  const renamed: ModelRename[] = [];
  const removed: ModelRemoval[] = [];
  const previousProviders = providerNames(previousConfig);
  const nextProviderSet = new Set(providerNames(nextConfig));
  for (const previousProvider of previousProviders) {
    const provider = Object.hasOwn(providerRenames, previousProvider)
      ? providerRenames[previousProvider]
      : previousProvider;
    const previousModels = providerModels(previousConfig, previousProvider);
    const previousIds = [...new Set(previousModels.map((model) => model.id))];
    if (!nextProviderSet.has(provider)) {
      for (const id of previousIds) removed.push({ provider, id });
      continue;
    }
    const nextModels = providerModels(nextConfig, provider);
    const previousSet = new Set(previousIds);
    const nextSet = new Set(nextModels.map((model) => model.id));
    const removedIds = new Set(previousIds.filter((id) => !nextSet.has(id)));
    const addedIds = new Set([...nextSet].filter((id) => !previousSet.has(id)));
    for (let index = 0; index < Math.max(previousModels.length, nextModels.length); index++) {
      const before = previousModels[index];
      const after = nextModels[index];
      if (!before || !after || before.id === after.id || before.type !== after.type) continue;
      if (!removedIds.has(before.id) || !addedIds.has(after.id)) continue;
      if (!sameModelShape(before.entry, after.entry)) continue;
      renamed.push({ provider, from: before.id, to: after.id });
      removedIds.delete(before.id);
      addedIds.delete(after.id);
    }
    for (const id of removedIds) removed.push({ provider, id });
  }
  return { renamed, removed };
}

function renameFor(changes: ModelReferenceChanges, reference: string): ModelRename | undefined {
  return changes.renamed.find((rename) => ref(rename.provider, rename.from) === reference);
}

function isRemoved(changes: ModelReferenceChanges, reference: string): boolean {
  return changes.removed.some((removed) => ref(removed.provider, removed.id) === reference);
}

function migrateRefKey(changes: ModelReferenceChanges, key: string): string | undefined {
  const rename = renameFor(changes, key);
  if (rename) return ref(rename.provider, rename.to);
  return isRemoved(changes, key) ? undefined : key;
}

/** Apply model ID renames and prune references to deleted models in Pi settings. */
export function migrateModelReferenceSettings(settings: JsonRecord, changes: ModelReferenceChanges): JsonRecord {
  if (!changes.renamed.length && !changes.removed.length) return settings;
  const result = structuredClone(settings);
  if (typeof result.defaultProvider === "string" && typeof result.defaultModel === "string") {
    const rename = changes.renamed.find(
      (entry) => entry.provider === result.defaultProvider && entry.from === result.defaultModel,
    );
    if (rename) result.defaultModel = rename.to;
  }
  if (Array.isArray(result.enabledModels)) {
    const next: unknown[] = [];
    for (const value of result.enabledModels) {
      if (typeof value !== "string") {
        next.push(value);
        continue;
      }
      const trimmed = value.trim();
      const base = stripThinkingSuffix(trimmed);
      const suffix = trimmed.slice(base.length);
      const rename = renameFor(changes, base);
      if (rename) next.push(ref(rename.provider, rename.to) + suffix);
      else if (!isRemoved(changes, base)) next.push(value);
    }
    if (next.length) result.enabledModels = next;
    else delete result.enabledModels;
  }
  if (record(result.modelThinkingLevels)) {
    const levels: JsonRecord = {};
    for (const [key, value] of Object.entries(result.modelThinkingLevels)) {
      const migrated = migrateRefKey(changes, key);
      if (migrated !== undefined) levels[migrated] = value;
    }
    if (Object.keys(levels).length) result.modelThinkingLevels = levels;
    else delete result.modelThinkingLevels;
  }
  if (record(result.compaction) && record(result.compaction.modelOverrides)) {
    const overrides: JsonRecord = {};
    for (const [key, value] of Object.entries(result.compaction.modelOverrides)) {
      const migrated = migrateRefKey(changes, key);
      if (migrated !== undefined) overrides[migrated] = value;
    }
    result.compaction = { ...result.compaction, modelOverrides: overrides };
  }
  return isDeepStrictEqual(result, settings) ? settings : result;
}

/** Best-effort update of the shared settings.json after models.json is saved. */
export async function migrateModelReferenceSettingsFile(
  agentDir: string,
  changes: ModelReferenceChanges,
): Promise<boolean> {
  if (!changes.renamed.length && !changes.removed.length) return false;
  const filename = path.join(agentDir, "settings.json");
  if (!existsSync(filename)) return false;
  let changed = false;
  await withLockedJsonFile(filename, async (current, save) => {
    const next = migrateModelReferenceSettings(current, changes);
    if (next === current) return;
    await save(next);
    changed = true;
  });
  return changed;
}
