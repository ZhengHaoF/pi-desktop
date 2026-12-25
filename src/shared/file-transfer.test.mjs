import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const {
  sanitizeTransferFileName,
  relayHttpBaseUrl,
  expectedEncryptedTransferSize,
  transferChunkNonce,
  TRANSFER_CHUNK_BYTES,
} = await importTestBundle("file-transfer", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: 'export * from "./file-transfer.ts";',
  },
});

test("sanitizeTransferFileName strips traversal and reserved characters", () => {
  assert.equal(sanitizeTransferFileName("../../secret/a:b*?c.txt"), "abc.txt");
  assert.equal(sanitizeTransferFileName("..\\..\\evil.exe   "), "evil.exe");
  assert.equal(sanitizeTransferFileName(".."), "file");
  assert.equal(sanitizeTransferFileName(""), "file");
  assert.equal(sanitizeTransferFileName("报告 2026.pdf"), "报告 2026.pdf");
});

test("relayHttpBaseUrl converts ws/wss endpoints cleanly", () => {
  assert.equal(relayHttpBaseUrl("ws://82.156.168.149:8788/ws"), "http://82.156.168.149:8788");
  assert.equal(relayHttpBaseUrl("wss://relay.example.com/ws?role=host"), "https://relay.example.com");
  assert.equal(relayHttpBaseUrl("wss://relay.example.com/pi/ws"), "https://relay.example.com/pi");
});

test("expectedEncryptedTransferSize and chunk nonce stay deterministic", () => {
  assert.equal(expectedEncryptedTransferSize(0), 0);
  assert.equal(expectedEncryptedTransferSize(100), 120);
  assert.equal(expectedEncryptedTransferSize(TRANSFER_CHUNK_BYTES + 1), TRANSFER_CHUNK_BYTES + 1 + 40);

  const n0 = transferChunkNonce(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 0);
  const n1 = transferChunkNonce(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 1);
  assert.equal(n0.length, 12);
  assert.equal(n0[11], 0);
  assert.equal(n1[11], 1);
});
