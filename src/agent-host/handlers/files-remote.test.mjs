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

test("files.read/download/preview pull remote binaries through bounded chunks", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-files-remote-bin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const payload = Buffer.from("binary-image-bytes");
  const peerCalls = [];
  const handlers = createFileHandlers(
    { start() {}, stop() {} },
    {
      selfHostId: () => "host-a",
      async request(hostId, method, params) {
        peerCalls.push({ method, params });
        if (method === "peer.fs.stat") {
          return { ok: true, result: { exists: true, isFile: true, size: payload.length, mtimeMs: 1 } };
        }
        if (method === "peer.fs.readBinary") {
          const offset = params.offset ?? 0;
          // Cap slices below the requested length to force multi-chunk assembly.
          const slice = payload.subarray(offset, offset + Math.min(params.length ?? 2 * 1024 * 1024, 7));
          return {
            ok: true,
            result: {
              size: payload.length,
              offset,
              base64: slice.toString("base64"),
              eof: offset + slice.length >= payload.length,
            },
          };
        }
        return { ok: false, error: { code: "PEER_UNSUPPORTED", message: "unsupported" } };
      },
    },
  );

  const read = await handlers.read({ path: "C:\\server\\pic.png", hostId: "host-b" });
  assert.equal(read.encoding, "base64");
  assert.equal(read.mime, "image/png");
  assert.equal(Buffer.from(read.content, "base64").toString(), "binary-image-bytes");

  const downloaded = await handlers.download({ path: "C:\\server\\pic.png", hostId: "host-b" });
  assert.equal(downloaded.size, payload.length);
  assert.equal(Buffer.from(downloaded.base64, "base64").toString(), "binary-image-bytes");

  const preview = await handlers.preview({ path: "C:\\server\\pic.png", hostId: "host-b" });
  assert.equal(preview.kind, "image");
  assert.equal(Buffer.from(preview.base64, "base64").toString(), "binary-image-bytes");

  // Chunks advance by the bytes actually returned, not the requested length.
  const offsets = peerCalls.filter((call) => call.method === "peer.fs.readBinary").map((call) => call.params.offset);
  assert.deepEqual(offsets.slice(0, 3), [0, 7, 14]);
});

test("remote binary caps mirror local preview/download limits", async () => {
  // Above both the 10 MiB image preview cap and the 50 MiB download cap.
  const huge = 51 * 1024 * 1024;
  const handlers = createFileHandlers(
    { start() {}, stop() {} },
    {
      selfHostId: () => "host-a",
      async request(hostId, method) {
        if (method === "peer.fs.stat") return { ok: true, result: { exists: true, isFile: true, size: huge } };
        return { ok: false, error: { code: "PEER_UNSUPPORTED", message: "unsupported" } };
      },
    },
  );
  const read = await handlers.read({ path: "C:\\server\\huge.png", hostId: "host-b" });
  assert.equal(read.encoding, "too_large");
  assert.equal(read.size, huge);
  await assert.rejects(() => handlers.download({ path: "C:\\server\\huge.png", hostId: "host-b" }), /download limit/);
  const preview = await handlers.preview({ path: "C:\\server\\huge.png", hostId: "host-b" });
  assert.equal(preview.kind, "too_large");
});

test("remote reads refuse binary and oversized text before pulling content over peer", async () => {
  const hugeSize = 21 * 1024 * 1024;
  const peerCalls = [];
  const handlers = createFileHandlers(
    { start() {}, stop() {} },
    {
      selfHostId: () => "host-a",
      async request(hostId, method, params) {
        peerCalls.push({ method, params });
        if (method === "peer.fs.stat") {
          const isHuge = params.path.endsWith("huge.log");
          return { ok: true, result: { exists: true, isFile: true, size: isHuge ? hugeSize : 1024, mtimeMs: 1 } };
        }
        if (method === "peer.fs.read") {
          return { ok: true, result: { content: "remote text\n", size: 1024, truncated: false } };
        }
        return { ok: false, error: { code: "PEER_UNSUPPORTED", message: "unsupported" } };
      },
    },
  );
  const peerReads = () => peerCalls.filter((call) => call.method === "peer.fs.read").length;

  const binary = await handlers.read({ path: "C:\\server\\app-release.apk", hostId: "host-b" });
  assert.equal(binary.encoding, "binary");
  assert.equal(binary.content, "");
  assert.equal(binary.size, 1024);
  assert.equal(peerReads(), 0, "a binary extension must not pull content over the peer link");
  assert.equal((await handlers.preview({ path: "C:\\server\\app-release.apk", hostId: "host-b" })).kind, "binary");

  const huge = await handlers.read({ path: "C:\\server\\huge.log", hostId: "host-b" });
  assert.equal(huge.encoding, "too_large");
  assert.equal(huge.content, "");
  assert.equal(huge.size, hugeSize);
  assert.equal(huge.truncated, true);
  assert.equal(peerReads(), 0, "an oversized file must not pull content over the peer link");
  assert.equal((await handlers.preview({ path: "C:\\server\\huge.log", hostId: "host-b" })).kind, "too_large");

  const text = await handlers.read({ path: "C:\\server\\notes.txt", hostId: "host-b" });
  assert.equal(text.encoding, "utf8");
  assert.equal(text.content, "remote text\n");
  assert.equal(peerReads(), 1);
});
