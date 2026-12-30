import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertTestSpawnResult,
  createTestCommand,
  defaultTestConcurrency,
  parseTestConcurrency,
  parseTestShard,
  parseTestTimeout,
  runTests,
} from "./test-runner.mjs";

test("test discovery includes source and script tests and applies a per-test timeout", () => {
  const command = createTestCommand({ timeoutMs: 4567, concurrency: 3 });
  assert.equal(command.command, process.execPath);
  assert.deepEqual(command.args, [
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
    "--test",
    "--test-timeout=4567",
    "--test-concurrency=3",
    "src/**/*.test.mjs",
    "scripts/**/*.test.mjs",
  ]);
  assert.equal(command.args.filter((argument) => argument.endsWith(".test.mjs")).length, 2);
  // Without an explicit concurrency the default is capped (see parsing tests below).
  const defaulted = createTestCommand({ timeoutMs: 4567 });
  const concurrencyArg = defaulted.args.find((argument) => argument.startsWith("--test-concurrency="));
  assert.ok(concurrencyArg, defaulted.args.join(" "));
  const defaultedValue = Number(concurrencyArg.slice("--test-concurrency=".length));
  assert.ok(Number.isSafeInteger(defaultedValue) && defaultedValue >= 1 && defaultedValue <= 12);
  assert.equal(
    defaulted.args.some((argument) => argument.startsWith("--test-shard=")),
    false,
  );
});

test("the real runner executes both test roots and propagates a script test failure", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-test-discovery with spaces-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "src"));
  mkdirSync(path.join(root, "scripts", "nested"), { recursive: true });
  const passingTest = (marker) =>
    `import test from "node:test"; import { writeFileSync } from "node:fs";
     test("${marker}", () => writeFileSync("${marker}", "executed"));`;
  writeFileSync(path.join(root, "src", "source.test.mjs"), passingTest("source-executed"));
  const scriptTest = path.join(root, "scripts", "nested", "script.test.mjs");
  writeFileSync(scriptTest, passingTest("script-executed"));
  writeFileSync(path.join(root, "scripts", "test-electron.mjs"), 'throw new Error("not a unit test");');
  let result;
  const options = {
    timeout: "5000",
    spawnSync(command, args, spawnOptions) {
      const env = { ...process.env };
      // Run an independent CLI fixture, not a recursive child of this test worker.
      delete env.NODE_TEST_CONTEXT;
      result = spawnSync(command, args, { ...spawnOptions, env, stdio: "pipe", encoding: "utf8", timeout: 10_000 });
      return result;
    },
  };

  runTests(root, options);
  assert.equal(existsSync(path.join(root, "source-executed")), true, result.stdout + result.stderr);
  assert.equal(existsSync(path.join(root, "script-executed")), true, result.stdout + result.stderr);

  writeFileSync(
    scriptTest,
    'import test from "node:test"; test("script failure", () => { throw new Error("fixture failure"); });',
  );
  mkdirSync(path.join(root, ".artifacts", "test-modules"), { recursive: true });
  assert.throws(() => runTests(root, options), /test runner exited with status 1/);
  assert.match(result.stdout, /fixture failure/);
  assert.equal(existsSync(path.join(root, ".artifacts", "test-modules")), false);
});

test("concurrency parsing defaults, caps oversubscription, and rejects invalid values", () => {
  assert.equal(parseTestConcurrency(undefined, 4), 4);
  assert.equal(parseTestConcurrency("", 2), 2);
  assert.equal(parseTestConcurrency("4"), 4);
  assert.equal(parseTestConcurrency(3), 3);
  const implicit = parseTestConcurrency(undefined);
  assert.ok(Number.isSafeInteger(implicit) && implicit >= 1 && implicit <= 12);
  // High-core dev machines must not get 20-way oversubscription; small CI runners keep full parallelism.
  assert.equal(defaultTestConcurrency(20), 12);
  assert.equal(defaultTestConcurrency(12), 12);
  assert.equal(defaultTestConcurrency(4), 4);
  assert.equal(defaultTestConcurrency(2), 2);
  assert.equal(defaultTestConcurrency(1), 1);
  assert.equal(defaultTestConcurrency(0), 1);
  for (const invalid of ["0", "-1", "5.5", "soon", "9007199254740992", " 4", 0, -2, 1.5, NaN]) {
    assert.throws(() => parseTestConcurrency(invalid), /PI_TEST_CONCURRENCY must be a positive integer/);
  }
});

test("shard parsing accepts undefined/empty and valid index/total, rejects invalid values", () => {
  assert.equal(parseTestShard(undefined), undefined);
  assert.equal(parseTestShard(""), undefined);
  assert.equal(parseTestShard("1/4"), "1/4");
  assert.equal(parseTestShard("4/4"), "4/4");
  assert.equal(parseTestShard("1/1"), "1/1");
  assert.equal(parseTestShard({ index: 2, total: 4 }), "2/4");
  for (const invalid of [
    "0/4",
    "5/4",
    "1/0",
    "0/0",
    "01/4",
    "1/04",
    "1",
    "1/",
    "/4",
    "1/4/5",
    "a/b",
    "-1/4",
    "1.5/4",
    " 1/4",
    "1/4 ",
    123,
    null,
    { index: 5, total: 4 },
    { index: 0, total: 4 },
  ]) {
    assert.throws(() => parseTestShard(invalid), /PI_TEST_SHARD must be in the form/);
  }
});

