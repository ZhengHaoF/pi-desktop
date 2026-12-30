import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { assertNoLegacyTestBundleUsage } from "./test-bundle.mjs";

const defaultTimeoutMs = 120_000;
const maxDefaultConcurrency = 12;

export function parseTestTimeout(value) {
  if (value === undefined || value === "") return defaultTimeoutMs;
  if (!/^\d+$/.test(value)) throw new Error(`PI_TEST_TIMEOUT_MS must be a positive integer, received ${value}`);
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error(`PI_TEST_TIMEOUT_MS must be a positive integer, received ${value}`);
  }
  return timeout;
}

export function defaultTestConcurrency(parallelism = availableParallelism()) {
  const value = Math.floor(Number(parallelism));
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.max(1, Math.min(value, maxDefaultConcurrency));
}

export function parseTestConcurrency(value, defaultConcurrency = defaultTestConcurrency()) {
  if (!Number.isSafeInteger(defaultConcurrency) || defaultConcurrency <= 0) {
    throw new Error(
      `PI_TEST_CONCURRENCY defaultConcurrency must be a positive integer, received ${defaultConcurrency}`,
    );
  }
  if (value === undefined || value === "") return defaultConcurrency;
  const concurrency =
    typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new Error(`PI_TEST_CONCURRENCY must be a positive integer, received ${value}`);
  }
  return concurrency;
}

export function parseTestShard(value) {
  if (value === undefined || value === "") return undefined;
  const invalid = () =>
    new Error(`PI_TEST_SHARD must be in the form <index>/<total> with 1 <= index <= total, received ${value}`);
  let index;
  let total;
  if (typeof value === "string") {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
    if (!match) throw invalid();
    index = Number(match[1]);
    total = Number(match[2]);
  } else if (value !== null && typeof value === "object" && "index" in value && "total" in value) {
    index = Number(value.index);
    total = Number(value.total);
  } else {
    throw invalid();
  }
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || total < 1 || index > total) {
    throw invalid();
  }
  return `${index}/${total}`;
}

export function createTestCommand({
  timeoutMs = defaultTimeoutMs,
  concurrency,
  shard,
  files,
  parallelism,
  defaultConcurrency,
} = {}) {
  const targets = files?.length ? files : ["src/**/*.test.mjs", "scripts/**/*.test.mjs"];
  const resolvedDefaultConcurrency =
    defaultConcurrency ?? (parallelism !== undefined ? defaultTestConcurrency(parallelism) : undefined);
  const resolvedConcurrency = parseTestConcurrency(concurrency, resolvedDefaultConcurrency);
  const resolvedShard = parseTestShard(shard);
  const args = [
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
    "--test",
    `--test-timeout=${timeoutMs}`,
    `--test-concurrency=${resolvedConcurrency}`,
  ];
  if (resolvedShard !== undefined) args.push(`--test-shard=${resolvedShard}`);
  args.push(...targets);
  return {
    command: process.execPath,
    args,
  };
}

export function assertTestSpawnResult(result) {
  if (result.error) throw new Error(`test runner failed to start: ${result.error.message}`);
  if (result.signal) throw new Error(`test runner terminated by signal ${result.signal}`);
  if (!Number.isInteger(result.status)) throw new Error("test runner returned no exit status");
  if (result.status !== 0) throw new Error(`test runner exited with status ${result.status}`);
}

export function cleanLegacyTestModules(root, fileSystem = fs) {
  fileSystem.rmSync(path.join(root, ".artifacts", "test-modules"), { recursive: true, force: true });
}

export function runTests(root, options = {}) {
  const spawn = options.spawnSync ?? spawnSync;
  const fileSystem = options.fileSystem ?? fs;
  const command = createTestCommand({
    timeoutMs: parseTestTimeout(options.timeout ?? process.env.PI_TEST_TIMEOUT_MS),
    concurrency: options.concurrency ?? process.env.PI_TEST_CONCURRENCY,
    shard: options.shard ?? process.env.PI_TEST_SHARD,
    files: options.files,
    parallelism: options.parallelism,
    defaultConcurrency: options.defaultConcurrency,
  });
  assertNoLegacyTestBundleUsage(root);
  cleanLegacyTestModules(root, fileSystem);
  try {
    const result = spawn(command.command, command.args, {
      cwd: root,
      stdio: "inherit",
      shell: false,
    });
    assertTestSpawnResult(result);
  } finally {
    cleanLegacyTestModules(root, fileSystem);
  }
}
