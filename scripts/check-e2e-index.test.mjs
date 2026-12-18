import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checker = path.join(repoRoot, "scripts", "check-e2e-index.mjs");

function runChecker(root) {
  return spawnSync(process.execPath, [checker, "--root", root], { encoding: "utf8" });
}

function makeFixture(t, { scenarios, scripts, readme }) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-e2e-index-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  mkdirSync(path.join(root, "src", "smoke"), { recursive: true });
  const entries = scenarios.map((name) => `  { name: "${name}", summary: "fixture" },`).join("\n");
  writeFileSync(
    path.join(root, "src", "smoke", "scenario-registry.ts"),
    `export const SMOKE_SCENARIOS = [\n${entries}\n] as const;\n`,
  );
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts }, null, 2));
  writeFileSync(path.join(root, "scripts", "README.md"), readme);
  return root;
}

const coherent = {
  scenarios: ["host", "panel"],
  scripts: {
    "test:e2e:host": "node scripts/smoke-electron.mjs --only host",
    "test:e2e:panel": "node scripts/smoke-electron.mjs --only panel",
    "test:e2e:herdr": "node scripts/test-herdr-e2e.mjs",
  },
  readme: [
    "| test:e2e:host | --only host |",
    "| test:e2e:panel | --only panel |",
    "| test:e2e:herdr | independent |",
  ].join("\n"),
};

test("check:e2e-index passes on the real repository", () => {
  const result = spawnSync(process.execPath, [checker], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /in sync/);
});

test("check:e2e-index passes on a coherent fixture root", (t) => {
  const result = runChecker(makeFixture(t, coherent));
  assert.equal(result.status, 0, result.stderr);
});

test("check:e2e-index rejects duplicate registry scenario names", (t) => {
  const root = makeFixture(t, { ...coherent, scenarios: ["host", "host"] });
  const result = runChecker(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /duplicate smoke scenario name "host"/);
});

test("check:e2e-index rejects a scenario without an alias or index entry", (t) => {
  const root = makeFixture(t, {
    ...coherent,
    scripts: { "test:e2e:host": coherent.scripts["test:e2e:host"] },
    readme: "| test:e2e:host | --only host |",
  });
  const result = runChecker(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /smoke scenario "panel" has no test:e2e:panel alias/);
});

test("check:e2e-index rejects an alias that does not select its scenario via --only", (t) => {
  const root = makeFixture(t, {
    ...coherent,
    scripts: {
      ...coherent.scripts,
      "test:e2e:panel": "node scripts/smoke-electron.mjs --only host",
    },
  });
  const result = runChecker(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /test:e2e:panel must select its scenario via --only panel/);
});

test("check:e2e-index does not count a longer prefixed alias as documentation", (t) => {
  const root = makeFixture(t, {
    ...coherent,
    scripts: {
      ...coherent.scripts,
      "test:e2e:host-extra": "node scripts/test-herdr-e2e.mjs",
    },
    readme:
      "| test:e2e:host-extra | independent |\n| test:e2e:panel | --only panel |\n| test:e2e:herdr | independent |",
  });
  const result = runChecker(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /test:e2e:host\) is not documented/);
});

test("check:e2e-index rejects an undocumented alias and a documented unknown alias", (t) => {
  const undocumented = runChecker(
    makeFixture(t, { ...coherent, readme: "| test:e2e:host | --only host |\n| test:e2e:panel | --only panel |" }),
  );
  assert.equal(undocumented.status, 1);
  assert.match(undocumented.stderr, /test:e2e:herdr is not documented/);

  const unknown = runChecker(
    makeFixture(t, { ...coherent, readme: coherent.readme + "\n| test:e2e:ghost | --only ghost |" }),
  );
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /documents test:e2e:ghost, which is not a package\.json script/);
});