test("createTestCommand forwards --test-concurrency and --test-shard and validates them", () => {
  const command = createTestCommand({ timeoutMs: 1000, concurrency: "2", shard: "2/4", files: ["a.test.mjs"] });
  assert.deepEqual(command.args, [
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
    "--test",
    "--test-timeout=1000",
    "--test-concurrency=2",
    "--test-shard=2/4",
    "a.test.mjs",
  ]);
  assert.ok(createTestCommand({ parallelism: 20 }).args.includes("--test-concurrency=12"));
  assert.ok(createTestCommand({ parallelism: 4 }).args.includes("--test-concurrency=4"));
  assert.ok(createTestCommand({ defaultConcurrency: 5 }).args.includes("--test-concurrency=5"));
  assert.equal(
    createTestCommand({ shard: "" }).args.some((arg) => arg.startsWith("--test-shard=")),
    false,
  );
  assert.throws(() => createTestCommand({ concurrency: "0" }), /PI_TEST_CONCURRENCY/);
  assert.throws(() => createTestCommand({ concurrency: 0 }), /PI_TEST_CONCURRENCY/);
  assert.throws(() => createTestCommand({ shard: "5/4" }), /PI_TEST_SHARD/);
  assert.throws(() => createTestCommand({ shard: "bad" }), /PI_TEST_SHARD/);
});

test("runTests forwards concurrency/shard options and PI_TEST_* env vars to the spawned command", (t) => {
  const captureRun = (options) => {
    let captured;
    runTests("/repo", {
      timeout: "50",
      fileSystem: { rmSync: () => {} },
      spawnSync: (command, args) => {
        captured = { command, args };
        return { error: undefined, signal: null, status: 0 };
      },
      ...options,
    });
    return captured;
  };

  const viaOptions = captureRun({ concurrency: 2, shard: "3/4" });
  assert.ok(viaOptions.args.includes("--test-concurrency=2"), viaOptions.args.join(" "));
  assert.ok(viaOptions.args.includes("--test-shard=3/4"), viaOptions.args.join(" "));

  const previousConcurrency = process.env.PI_TEST_CONCURRENCY;
  const previousShard = process.env.PI_TEST_SHARD;
  t.after(() => {
    if (previousConcurrency === undefined) delete process.env.PI_TEST_CONCURRENCY;
    else process.env.PI_TEST_CONCURRENCY = previousConcurrency;
    if (previousShard === undefined) delete process.env.PI_TEST_SHARD;
    else process.env.PI_TEST_SHARD = previousShard;
  });
  process.env.PI_TEST_CONCURRENCY = "6";
  process.env.PI_TEST_SHARD = "1/4";
  const viaEnv = captureRun({});
  assert.ok(viaEnv.args.includes("--test-concurrency=6"), viaEnv.args.join(" "));
  assert.ok(viaEnv.args.includes("--test-shard=1/4"), viaEnv.args.join(" "));
  // Explicit options win over env vars.
  const optionWins = captureRun({ concurrency: 1, shard: "4/4" });
  assert.ok(optionWins.args.includes("--test-concurrency=1"), optionWins.args.join(" "));
  assert.ok(optionWins.args.includes("--test-shard=4/4"), optionWins.args.join(" "));
  // Invalid env values fail descriptively before spawning.
  process.env.PI_TEST_CONCURRENCY = "nope";
  assert.throws(() => captureRun({}), /PI_TEST_CONCURRENCY/);
  process.env.PI_TEST_CONCURRENCY = "2";
  process.env.PI_TEST_SHARD = "9/4";
  assert.throws(() => captureRun({}), /PI_TEST_SHARD/);
});

test("timeout parsing rejects malformed, zero, and unsafe values", () => {
  assert.equal(parseTestTimeout(undefined), 120_000);
  assert.equal(parseTestTimeout("9000"), 9000);
  for (const invalid of ["0", "-1", "5.5", "soon", "9007199254740992"]) {
    assert.throws(() => parseTestTimeout(invalid), /positive integer/);
  }
});

test("spawn diagnostics distinguish start errors, signals, missing statuses, and failures", () => {
  assert.doesNotThrow(() => assertTestSpawnResult({ error: undefined, signal: null, status: 0 }));
  assert.throws(() => assertTestSpawnResult({ error: new Error("ENOENT") }), /failed to start: ENOENT/);
  assert.throws(() => assertTestSpawnResult({ signal: "SIGKILL", status: null }), /signal SIGKILL/);
  assert.throws(() => assertTestSpawnResult({ signal: null, status: null }), /no exit status/);
  assert.throws(() => assertTestSpawnResult({ signal: null, status: 3 }), /status 3/);
});

test("legacy test modules are cleaned before and after every result", () => {
  const removed = [];
  assert.throws(
    () =>
      runTests("/repo", {
        timeout: "50",
        fileSystem: { rmSync: (target, options) => removed.push({ target, options }) },
        spawnSync: (command, args, options) => {
          assert.equal(command, process.execPath);
          assert.equal(args.at(-1), "scripts/**/*.test.mjs");
          assert.equal(options.shell, false);
          return { error: undefined, signal: null, status: 7 };
        },
      }),
    /status 7/,
  );
  assert.deepEqual(
    removed,
    [0, 1].map(() => ({
      target: path.join("/repo", ".artifacts", "test-modules"),
      options: { recursive: true, force: true },
    })),
  );
});
