// Source-shape guard for ProcessPanel: bounded plain-text logs, lifecycle
// controls and containment-failure actions. No render test exists yet; replace
// this file with one once ProcessPanel gets a render harness.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./ProcessPanel.tsx", import.meta.url), "utf8");
const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const settings = await readFile(new URL("./SettingsConfig.tsx", import.meta.url), "utf8");
const permissions = await readFile(new URL("./settings/PermissionsSettings.tsx", import.meta.url), "utf8");
const contract = await readFile(new URL("../../contract/processes.ts", import.meta.url), "utf8");

test("managed process UI pulls bounded plain-text logs from availability events", () => {
  assert.match(panel, /subscribe\("processes\.output"/);
  assert.match(panel, /call\("processes\.read"/);
  assert.match(panel, /slice\(-2_000\)/);
  assert.match(panel, /role="log"/);
  assert.doesNotMatch(panel, /dangerouslySetInnerHTML|innerHTML\s*=/);
  const outputEvent = contract.slice(contract.indexOf("export interface ManagedProcessOutputEvent"));
  assert.doesNotMatch(outputEvent.split("}", 1)[0], /text|records|output:/);
});

test("managed process UI exposes lifecycle controls and independent Browser opening", () => {
  for (const method of ["stop", "restart", "dismiss", "export", "write"]) {
    assert.match(panel, new RegExp(`call\\(\\"processes\\.${method}\\"`));
  }
  assert.match(panel, /browserCreateUserTab/);
  // Endpoint tabs belong to the conversation currently on screen, not to the
  // (possibly background) conversation that started the process.
  assert.match(panel, /ownerSessionId: currentSessionId/);
  assert.match(shell, /<ProcessPanel[\s\S]*currentSessionId=\{selectedSession\?\.id \?\? null\}/);
  assert.match(shell, /PROCESSES_TAB_ID/);
  assert.match(shell, /activateUi/);
});

test("managed process setting defaults on when ready and follows the Main capability projection", () => {
  // The switch moved from General settings into the Permissions tab; General
  // keeps only a jump link so there is a single source of truth.
  assert.doesNotMatch(settings, /state\.managedProcessesEnabled/);
  assert.match(settings, /managedProcessesGeneralHint/);
  assert.match(permissions, /useState\(false\)/);
  assert.match(permissions, /state\.managedProcessesEnabled !== false/);
  assert.match(permissions, /getManagedProcessCapability/);
  assert.match(permissions, /managedCapability\?\.ready/);
  assert.doesNotMatch(permissions, /window\.piBridge\.platform === "win32"/);
  assert.match(permissions, /managedProcessesEnabled/);
  assert.match(permissions, /not a sandbox/);
});

test("managed process UI keeps lifecycle and readiness independent", () => {
  const activeStates = contract.slice(
    contract.indexOf("export const MANAGED_PROCESS_ACTIVE_STATES"),
    contract.indexOf("export type ManagedProcessActiveState"),
  );
  assert.doesNotMatch(activeStates, /"ready"/);
  assert.match(contract, /active: boolean/);
  assert.match(contract, /readiness: ManagedProcessReadiness/);
  assert.match(panel, /selected\.readiness/);
  assert.match(panel, /selected\.active/);
  assert.doesNotMatch(panel, /state === "ready"/);
});

test("containment failures are explicit and retain stop-all plus diagnostics actions", () => {
  assert.match(panel, /selected\.state === "lost"/);
  assert.match(panel, /call\("processes\.stopAll"/);
  assert.match(panel, /exportDiagnostics/);
  assert.match(panel, /role="alert"/);
});

test("settings nav places External Agents immediately after MCP", () => {
  const mcpIndex = settings.indexOf('{ id: "mcp"');
  const externalIndex = settings.indexOf('{ id: "externalAgent"');
  const browserIndex = settings.indexOf('{ id: "browser"');
  assert.ok(mcpIndex >= 0 && externalIndex > mcpIndex && browserIndex > externalIndex);
  assert.match(settings, /externalAgentTab/);
  assert.match(settings, /\| "externalAgent"/);
  assert.match(settings, /activeTab === "externalAgent" && <ExternalAgentSettings \/>/);
});
