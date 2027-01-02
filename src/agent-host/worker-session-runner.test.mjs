/**
 * Worker handoff classification when the model stream itself failed.
 *
 * Real incident (session `01a2d6c8-ad9f-7198-863d-b8d28159e175`): the Worker's
 * final assistant message carried `stopReason: "error"` with
 * `errorMessage: "Upstream response stream ended before completion"`, its text
 * ending mid-word at "→ the ab", and no `<handoff>` block. The delegation was
 * reported as `status: "done"` with that truncated fragment as the summary.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";

const { WorkerSessionRunner, assistantTurnOutcome, parseWorkerHandoff } = await importTestBundle(
  "worker-session-runner",
  {
    packages: "external",
    stdin: {
      resolveDir: import.meta.dirname,
      loader: "ts",
      contents: `
        export { WorkerSessionRunner, assistantTurnOutcome, parseWorkerHandoff } from "./worker-session-runner.ts";
      `,
    },
  },
);

// The runner persists index.json and delegate reports under desktopDataRoot();
// keep every test in this file away from the real user data directory.
const fileUserDataRoot = mkdtempSync(path.join(tmpdir(), "pi-worker-runner-user-data-"));
const previousUserData = process.env.PI_DESKTOP_USER_DATA;
process.env.PI_DESKTOP_USER_DATA = fileUserDataRoot;
after(() => {
  if (previousUserData === undefined) delete process.env.PI_DESKTOP_USER_DATA;
  else process.env.PI_DESKTOP_USER_DATA = previousUserData;
  rmSync(fileUserDataRoot, { recursive: true, force: true });
});

const STREAM_ERROR = "Upstream response stream ended before completion";
/** A partial answer cut off mid-word, exactly like the incident's "→ the ab". */
const TRUNCATED_PARTIAL = "1. src/a.ts:10 — handler returns 500 on empty input\n2. src/b.ts:20 → the ab";

function erroredTurn(errorMessage = STREAM_ERROR, hasText = true) {
  return { stopReason: "error", errorMessage, hasText };
}

function makeFakeModelRegistry() {
  return {
    find: (provider, modelId) => ({ provider, id: modelId, name: modelId, api: "openai-responses" }),
  };
}

function makeFakeWorkerRunner({ lastText, finalTurn }) {
  return new WorkerSessionRunner(async () => ({
    async prompt() {},
    async abort() {},
    subscribe() {
      return () => {};
    },
    getLastAssistantText: () => lastText,
    ...(finalTurn ? { getFinalAssistantTurn: () => finalTurn } : {}),
    async dispose() {},
  }));
}

function isolateDesktopDataRoot(t) {
  const userData = mkdtempSync(path.join(tmpdir(), "pi-worker-runner-report-"));
  const previous = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = userData;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESKTOP_USER_DATA;
    else process.env.PI_DESKTOP_USER_DATA = previous;
    rmSync(userData, { recursive: true, force: true });
  });
  return userData;
}

async function runFakeWorker(runner, parentSessionId) {
  return runner.runTask({
    parentSessionId,
    parentSessionManager: SessionManager.inMemory(process.cwd()),
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "p1", modelId: "worker-1" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 1,
    },
    parentActiveTools: ["bash"],
    parentProjectTrusted: true,
    title: "Search the retry paths",
    task: "Find every retry path",
  });
}

test("parseWorkerHandoff fails a turn that ended in stopReason error and keeps the partial text", () => {
  const handoff = parseWorkerHandoff(TRUNCATED_PARTIAL, erroredTurn());

  assert.equal(handoff.status, "failed");
  // The exact provider error must reach the Lead, not a generic sentence.
  assert.ok(handoff.summary.includes(STREAM_ERROR), handoff.summary);
  assert.match(handoff.summary, /partial assistant text/);
  // The truncated fragment stays as evidence (and as the spilled full report).
  assert.equal(handoff.evidence, TRUNCATED_PARTIAL);
  assert.equal(handoff.fullReport, TRUNCATED_PARTIAL);
  assert.deepEqual(handoff.changedFiles, []);
  assert.equal(handoff.verification, "");
});

