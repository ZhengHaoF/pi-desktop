import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Read the registered smoke scenario names from the single source of truth in
 * src/smoke/scenario-registry.ts. The registry stays plain object literals so
 * this fast textual read (used before any build) cannot drift from the names
 * the Electron bundle actually registers.
 */
export function extractSmokeScenarioNames(registrySource) {
  const names = [];
  for (const match of registrySource.matchAll(/\bname:\s*"([^"]+)"/g)) {
    names.push(match[1]);
  }
  return names;
}

export function readSmokeScenarioNames(root) {
  const registryPath = path.join(root, "src", "smoke", "scenario-registry.ts");
  return extractSmokeScenarioNames(readFileSync(registryPath, "utf8"));
}

/** Parse repeatable and/or comma-separated `--only <name>` launcher arguments. */
export function parseSmokeOnlyArgs(argv, validNames) {
  const selected = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    let values;
    if (arg === "--only") {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--only requires a scenario name. Valid scenarios: " + validNames.join(", "));
      }
      values = next.split(",");
      index += 1;
    } else if (arg.startsWith("--only=")) {
      values = arg.slice("--only=".length).split(",");
    } else {
      continue;
    }
    for (const value of values) {
      const name = value.trim();
      if (!name)
        throw new Error("--only requires a non-empty scenario name. Valid scenarios: " + validNames.join(", "));
      if (!validNames.includes(name)) {
        throw new Error(`Unknown smoke scenario "${name}". Valid scenarios: ${validNames.join(", ")}`);
      }
      if (!selected.includes(name)) selected.push(name);
    }
  }
  return selected;
}
