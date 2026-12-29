/**
 * FileTransferService — encrypted file transfer over Relay HTTP with peer root mode.
 *
 * Security invariants:
 * - Phone (`device`) offers ALWAYS land in the dedicated inbox directory
 *   (`Downloads/Pi Go/`) after manual accept (`mode: "inbox"`).
 * - Paired PC (`peer`) `mode: "root"` offers are re-validated against the
 *   receiver's exposed `roots`, `allow.write`, and `requireApproval.write`
 *   tickets before a single byte is written, then committed atomically after
 *   SHA-256 verification.
 * - Relay stores ciphertext only; receiver deletes the blob via DELETE after
 *   SHA-256 verification succeeds.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  EMPTY_FILE_SHA256,
  TRANSFER_CHUNK_BYTES,
  TRANSFER_MAX_PLAINTEXT_BYTES,
  relayHttpBaseUrl,
  sanitizeTransferFileName,
  type TransferChannel,
  type TransferMode,
  type TransferOfferPayload,
  type TransferRecord,
  type TransferStatus,
  type TransferTargetEntry,
  type TransferTargetKind,
} from "../../shared/file-transfer.ts";
import { getAudioMime, getDocumentMime, getImageMime } from "../../shared/file-types.ts";
import { RpcError } from "../../contract/types.ts";
import type { PeerTransferAuthResult } from "../peer/peer-service.ts";
import { commitPartFile, decryptFileToPath, encryptFileToPath, resolveUniqueInboxPath } from "./transfer-crypto.ts";

export class PeerTransferError extends Error {
  readonly code: string;
  readonly detail?: Record<string, unknown>;

  constructor(code: string, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = "PeerTransferError";
    this.code = code;
    this.detail = detail;
  }
}

export interface RelaySlotResult {
  id: string;
  uploadToken: string;
  downloadToken: string;
  expiresAt: number;
  maxBytes?: number;
}

export interface TransferServiceDeps {
  relayUrl: () => string;
  selfHostId: () => string;
  selfHostLabel: () => string;
  listPairedDevices: () => Promise<Array<{ deviceId: string; label?: string; online?: boolean }>>;
  listPairedPeers: () => Promise<Array<{ hostId: string; label?: string; online: boolean }>>;
  peerRequest: (hostId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  assertReadablePath: (filePath: string, sourceSessionId?: string) => Promise<void>;
  /** Allocate a Relay HTTP slot over the authenticated host WS control channel. */
  createRelaySlot?: (size: number) => Promise<RelaySlotResult>;
  /** Reuse peer-service's roots + audit check for `peer.transfer.requestFile`. */
  authorizeTransferRead?: (fromHostId: string, candidatePath: string) => PeerTransferAuthResult;
  /** Reuse peer-service's roots + allow.write + requireApproval.write tickets for `mode: "root"`. */
  authorizeTransferWrite?: (
    fromHostId: string,
    input: {
      targetPath: string;
      fileName: string;
      size: number;
      sha256: string;
      approvalTicket?: string;
      consumeApproval?: boolean;
    },
  ) => PeerTransferAuthResult;
  emitChanged: (payload: { transfers: TransferRecord[]; pendingOffers?: TransferOfferPayload[] }) => void;
  inboxDir?: string;
  /** Default completion wait timeout when `waitForCompletion` is set (5 minutes). */
  completionTimeoutMs?: number;
}

interface InternalOfferState {
  offer: TransferOfferPayload;
  record: TransferRecord;
  uploadToken?: string;
  abortController?: AbortController;
}