test("parseWorkerHandoff keeps a complete <handoff> block authoritative after a stream error", () => {
  // A closed block means the report itself arrived whole; only the stream ended
  // badly afterwards, so the Worker's own verdict still stands.
  const raw = `Reviewed src/a.ts.\n<handoff>{"status":"done","summary":"Auth lives in session.ts","evidence":"src/session.ts:88","changedFiles":[],"verification":"read-only"}</handoff>`;
  const done = parseWorkerHandoff(raw, erroredTurn());
  assert.equal(done.status, "done");
  assert.equal(done.summary, "Auth lives in session.ts");
  assert.equal(done.evidence, "src/session.ts:88");

  // A Worker that reported failure still reports failure.
  const failed = parseWorkerHandoff('<handoff>{"status":"failed","summary":"Tests fail"}</handoff>', erroredTurn());
  assert.equal(failed.status, "failed");
  assert.equal(failed.summary, "Tests fail");
});

test("parseWorkerHandoff does not present an earlier message's text as the failed turn's output", () => {
  const staleNarration = "I'll start by inspecting the retry paths.";
  const handoff = parseWorkerHandoff(staleNarration, erroredTurn(STREAM_ERROR, false));

  assert.equal(handoff.status, "failed");
  assert.ok(handoff.summary.includes(STREAM_ERROR), handoff.summary);
  assert.doesNotMatch(handoff.summary, /partial assistant text/);
  assert.equal(handoff.evidence, "");
  assert.equal(handoff.fullReport, "");
});

test("parseWorkerHandoff falls back to a generic reason when the provider sent no errorMessage", () => {
  const handoff = parseWorkerHandoff(TRUNCATED_PARTIAL, { stopReason: "error", hasText: true });
  assert.equal(handoff.status, "failed");
  assert.match(handoff.summary, /the model stream ended in an error/);
  assert.equal(handoff.evidence, TRUNCATED_PARTIAL);
});

test("parseWorkerHandoff keeps clean, length and aborted stops unchanged", () => {
  // No outcome (fake handles, older callers): plain prose is still done.
  assert.equal(parseWorkerHandoff(TRUNCATED_PARTIAL).status, "done");
  assert.equal(parseWorkerHandoff(TRUNCATED_PARTIAL, { stopReason: "stop", hasText: true }).status, "done");
  // Out of scope on purpose: an output-limit stop and a stop requested by the Lead
  // (surfaced as `interrupted` by the runner's abort path) keep their old handling.
  assert.equal(parseWorkerHandoff(TRUNCATED_PARTIAL, { stopReason: "length", hasText: true }).status, "done");
  assert.equal(parseWorkerHandoff(TRUNCATED_PARTIAL, { stopReason: "aborted", hasText: true }).status, "done");
  // The existing silent-Worker failure is untouched.
  for (const empty of ["", "   \n\t ", "<handoff>not json</handoff>"]) {
    const silent = parseWorkerHandoff(empty);
    assert.equal(silent.status, "failed", `expected failed for ${JSON.stringify(empty)}`);
    assert.match(silent.summary, /without a final report/);
    assert.equal(silent.evidence, "");
  }
});

