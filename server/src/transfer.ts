/**
 * Relay HTTP ciphertext transfer store (two-stage store-and-forward).
 *
 * Security & cleanup invariants:
 * - Zero-knowledge: only opaque client-encrypted ciphertext streams touch disk.
 * - Separate high-entropy uploadToken / downloadToken per slot, compared via
 *   `timingSafeEqual`.
 * - 6-layer cleanup:
 *   1. Receiver calls DELETE after SHA-256 verification.
 *   2. Cancel / reject calls DELETE.
 *   3. Upload error, abort, overflow, or idle timeout unlinks `.uploading`.
 *   4. Periodic 60s `sweep()` expires TTL slots and deletes orphan disk files.
 *   5. Startup wipes any leftover blobs (tokens are in-memory only).
 *   6. Total disk quota checked before slot creation (507 when full).
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { RelayConfig } from "./config.ts";
import type { AuditLog } from "./audit.ts";
import type { PairingService } from "./pairing.ts";
import type { ConnectionRegistry } from "./registry.ts";

const SWEEP_INTERVAL_MS = 60_000;
const MAX_JSON_BODY_BYTES = 16 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TransferSlot {
  id: string;
  actor: string;
  uploadTokenHash: Buffer;
  downloadTokenHash: Buffer;
  reservedBytes: number;
  maxBytes: number;
  uploadedBytes: number;
  status: "created" | "uploading" | "ready";
  createdAt: number;
  expiresAt: number;
  destroyActiveUpload?: () => void;
}

export interface TransferAuthDeps {
  config: RelayConfig;
  audit: AuditLog;
  pairing: PairingService;
  registry: ConnectionRegistry;
}

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function tokenMatches(token: string, expectedHash: Buffer): boolean {
  const actual = hashToken(token);
  return actual.length === expectedHash.length && timingSafeEqual(actual, expectedHash);
}

function readBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? (match[1] ?? "").trim() : null;
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error("json_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("invalid_json"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function safeUnlink(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    /* best effort */
  }
}

function headerStr(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  return undefined;
}

export class RelayTransferStore {
  private readonly slots = new Map<string, TransferSlot>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private readonly deps: TransferAuthDeps;

  constructor(deps: TransferAuthDeps, options: { sweepIntervalMs?: number } = {}) {
    this.deps = deps;
    mkdirSync(deps.config.transferDir, { recursive: true });
    this.wipeAllOnStartup();
    const interval = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
    this.sweepTimer = setInterval(() => this.sweep(), interval);
    this.sweepTimer.unref();
  }

  close(): void {
    clearInterval(this.sweepTimer);
    for (const slot of this.slots.values()) {
      slot.destroyActiveUpload?.();
    }
    this.slots.clear();
  }

  private encPath(id: string): string {
    return join(this.deps.config.transferDir, `${id}.enc`);
  }

  private uploadingPath(id: string): string {
    return join(this.deps.config.transferDir, `${id}.uploading`);
  }

  /** Layer 5: on relay start, old tokens are gone so every leftover blob is dead. */
  private wipeAllOnStartup(): void {
    try {
      for (const entry of readdirSync(this.deps.config.transferDir)) {
        if (entry.endsWith(".enc") || entry.endsWith(".uploading")) {
          safeUnlink(join(this.deps.config.transferDir, entry));
        }
      }
    } catch {
      /* directory may be transiently unreadable */
    }
  }

  /** Total bytes currently occupied or reserved by active transfer slots. */
  usedBytes(): number {
    let total = 0;
    for (const slot of this.slots.values()) {
      total += slot.status === "ready" ? slot.uploadedBytes : slot.reservedBytes;
    }
    return total;
  }

  slotCount(): number {
    return this.slots.size;
  }

  /** Layer 4: drop expired memory slots and delete any orphan files on disk. */
  sweep(now = Date.now()): number {
    let removed = 0;
    for (const [id, slot] of [...this.slots.entries()]) {
      if (now >= slot.expiresAt) {
        this.deleteSlot(id);
        removed += 1;
      }
    }
    try {
      for (const entry of readdirSync(this.deps.config.transferDir)) {
        if (!entry.endsWith(".enc") && !entry.endsWith(".uploading")) continue;
        const id = entry.replace(/\.(enc|uploading)$/, "");
        const fullPath = join(this.deps.config.transferDir, entry);
        if (!this.slots.has(id)) {
          safeUnlink(fullPath);
          removed += 1;
          continue;
        }
        try {
          const st = statSync(fullPath);
          if (now - st.mtimeMs >= this.deps.config.transferTtlMs) {
            this.deleteSlot(id);
            removed += 1;
          }
        } catch {
          safeUnlink(fullPath);
        }
      }
    } catch {
      /* best effort */
    }
    return removed;
  }

