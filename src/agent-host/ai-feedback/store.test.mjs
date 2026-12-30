import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AiFeedbackStore } from "./store.ts";

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ai-feedback-"));
  return {
    directory,
    store: new AiFeedbackStore(path.join(directory, "settings.json"), path.join(directory, "records.json")),
  };
}

test("feedback mode is off by default and survives a reload", async () => {
  const { store } = fixture();
  assert.deepEqual(store.getSettings(), { enabled: false });
  assert.deepEqual(await store.setEnabled(true), { enabled: true });
  assert.deepEqual(store.getSettings(), { enabled: true });
  assert.deepEqual(await store.setEnabled(false), { enabled: false });
});

test("feedback records persist with generated identity and session metadata", async () => {
  const { directory, store } = fixture();
  const record = await store.add(
    { category: "workflow", content: "  too many steps  ", context: "after approval" },
    { sessionId: "session-1", projectName: "pi-desktop", appVersion: "0.7.0" },
  );
  assert.ok(record.id);
  assert.equal(record.content, "too many steps");
  assert.equal(record.sessionId, "session-1");
  assert.equal(record.projectName, "pi-desktop");
  assert.equal(record.appVersion, "0.7.0");
  assert.equal(Number.isNaN(Date.parse(record.createdAt)), false);

  const reloaded = new AiFeedbackStore(path.join(directory, "settings.json"), path.join(directory, "records.json"));
  assert.deepEqual(reloaded.list(), [record]);
});

test("feedback records are newest first and can be deleted without affecting other records", async () => {
  const { store } = fixture();
  const first = await store.add({ category: "other", content: "first" });
  const second = await store.add({ category: "other", content: "second" });
  assert.deepEqual(
    store.list().map((record) => record.id),
    [second.id, first.id],
  );
  assert.equal(await store.remove(first.id), true);
  assert.equal(await store.remove(first.id), false);
  assert.deepEqual(
    store.list().map((record) => record.id),
    [second.id],
  );
});

test("concurrent submissions are serialized without losing records", async () => {
  const { directory, store } = fixture();
  await Promise.all([
    store.add({ category: "other", content: "one" }),
    store.add({ category: "other", content: "two" }),
    store.add({ category: "other", content: "three" }),
  ]);
  const reloaded = new AiFeedbackStore(path.join(directory, "settings.json"), path.join(directory, "records.json"));
  assert.deepEqual(new Set(reloaded.list().map((record) => record.content)), new Set(["one", "two", "three"]));
});

test("identical feedback from one session is recorded only once", async () => {
  const { store } = fixture();
  const first = await store.add({ category: "workflow", content: "too many steps" }, { sessionId: "session-1" });
  const duplicate = await store.add({ category: "workflow", content: "too many steps" }, { sessionId: "session-1" });
  const otherSession = await store.add({ category: "workflow", content: "too many steps" }, { sessionId: "session-2" });
  assert.equal(duplicate.id, first.id);
  assert.notEqual(otherSession.id, first.id);
  assert.equal(store.list().length, 2);
});

test("a corrupt records file is not silently overwritten", async () => {
  const { directory, store } = fixture();
  const recordsFile = path.join(directory, "records.json");
  fs.writeFileSync(recordsFile, "{ broken", "utf8");
  assert.throws(() => store.list(), /AI_FEEDBACK_STORAGE/);
  await assert.rejects(store.add({ category: "other", content: "issue" }), /AI_FEEDBACK_STORAGE/);
  assert.equal(fs.readFileSync(recordsFile, "utf8"), "{ broken");
});

test("replies persist with status and commit, and external writes invalidate the cache", async () => {
  const { directory, store } = fixture();
  const recordsFile = path.join(directory, "records.json");
  const settingsFile = path.join(directory, "settings.json");
  const created = await store.add({ category: "tool_gap", content: "missing drag by coords" });

  // Warm the desktop store's cache first.
  assert.equal(store.list()[0].replies, undefined);

  // Simulate an external CLI process writing a reply to the same file.
  const cliStore = new AiFeedbackStore(settingsFile, recordsFile);
  const updated = await cliStore.reply(created.id, {
    status: "fixed",
    author: "Antigravity",
    commit: "abc1234",
    message: "Added coordinate drag variant.",
  });
  assert.ok(updated);
  assert.equal(updated.status, "fixed");
  assert.equal(updated.replies?.length, 1);
  assert.equal(updated.replies?.[0].author, "Antigravity");
  assert.equal(updated.replies?.[0].commit, "abc1234");
  assert.ok(updated.updatedAt);

  // Original store must observe the external write and not overwrite it on subsequent mutations.
  const listed = store.list();
  assert.equal(listed[0].status, "fixed");
  assert.equal(listed[0].replies?.[0].message, "Added coordinate drag variant.");

  const second = await store.add({ category: "workflow", content: "second issue" });
  const reloaded = new AiFeedbackStore(settingsFile, recordsFile).list();
  const originalAfter = reloaded.find((record) => record.id === created.id);
  assert.equal(originalAfter?.status, "fixed");
  assert.equal(originalAfter?.replies?.length, 1);
  assert.ok(reloaded.find((record) => record.id === second.id));
  assert.equal(await store.reply("missing-id", { message: "nope" }), null);
});
