import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { ScheduledTaskStore } = await importTestBundle("scheduled-task-store", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "scheduled-task-store.ts")],
});

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-scheduled-tasks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "scheduled-tasks.json");
  let now = Date.parse("2026-03-10T08:00:00.000Z");
  let nextId = 0;
  const store = new ScheduledTaskStore(filePath, {
    now: () => now,
    createId: () => `task-${++nextId}`,
  });
  return {
    dir,
    filePath,
    store,
    advance(ms) {
      now += ms;
    },
    reopen() {
      return new ScheduledTaskStore(filePath, { now: () => now, createId: () => `task-${++nextId}` });
    },
  };
}

const draft = (extra = {}) => ({
  projectId: "project-a",
  cwd: "/code/alpha",
  name: "Morning check",
  prompt: "Review the working tree",
  cadence: { kind: "daily", hour: 9, minute: 0 },
  model: null,
  enabled: true,
  ...extra,
});

test("tasks persist and reload with their last run", (t) => {
  const { filePath, store, reopen } = fixture(t);
  const created = store.upsert(draft({ model: { provider: "openai", modelId: "gpt-5" } }));
  store.recordRun(created.id, { outcome: "ok", at: 1234, sessionId: "session-1" });

  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  assert.equal(raw.version, 1);
  assert.equal(raw.tasks[0].id, created.id);

  const [reloaded] = reopen().list("project-a", "/code/alpha");
  assert.deepEqual(reloaded.model, { provider: "openai", modelId: "gpt-5" });
  assert.deepEqual(reloaded.lastRun, { outcome: "ok", at: 1234, sessionId: "session-1" });
});

test("updating a task preserves its creation time and last run", (t) => {
  const { store, advance } = fixture(t);
  const created = store.upsert(draft());
  store.recordRun(created.id, { outcome: "failed", at: 42, error: "boom" });
  advance(60_000);

  const updated = store.upsert(draft({ id: created.id, name: "Renamed", enabled: false }));
  assert.equal(updated.createdAt, created.createdAt);
  assert.notEqual(updated.updatedAt, created.updatedAt);
  assert.equal(updated.name, "Renamed");
  assert.deepEqual(updated.lastRun, { outcome: "failed", at: 42, error: "boom" });
});

test("tasks are scoped by both project and working directory", (t) => {
  const { store } = fixture(t);
  store.upsert(draft());
  store.upsert(draft({ cwd: "/code/beta", name: "Beta task" }));

  assert.equal(store.list("project-a", "/code/alpha").length, 1);
  assert.equal(store.list("project-a", "/code/beta").length, 1);
  assert.equal(store.list("project-b", "/code/alpha").length, 0);
  assert.equal(
    store.setEnabled("project-a", "/code/beta", store.list("project-a", "/code/alpha")[0].id, false),
    undefined,
  );
});

test("a task id cannot be moved to another project through upsert", (t) => {
  const { store } = fixture(t);
  const created = store.upsert(draft());
  assert.throws(() => store.upsert(draft({ id: created.id, projectId: "project-b" })), /another project/);
});

test("invalid drafts are rejected instead of persisted", (t) => {
  const { store, filePath } = fixture(t);
  assert.throws(() => store.upsert(draft({ name: "   " })), /name is required/);
  assert.throws(() => store.upsert(draft({ prompt: "" })), /prompt is required/);
  assert.throws(() => store.upsert(draft({ cadence: { kind: "daily", hour: 24, minute: 0 } })), RangeError);
  assert.throws(() => store.upsert(draft({ model: { provider: "", modelId: "x" } })), /provider is required/);
  assert.equal(existsSync(filePath), false, "rejected drafts must not create the file");
});

test("a corrupt file is backed up and replaced with an empty list", (t) => {
  const { dir, filePath } = fixture(t);
  writeFileSync(filePath, "{not json", "utf8");
  const recovered = new ScheduledTaskStore(filePath);
  assert.deepEqual(recovered.all(), []);
  assert.ok(readdirSync(dir).some((name) => name.startsWith("scheduled-tasks.json.corrupt-")));
});

test("malformed records are dropped without losing valid tasks", (t) => {
  const { filePath, store } = fixture(t);
  const valid = store.upsert(draft());
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  raw.tasks.push({ id: "bad", projectId: "project-a", cwd: "/code/alpha", name: "Bad", prompt: "x" });
  raw.tasks.push({ ...raw.tasks[0], name: "Duplicate id" });
  writeFileSync(filePath, JSON.stringify(raw), "utf8");

  const reloaded = new ScheduledTaskStore(filePath);
  assert.deepEqual(
    reloaded.list("project-a", "/code/alpha").map((task) => task.id),
    [valid.id],
  );
});

test("remove and setEnabled report whether they matched", (t) => {
  const { store } = fixture(t);
  const created = store.upsert(draft());
  assert.equal(store.setEnabled("project-a", "/code/alpha", created.id, false)?.enabled, false);
  assert.equal(store.remove("project-a", "/code/other", created.id), false);
  assert.equal(store.remove("project-a", "/code/alpha", created.id), true);
  assert.equal(store.remove("project-a", "/code/alpha", created.id), false);
});
