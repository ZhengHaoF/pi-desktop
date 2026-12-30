import assert from "node:assert/strict";
import test from "node:test";

import { splitHandoffFromMessage, stripWorkerHandoff } from "./worker-handoff.ts";

function handoffBlock(payload) {
  return `<handoff>${JSON.stringify(payload)}</handoff>`;
}

const DONE = {
  status: "done",
  summary: "Implemented the card",
  evidence: "src/shared/worker-handoff.ts:1 — parser",
  changedFiles: ["src/shared/worker-handoff.ts"],
  verification: "node --test passed",
};

test("splitHandoffFromMessage extracts a trailing handoff block and keeps the prose", () => {
  const result = splitHandoffFromMessage(`All done.\n${handoffBlock(DONE)}`);
  assert.equal(result.prose, "All done.");
  assert.equal(result.pendingHandoff, false);
  assert.deepEqual(result.handoff, DONE);
});

test("splitHandoffFromMessage extracts a standalone handoff with empty prose", () => {
  const result = splitHandoffFromMessage(
    handoffBlock({ status: "failed", summary: "Broke", evidence: "", changedFiles: [], verification: "" }),
  );
  assert.equal(result.prose, "");
  assert.equal(result.handoff.status, "failed");
  assert.equal(result.handoff.summary, "Broke");
});

test("splitHandoffFromMessage normalizes fields: status coercion, trimmed strings, filtered files, optional question", () => {
  const needsInput = splitHandoffFromMessage(
    handoffBlock({
      status: "needs_input",
      summary: "  Pick a style  ",
      evidence: "  src/a.ts:42  ",
      changedFiles: [" src/a.ts ", "", "  ", 42, null],
      verification: "  not run  ",
      question: "  REST or RPC?  ",
    }),
  );
  assert.equal(needsInput.handoff.status, "needs_input");
  assert.equal(needsInput.handoff.summary, "Pick a style");
  assert.equal(needsInput.handoff.evidence, "src/a.ts:42");
  assert.deepEqual(needsInput.handoff.changedFiles, ["src/a.ts"]);
  assert.equal(needsInput.handoff.verification, "not run");
  assert.equal(needsInput.handoff.question, "REST or RPC?");

  const bogusStatus = splitHandoffFromMessage(handoffBlock({ status: "bogus", summary: "Fine" }));
  assert.equal(bogusStatus.handoff.status, "done");
  assert.equal(bogusStatus.handoff.question, undefined);

  const missingStatus = splitHandoffFromMessage(handoffBlock({ summary: "Only summary" }));
  assert.equal(missingStatus.handoff.status, "done");
  assert.deepEqual(missingStatus.handoff.changedFiles, []);
});

test("splitHandoffFromMessage ignores handoff blocks inside fenced code blocks", () => {
  const backtickFence = "Example:\n```xml\n" + handoffBlock(DONE) + "\n```\nShown above.";
  const backtickResult = splitHandoffFromMessage(backtickFence);
  assert.equal(backtickResult.handoff, null);
  assert.equal(backtickResult.pendingHandoff, false);
  assert.equal(backtickResult.prose, backtickFence);

  const tildeFence = "~~~\n" + handoffBlock(DONE) + "\n~~~\nDone.";
  assert.equal(splitHandoffFromMessage(tildeFence).handoff, null);
  assert.equal(splitHandoffFromMessage(tildeFence).prose, tildeFence);

  // A fenced example at the very end is still an example, not a trailing handoff.
  const trailingFence = "Try this:\n```\n" + handoffBlock(DONE) + "\n```";
  assert.equal(splitHandoffFromMessage(trailingFence).handoff, null);
  assert.equal(splitHandoffFromMessage(trailingFence).prose, trailingFence);
});

test("splitHandoffFromMessage ignores handoff mentions in inline code and mid-prose", () => {
  const inlineMention = "Use `<handoff>` to report, e.g. `" + handoffBlock(DONE) + "`.";
  const inlineResult = splitHandoffFromMessage(inlineMention);
  assert.equal(inlineResult.handoff, null);
  assert.equal(inlineResult.prose, inlineMention);

  const doubleBacktick = "Use ``<handoff>`` as the tag.";
  assert.equal(splitHandoffFromMessage(doubleBacktick).handoff, null);
  assert.equal(splitHandoffFromMessage(doubleBacktick).prose, doubleBacktick);

  // Closed but not trailing: prose follows the block, so it is an example.
  const midProse = `Format: ${handoffBlock(DONE)} — use exactly that.`;
  const midResult = splitHandoffFromMessage(midProse);
  assert.equal(midResult.handoff, null);
  assert.equal(midResult.prose, midProse);
});

test("splitHandoffFromMessage extracts the real trailing block after an earlier example", () => {
  const text =
    `The format is ${handoffBlock({ status: "done", summary: "example" })} in docs.\nFinished.\n` + handoffBlock(DONE);
  const result = splitHandoffFromMessage(text);
  assert.equal(result.handoff.summary, "Implemented the card");
  assert.match(result.prose, /The format is <handoff>/);
  assert.match(result.prose, /Finished\.$/m);
});

test("splitHandoffFromMessage falls back to raw prose on malformed JSON or invalid object shape", () => {
  for (const payload of ["not json", "[1,2,3]", '"just a string"', "42", "null", "{}"]) {
    const text = `Done working.\n<handoff>${payload}</handoff>`;
    const result = splitHandoffFromMessage(text);
    assert.equal(result.handoff, null, payload);
    assert.equal(result.pendingHandoff, false, payload);
    assert.equal(result.prose, text, payload);
  }
});

test("splitHandoffFromMessage hides an unclosed handoff while streaming", () => {
  const partial = 'All done.\n<handoff>{"status":"done","summary":"half-baked';
  const result = splitHandoffFromMessage(partial, { isStreaming: true });
  assert.equal(result.prose, "All done.");
  assert.equal(result.handoff, null);
  assert.equal(result.pendingHandoff, true);

  const justOpened = splitHandoffFromMessage("Working…\n<handoff>", { isStreaming: true });
  assert.equal(justOpened.prose, "Working…");
  assert.equal(justOpened.pendingHandoff, true);
});

test("splitHandoffFromMessage does not hide unclosed mentions that are not streaming JSON", () => {
  const settled = splitHandoffFromMessage('All done.\n<handoff>{"status":"done"');
  assert.equal(settled.handoff, null);
  assert.equal(settled.pendingHandoff, false);
  assert.match(settled.prose, /<handoff>/);

  const proseMention = splitHandoffFromMessage("Talking about the <handoff> tag while streaming", {
    isStreaming: true,
  });
  assert.equal(proseMention.pendingHandoff, false);
  assert.match(proseMention.prose, /<handoff> tag/);
});

test("splitHandoffFromMessage does not treat handoff inside code as pending while streaming", () => {
  const fenced = splitHandoffFromMessage('```xml\n<handoff>{"status":"done"', { isStreaming: true });
  assert.equal(fenced.pendingHandoff, false);
  assert.equal(fenced.handoff, null);
  assert.match(fenced.prose, /```xml/);

  const inline = splitHandoffFromMessage("Mention `<handoff>` while streaming", { isStreaming: true });
  assert.equal(inline.pendingHandoff, false);
  assert.match(inline.prose, /`<handoff>`/);
});

test("stripWorkerHandoff keeps the legacy global-strip semantics reused by the runner", () => {
  assert.equal(stripWorkerHandoff(`Before\n${handoffBlock(DONE)}\nAfter`), "Before\n\nAfter");
  assert.equal(stripWorkerHandoff("Plain reply."), "Plain reply.");
});
