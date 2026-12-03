import assert from "node:assert/strict";
import test from "node:test";
import {
  AI_FEEDBACK_DEFAULTS,
  AI_FEEDBACK_MAX_CONTENT_LENGTH,
  normalizeAiFeedbackInput,
  normalizeAiFeedbackRecord,
  normalizeAiFeedbackSettings,
} from "./ai-feedback.ts";

test("feedback mode defaults off and only accepts a boolean enabled flag", () => {
  assert.deepEqual(AI_FEEDBACK_DEFAULTS, { enabled: false });
  assert.deepEqual(normalizeAiFeedbackSettings(null), { enabled: false });
  assert.deepEqual(normalizeAiFeedbackSettings({ enabled: "true" }), { enabled: false });
  assert.deepEqual(normalizeAiFeedbackSettings({ enabled: true }), { enabled: true });
});

test("feedback input trims text, drops empty context and validates the category", () => {
  assert.deepEqual(normalizeAiFeedbackInput({ category: "workflow", content: "  too many steps  ", context: "  " }), {
    category: "workflow",
    content: "too many steps",
  });
  assert.throws(() => normalizeAiFeedbackInput({ category: "unknown", content: "issue" }), /unknown category/);
  assert.throws(() => normalizeAiFeedbackInput({ category: "other", content: "  " }), /content is required/);
});

test("feedback input enforces bounded text", () => {
  assert.throws(
    () => normalizeAiFeedbackInput({ category: "other", content: "x".repeat(AI_FEEDBACK_MAX_CONTENT_LENGTH + 1) }),
    /content exceeds/,
  );
  assert.throws(
    () => normalizeAiFeedbackInput({ category: "other", content: "issue", context: "x".repeat(2001) }),
    /context exceeds/,
  );
});

test("persisted feedback records retain identity and optional session metadata", () => {
  assert.deepEqual(
    normalizeAiFeedbackRecord({
      id: "feedback-1",
      createdAt: "2026-12-03T00:00:00.000Z",
      category: "permission",
      content: "  approval interrupts the task ",
      sessionId: "session-1",
      projectName: "pi-desktop",
      appVersion: "0.7.0",
    }),
    {
      id: "feedback-1",
      createdAt: "2026-12-03T00:00:00.000Z",
      category: "permission",
      content: "approval interrupts the task",
      sessionId: "session-1",
      projectName: "pi-desktop",
      appVersion: "0.7.0",
    },
  );
  assert.throws(() => normalizeAiFeedbackRecord({ category: "other", content: "issue" }), /INVALID_RECORD/);
});
