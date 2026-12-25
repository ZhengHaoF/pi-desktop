/**
 * Streaming chunked AES-256-GCM file encryption / decryption helpers.
 *
 * Frame layout (matches Flutter `mobile/lib/core/file_transfer.dart`):
 *   For each chunk i (plaintext up to `chunkSize` bytes):
 *     [4-byte uint32 BE cipherLen][ciphertext (plaintextLen bytes)][16-byte GCM tag]
 *   Nonce (12 bytes) = baseNonce (8 bytes) || uint32 BE(i)
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { openSync, closeSync, readSync, writeSync, mkdirSync, existsSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import {
  TRANSFER_CHUNK_BYTES,
  TRANSFER_FRAME_HEADER_BYTES,
  TRANSFER_TAG_BYTES,
  sanitizeTransferFileName,
  transferChunkNonce,
} from "../../shared/file-transfer.ts";

export interface EncryptedFileResult {
  key: string;
  baseNonce: string;
  plaintextSize: number;
  encryptedSize: number;
  sha256: string;
}

export function encryptFileToPath(
  srcPath: string,
  destPath: string,
  chunkSize: number = TRANSFER_CHUNK_BYTES,
  onProgress?: (plaintextBytesDone: number) => void,
): EncryptedFileResult {
  const keyBuf = randomBytes(32);
  const baseNonce = randomBytes(8);
  const hash = createHash("sha256");
  const readFd = openSync(srcPath, "r");
  const writeFd = openSync(destPath, "w");
  const buffer = Buffer.allocUnsafe(chunkSize);
  let plaintextSize = 0;
  let encryptedSize = 0;
  let chunkIndex = 0;

  try {
    while (true) {
      const read = readSync(readFd, buffer, 0, chunkSize, null);
      if (read <= 0) break;
      const chunk = buffer.subarray(0, read);
      hash.update(chunk);
      plaintextSize += read;

      const nonce = transferChunkNonce(baseNonce, chunkIndex);
      chunkIndex += 1;
      const cipher = createCipheriv("aes-256-gcm", keyBuf, nonce);
      const encrypted = Buffer.concat([cipher.update(chunk), cipher.final()]);
      const tag = cipher.getAuthTag();

      const header = Buffer.allocUnsafe(TRANSFER_FRAME_HEADER_BYTES);
      header.writeUInt32BE(encrypted.length + tag.length, 0);
      writeSync(writeFd, header);
      writeSync(writeFd, encrypted);
      writeSync(writeFd, tag);
      encryptedSize += TRANSFER_FRAME_HEADER_BYTES + encrypted.length + tag.length;
      onProgress?.(plaintextSize);
    }
  } finally {
    closeSync(readFd);
    closeSync(writeFd);
  }

  return {
    key: keyBuf.toString("base64"),
    baseNonce: baseNonce.toString("base64"),
    plaintextSize,
    encryptedSize,
    sha256: hash.digest("hex"),
  };
}

function readExact(fd: number, target: Buffer): number {
  let offset = 0;
  while (offset < target.length) {
    const read = readSync(fd, target, offset, target.length - offset, null);
    if (read <= 0) break;
    offset += read;
  }
  return offset;
}

export function decryptFileToPath(
  srcPath: string,
  destPartPath: string,
  keyBase64: string,
  baseNonceBase64: string,
  expectedSha256: string,
  chunkSize: number = TRANSFER_CHUNK_BYTES,
  onProgress?: (plaintextBytesDone: number) => void,
): { plaintextSize: number; sha256: string } {
  const keyBuf = Buffer.from(keyBase64, "base64");
  const baseNonce = Buffer.from(baseNonceBase64, "base64");
  if (keyBuf.length !== 32) throw new Error("Invalid transfer key length");
  if (baseNonce.length !== 8) throw new Error("Invalid transfer nonce length");

  const hash = createHash("sha256");
  const readFd = openSync(srcPath, "r");
  const writeFd = openSync(destPartPath, "w");
  const header = Buffer.allocUnsafe(TRANSFER_FRAME_HEADER_BYTES);
  const maxFrameLen = chunkSize + TRANSFER_TAG_BYTES;
  let plaintextSize = 0;
  let chunkIndex = 0;

  try {
    while (true) {
      const hRead = readExact(readFd, header);
      if (hRead === 0) break;
      if (hRead < TRANSFER_FRAME_HEADER_BYTES) {
        throw new Error("Truncated encrypted transfer frame header");
      }
      const frameLen = header.readUInt32BE(0);
      if (frameLen < TRANSFER_TAG_BYTES || frameLen > maxFrameLen) {
        throw new Error(`Invalid encrypted transfer frame length: ${frameLen}`);
      }
      const frame = Buffer.allocUnsafe(frameLen);
      const fRead = readExact(readFd, frame);
      if (fRead < frameLen) {
        throw new Error("Truncated encrypted transfer frame body");
      }
      const ciphertext = frame.subarray(0, frameLen - TRANSFER_TAG_BYTES);
      const tag = frame.subarray(frameLen - TRANSFER_TAG_BYTES);
      const nonce = transferChunkNonce(baseNonce, chunkIndex);
      chunkIndex += 1;

      const decipher = createDecipheriv("aes-256-gcm", keyBuf, nonce);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      hash.update(plain);
      writeSync(writeFd, plain);
      plaintextSize += plain.length;
      onProgress?.(plaintextSize);
    }
  } catch (err) {
    closeSync(readFd);
    closeSync(writeFd);
    try {
      if (existsSync(destPartPath)) unlinkSync(destPartPath);
    } catch {
      /* best effort */
    }
    throw err;
  }

  closeSync(readFd);
  closeSync(writeFd);

  const actualSha = hash.digest("hex");
  if (expectedSha256 && actualSha !== expectedSha256.toLowerCase()) {
    try {
      if (existsSync(destPartPath)) unlinkSync(destPartPath);
    } catch {
      /* best effort */
    }
    throw new Error("Transfer SHA-256 checksum mismatch");
  }
  return { plaintextSize, sha256: actualSha };
}

/** Pick a collision-free destination path inside `inboxDir` (e.g. `name (1).ext`). */
export function resolveUniqueInboxPath(inboxDir: string, rawFileName: string): string {
  mkdirSync(inboxDir, { recursive: true });
  const safeName = sanitizeTransferFileName(rawFileName);
  const dot = safeName.lastIndexOf(".");
  const hasExt = dot > 0;
  const stem = hasExt ? safeName.slice(0, dot) : safeName;
  const ext = hasExt ? safeName.slice(dot) : "";
  let candidate = path.join(inboxDir, safeName);
  let attempt = 1;
  while (existsSync(candidate)) {
    candidate = path.join(inboxDir, `${stem} (${attempt})${ext}`);
    attempt += 1;
  }
  return candidate;
}

export function commitPartFile(partPath: string, finalPath: string): void {
  renameSync(partPath, finalPath);
}
