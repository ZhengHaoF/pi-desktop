/**
 * Single source of truth for selectable Electron smoke scenarios.
 *
 * Order is execution order for the default smoke run. Later scenarios depend
 * on earlier ones (the renderer checks need the host fixtures, and the panel
 * and MCP checks need the loaded renderer), so selecting a scenario runs it
 * plus every earlier scenario as setup. `scripts/check-e2e-index.mjs` reads
 * the names below to verify that package.json aliases and scripts/README.md
 * stay in sync; keep each entry a plain object literal with a `name` field.
 */
export const SMOKE_SCENARIOS = [
  { name: "host", summary: "Host RPC, toolchain ack, git/files/skills/worktree checks in host-checks.ts" },
  { name: "renderer", summary: "Renderer load, settings/chat appearance, channels, HTML preview, session stats" },
  { name: "panel", summary: "Right-panel tab pointer checks (panel-tab-checks.ts)" },
  {
    name: "mcp",
    summary: "MCP UI checks (mcp-ui-checks.ts, including session-tools, shell-settings and presentation sub-checks)",
  },
  { name: "execution-recovery", summary: "Host crash/restart execution recovery (execution-recovery-checks.ts)" },
] as const;

export type SmokeScenarioName = (typeof SMOKE_SCENARIOS)[number]["name"];

const SCENARIO_NAMES: readonly SmokeScenarioName[] = SMOKE_SCENARIOS.map((scenario) => scenario.name);

export function isSmokeScenarioName(value: string): value is SmokeScenarioName {
  return (SCENARIO_NAMES as readonly string[]).includes(value);
}

/** Parse a comma-separated `--only` selection already transported through the environment. */
export function parseSmokeScenarioSelection(raw: string | undefined): SmokeScenarioName[] {
  if (raw === undefined) return [];
  const selected: SmokeScenarioName[] = [];
  for (const token of raw.split(",")) {
    const name = token.trim();
    if (!name) throw new Error(`Invalid smoke scenario selection "${raw}": empty name`);
    if (!isSmokeScenarioName(name)) {
      throw new Error(`Unknown smoke scenario "${name}". Valid scenarios: ${SCENARIO_NAMES.join(", ")}`);
    }
    if (!selected.includes(name)) selected.push(name);
  }
  return selected;
}

/**
 * Resolve the scenarios to actually run. With no selection this is the legacy
 * default: everything except execution-recovery, which only runs when the
 * execution-recovery environment flag is set. With a selection, run the
 * selected scenarios plus every earlier one as setup.
 */
export function resolveEnabledSmokeScenarios(
  selected: readonly SmokeScenarioName[],
  executionRecovery: boolean,
): ReadonlySet<SmokeScenarioName> {
  if (selected.length === 0) {
    return new Set(SCENARIO_NAMES.filter((name) => name !== "execution-recovery" || executionRecovery));
  }
  const lastIndex = Math.max(...selected.map((name) => SCENARIO_NAMES.indexOf(name)));
  return new Set(SCENARIO_NAMES.slice(0, lastIndex + 1));
}
