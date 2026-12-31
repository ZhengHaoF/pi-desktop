/**
 * Settings sync tests: source grants, encrypted-bundle parsing, sanitized
 * previews and target-side apply. Fake transport keeps secrets out of logs.
 */
import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const { createSettingsSync } = await importTestBundle("src/agent-host/peer/settings-sync", {
  packages: "external",
  stdin: {
    contents: 'export { createSettingsSync } from "./peer/settings-sync.ts";\n',
    resolveDir: path.resolve(import.meta.dirname, ".."),
    sourcefile: "settings-sync-test-entry.ts",
    loader: "ts",
  },
});

function tempAgent(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-settings-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function provider(apiKey) {
  return {
    baseUrl: "https://example.test/v1",
    api: "openai-completions",
    models: [{ id: "test-model" }],
    ...(apiKey ? { apiKey } : {}),
  };
}

function writeAgent(dir, models, settings) {
  writeFileSync(path.join(dir, "models.json"), JSON.stringify(models, null, 2));
  writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings, null, 2));
}

const sourceAppearance = { language: "zh-CN", theme: "dark", sessionListMode: "aggregated" };
const targetAppearance = { language: "en-US", theme: "light", sessionListMode: "independent" };

function makePair(t, { includeSecrets = true, transformBundle, autoGrantHost } = {}) {
  const sourceDir = tempAgent(t);
  const targetDir = tempAgent(t);
  let sourceAgentPrefs = {
    defaultToolPreset: "full",
    cacheWarming: "idle",
    aiFeedbackEnabled: true,
  };
  let targetAgentPrefs = {
    defaultToolPreset: "default",
    cacheWarming: "off",
    aiFeedbackEnabled: false,
  };
  let sourceWebSearch = {
    enabled: true,
    providerId: "tavily",
    maxResults: 8,
    timeoutMs: 12000,
    apiKeys: {
      tavily: "tvly-source-secret",
      exa: "exa-source-secret",
    },
  };
  let targetWebSearch = {
    enabled: false,
    providerId: "bing",
    maxResults: 5,
    timeoutMs: 15000,
    apiKeys: {
      bing: "bing-target-secret",
      tavily: "tvly-target-old",
    },
  };
  let desktopToolsChangedCount = 0;
  writeAgent(
    sourceDir,
    {
      providers: {
        shared: provider("sk-source"),
        "source-only": provider("sk-source-only"),
      },
    },
    {
      defaultProvider: "shared",
      defaultModel: "test-model",
      defaultThinkingLevel: "high",
      enabledModels: ["shared/test-model"],
    },
  );
  writeAgent(
    targetDir,
    {
      providers: {
        shared: provider("sk-target"),
        local: provider("sk-local"),
      },
    },
    {
      defaultProvider: "local",
      defaultModel: "test-model",
      defaultThinkingLevel: "low",
      enabledModels: ["local/test-model"],
    },
  );

  let appliedAppearance;
  const source = createSettingsSync({
    agentDir: sourceDir,
    selfHostId: () => "host-a",
    isPeer: (hostId) => hostId === "host-b",
    ...(autoGrantHost ? { allowAutoGrant: (hostId) => hostId === autoGrantHost } : {}),
    callMain: async (method) => {
      if (method !== "settingsSync.exportGeneral") throw new Error(`unexpected call ${method}`);
      return sourceAppearance;
    },
    validateModels: async () => undefined,
    reloadModels: async () => undefined,
    readAgentPrefs: async () => sourceAgentPrefs,
    readWebSearch: () => sourceWebSearch,
    now: () => 1_000,
  });
  const target = createSettingsSync({
    agentDir: targetDir,
    selfHostId: () => "host-b",
    isPeer: (hostId) => hostId === "host-a",
    callMain: async (method, params) => {
      if (method === "settingsSync.exportGeneral") return targetAppearance;
      if (method === "settingsSync.applyGeneral") {
        appliedAppearance = params.settings;
        return { applied: true, restartRequired: true };
      }
      throw new Error(`unexpected call ${method}`);
    },
    validateModels: async () => undefined,
    reloadModels: async () => undefined,
    readAgentPrefs: async () => targetAgentPrefs,
    writeAgentPrefs: async (prefs) => {
      targetAgentPrefs = prefs;
    },
    readWebSearch: () => targetWebSearch,
    writeWebSearch: async (settings, keepSecrets) => {
      targetWebSearch = keepSecrets ? settings : { ...settings, apiKeys: targetWebSearch.apiKeys };
    },
    onDesktopToolsChanged: () => {
      desktopToolsChangedCount += 1;
    },
    now: () => 1_000,
    request: async (hostId, method, params) => {
      assert.equal(hostId, "host-a");
      assert.equal(method, "peer.settings.export");
      try {
        const result = await source.extras[method]("host-b", params);
        return { ok: true, result: transformBundle ? transformBundle(result) : result };
      } catch (error) {
        return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
      }
    },
  });
  return {
    source,
    target,
    sourceDir,
    targetDir,
    appliedAppearance: () => appliedAppearance,
    getTargetAgentPrefs: () => targetAgentPrefs,
    getTargetWebSearch: () => targetWebSearch,
    getDesktopToolsChangedCount: () => desktopToolsChangedCount,
    includeSecrets,
  };
}