  private deleteSlot(id: string): boolean {
    const slot = this.slots.get(id);
    if (!slot) return false;
    slot.destroyActiveUpload?.();
    this.slots.delete(id);
    safeUnlink(this.encPath(id));
    safeUnlink(this.uploadingPath(id));
    return true;
  }

  /**
   * Returns authenticated actor id or null if denied.
   *
   * Hosts must allocate slots through the authenticated WS control frame
   * (`transfer.create`); HTTP `x-pi-role: host` carries no secret and is
   * rejected here to prevent impersonation of an online hostId.
   */
  private authenticateCreate(req: IncomingMessage): string | null {
    const role = headerStr(req, "x-pi-role");
    const hostId = headerStr(req, "x-pi-host-id");
    if (role === "device") {
      const deviceId = headerStr(req, "x-pi-device-id");
      const secret = headerStr(req, "x-pi-device-secret");
      if (!deviceId || !hostId) return null;
      if (!this.deps.config.pairingRequired) return deviceId;
      if (!secret) return null;
      return this.deps.pairing.verifyDevice(deviceId, secret, hostId) ? deviceId : null;
    }
    return null;
  }

  /** Allocate a transfer slot for an already-authenticated actor (used by HTTP device & WS host). */
  createSlotForActor(
    actor: string,
    rawSizeInput: number,
  ):
    | {
        ok: true;
        slot: { id: string; uploadToken: string; downloadToken: string; expiresAt: number; maxBytes: number };
      }
    | { ok: false; status: 400 | 413 | 507; error: string; maxBytes?: number } {
    const rawSize = Number.isFinite(rawSizeInput) ? Math.ceil(rawSizeInput) : 0;
    if (rawSize <= 0) {
      return { ok: false, status: 400, error: "invalid_size" };
    }
    const maxBytes = this.deps.config.transferMaxBytes;
    if (rawSize > maxBytes) {
      return { ok: false, status: 413, error: "file_too_large", maxBytes };
    }
    // Layer 6: enforce disk quota, sweeping expired blobs once before denying.
    if (this.usedBytes() + rawSize > this.deps.config.transferQuotaBytes) {
      this.sweep();
    }
    if (this.usedBytes() + rawSize > this.deps.config.transferQuotaBytes) {
      return { ok: false, status: 507, error: "quota_exceeded" };
    }

    const id = randomUUID();
    const uploadToken = randomBytes(24).toString("base64url");
    const downloadToken = randomBytes(24).toString("base64url");
    const now = Date.now();
    const expiresAt = now + this.deps.config.transferTtlMs;
    this.slots.set(id, {
      id,
      actor,
      uploadTokenHash: hashToken(uploadToken),
      downloadTokenHash: hashToken(downloadToken),
      reservedBytes: rawSize,
      maxBytes,
      uploadedBytes: 0,
      status: "created",
      createdAt: now,
      expiresAt,
    });
    this.deps.audit.append({
      actor,
      action: "transfer.create",
      targetDigest: this.deps.audit.digest(id),
      outcome: "ok",
      traceId: id,
    });
    return { ok: true, slot: { id, uploadToken, downloadToken, expiresAt, maxBytes } };
  }

