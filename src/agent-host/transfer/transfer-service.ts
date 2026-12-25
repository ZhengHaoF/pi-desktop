/**
 * FileTransferService — Phase 1 two-stage encrypted file transfer over Relay HTTP.
 *
 * Security invariants:
 * - Incoming files ALWAYS land in the dedicated inbox directory (`Downloads/Pi Go/`),
 *   never inside arbitrary project directories (`files.write` stays denied to phones).
 * - Filenames are sanitized against traversal and reserved characters.
 * - Relay stores ciphertext only; receiver deletes the blob via DELETE after SHA-256
 *   verification succeeds.
 */
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  TRANSFER_CHUNK_BYTES,
  TRANSFER_MAX_PLAINTEXT_BYTES,
  relayHttpBaseUrl,
  sanitizeTransferFileName,
  type TransferChannel,
  type TransferOfferPayload,
  type TransferRecord,
  type TransferTargetEntry,
  type TransferTargetKind,
} from "../../shared/file-transfer.ts";
import { getAudioMime, getDocumentMime, getImageMime } from "../../shared/file-types.ts";
import { RpcError } from "../../contract/types.ts";
import { commitPartFile, decryptFileToPath, encryptFileToPath, resolveUniqueInboxPath } from "./transfer-crypto.ts";

export interface TransferServiceDeps {
  relayUrl: () => string;
  selfHostId: () => string;
  selfHostLabel: () => string;
  listPairedDevices: () => Promise<Array<{ deviceId: string; label?: string; online?: boolean }>>;
  listPairedPeers: () => Promise<Array<{ hostId: string; label?: string; online: boolean }>>;
  peerRequest: (hostId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  assertReadablePath: (filePath: string, sourceSessionId?: string) => Promise<void>;
  emitChanged: (payload: { transfers: TransferRecord[]; pendingOffers?: TransferOfferPayload[] }) => void;
  inboxDir?: string;
}

interface InternalOfferState {
  offer: TransferOfferPayload;
  record: TransferRecord;
  uploadToken?: string;
  abortController?: AbortController;
}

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

export class FileTransferService {
  private readonly deps: TransferServiceDeps;
  private readonly entries = new Map<string, InternalOfferState>();
  private readonly inboxDir: string;

  constructor(deps: TransferServiceDeps) {
    this.deps = deps;
    this.inboxDir = deps.inboxDir ?? path.join(homedir(), "Downloads", "Pi Go");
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
    };
  }