test("settings sync rejects a pull until the source grants its peer", async (t) => {
  const pair = makePair(t);
  await assert.rejects(pair.target.pull("host-a", ["models"], true), /not authorized|authorize/i);
});

test("settings sync preview never carries provider keys and apply writes them locally", async (t) => {
  const pair = makePair(t);
  const { expiresAt } = pair.source.authorize("host-b");
  assert.equal(expiresAt, 1_000 + 5 * 60_000);

  const { preview } = await pair.target.pull("host-a", ["models", "modelPrefs", "appearance"], true);
  const rendered = JSON.stringify(preview);
  assert.doesNotMatch(rendered, /sk-source/);
  assert.doesNotMatch(rendered, /apiKey/);
  assert.deepEqual(preview.models.added, ["source-only"]);
  assert.deepEqual(preview.models.removed, ["local"]);
  assert.deepEqual(preview.models.modified, ["shared"]);
  assert.equal(preview.secretCount, 2);
  assert.equal(preview.requiresRestart, true);
  assert.equal(preview.modelPrefs.changes.length, 3);
  assert.equal(preview.appearance.changes.length, 3);

  const result = await pair.target.apply(preview.previewId);
  assert.equal(result.applied, true);
  assert.equal(result.requiresRestart, true);
  const targetModels = JSON.parse(readFileSync(path.join(pair.targetDir, "models.json"), "utf8"));
  assert.equal(targetModels.providers["source-only"].apiKey, "sk-source-only");
  assert.equal(targetModels.providers.shared.apiKey, "sk-source");
  assert.equal(targetModels.providers.local, undefined);
  const targetSettings = JSON.parse(readFileSync(path.join(pair.targetDir, "settings.json"), "utf8"));
  assert.equal(targetSettings.defaultProvider, "shared");
  assert.equal(targetSettings.defaultThinkingLevel, "high");
  assert.deepEqual(targetSettings.enabledModels, ["shared/test-model"]);
  assert.deepEqual(pair.appliedAppearance(), sourceAppearance);
  assert.equal(existsSync(path.join(pair.targetDir, "models.json.bak")), true);
  assert.equal(existsSync(path.join(pair.targetDir, "settings.json.bak")), true);
});

test("settings sync grants are consumed after one export", async (t) => {
  const pair = makePair(t);
  pair.source.authorize("host-b");
  await pair.target.pull("host-a", ["models"], true);
  await assert.rejects(pair.target.pull("host-a", ["models"], true), /not authorized|authorize/i);
});

test("without secrets the source strips provider keys before transport", async (t) => {
  const pair = makePair(t);
  pair.source.authorize("host-b");
  const { preview } = await pair.target.pull("host-a", ["models"], false);
  assert.equal(preview.includeSecrets, false);
  assert.equal(preview.secretCount, 2);
  // Pull again would need a fresh grant; applying this redacted bundle is still
  // allowed in a later UX pass, so only verify the bundle did not include keys.
  assert.doesNotMatch(JSON.stringify(preview), /sk-source/);
});