  /** Entrypoint for `/transfer` and `/transfer/:id`. Returns true if handled. */
  async handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname === "/transfer" && req.method === "POST") {
      await this.handleCreate(req, res);
      return true;
    }
    const match = /^\/transfer\/([^/]+)$/.exec(url.pathname);
    if (!match) return false;
    const id = decodeURIComponent(match[1] ?? "");
    if (!UUID_RE.test(id)) {
      sendJson(res, 404, { error: "not_found" });
      return true;
    }
    if (req.method === "PUT") {
      await this.handleUpload(req, res, id);
      return true;
    }
    if (req.method === "GET") {
      this.handleDownload(req, res, id);
      return true;
    }
    if (req.method === "DELETE") {
      this.handleDelete(req, res, id);
      return true;
    }
    sendJson(res, 405, { error: "method_not_allowed" });
    return true;
  }

  private async handleCreate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const actor = this.authenticateCreate(req);
    if (!actor) {
      this.deps.audit.append({
        actor: headerStr(req, "x-pi-device-id") ?? headerStr(req, "x-pi-host-id") ?? "unknown",
        action: "transfer.deny",
        targetDigest: "create",
        outcome: "denied",
        traceId: randomUUID(),
      });
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }
    const rawSize = typeof body.size === "number" ? body.size : 0;
    const created = this.createSlotForActor(actor, rawSize);
    if (!created.ok) {
      sendJson(res, created.status, {
        error: created.error,
        ...(created.maxBytes !== undefined ? { maxBytes: created.maxBytes } : {}),
      });
      return;
    }
    sendJson(res, 201, created.slot);
  }

  private async handleUpload(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const slot = this.slots.get(id);
    if (!slot || Date.now() >= slot.expiresAt) {
      if (slot) this.deleteSlot(id);
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    const token = readBearer(req);
    if (!token || !tokenMatches(token, slot.uploadTokenHash)) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }
    if (slot.status !== "created") {
      sendJson(res, 409, { error: "already_uploaded" });
      return;
    }

    const declaredLength = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > slot.maxBytes) {
      this.deleteSlot(id);
      sendJson(res, 413, { error: "file_too_large", maxBytes: slot.maxBytes });
      return;
    }

    slot.status = "uploading";
    const tmpPath = this.uploadingPath(id);
    const finalPath = this.encPath(id);
    const ws = createWriteStream(tmpPath);
    let written = 0;
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(408, "upload_timeout");
      }, this.deps.config.transferUploadIdleMs);
      idleTimer.unref();
    };

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      slot.destroyActiveUpload = undefined;
    };

    const fail = (status: number, error: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      ws.destroy();
      req.destroy();
      this.deleteSlot(id);
      sendJson(res, status, { error });
    };

    slot.destroyActiveUpload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      ws.destroy();
      req.destroy();
    };

    resetIdle();

    await new Promise<void>((resolve) => {
      req.on("data", (chunk: Buffer) => {
        if (settled) return;
        resetIdle();
        written += chunk.length;
        if (written > slot.maxBytes || written > slot.reservedBytes + 1024 * 1024) {
          fail(413, "file_too_large");
          resolve();
          return;
        }
        if (!ws.write(chunk)) {
          req.pause();
          ws.once("drain", () => {
            if (!settled) req.resume();
          });
        }
      });

      req.on("end", () => {
        if (settled) {
          resolve();
          return;
        }
        ws.end(() => {
          if (settled) {
            resolve();
            return;
          }
          settled = true;
          cleanup();
          try {
            renameSync(tmpPath, finalPath);
            slot.status = "ready";
            slot.uploadedBytes = written;
            slot.expiresAt = Date.now() + this.deps.config.transferTtlMs;
            sendJson(res, 200, { ok: true, id, size: written, expiresAt: slot.expiresAt });
          } catch {
            this.deleteSlot(id);
            sendJson(res, 500, { error: "store_failed" });
          }
          resolve();
        });
      });

      req.on("aborted", () => {
        fail(499, "upload_aborted");
        resolve();
      });

      req.on("error", () => {
        fail(400, "upload_error");
        resolve();
      });

      ws.on("error", () => {
        fail(500, "store_failed");
        resolve();
      });

      res.on("close", () => {
        if (!settled && slot.status === "uploading") {
          fail(499, "upload_aborted");
          resolve();
        }
      });
    });
  }

  private handleDownload(req: IncomingMessage, res: ServerResponse, id: string): void {
    const slot = this.slots.get(id);
    if (!slot || Date.now() >= slot.expiresAt) {
      if (slot) this.deleteSlot(id);
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    const token = readBearer(req);
    if (!token || !tokenMatches(token, slot.downloadTokenHash)) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }
    if (slot.status !== "ready") {
      sendJson(res, 409, { error: "not_ready" });
      return;
    }
    const filePath = this.encPath(id);
    if (!existsSync(filePath)) {
      this.deleteSlot(id);
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    const total = slot.uploadedBytes;
    const rangeHeader = req.headers.range;
    let start = 0;
    let end = total - 1;
    let status = 200;

    if (typeof rangeHeader === "string" && total > 0) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (!m) {
        res.writeHead(416, { "content-range": `bytes */${total}` });
        res.end();
        return;
      }
      if (m[1]) start = Number(m[1]);
      if (m[2]) end = Number(m[2]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= total) {
        res.writeHead(416, { "content-range": `bytes */${total}` });
        res.end();
        return;
      }
      end = Math.min(end, total - 1);
      status = 206;
    }

    const chunkLen = total === 0 ? 0 : end - start + 1;
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      "content-length": String(chunkLen),
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    };
    if (status === 206) {
      headers["content-range"] = `bytes ${start}-${end}/${total}`;
    }
    res.writeHead(status, headers);
    if (chunkLen === 0) {
      res.end();
      return;
    }
    const rs = createReadStream(filePath, { start, end });
    rs.on("error", () => res.destroy());
    req.on("close", () => rs.destroy());
    rs.pipe(res);
  }

  private handleDelete(req: IncomingMessage, res: ServerResponse, id: string): void {
    const slot = this.slots.get(id);
    if (!slot) {
      sendJson(res, 200, { ok: true, deleted: false });
      return;
    }
    const token = readBearer(req);
    if (!token || (!tokenMatches(token, slot.downloadTokenHash) && !tokenMatches(token, slot.uploadTokenHash))) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }
    const deleted = this.deleteSlot(id);
    this.deps.audit.append({
      actor: slot.actor,
      action: "transfer.delete",
      targetDigest: this.deps.audit.digest(id),
      outcome: "ok",
      traceId: id,
    });
    sendJson(res, 200, { ok: true, deleted });
  }
}