test("assistantTurnOutcome lets only the newest assistant message decide the turn", () => {
  const erroredAttempt = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "429 Too Many Requests",
  };
  const recovered = {
    role: "assistant",
    content: [{ type: "text", text: "All done.\n<handoff>{}</handoff>" }],
    stopReason: "stop",
  };
  let turn;
  for (const message of [erroredAttempt, recovered]) turn = assistantTurnOutcome(message) ?? turn;
  assert.deepEqual(turn, { stopReason: "stop", hasText: true });

  // The reverse order — clean text, then a failed final attempt — must fail.
  turn = undefined;
  for (const message of [recovered, erroredAttempt]) turn = assistantTurnOutcome(message) ?? turn;
  assert.deepEqual(turn, { stopReason: "error", errorMessage: "429 Too Many Requests", hasText: false });

  // Non-assistant messages never describe the turn.
  assert.equal(assistantTurnOutcome({ role: "user", content: "hi" }), undefined);
  assert.equal(assistantTurnOutcome(undefined), undefined);
});

test("WorkerSessionRunner reports a truncated turn as failed with the provider error", async (t) => {
  isolateDesktopDataRoot(t);
  const runner = makeFakeWorkerRunner({ lastText: TRUNCATED_PARTIAL, finalTurn: erroredTurn() });

  const report = await runFakeWorker(runner, "sess-worker-turn-error");

  assert.equal(report.status, "failed");
  assert.ok(report.summary.includes(STREAM_ERROR), report.summary);
  assert.equal(report.evidence, TRUNCATED_PARTIAL);
  assert.equal(report.title, "Search the retry paths");
});

test("WorkerSessionRunner reports failed when the errored message carried no text of its own", async (t) => {
  isolateDesktopDataRoot(t);
  const runner = makeFakeWorkerRunner({
    lastText: "I'll start by inspecting the retry paths.",
    finalTurn: erroredTurn(STREAM_ERROR, false),
  });

  const report = await runFakeWorker(runner, "sess-worker-turn-error-no-text");

  assert.equal(report.status, "failed");
  assert.ok(report.summary.includes(STREAM_ERROR), report.summary);
  assert.equal(report.evidence, undefined, "stale narration must not become the failed turn's evidence");
});

test("WorkerSessionRunner keeps done when a retried error was followed by a clean final turn", async (t) => {
  isolateDesktopDataRoot(t);
  const lastText = `Work finished.\n<handoff>{"status":"done","summary":"Retry paths mapped","evidence":"src/retry.ts:42","changedFiles":[],"verification":"read-only"}</handoff>`;
  const runner = makeFakeWorkerRunner({ lastText, finalTurn: { stopReason: "stop", hasText: true } });

  const report = await runFakeWorker(runner, "sess-worker-turn-recovered");

  assert.equal(report.status, "done");
  assert.equal(report.summary, "Retry paths mapped");
  assert.equal(report.evidence, "src/retry.ts:42");
});

test("WorkerSessionRunner still reports the silent Worker failure without text", async (t) => {
  isolateDesktopDataRoot(t);
  const runner = makeFakeWorkerRunner({ lastText: "" });

  const report = await runFakeWorker(runner, "sess-worker-turn-silent");

  assert.equal(report.status, "failed");
  assert.match(report.summary, /without a final report/);
  assert.equal(report.evidence, undefined);
});

test("WorkerSessionRunner spills a long truncated answer to the report file when the turn failed", async (t) => {
  const userData = isolateDesktopDataRoot(t);
  const partial = `${"1. src/retry.ts:42 — retry loop reads the deadline twice\n".repeat(150)}2. src/b.ts:20 → the ab`;
  assert.ok(partial.length > 6000);
  const runner = makeFakeWorkerRunner({ lastText: partial, finalTurn: erroredTurn() });

  const report = await runFakeWorker(runner, "sess-worker-turn-error-long");

  assert.equal(report.status, "failed");
  assert.ok(report.summary.includes(STREAM_ERROR), report.summary);
  assert.match(report.evidence, /evidence truncated/);
  const expectedPath = path.join(
    userData,
    "delegate-reports",
    "sess-worker-turn-error-long",
    `${report.workerId}-turn-1.md`,
  );
  assert.equal(report.reportPath, expectedPath);
  assert.equal(readFileSync(expectedPath, "utf8"), partial);
  assert.ok(existsSync(expectedPath));
});
