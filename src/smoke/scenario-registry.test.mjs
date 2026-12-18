import assert from "node:assert/strict";
import test from "node:test";
import { parseSmokeScenarioSelection, resolveEnabledSmokeScenarios } from "./scenario-registry.ts";

const names = (scenarios) => [...scenarios];

test("default smoke preserves the legacy scenario set and opt-in recovery", () => {
  assert.deepEqual(names(resolveEnabledSmokeScenarios([], false)), ["host", "renderer", "panel", "mcp"]);
  assert.deepEqual(names(resolveEnabledSmokeScenarios([], true)), [
    "host",
    "renderer",
    "panel",
    "mcp",
    "execution-recovery",
  ]);
});

test("a selected scenario includes only its registered setup dependencies", () => {
  assert.deepEqual(names(resolveEnabledSmokeScenarios(["host"], false)), ["host"]);
  assert.deepEqual(names(resolveEnabledSmokeScenarios(["panel"], false)), ["host", "renderer", "panel"]);
  assert.deepEqual(names(resolveEnabledSmokeScenarios(["execution-recovery"], false)), [
    "host",
    "renderer",
    "panel",
    "mcp",
    "execution-recovery",
  ]);
});

test("environment selection validates, trims, and de-duplicates scenario names", () => {
  assert.deepEqual(parseSmokeScenarioSelection(undefined), []);
  assert.deepEqual(parseSmokeScenarioSelection("panel, mcp,panel"), ["panel", "mcp"]);
  assert.throws(() => parseSmokeScenarioSelection("host,,panel"), /empty name/);
  assert.throws(() => parseSmokeScenarioSelection("ghost"), /Unknown smoke scenario "ghost"/);
});
