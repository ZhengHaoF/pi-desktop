import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";
const { ToolPermissionPreferences, assertValidDisabledTools } = await importTestBundle("tool-permission-settings", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: 'export {ToolPermissionPreferences, assertValidDisabledTools} from "./tool-permission-settings.ts";',
  },
});

test("tool permissions default to allow-all, persist normalized and reload from disk", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-tool-permissions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "tool-permissions.json"),
    prefs = new ToolPermissionPreferences(file);
  assert.deepEqual(prefs.get(), { version: 1, disabledTools: [] });
  assert.deepEqual(prefs.getDisabledTools(), []);

  const saved = prefs.set([" write ", "read", "read", "bash"]);
  assert.deepEqual(saved, { version: 1, disabledTools: ["bash", "read", "write"] });
  // A fresh instance has no cache and must read the persisted file back.
  assert.deepEqual(new ToolPermissionPreferences(file).get(), saved);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), saved);

  // Returned values are copies: mutating them cannot corrupt the cache.
  saved.disabledTools.pop();
  prefs.get().disabledTools.push("grep");
  assert.deepEqual(prefs.get(), { version: 1, disabledTools: ["bash", "read", "write"] });

  assert.deepEqual(prefs.set([]), { version: 1, disabledTools: [] });
  assert.deepEqual(new ToolPermissionPreferences(file).getDisabledTools(), []);
});

test("tool permission writes validate strictly and unreadable state fails closed", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-tool-permissions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "tool-permissions.json"),
    prefs = new ToolPermissionPreferences(file);
  for (const bad of [undefined, null, "read", 42, {}, ["read", 42], [null], [{}]]) {
    assert.throws(() => prefs.set(bad), /disabledTools must be an array of strings/);
    assert.throws(() => assertValidDisabledTools(bad));
  }
  assert.equal(existsSync(file), false, "rejected writes must not create the file");

  writeFileSync(file, "broken");
  assert.throws(() => new ToolPermissionPreferences(file).get());
  writeFileSync(file, JSON.stringify({ version: 2, disabledTools: [] }));
  assert.throws(() => new ToolPermissionPreferences(file).get());
  writeFileSync(file, JSON.stringify({ version: 1, disabledTools: "read" }));
  assert.throws(() => new ToolPermissionPreferences(file).get());
  writeFileSync(file, JSON.stringify({ version: 1, disabledTools: ["read", 7] }));
  assert.throws(() => new ToolPermissionPreferences(file).get());
  // Unsorted/duplicate persisted entries are normalized on read.
  writeFileSync(file, JSON.stringify({ version: 1, disabledTools: ["write", "read", "read"] }));
  assert.deepEqual(new ToolPermissionPreferences(file).get(), { version: 1, disabledTools: ["read", "write"] });
});

test("subscribers observe every successful set immediately and can unsubscribe", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-tool-permissions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefs = new ToolPermissionPreferences(path.join(root, "tool-permissions.json"));
  const seen = [];
  const unsubscribe = prefs.subscribe((settings) => seen.push(settings));
  prefs.set(["bash"]);
  // Live readers on the same instance see the change without a re-read.
  assert.deepEqual(prefs.getDisabledTools(), ["bash"]);
  assert.deepEqual(seen, [{ version: 1, disabledTools: ["bash"] }]);
  // Listener payloads are copies.
  seen[0].disabledTools.push("read");
  assert.deepEqual(prefs.getDisabledTools(), ["bash"]);
  unsubscribe();
  prefs.set([]);
  assert.equal(seen.length, 1);
  assert.deepEqual(prefs.getDisabledTools(), []);
});
