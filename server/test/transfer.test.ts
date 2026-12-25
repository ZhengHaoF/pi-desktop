import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { AuditLog } from "../src/audit.ts";
import { PairingService } from "../src/pairing.ts";
import { ConnectionRegistry } from "../src/registry.ts";
import { RelayTransferStore } from "../src/transfer.ts";

async function startFixture(overrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-transfer-test-"));
  const transferDir = join(dir, "transfers");
  const config = loadConfig({
    RELAY_CIPHER_REQUIRED: "true",
    RELAY_PAIRING_REQUIRED: "true",
    RELAY_TRANSFER_DIR: transferDir,
    RELAY_TRANSFER_MAX_BYTES: String(256 * 1024),
    RELAY_TRANSFER_QUOTA_BYTES: String(512 * 1024),
    RELAY_TRANSFER_TTL_MS: "15000",
    RELAY_TRANSFER_UPLOAD_IDLE_MS: "5000",
    ...overrides,
  });
  const audit = new AuditLog();
  const pairing = new PairingService(config, audit);
  const registry = new ConnectionRegistry(config, audit);
  registry.register({
    id: "host-1",
    role: "host",
    protocolVersion: 1,
    connectedAt: Date.now(),
    send: () => {},
    close: () => {},
  });
  const paired = pairing.pairDevice("host-1", "dev-1", "Phone");
  const store = new RelayTransferStore({ config, audit, pairing, registry }, { sweepIntervalMs: 60_000 });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    void store.handleRequest(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    store.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  };
  return { baseUrl, transferDir, store, deviceSecret: paired.secret, close };
}

test("upload -> download (full + Range) -> DELETE removes blob immediately", async (t) => {
  const f = await startFixture();
  t.after(f.close);

  const payload = Buffer.from("encrypted-bytes-0123456789abcdef");
  const createRes = await fetch(`${f.baseUrl}/transfer`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-pi-role": "device",
      "x-pi-device-id": "dev-1",
      "x-pi-host-id": "host-1",
      "x-pi-device-secret": f.deviceSecret,
    },
    body: JSON.stringify({ size: payload.length }),
  });
  assert.equal(createRes.status, 201);
  const slot = (await createRes.json()) as { id: string; uploadToken: string; downloadToken: string };

  // Wrong token cannot upload
  const badUp = await fetch(`${f.baseUrl}/transfer/${slot.id}`, {
    method: "PUT",
    headers: { authorization: "Bearer wrong" },
    body: payload,
  });
  assert.equal(badUp.status, 403);

  const upRes = await fetch(`${f.baseUrl}/transfer/${slot.id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${slot.uploadToken}`, "content-length": String(payload.length) },
    body: payload,
  });
  assert.equal(upRes.status, 200);
  assert.ok(existsSync(join(f.transferDir, `${slot.id}.enc`)));

  // Full download
  const dlRes = await fetch(`${f.baseUrl}/transfer/${slot.id}`, {
    headers: { authorization: `Bearer ${slot.downloadToken}` },
  });
  assert.equal(dlRes.status, 200);
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), payload);

  // Range download
  const rangeRes = await fetch(`${f.baseUrl}/transfer/${slot.id}`, {
    headers: { authorization: `Bearer ${slot.downloadToken}`, range: "bytes=0-9" },
  });
  assert.equal(rangeRes.status, 206);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), payload.subarray(0, 10));

  // Blob remains until receiver acknowledges DELETE
  assert.ok(existsSync(join(f.transferDir, `${slot.id}.enc`)));
  const delRes = await fetch(`${f.baseUrl}/transfer/${slot.id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${slot.downloadToken}` },
  });
  assert.equal(delRes.status, 200);
  assert.equal(f.store.slotCount(), 0);
  assert.equal(readdirSync(f.transferDir).length, 0);
});

test("rejects unauthenticated slot creation and enforces size + quota limits", async (t) => {
  const f = await startFixture({
    RELAY_TRANSFER_MAX_BYTES: "10000",
    RELAY_TRANSFER_QUOTA_BYTES: "12000",
  });
  t.after(f.close);

  const unauth = await fetch(`${f.baseUrl}/transfer`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pi-role": "device", "x-pi-device-id": "dev-1" },
    body: JSON.stringify({ size: 100 }),
  });
  assert.equal(unauth.status, 401);

  const tooBig = await fetch(`${f.baseUrl}/transfer`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pi-role": "host", "x-pi-host-id": "host-1" },
    body: JSON.stringify({ size: 10001 }),
  });
  assert.equal(tooBig.status, 413);

  const first = await fetch(`${f.baseUrl}/transfer`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pi-role": "host", "x-pi-host-id": "host-1" },
    body: JSON.stringify({ size: 8000 }),
  });
  assert.equal(first.status, 201);

  const second = await fetch(`${f.baseUrl}/transfer`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pi-role": "host", "x-pi-host-id": "host-1" },
    body: JSON.stringify({ size: 8000 }),
  });
  assert.equal(second.status, 507);
});

test("startup wipes stale blobs and sweep deletes orphan expired files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-transfer-sweep-"));
  const transferDir = join(dir, "transfers");
  const config = loadConfig({
    RELAY_TRANSFER_DIR: transferDir,
    RELAY_TRANSFER_TTL_MS: "10000",
  });
  const { mkdirSync } = await import("node:fs");
  mkdirSync(transferDir, { recursive: true });
  writeFileSync(join(transferDir, "stale-old.enc"), "old");
  writeFileSync(join(transferDir, "stale-old.uploading"), "part");

  const audit = new AuditLog();
  const pairing = new PairingService(config, audit);
  const registry = new ConnectionRegistry(config, audit);
  const store = new RelayTransferStore({ config, audit, pairing, registry }, { sweepIntervalMs: 60_000 });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Layer 5: startup wiped both stale files
  assert.deepEqual(readdirSync(transferDir), []);

  // Layer 4: orphan file dropped later is removed by sweep()
  const orphan = join(transferDir, "orphan.enc");
  writeFileSync(orphan, "orphan");
  const past = new Date(Date.now() - 20_000);
  utimesSync(orphan, past, past);
  assert.equal(store.sweep(), 1);
  assert.deepEqual(readdirSync(transferDir), []);
});
