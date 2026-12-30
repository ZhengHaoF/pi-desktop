#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getChangedFiles, selectChangedTestPlan } from "./changed-tests.mjs";
import { parseTestConcurrency, parseTestShard, runTests } from "./test-runner.mjs";

function parseCliArgs(argv) {
  let changed = false;
  let dryRun = false;
  let baseRef;
  let concurrency;
  let shard;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--changed") changed = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--base" && i + 1 < argv.length) baseRef = argv[++i];
    else if (arg.startsWith("--base=")) baseRef = arg.slice("--base=".length);
    else if (arg === "--concurrency" && i + 1 < argv.length) concurrency = argv[++i];
    else if (arg.startsWith("--concurrency=")) concurrency = arg.slice("--concurrency=".length);
    else if (arg === "--test-concurrency" && i + 1 < argv.length) concurrency = argv[++i];
    else if (arg.startsWith("--test-concurrency=")) concurrency = arg.slice("--test-concurrency=".length);
    else if (arg === "--shard" && i + 1 < argv.length) shard = argv[++i];
    else if (arg.startsWith("--shard=")) shard = arg.slice("--shard=".length);
    else if (arg === "--test-shard" && i + 1 < argv.length) shard = argv[++i];
    else if (arg.startsWith("--test-shard=")) shard = arg.slice("--test-shard=".length);
  }
  // Validate eagerly so invalid values fail even with --dry-run / --changed.
  if (concurrency !== undefined) concurrency = parseTestConcurrency(concurrency);
  if (shard !== undefined) shard = parseTestShard(shard);
  return { changed, dryRun, baseRef, concurrency, shard };
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
try {
  const cli = parseCliArgs(process.argv.slice(2));
  if (!cli.changed) {
    runTests(root, { concurrency: cli.concurrency, shard: cli.shard });
  } else {
    const changedFiles = getChangedFiles(root, { baseRef: cli.baseRef });
    const plan = selectChangedTestPlan(root, changedFiles);
    if (plan.mode === "none") {
      console.log("[test:changed] No uncommitted changes found (pass --base <ref> or run npm test).");
    } else if (plan.mode === "skip") {
      const note =
        plan.unmatchedCodeFiles.length > 0
          ? `No mapped unit tests for: ${plan.unmatchedCodeFiles.join(", ")} (run typecheck/lint or npm test if needed).`
          : "Only docs, assets, or non-code files changed; skipping unit tests.";
      console.log(`[test:changed] ${note}`);
    } else {
      console.log(`[test:changed] mode=${plan.mode} (${plan.reason}): running ${plan.testFiles.join(", ")}`);
      if (plan.unmatchedCodeFiles.length > 0) {
        console.log(
          `[test:changed] No mapped unit tests for: ${plan.unmatchedCodeFiles.join(", ")} (verify with typecheck/lint or npm test if needed).`,
        );
      }
      if (!cli.dryRun) {
        runTests(root, { files: plan.testFiles, concurrency: cli.concurrency, shard: cli.shard });
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
