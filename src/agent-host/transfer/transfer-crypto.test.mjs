import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { decryptFileToPath, encryptFileToPath, resolveUniqueInboxPath } from "./transfer-crypto.ts";

test("encryptFileToPath and decryptFileToPath round-trip multi-chunk payloads with SHA-256 verification", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-xfer-crypto-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const src = path.join(dir, "sample.bin");
  const enc = path.join(dir, "sample.enc");
  const out = path.join(dir, "sample.out.part");
  const original = Buffer.alloc(1024 * 1024 + 54321);
  for (let i = 0; i < original.length; i += 1) original[i] = (i * 31 + 7) & 0xff;
  writeFileSync(src, original);

  const meta = encryptFileToPath(src, enc);
  assert.equal(meta.plaintextSize, original.length);
  assert.ok(meta.encryptedSize > meta.plaintextSize);

  const dec = decryptFileToPath(enc, out, meta.key, meta.baseNonce, meta.sha256);
  assert.equal(dec.plaintextSize, original.length);
  assert.deepEqual(readFileSync(out), original);

  assert.throws(
    () => decryptFileToPath(enc, path.join(dir, "bad.part"), meta.key, meta.baseNonce, "0".repeat(64)),
    /SHA-256 checksum mismatch/,
  );
});

test("resolveUniqueInboxPath sanitizes name and avoids overwriting existing files", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-xfer-inbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = resolveUniqueInboxPath(dir, "../../report:final?.txt");
  assert.equal(path.basename(first), "reportfinal.txt");
  writeFileSync(first, "one");

  const second = resolveUniqueInboxPath(dir, "report:final?.txt");
  assert.equal(path.basename(second), "reportfinal (1).txt");
});

test("encryptFileToPath and decryptFileToPath round-trip 0-byte empty files", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-xfer-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const src = path.join(dir, ".gitkeep");
  const enc = path.join(dir, "empty.enc");
  const out = path.join(dir, "empty.out.part");
  writeFileSync(src, Buffer.alloc(0));

  const meta = encryptFileToPath(src, enc);
  assert.equal(meta.plaintextSize, 0);
  assert.equal(meta.encryptedSize, 0);
  assert.equal(meta.sha256, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");

  const dec = decryptFileToPath(enc, out, meta.key, meta.baseNonce, meta.sha256);
  assert.equal(dec.plaintextSize, 0);
  assert.equal(readFileSync(out).length, 0);
});
