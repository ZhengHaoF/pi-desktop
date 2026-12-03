import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AiFeedbackStore } from "./store.ts";
import { createAiFeedbackHandlers } from "./handlers.ts";

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ai-feedback-rpc-"));
  const store = new AiFeedbackStore(path.join(directory, "settings.json"), path.join(directory, "records.json"));
  const handlers = createAiFeedbackHandlers(store);
  return { store, handlers };
}

test("feedback RPCs return a snapshot after setting changes", async () => {
  const { handlers } = fixture();
  assert.deepEqual(await handlers.getAiFeedback(), { settings: { enabled: false }, records: [] });
  const enabled = await handlers.setAiFeedback({ enabled: true });
  assert.deepEqual(enabled.settings, { enabled: true });
  const disabled = await handlers.setAiFeedback({ enabled: false });
  assert.deepEqual(disabled.settings, { enabled: false });
});

test("feedback RPCs reject malformed settings and ids without side effects", async () => {
  const { handlers, store } = fixture();
  await assert.rejects(handlers.setAiFeedback({ enabled: "true" }), (error) => error.code === "BAD_REQUEST");
  await assert.rejects(handlers.deleteAiFeedback({ id: " " }), (error) => error.code === "BAD_REQUEST");
  assert.deepEqual(store.getSettings(), { enabled: false });
  assert.deepEqual(store.list(), []);
});

test("feedback deletion returns the updated snapshot", async () => {
  const { handlers, store } = fixture();
  const record = await store.add({ category: "other", content: "issue" });
  const snapshot = await handlers.deleteAiFeedback({ id: record.id });
  assert.deepEqual(snapshot.records, []);
  assert.deepEqual((await handlers.deleteAiFeedback({ id: record.id })).records, []);
});
