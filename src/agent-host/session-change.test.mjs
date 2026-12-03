import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

process.env.PI_DESKTOP_USER_DATA = mkdtempSync(path.join(tmpdir(), "pi-session-change-"));
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(process.env.PI_DESKTOP_USER_DATA, "sessions");
mkdirSync(process.env.PI_CODING_AGENT_SESSION_DIR, { recursive: true });
test.after(() => rmSync(process.env.PI_DESKTOP_USER_DATA, { recursive: true, force: true }));

const { emitIndexedSessionChange } = await importTestBundle("pi-session-change", {
  packages: "external",
  stdin: {
    contents: 'export * from "./session-change.ts";',
    resolveDir: import.meta.dirname,
    sourcefile: "session-change-test-entry.ts",
    loader: "ts",
  },
});
const { getProjectRegistry } = await importTestBundle("pi-session-change-projects", {
  packages: "external",
  stdin: {
    contents: 'export * from "./projects.ts";',
    resolveDir: import.meta.dirname,
    sourcefile: "session-change-projects-test-entry.ts",
    loader: "ts",
  },
});

function writeSessionFile(id, cwd) {
  const timestamp = "2026-08-06T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id, timestamp, cwd },
    {
      type: "message",
      id: `${id}-user`,
      parentId: null,
      timestamp,
      message: { role: "user", content: `${id} first message`, timestamp: Date.parse(timestamp) },
    },
  ];
  const filePath = path.join(process.env.PI_CODING_AGENT_SESSION_DIR, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
  writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
  return filePath;
}

function collector() {
  const events = [];
  return { events, server: { emit: (topic, key, event) => events.push({ key, event }) } };
}

async function bindSession(sessionId, cwd) {
  const registry = getProjectRegistry();
  const project = await registry.create({
    requestId: `req-${sessionId}`,
    name: `Project ${sessionId}`,
    roots: [{ id: "root", path: cwd }],
    primaryRootId: "root",
  });
  await registry.bindSession(sessionId, project.id, {
    cwd,
    roots: project.roots,
    primaryRootId: project.primaryRootId,
  });
  return project.id;
}

test("indexed change events carry the explicit desktop project identity", async () => {
  const id = "proj-change";
  const cwd = path.join(process.env.PI_DESKTOP_USER_DATA, "proj-change-dir");
  mkdirSync(cwd, { recursive: true });
  writeSessionFile(id, cwd);
  const projectId = await bindSession(id, cwd);
  const { events, server } = collector();

  await emitIndexedSessionChange(server, id, cwd);

  assert.equal(events.length, 1);
  const [{ key, event }] = events;
  assert.equal(key, id);
  assert.equal(event.sessionId, id);
  assert.equal(event.session.projectId, projectId);
  assert.deepEqual(event.session.projectContext, {
    cwd,
    roots: [{ id: "root", path: cwd }],
    primaryRootId: "root",
  });
});

test("unbound sessions keep event.session.projectId undefined without fabricating membership", async () => {
  const id = "unbound-change";
  const cwd = path.join(process.env.PI_DESKTOP_USER_DATA, "unbound-dir");
  mkdirSync(cwd, { recursive: true });
  writeSessionFile(id, cwd);
  const { events, server } = collector();

  await emitIndexedSessionChange(server, id, cwd);

  assert.equal(events.length, 1);
  const [{ key, event }] = events;
  assert.equal(key, id);
  assert.equal(event.session.projectId, undefined);
  assert.equal(event.session.projectContext, undefined);
});

test("falls back to a full refresh when the session file disappeared", async () => {
  const { events, server } = collector();
  await emitIndexedSessionChange(server, "missing-session", null);
  assert.deepEqual(events, [{ key: "*", event: { cwd: null, fullRefresh: true } }]);
});
