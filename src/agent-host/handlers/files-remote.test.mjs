import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const { createFileHandlers, allowFileRoot } = await importTestBundle("src/agent-host/handlers/files-remote", {
  packages: "external",
  stdin: {
    contents: 'export { createFileHandlers } from "./files.ts"; export { allowFileRoot } from "../file-access.ts";',
    resolveDir: import.meta.dirname,
    sourcefile: "files-remote-test-entry.ts",
    loader: "ts",
  },
});

test("files.* handlers proxy list, read, meta, and cached index to remote peer when hostId is specified", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-files-remote-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "local"));
  writeFileSync(path.join(dir, "local", "readme.txt"), "local", "utf8");
  allowFileRoot(path.join(dir, "local"));

  const peerCalls = [];
  const handlers = createFileHandlers(
    { start() {}, stop() {} },
    {
      selfHostId: () => "host-a",
      async request(hostId, method, params) {
        peerCalls.push({ hostId, method, params });
        if (method === "peer.fs.list") {
          return {
            ok: true,
            result: {
              entries: [
                { name: "src", type: "directory" },
                { name: "app.ts", type: "file", size: 42 },
                { name: "src/ignored.ts", type: "file", size: 10 },
              ],
            },
          };
        }
        if (method === "peer.fs.read") {
          return { ok: true, result: { content: "export const x = 1;\n", size: 20, truncated: false } };
        }
        if (method === "peer.fs.stat") {
          return { ok: true, result: { exists: true, size: 20, type: "file", mtimeMs: 123456 } };
        }
        if (method === "peer.fs.find") {
          return {
            ok: true,
            result: {
              matches: [
                { path: "C:\\server\\src\\app.ts", type: "file", size: 20 },
                { path: "C:\\server\\package.json", type: "file", size: 10 },
              ],
              truncated: false,
            },
          };
        }
        return { ok: false, error: { code: "PEER_UNSUPPORTED", message: "unsupported" } };
      },
    },
  );

  const listed = await handlers.list({ path: "C:\\server", hostId: "host-b" });
  assert.deepEqual(
    listed.entries.map((entry) => ({ name: entry.name, isDir: entry.isDir, path: entry.path })),
    [
      { name: "src", isDir: true, path: "C:\\server\\src" },
      { name: "app.ts", isDir: false, path: "C:\\server\\app.ts" },
    ],
  );

  const read = await handlers.read({ path: "C:\\server\\src\\app.ts", hostId: "host-b" });
  assert.equal(read.encoding, "utf8");
  assert.equal(read.content, "export const x = 1;\n");
  assert.equal(read.language, "typescript");

  const meta = await handlers.meta({ path: "C:\\server\\src\\app.ts", hostId: "host-b" });
  assert.equal(meta.language, "typescript");
  assert.equal(meta.size, 20);

  const firstIndex = await handlers.index({ root: "C:\\server", query: "app", hostId: "host-b" });
  assert.deepEqual(firstIndex.files, ["src/app.ts", "package.json"]);
  assert.ok(firstIndex.matches.some((entry) => entry.path === "src/app.ts"));

  // Subsequent query reuses cached peer.fs.find tree without hitting peer again.
  const callsBefore = peerCalls.length;
  const secondIndex = await handlers.index({ root: "C:\\server", query: "pack", hostId: "host-b" });
  assert.equal(peerCalls.length, callsBefore);
  assert.ok(secondIndex.matches.some((entry) => entry.path === "package.json"));

  // Local calls never hit peerRequest.
  const localListed = await handlers.list({ path: path.join(dir, "local"), hostId: "host-a" });
  assert.equal(localListed.entries[0].name, "readme.txt");
  assert.equal(peerCalls.length, callsBefore);
});
