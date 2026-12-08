/**
 * Activity sync: counts-only courtesy signal. Covers the receiver-side shared
 * project guard, invalid-entry rejection, TTL expiry, debounced pushes and the
 * ready-time pull. No network: the request port is a fake.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createActivitySync } from "./activity-sync.ts";

test("activity extras accept shared counts, drop private/invalid entries and expire", async () => {
  const events = [];
  const shared = new Set(["proj:shared"]);
  const sync = createActivitySync({
    hosts: () => ["host-b"],
    request: async () => ({ ok: true }),
    localCounts: async () => [{ projectId: "proj:shared", running: 2 }],
    isSharedProject: async (id) => shared.has(id),
    onChange: (hosts) => events.push(hosts),
    ttlMs: 40,
    debounceMs: 5,
  });

  const res = await sync.extras["peer.activity.update"]("host-b", {
    projects: [
      { projectId: "proj:shared", running: 1 },
      { projectId: "proj:private", running: 3 },
      { projectId: "proj:shared", running: -1 },
      { projectId: "proj:shared", running: 1.5 },
      null,
    ],
  });
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(sync.snapshot(), [{ hostId: "host-b", projects: [{ projectId: "proj:shared", running: 1 }] }]);
  assert.ok(events.length >= 1, "onChange fires on accepted updates");

  assert.deepEqual(await sync.extras["peer.activity.get"]("host-b", {}), {
    projects: [{ projectId: "proj:shared", running: 2 }],
  });

  // TTL expiry: a silent peer decays to unknown instead of a frozen warning.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(sync.snapshot(), []);
  sync.dispose();
});

test("activity push debounces per running-set change and pull stores peer counts", async () => {
  const pushed = [];
  const sync = createActivitySync({
    hosts: () => ["host-b", "host-c"],
    request: async (hostId, method, params) => {
      pushed.push({ hostId, method, params });
      if (method === "peer.activity.get") {
        return { ok: true, result: { projects: [{ projectId: "proj:shared", running: 4 }] } };
      }
      return { ok: true };
    },
    localCounts: async () => [{ projectId: "proj:shared", running: 1 }],
    isSharedProject: async () => true,
    debounceMs: 5,
  });

  sync.schedulePush();
  sync.schedulePush();
  sync.schedulePush();
  await new Promise((resolve) => setTimeout(resolve, 40));
  const updates = pushed.filter((call) => call.method === "peer.activity.update");
  assert.equal(updates.length, 2, "one debounced push per host");
  assert.deepEqual(updates[0].params, { projects: [{ projectId: "proj:shared", running: 1 }] });

  await sync.pullAll();
  const snapshot = sync.snapshot();
  assert.equal(snapshot.length, 2);
  assert.deepEqual(snapshot[0].projects, [{ projectId: "proj:shared", running: 4 }]);
  sync.dispose();
});
