import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AiFeedbackStore } from "./store.ts";
import { createAiFeedbackHandlers } from "./handlers.ts";

function fixture(resolveSessionFile) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ai-feedback-rpc-"));
  const recordsFile = path.join(directory, "records.json");
  const store = new AiFeedbackStore(path.join(directory, "settings.json"), recordsFile);
  const handlers = createAiFeedbackHandlers(store, resolveSessionFile);
  return { store, handlers, recordsFile };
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

test("feedback snapshots attach the resolved source session file without persisting it", async () => {
  const files = new Map([["sess-1", "C:\\sessions\\sess-1.jsonl"]]);
  const { store, handlers, recordsFile } = fixture(async (sessionId) => {
    if (sessionId === "sess-broken") throw new Error("locked");
    return files.get(sessionId) ?? null;
  });
  const first = await store.add({ category: "other", content: "issue" }, { sessionId: "sess-1" });
  const broken = await store.add({ category: "other", content: "broken" }, { sessionId: "sess-broken" });
  const missing = await store.add({ category: "other", content: "missing" }, { sessionId: "sess-missing" });
  const snapshot = await handlers.getAiFeedback();
  const byId = new Map(snapshot.records.map((record) => [record.id, record]));
  assert.equal(byId.get(first.id)?.sessionFile, "C:\\sessions\\sess-1.jsonl");
  assert.equal("sessionFile" in byId.get(broken.id), false);
  assert.equal("sessionFile" in byId.get(missing.id), false);
  const persisted = JSON.parse(fs.readFileSync(recordsFile, "utf8"));
  assert.equal(
    persisted.records.some((record) => "sessionFile" in record),
    false,
  );
});

test("replyAiFeedback validates input, handles missing ids, and returns the updated snapshot", async () => {
  const { handlers, store } = fixture();
  await assert.rejects(handlers.replyAiFeedback({ id: " ", message: "ok" }), (error) => error.code === "BAD_REQUEST");
  await assert.rejects(handlers.replyAiFeedback({ id: "abc", message: "  " }), (error) => error.code === "BAD_REQUEST");
  await assert.rejects(
    handlers.replyAiFeedback({ id: "abc", message: "ok", status: "bogus" }),
    (error) => error.code === "BAD_REQUEST",
  );
  await assert.rejects(
    handlers.replyAiFeedback({ id: "missing", message: "ok" }),
    (error) => error.code === "NOT_FOUND",
  );

  const created = await store.add({ category: "reliability", content: "flaky retry" });
  const snapshot = await handlers.replyAiFeedback({
    id: created.id,
    status: "wontfix",
    author: "user",
    commit: "deadbeef",
    message: "Expected backoff behavior.",
  });
  assert.equal(snapshot.records[0].status, "wontfix");
  assert.equal(snapshot.records[0].replies?.length, 1);
  assert.equal(snapshot.records[0].replies?.[0].message, "Expected backoff behavior.");
  assert.equal(snapshot.records[0].replies?.[0].commit, "deadbeef");
});