interface AckWaiter {
  resolve: (result: { status: "completed" | "rejected" | "cancelled" | "failed"; error?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_COMPLETION_TIMEOUT_MS = 5 * 60_000;

function guessMime(filePath: string): string {
  return getImageMime(filePath) || getAudioMime(filePath) || getDocumentMime(filePath) || "application/octet-stream";
}

function safeUnlink(filePath: string | undefined): void {
  if (!filePath) return;
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    /* best effort */
  }
}

function sha256File(filePath: string): string {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(64 * 1024);
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function unwrapPeerResponse(raw: unknown, hostId: string, method: string): unknown {
  if (raw && typeof raw === "object" && "ok" in raw && typeof (raw as { ok: unknown }).ok === "boolean") {
    const res = raw as {
      ok: boolean;
      result?: unknown;
      error?: { code?: unknown; message?: unknown; detail?: unknown };
    };
    if (!res.ok) {
      const code = typeof res.error?.code === "string" ? res.error.code : "PEER_ERROR";
      const message = typeof res.error?.message === "string" ? res.error.message : `${method} failed on ${hostId}`;
      const detail =
        res.error?.detail && typeof res.error.detail === "object" && !Array.isArray(res.error.detail)
          ? (res.error.detail as Record<string, unknown>)
          : undefined;
      throw new PeerTransferError(code, message, detail);
    }
    return res.result;
  }
  return raw;
}

function validateSourceFile(filePath: string): number {
  if (!existsSync(filePath)) throw new RpcError({ code: "NOT_FOUND", message: "File not found" });
  const st = statSync(filePath);
  if (!st.isFile()) throw new RpcError({ code: "BAD_REQUEST", message: "Path is not a file" });
  if (st.size > TRANSFER_MAX_PLAINTEXT_BYTES) {
    throw new RpcError({
      code: "RESULT_TOO_LARGE",
      message: `File exceeds the ${TRANSFER_MAX_PLAINTEXT_BYTES / 1024 / 1024} MiB transfer limit`,
    });
  }
  return st.size;
}

function abortError(signal: AbortSignal): Error {
  const reason = (signal as AbortSignal & { reason?: unknown }).reason;
  return reason instanceof Error ? reason : new Error("Transfer aborted");
}

export class FileTransferService {
  private readonly deps: TransferServiceDeps;
  private readonly entries = new Map<string, InternalOfferState>();
  private readonly ackWaiters = new Map<string, AckWaiter>();
  private readonly inboxDir: string;
  private readonly completionTimeoutMs: number;

  constructor(deps: TransferServiceDeps) {
    this.deps = deps;
    this.inboxDir = deps.inboxDir ?? path.join(homedir(), "Downloads", "Pi Go");
    this.completionTimeoutMs = deps.completionTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS;
  }

  /** Peer extras wired into `RemoteControlController.peerExtras`. */
  get extras(): Record<string, (fromHostId: string, params: Record<string, unknown>) => Promise<unknown>> {
    return {
      "peer.transfer.offer": async (fromHostId, params) => {
        const offer = params as unknown as TransferOfferPayload;
        return this.receiveOffer({ ...offer, fromId: fromHostId, fromRole: "peer" });
      },
      "peer.transfer.ack": async (_fromHostId, params) => {
        return this.handleAck(
          params as {
            transferId: string;
            status: "completed" | "rejected" | "cancelled" | "failed";
            error?: string;
          },
        );
      },
      "peer.transfer.requestFile": async (fromHostId, params) => {
        const sourcePath = typeof params.path === "string" ? params.path : "";
        return this.handlePeerRequestFile(fromHostId, sourcePath);
      },
    };
  }

  private emit(): void {
    const { transfers, pendingOffers } = this.list();
    this.deps.emitChanged({ transfers, pendingOffers });
  }

  list(): { transfers: TransferRecord[]; pendingOffers: TransferOfferPayload[] } {
    const transfers = [...this.entries.values()]
      .map((e) => ({ ...e.record }))
      .sort((a, b) => b.createdAt - a.createdAt);
    const pendingOffers = [...this.entries.values()]
      .filter(
        (e) => e.record.direction === "send" && e.record.peerKind === "device" && e.record.status === "awaiting_accept",
      )
      .map((e) => e.offer);
    return { transfers, pendingOffers };
  }

  async targets(): Promise<{ targets: TransferTargetEntry[] }> {
    const [devices, peers] = await Promise.all([
      this.deps.listPairedDevices().catch(() => []),
      this.deps.listPairedPeers().catch(() => []),
    ]);
    const list: TransferTargetEntry[] = [
      ...devices.map((d) => ({
        kind: "device" as const,
        id: d.deviceId,
        label: d.label || d.deviceId,
        online: d.online !== false,
      })),
      ...peers.map((p) => ({
        kind: "peer" as const,
        id: p.hostId,
        label: p.label || p.hostId,
        online: p.online,
      })),
    ];
    return { targets: list };
  }

  private requireRelayHttpBase(): string {
    const wsUrl = this.deps.relayUrl();
    if (!wsUrl) throw new RpcError({ code: "BAD_REQUEST", message: "Relay URL is not configured" });
    return relayHttpBaseUrl(wsUrl);
  }

  private async allocateRelaySlot(encryptedSize: number): Promise<RelaySlotResult> {
    if (!this.deps.createRelaySlot) {
      throw new RpcError({
        code: "UNAVAILABLE",
        message: "Relay control channel is unavailable for allocating transfer slots",
      });
    }
    return this.deps.createRelaySlot(encryptedSize);
  }

  private async stageFile(
    filePath: string,
    onProgress?: (done: number, total: number, speed: number) => void,
  ): Promise<{
    id: string;
    fileName: string;
    size: number;
    encryptedSize: number;
    mime: string;
    sha256: string;
    key: string;
    baseNonce: string;
    chunkSize: number;
    relayHttpUrl: string;
    uploadToken: string;
    downloadToken: string;
    expiresAt: number;
  }> {
    const size = validateSourceFile(filePath);
    const selfHostId = this.deps.selfHostId();
    if (!selfHostId) throw new RpcError({ code: "BAD_REQUEST", message: "Host identity not ready" });

    // Empty files bypass Relay HTTP entirely: no slot allocation, no disk blob.
    if (size === 0) {
      return {
        id: randomUUID(),
        fileName: sanitizeTransferFileName(path.basename(filePath)),
        size: 0,
        encryptedSize: 0,
        mime: guessMime(filePath),
        sha256: EMPTY_FILE_SHA256,
        key: "",
        baseNonce: "",
        chunkSize: TRANSFER_CHUNK_BYTES,
        relayHttpUrl: "",
        uploadToken: "",
        downloadToken: "",
        expiresAt: Date.now() + 5 * 60_000,
      };
    }

    const relayHttpUrl = this.requireRelayHttpBase();
    const tmpEnc = path.join(tmpdir(), `pi-xfer-${Date.now()}-${Math.random().toString(36).slice(2)}.enc`);
    try {
      const enc = encryptFileToPath(filePath, tmpEnc, TRANSFER_CHUNK_BYTES);
      const slot = await this.allocateRelaySlot(enc.encryptedSize);

      const startTime = Date.now();
      let sent = 0;
      const rs = createReadStream(tmpEnc);
      rs.on("data", (chunk) => {
        sent += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
        const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
        onProgress?.(
          Math.min(size, Math.round((sent / Math.max(1, enc.encryptedSize)) * size)),
          size,
          sent / elapsedSec,
        );
      });

      const webStream = Readable.toWeb(rs) as ReadableStream<Uint8Array>;
      const putRes = await fetch(`${relayHttpUrl}/transfer/${slot.id}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${slot.uploadToken}`,
          "content-length": String(enc.encryptedSize),
        },
        body: webStream,
        duplex: "half",
      } as RequestInit & { duplex: "half" });
      if (!putRes.ok) {
        await fetch(`${relayHttpUrl}/transfer/${slot.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${slot.uploadToken}` },
        }).catch(() => {});
        throw new RpcError({ code: "INTERNAL", message: `Relay upload failed (${putRes.status})` });
      }
      const putJson = (await putRes.json()) as { expiresAt?: number };

      return {
        id: slot.id,
        fileName: sanitizeTransferFileName(path.basename(filePath)),
        size: enc.plaintextSize,
        encryptedSize: enc.encryptedSize,
        mime: guessMime(filePath),
        sha256: enc.sha256,
        key: enc.key,
        baseNonce: enc.baseNonce,
        chunkSize: TRANSFER_CHUNK_BYTES,
        relayHttpUrl,
        uploadToken: slot.uploadToken,
        downloadToken: slot.downloadToken,
        expiresAt: putJson.expiresAt ?? slot.expiresAt,
      };
    } finally {
      safeUnlink(tmpEnc);
    }
  }

  private waitForAck(
    transferId: string,
    signal?: AbortSignal,
  ): Promise<{ status: "completed" | "rejected" | "cancelled" | "failed"; error?: string }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      const cleanup = () => {
        const entry = this.ackWaiters.get(transferId);
        if (entry) {
          clearTimeout(entry.timer);
          this.ackWaiters.delete(transferId);
        }
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = signal
        ? () => {
            cleanup();
            reject(abortError(signal));
          }
        : undefined;
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Transfer completion timeout for ${transferId}`));
      }, this.completionTimeoutMs);
      timer.unref?.();
      this.ackWaiters.set(transferId, {
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
        timer,
      });
      signal?.addEventListener("abort", onAbort!, { once: true });
    });
  }

  private buildOffer(
    staged: Awaited<ReturnType<FileTransferService["stageFile"]>>,
    extras?: Partial<Pick<TransferOfferPayload, "mode" | "targetPath" | "approval" | "preflight">>,
  ): TransferOfferPayload {
    return {
      transferId: staged.id,
      fileName: staged.fileName,
      size: staged.size,
      encryptedSize: staged.encryptedSize,
      mime: staged.mime,
      sha256: staged.sha256,
      key: staged.key,
      baseNonce: staged.baseNonce,
      chunkSize: staged.chunkSize,
      relayHttpUrl: staged.relayHttpUrl,
      downloadToken: staged.downloadToken,
      expiresAt: staged.expiresAt,
      channel: "relay",
      fromId: this.deps.selfHostId(),
      fromLabel: this.deps.selfHostLabel(),
      fromRole: "peer",
      ...(extras ?? {}),
    };
  }

  /** Send a local file to a paired phone (`device`) or another paired PC (`peer`). */
  async send(params: {
    filePath: string;
    targetKind: TransferTargetKind;
    targetId: string;
    targetLabel?: string;
    channel?: TransferChannel;
    mode?: TransferMode;
    targetPath?: string;
    approvalTicket?: string;
    waitForCompletion?: boolean;
    signal?: AbortSignal;
  }): Promise<TransferRecord> {
    const channel: TransferChannel = params.channel ?? "relay";
    if (channel !== "relay") {
      throw new RpcError({ code: "BAD_REQUEST", message: "Object storage channel is not available yet" });
    }
    const mode: TransferMode = params.mode ?? "inbox";
    if (mode === "root") {
      if (params.targetKind !== "peer") {
        throw new RpcError({ code: "BAD_REQUEST", message: "Root transfer mode is only allowed for paired PC peers" });
      }
      if (!params.targetPath || !params.targetPath.trim()) {
        throw new RpcError({ code: "BAD_REQUEST", message: "targetPath is required for root transfer mode" });
      }
    }

    const fileName = sanitizeTransferFileName(path.basename(params.filePath));
    const sourceSize =
      mode === "root"
        ? validateSourceFile(params.filePath)
        : existsSync(params.filePath)
          ? statSync(params.filePath).size
          : 0;

    // Preflight before uploading ciphertext when targeting a peer root so
    // PEER_APPROVAL_REQUIRED / PEER_OUTSIDE_ROOT / PEER_WRITE_DISABLED fail
    // immediately without wasting bandwidth or Relay storage.
    if (params.targetKind === "peer" && mode === "root") {
      const sha256 = sourceSize === 0 ? EMPTY_FILE_SHA256 : sha256File(params.filePath);
      const preflightPayload: Record<string, unknown> = {
        transferId: `preflight-${randomUUID()}`,
        fileName,
        size: sourceSize,
        encryptedSize: 0,
        mime: guessMime(params.filePath),
        sha256,
        key: "",
        baseNonce: "",
        chunkSize: TRANSFER_CHUNK_BYTES,
        relayHttpUrl: "",
        downloadToken: "",
        expiresAt: Date.now() + 60_000,
        channel,
        fromId: this.deps.selfHostId(),
        fromLabel: this.deps.selfHostLabel(),
        fromRole: "peer",
        mode: "root",
        targetPath: params.targetPath,
        preflight: true,
        ...(params.approvalTicket ? { approval: { ticket: params.approvalTicket } } : {}),
      };
      const rawPreflight = await this.deps.peerRequest(params.targetId, "peer.transfer.offer", preflightPayload);
      unwrapPeerResponse(rawPreflight, params.targetId, "peer.transfer.offer");
    }

    const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const draftRecord: TransferRecord = {
      transferId: tempId,
      direction: "send",
      channel,
      mode,
      status: "uploading",
      fileName,
      size: sourceSize,
      mime: guessMime(params.filePath),
      peerKind: params.targetKind,
      peerId: params.targetId,
      peerLabel: params.targetLabel ?? params.targetId,
      bytesTransferred: 0,
      speedBytesPerSec: 0,
      createdAt: Date.now(),
      ...(params.targetPath ? { targetPath: params.targetPath } : {}),
    };
    const dummyOffer: TransferOfferPayload = {
      transferId: tempId,
      fileName,
      size: draftRecord.size,
      encryptedSize: 0,
      mime: draftRecord.mime,
      sha256: "",
      key: "",
      baseNonce: "",
      chunkSize: TRANSFER_CHUNK_BYTES,
      relayHttpUrl: "",
      downloadToken: "",
      expiresAt: Date.now(),
      channel,
      fromId: this.deps.selfHostId(),
      fromLabel: this.deps.selfHostLabel(),
      fromRole: "peer",
      mode,
      ...(params.targetPath ? { targetPath: params.targetPath } : {}),
    };
    this.entries.set(tempId, { offer: dummyOffer, record: draftRecord });
    this.emit();

    let staged: Awaited<ReturnType<FileTransferService["stageFile"]>> | undefined;
    try {
      let lastEmit = 0;
      staged = await this.stageFile(params.filePath, (done, total, speed) => {
        draftRecord.bytesTransferred = done;
        draftRecord.size = total;
        draftRecord.speedBytesPerSec = Math.round(speed);
        const now = Date.now();
        if (now - lastEmit > 150) {
          lastEmit = now;
          this.emit();
        }
      });

      const offer = this.buildOffer(staged, {
        mode,
        ...(params.targetPath ? { targetPath: params.targetPath } : {}),
        ...(params.approvalTicket ? { approval: { ticket: params.approvalTicket } } : {}),
      });
      const record: TransferRecord = {
        transferId: staged.id,
        direction: "send",
        channel,
        mode,
        status: mode === "root" ? "downloading" : "awaiting_accept",
        fileName: staged.fileName,
        size: staged.size,
        mime: staged.mime,
        peerKind: params.targetKind,
        peerId: params.targetId,
        peerLabel: params.targetLabel ?? params.targetId,
        bytesTransferred: staged.size,
        speedBytesPerSec: 0,
        createdAt: draftRecord.createdAt,
        expiresAt: staged.expiresAt,
        localPath: params.filePath,
        ...(params.targetPath ? { targetPath: params.targetPath } : {}),
        sha256: staged.sha256,
      };
      this.entries.delete(tempId);
      const entry: InternalOfferState = { offer, record, uploadToken: staged.uploadToken };
      this.entries.set(offer.transferId, entry);

      const waitPromise =
        params.targetKind === "peer" && params.waitForCompletion
          ? this.waitForAck(offer.transferId, params.signal)
          : undefined;

      if (params.targetKind === "peer") {
        try {
          const raw = await this.deps.peerRequest(
            params.targetId,
            "peer.transfer.offer",
            offer as unknown as Record<string, unknown>,
          );
          const result = unwrapPeerResponse(raw, params.targetId, "peer.transfer.offer") as
            { destPath?: unknown } | undefined;
          if (result && typeof result.destPath === "string") {
            record.targetPath = result.destPath;
          }
        } catch (err) {
          const waiter = this.ackWaiters.get(offer.transferId);
          if (waiter) {
            clearTimeout(waiter.timer);
            this.ackWaiters.delete(offer.transferId);
          }
          await this.deleteRemoteBlob(entry);
          record.status = "failed";
          record.error = err instanceof Error ? err.message : String(err);
          this.emit();
          throw err;
        }
      }
      this.emit();

      if (waitPromise) {
        const ack = await waitPromise;
        if (ack.status !== "completed") {
          throw new PeerTransferError(
            ack.status === "cancelled" ? "PEER_CANCELLED" : "PEER_TRANSFER_FAILED",
            ack.error || `Peer transfer ended with status: ${ack.status}`,
          );
        }
      }
      return { ...record };
    } catch (err) {
      if (this.entries.has(tempId)) {
        draftRecord.status = "failed";
        draftRecord.error = err instanceof Error ? err.message : String(err);
        this.emit();
      }
      throw err;
    }
  }

  /** Phone asks PC to stage a readable project file on Relay so the phone can download it. */
  async requestFileForPhone(params: { path: string; sourceSessionId?: string }): Promise<TransferOfferPayload> {
    await this.deps.assertReadablePath(params.path, params.sourceSessionId);
    const staged = await this.stageFile(params.path);
    const offer = this.buildOffer(staged);
    this.entries.set(offer.transferId, {
      offer,
      uploadToken: staged.uploadToken,
      record: {
        transferId: offer.transferId,
        direction: "send",
        channel: "relay",
        mode: "inbox",
        status: "awaiting_accept",
        fileName: offer.fileName,
        size: offer.size,
        mime: offer.mime,
        peerKind: "device",
        peerId: "phone",
        peerLabel: "Phone",
        bytesTransferred: offer.size,
        speedBytesPerSec: 0,
        createdAt: Date.now(),
        expiresAt: offer.expiresAt,
        localPath: params.path,
        sha256: offer.sha256,
      },
    });
    this.emit();
    return offer;
  }

  /** Paired peer asks this PC to stage a file inside its exposed roots for pull transfer. */
  async handlePeerRequestFile(fromHostId: string, sourcePath: string): Promise<TransferOfferPayload> {
    if (!this.deps.authorizeTransferRead) {
      throw new PeerTransferError("PEER_NOT_CONFIGURED", "peer plane is not configured");
    }
    const auth = this.deps.authorizeTransferRead(fromHostId, sourcePath);
    if (!auth.ok) {
      throw new PeerTransferError(auth.code, auth.message, auth.detail);
    }
    const staged = await this.stageFile(auth.canonical);
    const offer = this.buildOffer(staged, { mode: "root" });
    this.entries.set(offer.transferId, {
      offer,
      uploadToken: staged.uploadToken,
      record: {
        transferId: offer.transferId,
        direction: "send",
        channel: "relay",
        mode: "root",
        status: "downloading",
        fileName: offer.fileName,
        size: offer.size,
        mime: offer.mime,
        peerKind: "peer",
        peerId: fromHostId,
        peerLabel: fromHostId,
        bytesTransferred: offer.size,
        speedBytesPerSec: 0,
        createdAt: Date.now(),
        expiresAt: offer.expiresAt,
        localPath: auth.canonical,
        sha256: offer.sha256,
      },
    });
    this.emit();
    return offer;
  }

  /** Pull a file from a paired PC directly into a local destination path (zero LLM tokens). */
  async pullFromPeer(params: {
    fromHostId: string;
    sourcePath: string;
    destPath: string;
    signal?: AbortSignal;
  }): Promise<TransferRecord> {
    if (params.signal?.aborted) throw abortError(params.signal);
    const raw = await this.deps.peerRequest(params.fromHostId, "peer.transfer.requestFile", {
      path: params.sourcePath,
    });
    const offer = unwrapPeerResponse(raw, params.fromHostId, "peer.transfer.requestFile") as TransferOfferPayload;
    if (!offer || typeof offer.transferId !== "string" || !offer.transferId) {
      throw new PeerTransferError("PEER_ERROR", "Peer returned an invalid transfer offer");
    }
    this.receiveOffer(
      { ...offer, fromId: params.fromHostId, fromRole: "peer", mode: "root", targetPath: params.destPath },
      { skipRemoteAuth: true, autoAccept: false },
    );
    return this.accept(offer.transferId, params.destPath, params.signal);
  }

  /** Incoming offer from phone (`transfer.offer`) or another PC (`peer.transfer.offer`). */
  receiveOffer(
    offer: TransferOfferPayload,
    options?: { skipRemoteAuth?: boolean; autoAccept?: boolean },
  ): { ok: true; transferId: string; preflight?: boolean; status?: TransferStatus; destPath?: string } {
    if (!offer || typeof offer.transferId !== "string" || !offer.transferId) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Invalid transfer offer" });
    }
    const mode: TransferMode = offer.mode === "root" ? "root" : "inbox";
    if (mode === "root" && offer.fromRole !== "peer") {
      throw new RpcError({ code: "FORBIDDEN", message: "Root transfer mode is forbidden for non-peer devices" });
    }

    const safeName = sanitizeTransferFileName(offer.fileName || "file");
    let resolvedDestPath: string | undefined;

    if (mode === "root" && !options?.skipRemoteAuth) {
      if (!this.deps.authorizeTransferWrite) {
        throw new PeerTransferError("PEER_NOT_CONFIGURED", "peer plane is not configured");
      }
      const auth = this.deps.authorizeTransferWrite(offer.fromId, {
        targetPath: typeof offer.targetPath === "string" ? offer.targetPath : "",
        fileName: safeName,
        size: offer.size,
        sha256: offer.sha256 || "",
        approvalTicket: offer.approval?.ticket,
        consumeApproval: offer.preflight !== true,
      });
      if (!auth.ok) {
        throw new PeerTransferError(auth.code, auth.message, auth.detail);
      }
      resolvedDestPath = auth.canonical;
      if (offer.preflight === true) {
        return { ok: true, transferId: offer.transferId, preflight: true, destPath: resolvedDestPath };
      }
    } else if (mode === "root" && typeof offer.targetPath === "string") {
      resolvedDestPath = path.resolve(offer.targetPath);
    }

    const sanitizedOffer: TransferOfferPayload = {
      ...offer,
      fileName: safeName,
      mode,
      ...(resolvedDestPath ? { targetPath: resolvedDestPath } : {}),
    };
    const autoAccept = mode === "root" && options?.autoAccept !== false;
    const record: TransferRecord = {
      transferId: offer.transferId,
      direction: "receive",
      channel: offer.channel ?? "relay",
      mode,
      status: autoAccept ? "downloading" : "awaiting_accept",
      fileName: safeName,
      size: offer.size,
      mime: offer.mime || "application/octet-stream",
      peerKind: offer.fromRole === "peer" ? "peer" : "device",
      peerId: offer.fromId,
      peerLabel: offer.fromLabel || offer.fromId,
      bytesTransferred: 0,
      speedBytesPerSec: 0,
      createdAt: Date.now(),
      expiresAt: offer.expiresAt,
      ...(resolvedDestPath ? { targetPath: resolvedDestPath } : {}),
      ...(offer.sha256 ? { sha256: offer.sha256 } : {}),
    };
    this.entries.set(offer.transferId, { offer: sanitizedOffer, record });
    this.emit();

    if (autoAccept) {
      void this.accept(offer.transferId, resolvedDestPath).catch(() => {
        /* accept() already updates record state and sends peer.transfer.ack */
      });
      return { ok: true, transferId: offer.transferId, status: "downloading", destPath: resolvedDestPath };
    }
    return { ok: true, transferId: offer.transferId };
  }

  /** Receiver accepts an incoming offer: download, decrypt, verify SHA-256, commit atomically, DELETE relay blob. */
  async accept(transferId: string, overrideDestPath?: string, signal?: AbortSignal): Promise<TransferRecord> {
    const entry = this.entries.get(transferId);
    if (!entry || entry.record.direction !== "receive") {
      throw new RpcError({ code: "NOT_FOUND", message: "Transfer offer not found" });
    }
    const { offer, record } = entry;
    record.status = "downloading";
    record.error = undefined;
    const ac = new AbortController();
    entry.abortController = ac;
    const onExternalAbort = signal ? () => ac.abort(signal.reason) : undefined;
    signal?.addEventListener("abort", onExternalAbort!, { once: true });
    this.emit();

    const isRootMode = record.mode === "root";
    const finalPath = isRootMode
      ? path.resolve(overrideDestPath ?? record.targetPath ?? "")
      : resolveUniqueInboxPath(this.inboxDir, offer.fileName);
    if (isRootMode && !finalPath) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Missing destination path for root transfer" });
    }
    mkdirSync(path.dirname(finalPath), { recursive: true });
    const tmpPlain = `${finalPath}.part`;
    const tmpEnc = path.join(tmpdir(), `pi-recv-${transferId}.enc.part`);

    try {
      if (offer.size === 0) {
        if (offer.sha256 && offer.sha256.toLowerCase() !== EMPTY_FILE_SHA256) {
          throw new Error("Transfer SHA-256 checksum mismatch");
        }
        writeFileSync(tmpPlain, Buffer.alloc(0));
        commitPartFile(tmpPlain, finalPath);
      } else {
        const res = await fetch(`${offer.relayHttpUrl}/transfer/${transferId}`, {
          headers: { authorization: `Bearer ${offer.downloadToken}` },
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          throw new RpcError({ code: "INTERNAL", message: `Relay download failed (${res.status})` });
        }
        const startTime = Date.now();
        let received = 0;
        let lastEmit = 0;
        const ws = createWriteStream(tmpEnc);
        const nodeStream = Readable.fromWeb(
          res.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
        );
        nodeStream.on("data", (chunk: Buffer) => {
          received += chunk.length;
          const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
          record.bytesTransferred = Math.min(
            offer.size,
            Math.round((received / Math.max(1, offer.encryptedSize || received)) * offer.size),
          );
          record.speedBytesPerSec = Math.round(received / elapsedSec);
          const now = Date.now();
          if (now - lastEmit > 150) {
            lastEmit = now;
            this.emit();
          }
        });
        await pipeline(nodeStream, ws);

        decryptFileToPath(
          tmpEnc,
          tmpPlain,
          offer.key,
          offer.baseNonce,
          offer.sha256,
          offer.chunkSize || TRANSFER_CHUNK_BYTES,
        );
        commitPartFile(tmpPlain, finalPath);
      }

      record.status = "completed";
      record.bytesTransferred = offer.size;
      record.speedBytesPerSec = 0;
      record.localPath = finalPath;
      record.sha256 = offer.size === 0 ? EMPTY_FILE_SHA256 : offer.sha256;

      // Layer 1 cleanup: delete Relay blob only AFTER SHA-256 passes.
      if (offer.size > 0 && offer.relayHttpUrl && offer.downloadToken) {
        await fetch(`${offer.relayHttpUrl}/transfer/${transferId}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${offer.downloadToken}` },
        }).catch(() => {});
      }

      if (record.peerKind === "peer") {
        void this.deps
          .peerRequest(record.peerId, "peer.transfer.ack", { transferId, status: "completed" })
          .catch(() => {});
      }
      this.emit();
      return { ...record };
    } catch (err) {
      safeUnlink(tmpPlain);
      const message = err instanceof Error ? err.message : String(err);
      if (ac.signal.aborted) {
        record.status = "cancelled";
      } else {
        record.status = "failed";
        record.error = message;
      }
      if (record.peerKind === "peer") {
        void this.deps
          .peerRequest(record.peerId, "peer.transfer.ack", {
            transferId,
            status: ac.signal.aborted ? "cancelled" : "failed",
            error: message,
          })
          .catch(() => {});
      }
      this.emit();
      throw err;
    } finally {
      if (onExternalAbort) signal?.removeEventListener("abort", onExternalAbort);
      entry.abortController = undefined;
      safeUnlink(tmpEnc);
    }
  }

  async reject(transferId: string): Promise<{ ok: true }> {
    const entry = this.entries.get(transferId);
    if (!entry) return { ok: true };
    entry.record.status = "rejected";
    await this.deleteRemoteBlob(entry);
    if (entry.record.peerKind === "peer") {
      void this.deps
        .peerRequest(entry.record.peerId, "peer.transfer.ack", { transferId, status: "rejected" })
        .catch(() => {});
    }
    this.emit();
    return { ok: true };
  }

  async cancel(transferId: string): Promise<{ ok: true }> {
    const entry = this.entries.get(transferId);
    if (!entry) return { ok: true };
    entry.abortController?.abort();
    entry.record.status = "cancelled";
    await this.deleteRemoteBlob(entry);
    if (entry.record.peerKind === "peer") {
      void this.deps
        .peerRequest(entry.record.peerId, "peer.transfer.ack", { transferId, status: "cancelled" })
        .catch(() => {});
    }
    this.emit();
    return { ok: true };
  }

  handleAck(params: {
    transferId: string;
    status: "completed" | "rejected" | "cancelled" | "failed";
    error?: string;
  }): { ok: true } {
    const entry = this.entries.get(params.transferId);
    if (entry) {
      entry.record.status = params.status;
      if (params.error) entry.record.error = params.error;
      entry.record.speedBytesPerSec = 0;
      this.emit();
    }
    const waiter = this.ackWaiters.get(params.transferId);
    if (waiter) {
      waiter.resolve({ status: params.status, ...(params.error ? { error: params.error } : {}) });
    }
    return { ok: true };
  }

  private async deleteRemoteBlob(entry: InternalOfferState): Promise<void> {
    const token = entry.offer.downloadToken || entry.uploadToken;
    const base = entry.offer.relayHttpUrl;
    if (!token || !base) return;
    await fetch(`${base}/transfer/${entry.offer.transferId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    }).catch(() => {});
  }
}

let activeFileTransferService: FileTransferService | null = null;

export function setFileTransferService(service: FileTransferService | null): void {
  activeFileTransferService = service;
}

export function peekFileTransferService(): FileTransferService | null {
  return activeFileTransferService;
}
