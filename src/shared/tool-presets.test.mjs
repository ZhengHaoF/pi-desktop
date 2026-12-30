import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_TOOL_PRESET,
  getPresetFromTools,
  getSelectedToolNames,
  getToolNamesForPreset,
  PRESET_DEFAULT,
  PRESET_FULL,
} from "./tool-presets.ts";
import { WEB_SEARCH_TOOL_NAMES } from "./web-search.ts";

const tools = (activeNames) =>
  PRESET_FULL.map((name) => ({ name, description: name, active: activeNames.includes(name) }));

test("new sessions default to the full preset when no desktop preference is stored", () => {
  assert.equal(DEFAULT_TOOL_PRESET, "full");
});

test("tool preset detection distinguishes none, default, full, and custom built-ins", () => {
  assert.equal(getPresetFromTools(tools([])), "none");
  assert.equal(getPresetFromTools(tools(PRESET_DEFAULT)), "default");
  assert.equal(getPresetFromTools(tools(PRESET_FULL)), "full");
  assert.equal(getPresetFromTools(tools(["read"])), "custom");
  assert.equal(getPresetFromTools(tools(PRESET_FULL.filter((name) => name !== "codemode"))), "custom");
  assert.ok(getToolNamesForPreset("full").includes("codemode"));
  assert.ok(getToolNamesForPreset("full").includes("tool_search"));
});

test("preset detection accepts shell-executor swaps like stored Windows selections", () => {
  // Windows sessions persist PowerShell in place of bash with an explicit grant; the grant is still the preset.
  const granted = (names) => names.map((name) => ({ name, description: name, active: true, executionAllowed: true }));
  const powershellFull = PRESET_FULL.map((name) => (name === "bash" ? "powershell" : name));
  assert.equal(getPresetFromTools(granted(powershellFull)), "full");
  assert.equal(
    getPresetFromTools(granted(PRESET_DEFAULT.map((name) => (name === "bash" ? "powershell" : name)))),
    "default",
  );
});

test("the live feedback tool never becomes part of a persisted preset", () => {
  const selected = [
    ...PRESET_DEFAULT.map((name) => ({ name, description: name, active: true })),
    { name: "ai_feedback", description: "feedback", active: true, executionAllowed: true },
  ];
  assert.deepEqual(getSelectedToolNames(selected), PRESET_DEFAULT);
  assert.equal(getPresetFromTools(selected), "default");
});

test("preset tool arrays are defensive copies", () => {
  const selected = getToolNamesForPreset("full");
  selected.pop();
  assert.deepEqual(getToolNamesForPreset("full"), PRESET_FULL);
  assert.deepEqual(getToolNamesForPreset("none"), []);
});

test("web tools join the full preset only while explicitly available", () => {
  // Without availability information (channel presets, plain calls) they stay out.
  assert.deepEqual(getToolNamesForPreset("full"), PRESET_FULL);
  assert.ok(!getToolNamesForPreset("full", []).some((name) => WEB_SEARCH_TOOL_NAMES.includes(name)));

  const available = [
    { name: "web_search", available: true },
    { name: "web_fetch", available: false },
  ];
  const full = getToolNamesForPreset("full", available);
  assert.ok(full.includes("web_search"));
  assert.ok(!full.includes("web_fetch"));

  // A session whose selection already contains web tools still detects as full.
  const selected = [...PRESET_FULL, ...WEB_SEARCH_TOOL_NAMES];
  assert.equal(getPresetFromTools(selected.map((name) => ({ name, description: name, active: true }))), "full");
});
