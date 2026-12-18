#!/usr/bin/env node
/**
 * Fast drift check between the smoke scenario registry
 * (src/smoke/scenario-registry.ts), the public `test:e2e:*` package.json
 * aliases, and the hand-maintained index in scripts/README.md. Runs in
 * milliseconds and never launches Electron.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readSmokeScenarioNames } from "./smoke-scenarios.mjs";

const SCENARIO_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALIAS_TOKEN_RE = /\btest:e2e:[a-z0-9]+(?:-[a-z0-9]+)*/g;

export function checkE2eIndex(root) {
  const errors = [];
  let packageJson;
  let readme;
  let scenarioNames;
  try {
    packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  } catch (error) {
    return [`package.json is missing or invalid: ${error instanceof Error ? error.message : String(error)}`];
  }
  try {
    readme = readFileSync(path.join(root, "scripts", "README.md"), "utf8");
  } catch {
    readme = "";
    errors.push("scripts/README.md is missing");
  }
  try {
    scenarioNames = readSmokeScenarioNames(root);
  } catch (error) {
    return [
      ...errors,
      `src/smoke/scenario-registry.ts is missing or unreadable: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }

  const scripts = packageJson.scripts ?? {};
  const aliases = Object.keys(scripts).filter((name) => name.startsWith("test:e2e:"));
  const documentedAliases = new Set(readme.match(ALIAS_TOKEN_RE) ?? []);

  if (scenarioNames.length === 0) errors.push("scenario registry registers no smoke scenarios");
  const seen = new Set();
  for (const name of scenarioNames) {
    if (!SCENARIO_NAME_RE.test(name)) errors.push(`scenario name "${name}" is not a stable lowercase domain name`);
    if (seen.has(name)) errors.push(`duplicate smoke scenario name "${name}" in scenario registry`);
    seen.add(name);
  }

  for (const name of scenarioNames) {
    const alias = `test:e2e:${name}`;
    const command = scripts[alias];
    if (!command) {
      errors.push(`smoke scenario "${name}" has no ${alias} alias in package.json`);
    } else {
      const onlyMatch = command.match(/--only(?:=|\s+)([a-z0-9]+(?:-[a-z0-9]+)*(?:,[a-z0-9]+(?:-[a-z0-9]+)*)*)/);
      const selected = onlyMatch ? onlyMatch[1].split(",") : [];
      if (!selected.includes(name)) {
        errors.push(`${alias} must select its scenario via --only ${name} (got: ${command})`);
      }
    }
    if (!documentedAliases.has(alias))
      errors.push(`smoke scenario "${name}" (${alias}) is not documented in scripts/README.md`);
    if (!readme.includes(`--only ${name}`) && !readme.includes(`--only=${name}`)) {
      errors.push(`smoke scenario "${name}" has no --only ${name} entry in scripts/README.md`);
    }
  }

  for (const alias of aliases) {
    if (!String(scripts[alias] ?? "").trim()) errors.push(`${alias} has an empty command in package.json`);
    if (!documentedAliases.has(alias)) errors.push(`${alias} is not documented in scripts/README.md`);
  }

  for (const token of documentedAliases) {
    if (!(token in scripts)) errors.push(`scripts/README.md documents ${token}, which is not a package.json script`);
  }

  return errors;
}

function parseRootArg(argv) {
  const rootIndex = argv.indexOf("--root");
  if (rootIndex >= 0 && argv[rootIndex + 1]) return path.resolve(argv[rootIndex + 1]);
  const rootEquals = argv.find((arg) => arg.startsWith("--root="));
  if (rootEquals) return path.resolve(rootEquals.slice("--root=".length));
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

const invokedAsCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  const errors = checkE2eIndex(parseRootArg(process.argv.slice(2)));
  if (errors.length > 0) {
    for (const error of errors) console.error(`check:e2e-index: ${error}`);
    process.exit(1);
  }
  console.log("check:e2e-index: registry, test:e2e:* aliases, and scripts/README.md are in sync");
}
