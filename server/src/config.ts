import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

/**
 * SMTP transport settings for the official account mailer.
 * Credentials never live in source: they come from the environment only.
 */
export interface SmtpConfig {
  host: string;
  port: number;
  /** Implicit TLS from the first byte (QQ Mail: 465). */
  secure: boolean;
  user?: string;
  pass?: string;
  /** Envelope/header From address (defaults to `user`). */
  from: string;
}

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

  /**
   * Official account mode (SQLite account store + auth HTTP API + WS
   * `auth.deviceToken`). Off by default so LAN/custom pairing deployments and
   * the existing relay tests keep their exact behaviour.
   */
  authEnabled?: boolean;
  /**
   * When true, WS `hello` without `auth.deviceToken` is rejected (4003).
   * Default false: legacy pairing/auth-by-secret clients keep working on the
   * same server, but they never auto-route with account peers.
   */
  authRequired?: boolean;
  /** SQLite file (`node:sqlite`). Unset → in-memory store. */
  authDbPath?: string;
  /** Public base URL used inside verification/reset email links. */
  publicBaseUrl?: string;
  /** Max non-revoked devices per account (matches PEER_PLANE_MAX_PEERS). */
  maxDevicesPerUser?: number;
  /** Token lifetimes (ms). */
  accessTokenTtlMs?: number;
  refreshTokenTtlMs?: number;
  emailTokenTtlMs?: number;
  /** SMTP transport (unset → account emails cannot be delivered). */
  smtp?: SmtpConfig;
  /**
   * Global outbound mail quota shared by every account (in-memory rolling
   * window). Unset → `DEFAULT_SMTP_MAX_PER_HOUR` / `..._PER_DAY`.
   */
  smtpMaxPerHour?: number;
  smtpMaxPerDay?: number;
  /**
   * Admin console bearer token (`RELAY_ADMIN_TOKEN`). Unset → `/admin` and
   * every `/v1/admin/*` route answers 404, so the surface simply does not
   * exist on deployments that do not need it.
   */
  adminToken?: string;
}

/** Quota defaults, also used when a hand-built config omits the fields. */
export const DEFAULT_SMTP_MAX_PER_HOUR = 60;
export const DEFAULT_SMTP_MAX_PER_DAY = 300;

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
    if (raw === undefined || raw === "") return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < min) throw new Error(`${name} invalid: ${raw}`);
    return parsed;
  };
  const flag = (name: string, fallback: boolean): boolean => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    return raw === "true" || raw === "1";
  };

  // --- Official account mode --------------------------------------------
  // All of it is opt-in: RELAY_AUTH_ENABLED defaults to false, so a LAN or
  // custom pairing deployment behaves exactly as before this feature existed.
  const authEnabled = flag("RELAY_AUTH_ENABLED", false);
  const authRequired = flag("RELAY_AUTH_REQUIRED", false);
  const authDbPath =
    env.RELAY_AUTH_DB_PATH ||
    (env.RELAY_STATE_PATH ? join(dirname(env.RELAY_STATE_PATH), "accounts.sqlite") : undefined);
  if (authRequired && !authEnabled) {
    throw new Error("RELAY_AUTH_REQUIRED=true requires RELAY_AUTH_ENABLED=true");
  }
  const publicBaseUrl = (env.RELAY_PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, "");
  const smtpPort = num("SMTP_PORT", 465, 1);
  const smtpHost = env.SMTP_HOST || "";
  const smtpUser = env.SMTP_USER || undefined;
  const smtpPass = env.SMTP_PASS || undefined;
  const adminToken = (env.RELAY_ADMIN_TOKEN ?? "").trim();
  const smtp: SmtpConfig | undefined = smtpHost
    ? {
        host: smtpHost,
        port: smtpPort,
        // QQ Mail and most suppliers use implicit TLS on 465, STARTTLS on 587.
        secure: flag("SMTP_SECURE", smtpPort === 465),
        ...(smtpUser ? { user: smtpUser } : {}),
        ...(smtpPass ? { pass: smtpPass } : {}),
        from: env.SMTP_FROM || smtpUser || `no-reply@${smtpHost}`,
      }
    : undefined;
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
    authEnabled,
    authRequired,
    ...(authDbPath ? { authDbPath } : {}),
    publicBaseUrl,
    maxDevicesPerUser: num("RELAY_MAX_DEVICES_PER_USER", 16, 1),
    accessTokenTtlMs: num("RELAY_ACCESS_TOKEN_TTL_MS", 60 * 60_000, 1_000),
    refreshTokenTtlMs: num("RELAY_REFRESH_TOKEN_TTL_MS", 30 * 24 * 60 * 60_000, 1_000),
    emailTokenTtlMs: num("RELAY_EMAIL_TOKEN_TTL_MS", 24 * 60 * 60_000, 1_000),
    smtpMaxPerHour: num("SMTP_MAX_PER_HOUR", DEFAULT_SMTP_MAX_PER_HOUR, 1),
    smtpMaxPerDay: num("SMTP_MAX_PER_DAY", DEFAULT_SMTP_MAX_PER_DAY, 1),
    ...(smtp ? { smtp } : {}),
    ...(adminToken ? { adminToken } : {}),
  };
}
