import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { extractSpecifiers, getChangedFiles, selectChangedTestPlan } from "./changed-tests.mjs";

test("extractSpecifiers matches module imports/exports and ignores stub object keys", () => {
  const sample = `
    import "./styles.css";
    import { helper } from "../shared/helper.ts";
    const dynamicMod = await import("./dynamic-part.mjs");
    const stdin = 'export {FileViewer} from "./FileViewer.tsx"; export * as api from "@/lib/api-client";';
    const stubs = { "@/i18n": "stub", "@/hooks/useTheme": "stub" };
  `;
  assert.deepEqual(extractSpecifiers(sample), [
    "./styles.css",
    "../shared/helper.ts",
    "./dynamic-part.mjs",
    "./FileViewer.tsx",
    "@/lib/api-client",
  ]);
});

test("selectChangedTestPlan skips non-code changes and escalates shared boundary changes", () => {
  assert.equal(selectChangedTestPlan("/repo", []).mode, "none");

  const docsOnly = selectChangedTestPlan("/repo", ["docs/mesh-handoff.md", "AGENTS.md", "README.md"]);
  assert.equal(docsOnly.mode, "skip");
  assert.deepEqual(docsOnly.testFiles, []);

  const contractChange = selectChangedTestPlan("/repo", ["src/contract/types.ts", "docs/notes.md"]);
  assert.equal(contractChange.mode, "full");
  assert.deepEqual(contractChange.testFiles, ["src/**/*.test.mjs", "scripts/**/*.test.mjs"]);

  const sharedChange = selectChangedTestPlan("/repo", ["src/shared/pi-tool-policy.ts"]);
  assert.equal(sharedChange.mode, "full");
});

test("selectChangedTestPlan follows transitive imports, renderer @ aliases, and feature-dir fallback", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-changed-tests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(path.join(root, "src/agent-host/peer"), { recursive: true });
  mkdirSync(path.join(root, "src/agent-host/remote"), { recursive: true });
  mkdirSync(path.join(root, "src/renderer/components"), { recursive: true });
  mkdirSync(path.join(root, "src/renderer/lib"), { recursive: true });
  mkdirSync(path.join(root, "scripts"), { recursive: true });

  writeFileSync(path.join(root, "src/agent-host/peer/peer-shell.ts"), "export const run = () => 1;\n");
  writeFileSync(
    path.join(root, "src/agent-host/peer/peer-service.ts"),
    'import { run } from "./peer-shell.ts"; export const serve = () => run();\n',
  );
  writeFileSync(
    path.join(root, "src/agent-host/peer/peer-service.test.mjs"),
    'import { serve } from "./peer-service.ts";\n',
  );
  writeFileSync(path.join(root, "src/agent-host/peer/unrelated.test.mjs"), "export {};\n");
  writeFileSync(path.join(root, "src/agent-host/remote/controller.ts"), "export const ctrl = 1;\n");
  writeFileSync(path.join(root, "src/agent-host/remote/remote.test.mjs"), "export {};\n");
  writeFileSync(path.join(root, "src/agent-host/index.ts"), "export const boot = 1;\n");
  writeFileSync(path.join(root, "src/renderer/components/FileViewer.tsx"), "export function FileViewer() {}\n");
  writeFileSync(
    path.join(root, "src/renderer/components/file-viewer.test.mjs"),
    "const code = 'export {FileViewer} from \"@/components/FileViewer.tsx\";';\n",
  );

  const peerPlan = selectChangedTestPlan(root, ["src/agent-host/peer/peer-shell.ts"]);
  assert.equal(peerPlan.mode, "targeted");
  assert.deepEqual(peerPlan.testFiles, ["src/agent-host/peer/peer-service.test.mjs"]);

  const viewerPlan = selectChangedTestPlan(root, ["src/renderer/components/FileViewer.tsx"]);
  assert.equal(viewerPlan.mode, "targeted");
  assert.deepEqual(viewerPlan.testFiles, ["src/renderer/components/file-viewer.test.mjs"]);

  const featureFallback = selectChangedTestPlan(root, ["src/agent-host/remote/controller.ts"]);
  assert.equal(featureFallback.mode, "targeted");
  assert.deepEqual(featureFallback.testFiles, ["src/agent-host/remote/remote.test.mjs"]);

  const entrypointOnly = selectChangedTestPlan(root, ["src/agent-host/index.ts"]);
  assert.equal(entrypointOnly.mode, "skip");
  assert.deepEqual(entrypointOnly.unmatchedCodeFiles, ["src/agent-host/index.ts"]);
});

test("selectChangedTestPlan maps E2E index and launcher files to fast tests only", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-changed-tests-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "src/smoke"), { recursive: true });
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  writeFileSync(path.join(root, "src/smoke/scenario-registry.ts"), "export const SMOKE_SCENARIOS = [];\n");
  writeFileSync(path.join(root, "scripts/check-e2e-index.test.mjs"), "export {};\n");
  writeFileSync(path.join(root, "scripts/smoke-electron.test.mjs"), "export {};\n");

  const indexOnly = selectChangedTestPlan(root, ["scripts/README.md"]);
  assert.equal(indexOnly.mode, "targeted");
  assert.deepEqual(indexOnly.testFiles, ["scripts/check-e2e-index.test.mjs"]);
  assert.deepEqual(indexOnly.unmatchedCodeFiles, []);

  for (const changed of ["src/smoke/scenario-registry.ts", "scripts/smoke-electron.mjs"]) {
    const plan = selectChangedTestPlan(root, [changed]);
    assert.equal(plan.mode, "targeted", changed);
    assert.deepEqual(plan.testFiles, ["scripts/check-e2e-index.test.mjs", "scripts/smoke-electron.test.mjs"], changed);
    assert.deepEqual(plan.unmatchedCodeFiles, [], changed);
  }
});

test("getChangedFiles merges diff, untracked, and optional base ref", () => {
  const calls = [];
  const files = getChangedFiles("/repo", {
    baseRef: "origin/main",
    execGit(args) {
      calls.push(args);
      if (args[3] === "origin/main...HEAD") return "src/a.ts\n";
      if (args[3] === "HEAD") return "src\\b.ts\nsrc/a.ts\n";
      return "docs/new.md\n";
    },
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(files, ["docs/new.md", "src/a.ts", "src/b.ts"]);
});
