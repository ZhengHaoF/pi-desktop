import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const root = mkdtempSync(path.join(tmpdir(), "pi-model-reference-migration-"));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_DESKTOP_USER_DATA = path.join(root, "desktop-user-data");
process.env.PI_OFFLINE = "1";
test.after(() => rmSync(root, { recursive: true, force: true }));

const { diffModelReferences, migrateModelReferenceSettings, migrateModelReferenceSettingsFile, modelConfigHandlers } =
  await importTestBundle("model-reference-migration", {
    packages: "external",
    stdin: {
      resolveDir: import.meta.dirname,
      loader: "ts",
      contents: `
      export * from './model-reference-migration.ts';
      export {modelConfigHandlers} from './handlers/models-config.ts';
    `,
    },
  });

const model = (id, extra = {}) => ({
  id,
  name: id,
  contextWindow: 128000,
  maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ...extra,
});
const provider = (...models) => ({
  api: "openai-completions",
  baseUrl: "https://example.invalid/v1",
  apiKey: "fixture-key",
  models,
});

test("model reference diff detects in-place renames but not replacements at the same index", () => {
  const before = { providers: { demo: provider(model("old"), model("kept")) } };
  const renamed = { providers: { demo: provider(model("renamed"), model("kept")) } };
  assert.deepEqual(diffModelReferences(before, renamed), {
    renamed: [{ provider: "demo", from: "old", to: "renamed" }],
    removed: [],
  });

  const replaced = {
    providers: { demo: provider(model("brand-new", { contextWindow: 64000 }), model("kept")) },
  };
  assert.deepEqual(diffModelReferences(before, replaced), {
    renamed: [],
    removed: [{ provider: "demo", id: "old" }],
  });

  assert.deepEqual(diffModelReferences(before, { providers: {} }), {
    renamed: [],
    removed: [
      { provider: "demo", id: "old" },
      { provider: "demo", id: "kept" },
    ],
  });

  const providerRenamed = { providers: { "demo-2": provider(model("renamed"), model("kept")) } };
  assert.deepEqual(diffModelReferences(before, providerRenamed, { demo: "demo-2" }), {
    renamed: [{ provider: "demo-2", from: "old", to: "renamed" }],
    removed: [],
  });
});

test("settings migration rewrites renamed references and prunes removed ones", () => {
  const settings = {
    defaultProvider: "demo",
    defaultModel: "old",
    enabledModels: ["demo/old:high", "demo/removed", "other/keep", "demo/*"],
    modelThinkingLevels: { "demo/old": "max", "demo/removed": "low", "other/keep": "high" },
    compaction: { modelOverrides: { "demo/old": { reserveTokens: 512 }, "demo/removed": { reserveTokens: 1 } } },
    unrelated: true,
  };
  const migrated = migrateModelReferenceSettings(settings, {
    renamed: [{ provider: "demo", from: "old", to: "renamed" }],
    removed: [{ provider: "demo", id: "removed" }],
  });
  assert.equal(migrated.defaultProvider, "demo");
  assert.equal(migrated.defaultModel, "renamed");
  assert.deepEqual(migrated.enabledModels, ["demo/renamed:high", "other/keep", "demo/*"]);
  assert.deepEqual(migrated.modelThinkingLevels, { "demo/renamed": "max", "other/keep": "high" });
  assert.deepEqual(migrated.compaction.modelOverrides, { "demo/renamed": { reserveTokens: 512 } });
  assert.equal(migrated.unrelated, true);
  assert.equal(settings.defaultModel, "old", "input settings are not mutated");

  const cleared = migrateModelReferenceSettings(
    { enabledModels: ["demo/removed"], modelThinkingLevels: { "demo/removed": "low" } },
    { renamed: [], removed: [{ provider: "demo", id: "removed" }] },
  );
  assert.equal("enabledModels" in cleared, false);
  assert.equal("modelThinkingLevels" in cleared, false);

  assert.equal(
    migrateModelReferenceSettings(settings, { renamed: [], removed: [] }),
    settings,
    "no changes leaves settings untouched",
  );
});

test("settings file migration preserves unrelated keys atomically", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-model-reference-file-"));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "settings.json");
  writeFileSync(
    file,
    JSON.stringify({ defaultProvider: "demo", defaultModel: "old", enabledModels: ["demo/old"], keep: 7 }, null, 2),
  );
  const changed = await migrateModelReferenceSettingsFile(dir, {
    renamed: [{ provider: "demo", from: "old", to: "new" }],
    removed: [],
  });
  assert.equal(changed, true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    defaultProvider: "demo",
    defaultModel: "new",
    enabledModels: ["demo/new"],
    keep: 7,
  });
  assert.equal(await migrateModelReferenceSettingsFile(dir, { renamed: [], removed: [] }), false);
});

test("saving models.json migrates references when a model ID is renamed", async () => {
  writeFileSync(path.join(root, "models.json"), JSON.stringify({ providers: { demo: provider(model("old")) } }));
  writeFileSync(
    path.join(root, "settings.json"),
    JSON.stringify(
      {
        defaultProvider: "demo",
        defaultModel: "old",
        enabledModels: ["demo/old:high", "other/keep"],
        modelThinkingLevels: { "demo/old": "max" },
        compaction: { modelOverrides: { "demo/old": { reserveTokens: 512 } } },
        keep: true,
      },
      null,
      2,
    ),
  );
  const initial = await modelConfigHandlers.get();
  const saved = await modelConfigHandlers.set({
    config: { providers: { demo: provider(model("renamed")) } },
    expectedVersion: initial.version,
  });
  assert.equal(saved.ok, true);
  const settings = JSON.parse(readFileSync(path.join(root, "settings.json"), "utf8"));
  assert.equal(settings.defaultModel, "renamed");
  assert.deepEqual(settings.enabledModels, ["demo/renamed:high", "other/keep"]);
  assert.deepEqual(settings.modelThinkingLevels, { "demo/renamed": "max" });
  assert.deepEqual(settings.compaction.modelOverrides, { "demo/renamed": { reserveTokens: 512 } });
  assert.equal(settings.keep, true);
});
