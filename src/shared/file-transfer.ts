/**
 * Shared file-transfer types, constants, and pure helpers used by PC host,
 * renderer, and mirrored in Flutter (`mobile/lib/core/file_transfer.dart`).
 *
 * Phase 1 implements the `relay` channel (two-stage store-and-forward with
 * client-side chunked AES-256-GCM encryption). `object_storage` is reserved
 * for future S3 / COS / Cloudreve integration (UI placeholder only).
 */

export type TransferChannel = "relay" | "object_storage";
export type TransferDirection = "send" | "receive";
export type TransferTargetKind = "device" | "peer";
/** `inbox` saves to Downloads/Pi Go/ after manual accept; `root` is PC↔PC only inside exposed peer roots. */
export type TransferMode = "inbox" | "root";
export type TransferStatus =
  "preparing" | "uploading" | "awaiting_accept" | "downloading" | "completed" | "rejected" | "cancelled" | "failed";

/** SHA-256 digest of a 0-byte empty file. */
export const EMPTY_FILE_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Plaintext chunk size for streaming AES-256-GCM framing (1 MiB). */
export const TRANSFER_CHUNK_BYTES = 1024 * 1024;
/** AES-256-GCM authentication tag size in bytes. */
export const TRANSFER_TAG_BYTES = 16;
/** 4-byte big-endian uint32 ciphertext length prefix before each frame. */
export const TRANSFER_FRAME_HEADER_BYTES = 4;
/** Default plaintext size cap (100 MiB). */
export const TRANSFER_MAX_PLAINTEXT_BYTES = 100 * 1024 * 1024;

export interface TransferOfferPayload {
  transferId: string;
  fileName: string;
  size: number;
  encryptedSize: number;
  mime: string;
  sha256: string;
  /** base64 32-byte AES-256-GCM content key (travels inside E2EE WS only). */
  key: string;
  /** base64 8-byte random nonce prefix; chunk i uses prefix || uint32BE(i). */
  baseNonce: string;
  chunkSize: number;
  /** HTTP base URL of the Relay (e.g. http://82.156.168.149:8788). */
  relayHttpUrl: string;
  /** One-time download token for GET / DELETE `/transfer/:id`. */
  downloadToken: string;
  expiresAt: number;
  channel: TransferChannel;
  fromId: string;
  fromLabel: string;
  fromRole: TransferTargetKind;
  /** Default `inbox`. Only paired PC peers may request `root`. */
  mode?: TransferMode;
  /** Destination absolute path when `mode === "root"` (re-validated against receiver roots). */
  targetPath?: string;
  /** Optional one-use approval ticket issued by the receiving peer when `requireApproval.write` is on. */
  approval?: { ticket: string };
  /** Preflight check before uploading ciphertext so denied transfers waste no bandwidth. */
  preflight?: boolean;
}

export interface TransferRecord {
  transferId: string;
  direction: TransferDirection;
  channel: TransferChannel;
  mode?: TransferMode;
  status: TransferStatus;
  fileName: string;
  size: number;
  mime: string;
  peerKind: TransferTargetKind;
  peerId: string;
  peerLabel: string;
  bytesTransferred: number;
  speedBytesPerSec: number;
  createdAt: number;
  expiresAt?: number;
  /** Populated on sender (source path) or receiver (saved destination path). */
  localPath?: string;
  /** Target path on peer when `mode === "root"`. */
  targetPath?: string;
  /** Verified plaintext SHA-256 hex digest when known. */
  sha256?: string;
  error?: string;
  /** Present on incoming phone/peer offers so late subscribers can render them. */
  offer?: Omit<TransferOfferPayload, "key" | "baseNonce" | "downloadToken">;
}

export interface TransferTargetEntry {
  kind: TransferTargetKind;
  id: string;
  label: string;
  online: boolean;
}

/**
 * Strip path traversal, control chars, and Windows reserved filename chars.
 * Guarantees a safe single path segment for saving into `Downloads/Pi Go/`.
 */
export function sanitizeTransferFileName(raw: string): string {
  const normalized = raw.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? "";
  let cleaned = "";
  for (let i = 0; i < base.length; i += 1) {
    const ch = base[i];
    const code = base.charCodeAt(i);
    if (code < 0x20 || '<>:"/\\|?*'.includes(ch)) continue;
    cleaned += ch;
  }
  cleaned = cleaned.trim().replace(/[. ]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return "file";
  if (cleaned.length > 180) {
    const dot = cleaned.lastIndexOf(".");
    if (dot > 0 && cleaned.length - dot <= 16) {
      const ext = cleaned.slice(dot);
      return cleaned.slice(0, 180 - ext.length) + ext;
    }
    return cleaned.slice(0, 180);
  }
  return cleaned;
}

/** Convert a Relay WebSocket URL (`ws://.../ws` or `wss://.../ws`) to HTTP base URL. */
export function relayHttpBaseUrl(wsUrl: string): string {
  const url = new URL(wsUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/ws\/?$/, "").replace(/\/+$/, "");
  return url.toString().replace(/\/+$/, "");
}

/** Compute the expected encrypted byte length for a plaintext size under chunked framing. */
export function expectedEncryptedTransferSize(plaintextSize: number, chunkSize: number = TRANSFER_CHUNK_BYTES): number {
  if (plaintextSize <= 0) return 0;
  const chunks = Math.ceil(plaintextSize / chunkSize);
  return plaintextSize + chunks * (TRANSFER_FRAME_HEADER_BYTES + TRANSFER_TAG_BYTES);
}

/** Build the 12-byte GCM nonce for chunk `chunkIndex` from an 8-byte prefix. */
export function transferChunkNonce(baseNonce: Uint8Array, chunkIndex: number): Uint8Array {
  if (baseNonce.length !== 8) {
    throw new Error(`Invalid transfer baseNonce length: ${baseNonce.length}`);
  }
  const nonce = new Uint8Array(12);
  nonce.set(baseNonce, 0);
  const view = new DataView(nonce.buffer);
  view.setUint32(8, chunkIndex >>> 0, false);
  return nonce;
}