  private emit(): void {
    const transfers = this.list().transfers;
    const pendingOffers = this.list().pendingOffers;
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

  private async uploadEncryptedFile(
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
    if (!existsSync(filePath)) throw new RpcError({ code: "NOT_FOUND", message: "File not found" });
    const st = statSync(filePath);
    if (!st.isFile()) throw new RpcError({ code: "BAD_REQUEST", message: "Path is not a file" });
    if (st.size <= 0) throw new RpcError({ code: "BAD_REQUEST", message: "Cannot transfer an empty file" });
    if (st.size > TRANSFER_MAX_PLAINTEXT_BYTES) {
      throw new RpcError({
        code: "RESULT_TOO_LARGE",
        message: `File exceeds the ${TRANSFER_MAX_PLAINTEXT_BYTES / 1024 / 1024} MiB transfer limit`,
      });
    }

    const relayHttpUrl = this.requireRelayHttpBase();
    const selfHostId = this.deps.selfHostId();
    if (!selfHostId) throw new RpcError({ code: "BAD_REQUEST", message: "Host identity not ready" });

    const tmpEnc = path.join(tmpdir(), `pi-xfer-${Date.now()}-${Math.random().toString(36).slice(2)}.enc`);
    try {
      const enc = encryptFileToPath(filePath, tmpEnc, TRANSFER_CHUNK_BYTES);
      const createRes = await fetch(`${relayHttpUrl}/transfer`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pi-role": "host",
          "x-pi-host-id": selfHostId,
        },
        body: JSON.stringify({ size: enc.encryptedSize }),
      });
      if (!createRes.ok) {
        const detail = await createRes.text().catch(() => "");
        throw new RpcError({
          code: "INTERNAL",
          message: `Relay rejected transfer slot (${createRes.status}): ${detail || createRes.statusText}`,
        });
      }
      const slot = (await createRes.json()) as {
        id: string;
        uploadToken: string;
        downloadToken: string;
        expiresAt: number;
      };

      const startTime = Date.now();
      let sent = 0;
      const rs = createReadStream(tmpEnc);
      rs.on("data", (chunk) => {
        sent += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
        const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
        onProgress?.(
          Math.min(st.size, Math.round((sent / Math.max(1, enc.encryptedSize)) * st.size)),
          st.size,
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

  /** Send a local file to a paired phone (`device`) or another paired PC (`peer`). */
  async send(params: {
    filePath: string;
    targetKind: TransferTargetKind;
    targetId: string;
    targetLabel?: string;
    channel?: TransferChannel;
  }): Promise<TransferRecord> {
    const channel: TransferChannel = params.channel ?? "relay";
    if (channel !== "relay") {
      throw new RpcError({ code: "BAD_REQUEST", message: "Object storage channel is not available yet" });
    }
    const fileName = sanitizeTransferFileName(path.basename(params.filePath));
    const st = existsSync(params.filePath) ? statSync(params.filePath) : null;
    const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const draftRecord: TransferRecord = {
      transferId: tempId,
      direction: "send",
      channel,
      status: "uploading",
      fileName,
      size: st?.size ?? 0,
      mime: guessMime(params.filePath),
      peerKind: params.targetKind,
      peerId: params.targetId,
      peerLabel: params.targetLabel ?? params.targetId,
      bytesTransferred: 0,
      speedBytesPerSec: 0,
      createdAt: Date.now(),
    };
    const dummyOffer = {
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
      fromRole: "peer" as const,
    };
    this.entries.set(tempId, { offer: dummyOffer, record: draftRecord });
    this.emit();

    try {
      let lastEmit = 0;
      const uploaded = await this.uploadEncryptedFile(params.filePath, (done, total, speed) => {
        draftRecord.bytesTransferred = done;
        draftRecord.size = total;
        draftRecord.speedBytesPerSec = Math.round(speed);
        const now = Date.now();
        if (now - lastEmit > 150) {
          lastEmit = now;
          this.emit();
        }
      });

      const offer: TransferOfferPayload = {
        transferId: uploaded.id,
        fileName: uploaded.fileName,
        size: uploaded.size,
        encryptedSize: uploaded.encryptedSize,
        mime: uploaded.mime,
        sha256: uploaded.sha256,
        key: uploaded.key,
        baseNonce: uploaded.baseNonce,
        chunkSize: uploaded.chunkSize,
        relayHttpUrl: uploaded.relayHttpUrl,
        downloadToken: uploaded.downloadToken,
        expiresAt: uploaded.expiresAt,
        channel,
        fromId: this.deps.selfHostId(),
        fromLabel: this.deps.selfHostLabel(),
        fromRole: "peer",
      };
      const record: TransferRecord = {
        transferId: uploaded.id,
        direction: "send",
        channel,
        status: "awaiting_accept",
        fileName: uploaded.fileName,
        size: uploaded.size,
        mime: uploaded.mime,
        peerKind: params.targetKind,
        peerId: params.targetId,
        peerLabel: params.targetLabel ?? params.targetId,
        bytesTransferred: uploaded.size,
        speedBytesPerSec: 0,
        createdAt: draftRecord.createdAt,
        expiresAt: uploaded.expiresAt,
        localPath: params.filePath,
      };
      this.entries.delete(tempId);
      this.entries.set(offer.transferId, { offer, record, uploadToken: uploaded.uploadToken });

      if (params.targetKind === "peer") {
        await this.deps.peerRequest(
          params.targetId,
          "peer.transfer.offer",
          offer as unknown as Record<string, unknown>,
        );
      }
      this.emit();
      return { ...record };
    } catch (err) {
      draftRecord.status = "failed";
      draftRecord.error = err instanceof Error ? err.message : String(err);
      this.emit();
      throw err;
    }
  }

  /** Phone asks PC to stage a readable project file on Relay so the phone can download it. */
  async requestFileForPhone(params: { path: string; sourceSessionId?: string }): Promise<TransferOfferPayload> {
    await this.deps.assertReadablePath(params.path, params.sourceSessionId);
    const uploaded = await this.uploadEncryptedFile(params.path);
    const offer: TransferOfferPayload = {
      transferId: uploaded.id,
      fileName: uploaded.fileName,
      size: uploaded.size,
      encryptedSize: uploaded.encryptedSize,
      mime: uploaded.mime,
      sha256: uploaded.sha256,
      key: uploaded.key,
      baseNonce: uploaded.baseNonce,
      chunkSize: uploaded.chunkSize,
      relayHttpUrl: uploaded.relayHttpUrl,
      downloadToken: uploaded.downloadToken,
      expiresAt: uploaded.expiresAt,
      channel: "relay",
      fromId: this.deps.selfHostId(),
      fromLabel: this.deps.selfHostLabel(),
      fromRole: "peer",
    };
    this.entries.set(offer.transferId, {
      offer,
      uploadToken: uploaded.uploadToken,
      record: {
        transferId: offer.transferId,
        direction: "send",
        channel: "relay",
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
      },
    });
    this.emit();
    return offer;
  }

  /** Incoming offer from phone (`transfer.offer`) or another PC (`peer.transfer.offer`). */
  receiveOffer(offer: TransferOfferPayload): { ok: true; transferId: string } {
    if (!offer || typeof offer.transferId !== "string" || !offer.transferId) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Invalid transfer offer" });
    }
    const safeName = sanitizeTransferFileName(offer.fileName || "file");
    const sanitizedOffer: TransferOfferPayload = { ...offer, fileName: safeName };
    const record: TransferRecord = {
      transferId: offer.transferId,
      direction: "receive",
      channel: offer.channel ?? "relay",
      status: "awaiting_accept",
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
    };
    this.entries.set(offer.transferId, { offer: sanitizedOffer, record });
    this.emit();
    return { ok: true, transferId: offer.transferId };
  }

  /** Receiver accepts an incoming offer: download, decrypt, verify SHA-256, save to inbox, DELETE relay blob. */
  async accept(transferId: string): Promise<TransferRecord> {
    const entry = this.entries.get(transferId);
    if (!entry || entry.record.direction !== "receive") {
      throw new RpcError({ code: "NOT_FOUND", message: "Transfer offer not found" });
    }
    const { offer, record } = entry;
    record.status = "downloading";
    record.error = undefined;
    const ac = new AbortController();
    entry.abortController = ac;
    this.emit();

    const tmpEnc = path.join(tmpdir(), `pi-recv-${transferId}.enc.part`);
    mkdirSync(this.inboxDir, { recursive: true });
    const finalPath = resolveUniqueInboxPath(this.inboxDir, offer.fileName);
    const tmpPlain = `${finalPath}.part`;

    try {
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
      const nodeStream = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>);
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

      record.status = "completed";
      record.bytesTransferred = offer.size;
      record.speedBytesPerSec = 0;
      record.localPath = finalPath;

      // Layer 1 cleanup: delete Relay blob only AFTER SHA-256 passes.
      await fetch(`${offer.relayHttpUrl}/transfer/${transferId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${offer.downloadToken}` },
      }).catch(() => {});

      if (record.peerKind === "peer") {
        void this.deps
          .peerRequest(record.peerId, "peer.transfer.ack", { transferId, status: "completed" })
          .catch(() => {});
      }
      this.emit();
      return { ...record };
    } catch (err) {
      safeUnlink(tmpPlain);
      if (ac.signal.aborted) {
        record.status = "cancelled";
      } else {
        record.status = "failed";
        record.error = err instanceof Error ? err.message : String(err);
      }
      this.emit();
      throw err;
    } finally {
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