test("settings sync previews and applies agentPrefs and webSearch with secrets", async (t) => {
  const pair = makePair(t);
  pair.source.authorize("host-b");

  const { preview } = await pair.target.pull("host-a", ["agentPrefs", "webSearch"], true);
  const rendered = JSON.stringify(preview);
  assert.doesNotMatch(rendered, /tvly-source-secret/);
  assert.doesNotMatch(rendered, /exa-source-secret/);
  assert.doesNotMatch(rendered, /bing-target-secret/);
  assert.equal(preview.secretCount, 2);
  assert.equal(preview.webSearch.secretCount, 2);
  assert.equal(preview.requiresRestart, false);
  assert.deepEqual(
    preview.agentPrefs.changes.map((c) => c.field),
    ["defaultToolPreset", "cacheWarming", "aiFeedbackEnabled"],
  );
  assert.deepEqual(
    preview.webSearch.changes.map((c) => c.field),
    ["enabled", "providerId", "maxResults", "timeoutMs", "apiKeys"],
  );

  const result = await pair.target.apply(preview.previewId);
  assert.equal(result.applied, true);
  assert.equal(result.settingsChanged, true);
  assert.equal(result.requiresRestart, false);
  assert.deepEqual(pair.getTargetAgentPrefs(), {
    defaultToolPreset: "full",
    cacheWarming: "idle",
    aiFeedbackEnabled: true,
  });
  assert.deepEqual(pair.getTargetWebSearch(), {
    enabled: true,
    providerId: "tavily",
    maxResults: 8,
    timeoutMs: 12000,
    apiKeys: {
      tavily: "tvly-source-secret",
      exa: "exa-source-secret",
    },
  });
  assert.equal(pair.getDesktopToolsChangedCount(), 1);
});

test("webSearch sync without secrets strips source apiKeys and preserves target apiKeys", async (t) => {
  const pair = makePair(t);
  pair.source.authorize("host-b");

  const { preview } = await pair.target.pull("host-a", ["webSearch"], false);
  assert.equal(preview.includeSecrets, false);
  assert.equal(preview.secretCount, 2);
  assert.equal(preview.webSearch.secretCount, 2);
  assert.equal(
    preview.webSearch.changes.some((c) => c.field === "apiKeys"),
    false,
  );
  assert.doesNotMatch(JSON.stringify(preview), /tvly-source-secret/);

  const result = await pair.target.apply(preview.previewId);
  assert.equal(result.applied, true);
  assert.deepEqual(pair.getTargetWebSearch(), {
    enabled: true,
    providerId: "tavily",
    maxResults: 8,
    timeoutMs: 12000,
    apiKeys: {
      bing: "bing-target-secret",
      tavily: "tvly-target-old",
    },
  });
});

test("webSearch sync rejects bundles that include apiKeys when includeSecrets is false", async (t) => {
  const pair = makePair(t, {
    transformBundle: (bundle) => {
      bundle.webSearch.settings.apiKeys = { tavily: "leaked-key" };
      return bundle;
    },
  });
  pair.source.authorize("host-b");

  await assert.rejects(pair.target.pull("host-a", ["webSearch"], false), /unexpectedly included apiKeys/i);
});

test("official-mode auto grant exports settings with secrets without a manual window", async (t) => {
  const pair = makePair(t, { autoGrantHost: "host-b" });

  // No pair.source.authorize(...) call: the account session is the trust anchor.
  const first = await pair.target.pull("host-a", ["models", "webSearch"], true);
  assert.equal(first.preview.includeSecrets, true);
  assert.equal(first.preview.secretCount, 4);
  assert.doesNotMatch(JSON.stringify(first.preview), /sk-source|tvly-source-secret/);

  const applied = await pair.target.apply(first.preview.previewId);
  assert.equal(applied.applied, true);
  const targetModels = JSON.parse(readFileSync(path.join(pair.targetDir, "models.json"), "utf8"));
  assert.equal(targetModels.providers["source-only"].apiKey, "sk-source-only");
  assert.deepEqual(pair.getTargetWebSearch().apiKeys, {
    tavily: "tvly-source-secret",
    exa: "exa-source-secret",
  });

  // Auto grants are not consumed: the trusted host can pull again.
  const second = await pair.target.pull("host-a", ["models"], true);
  assert.equal(second.preview.includeSecrets, true);
  assert.equal(second.preview.categories.includes("models"), true);
});

test("auto grant only applies to the host the predicate vouches for", async (t) => {
  const pair = makePair(t, { autoGrantHost: "host-someone-else" });
  await assert.rejects(pair.target.pull("host-a", ["models"], true), /not authorized|authorize/i);
});
