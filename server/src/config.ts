import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

/**
 * Relay configuration — validated at startup, fail-closed.
 */
export interface RelayConfig {
  /** Listen port for HTTP + WS. */
  port: number;
  /** Reject plaintext payloads unconditionally. */
  cipherRequired: boolean;
  /** Reject devices that never completed pairing (token → device credential). */
  pairingRequired: boolean;
  /** Maximum envelope timestamp drift accepted. */
  replayWindowMs: number;
  /** Per-device token bucket: requests per window. */
  rateLimitMax: number;
  rateLimitWindowMs: number;
  /** Pairing token TTL and max failed attempts. */
  pairingTtlMs: number;
  pairingMaxAttempts: number;
  /** Client heartbeat cadence; a client missing a pong is terminated. */
  heartbeatIntervalMs: number;
  /** JSON file for device-binding persistence (unset: in-memory only). */
  statePath?: string;
  /** JSONL diagnostic log for hello/pairing forensics (unset: disabled). */
  debugLogPath?: string;
  /** Directory storing temporary encrypted transfer blobs. */
  transferDir: string;
  /** Maximum ciphertext bytes allowed for one transferred file. */
  transferMaxBytes: number;
  /** Maximum total bytes reserved + stored across all active transfers. */
  transferQuotaBytes: number;
  /** TTL for an uploaded blob before periodic sweep deletes it. */
  transferTtlMs: number;
  /** Idle timeout during upload before aborting and cleaning `.uploading`. */
  transferUploadIdleMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const port = Number(env.RELAY_PORT ?? 8788);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`RELAY_PORT invalid: ${env.RELAY_PORT ?? "(unset)"}`);
  }
  const cipherRequired = (env.RELAY_CIPHER_REQUIRED ?? "true") !== "false";
  const pairingRequired = (env.RELAY_PAIRING_REQUIRED ?? "true") !== "false";
  if ((!cipherRequired || !pairingRequired) && (env.RELAY_ALLOW_PLAINTEXT_PUBLIC ?? "") !== "diagnostic") {
    throw new Error(
      "RELAY_CIPHER_REQUIRED=false / RELAY_PAIRING_REQUIRED=false require RELAY_ALLOW_PLAINTEXT_PUBLIC=diagnostic (loopback testing only)",
    );
  }
  const num = (name: string, fallback: number, min: number): number => {
    const raw = env[name];
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < min) throw new Error(`${name} invalid: ${raw}`);
    return parsed;
  };
  return {
    port,
    cipherRequired,
    pairingRequired,
    replayWindowMs: num("RELAY_REPLAY_WINDOW_MS", 120_000, 1_000),
    rateLimitMax: num("RELAY_RATE_LIMIT_MAX", 240, 1),
    rateLimitWindowMs: num("RELAY_RATE_LIMIT_WINDOW_MS", 60_000, 1_000),
    pairingTtlMs: num("RELAY_PAIRING_TTL_MS", 10 * 60_000, 10_000),
    pairingMaxAttempts: num("RELAY_PAIRING_MAX_ATTEMPTS", 5, 1),
    heartbeatIntervalMs: num("RELAY_HEARTBEAT_MS", 30_000, 1_000),
    ...(env.RELAY_STATE_PATH ? { statePath: env.RELAY_STATE_PATH } : {}),
    ...(env.RELAY_DEBUG_LOG ? { debugLogPath: env.RELAY_DEBUG_LOG } : {}),
    transferDir:
      env.RELAY_TRANSFER_DIR ||
      (env.RELAY_STATE_PATH ? join(dirname(env.RELAY_STATE_PATH), "transfers") : join(tmpdir(), "pi-relay-transfers")),
    // Ciphertext adds ~16B tag + 4B frame header per 1 MiB chunk; keep headroom above 100 MiB plaintext.
    transferMaxBytes: num("RELAY_TRANSFER_MAX_BYTES", 104 * 1024 * 1024, 1024),
    transferQuotaBytes: num("RELAY_TRANSFER_QUOTA_BYTES", 1024 * 1024 * 1024, 1024),
    transferTtlMs: num("RELAY_TRANSFER_TTL_MS", 15 * 60_000, 10_000),
    transferUploadIdleMs: num("RELAY_TRANSFER_UPLOAD_IDLE_MS", 60_000, 1_000),
  };
}
