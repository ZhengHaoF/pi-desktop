import assert from "node:assert/strict";
import test from "node:test";
import { createAiFeedbackTool } from "./tool.ts";

function fixture({ enabled = true } = {}) {
  const submissions = [];
  const tool = createAiFeedbackTool({
    isEnabled: () => enabled,
    submit: async (input, metadata) => {
      submissions.push({ input, metadata });
      return { id: "feedback-1", createdAt: "2026-12-03T00:00:00.000Z", ...input, ...metadata };
    },
  });
  return { tool, submissions };
}

const context = { cwd: "/work/pi-desktop", sessionManager: { getSessionId: () => "session-1" } };

test("the feedback tool instructs an end-of-turn self-check", () => {
  const { tool } = fixture();
  assert.ok(tool.promptGuidelines.some((guideline) => /Before finishing your turn/.test(guideline)));
});

test("the feedback tool validates and records an issue with session context", async () => {
  const { tool, submissions } = fixture();
  const result = await tool.execute(
    "call-1",
    { category: "workflow", content: "  too many steps  ", context: "after approval" },
    undefined,
    undefined,
    context,
  );
  assert.deepEqual(submissions, [
    {
      input: { category: "workflow", content: "too many steps", context: "after approval" },
      metadata: { sessionId: "session-1", projectName: "pi-desktop" },
    },
  ]);
  assert.equal(result.details.id, "feedback-1");
  assert.match(result.content[0].text, /recorded locally/);
});

test("the feedback tool refuses submissions while the mode is disabled", async () => {
  const { tool, submissions } = fixture({ enabled: false });
  await assert.rejects(
    tool.execute("call-1", { category: "other", content: "issue" }, undefined, undefined, context),
    /AI_FEEDBACK_DISABLED/,
  );
  assert.deepEqual(submissions, []);
});

test("the feedback tool rejects invalid input before writing", async () => {
  const { tool, submissions } = fixture();
  await assert.rejects(
    tool.execute("call-1", { category: "other", content: " " }, undefined, undefined, context),
    /content is required/,
  );
  assert.deepEqual(submissions, []);
});
