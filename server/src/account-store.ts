/**
 * Official-account persistence: users, email verification/reset tokens,
 * devices and refresh sessions, backed by `node:sqlite` (DatabaseSync, WAL).
 *
 * Secrets hygiene:
 * - passwords: scrypt (random 16-byte salt) + timingSafeEqual comparison;
 * - every bearer secret (email token, access token, refresh token, device
 *   token) is stored as SHA-256 only — the plaintext exists just long enough
 *   to be returned to the client that minted it.
 */
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DeviceRole = "host" | "device";
export type EmailTokenKind = "verify" | "reset";

export interface AccountUser {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: number;
}

export interface AccountDevice {
  deviceId: string;
  role: DeviceRole;
  label?: string;
  e2eePublicKey?: string;
  online: boolean;
  lastSeenAt?: number;
  createdAt: number;
}

/** Internal device record (no `online` flag — that lives in the registry). */
export interface DeviceRecord {
  deviceId: string;
  userId: string;
  role: DeviceRole;
  label?: string;
  e2eePublicKey?: string;
  createdAt: number;
  lastSeenAt?: number;
  revokedAt?: number;
}

export interface UserRecord extends AccountUser {
  passwordHash: string;
  /** Banned/disabled accounts cannot log in, refresh or hold a live socket. */
  disabled: boolean;
  /** When the ban was applied (null → not disabled). */
  disabledAt: number | null;
}

/** One row of the admin user list (`GET /v1/admin/users`). */
export interface AdminUserListEntry {
  id: string;
  email: string;
  emailVerified: boolean;
  disabled: boolean;
  disabledAt: number | null;
  createdAt: number;
  /** Every device row ever created for the account (revoked tombstones included). */
  deviceCount: number;
  /** Non-revoked devices. */
  activeDeviceCount: number;
}

/** Public account projection used by the admin user detail endpoint. */
export interface AdminUserRecord {
  id: string;
  email: string;
  emailVerified: boolean;
  disabled: boolean;
  disabledAt: number | null;
  createdAt: number;
}

export type AdminAuditAction = "verify" | "disable" | "enable" | "kick" | "revoke" | "delete" | "prune";

export interface AdminAuditEvent {
  id: string;
  action: string;
  /** Affected entity: a user id, or `<userId>/<deviceId>` for device actions. */
  target: string;
  detail?: string;
  actorIp?: string;
  createdAt: number;
}

export type StoreErrorCode =
  | "email_exists"
  | "invalid_token"
  | "invalid_refresh_token"
  | "device_id_conflict"
  | "device_limit_reached"
  | "user_not_found";

export type StoreResult<T> = ({ ok: true } & T) | { ok: false; code: StoreErrorCode; message: string };

const SCRYPT_KEYLEN = 64;
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_SALT_BYTES = 16;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Lowercased, trimmed email — the only form the server ever stores/compares. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return email.length > 0 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function hashPassword(password: string, salt = randomBytes(SCRYPT_SALT_BYTES)): string {
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return ["scrypt", SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString("base64url"), derived.toString("base64url")].join("$");
}

/**
 * Timing-safe password check. A malformed/unknown hash still performs a full
 * scrypt derivation so the response time does not reveal account existence.
 */
export function verifyPasswordHash(password: string, stored: string | undefined): boolean {
  const parsed = parsePasswordHash(stored);
  if (!parsed) {
    // Burn the same work as a real comparison, then fail.
    scryptSync(password, Buffer.alloc(SCRYPT_SALT_BYTES), SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    });
    return false;
  }
  const derived = scryptSync(password, parsed.salt, SCRYPT_KEYLEN, {
    N: parsed.N,
    r: parsed.r,
    p: parsed.p,
  });
  if (derived.length !== parsed.hash.length) return false;
  return timingSafeEqual(derived, parsed.hash);
}

function parsePasswordHash(
  stored: string | undefined,
): { N: number; r: number; p: number; salt: Buffer; hash: Buffer } | undefined {
  if (!stored) return undefined;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return undefined;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return undefined;
  try {
    const salt = Buffer.from(parts[4] ?? "", "base64url");
    const hash = Buffer.from(parts[5] ?? "", "base64url");
    if (salt.length === 0 || hash.length === 0) return undefined;
    return { N, r, p, salt, hash };
  } catch {
    return undefined;
  }
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  email_verified_at: number | null;
  created_at: number;
  /** Added by migration; older rows read back as undefined before the ALTER. */
  disabled_at?: number | null;
}

interface AdminUserRow extends UserRow {
  device_count: number;
  active_device_count: number;
}

interface AdminAuditRow {
  id: string;
  action: string;
  target: string;
  detail: string | null;
  actor_ip: string | null;
  created_at: number;
}

interface DeviceRow {
  id: string;
  user_id: string;
  role: string;
  label: string | null;
  e2ee_public_key: string | null;
  device_token_hash: string | null;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

interface TokenRow {
  id: string;
  user_id: string;
  kind: string;
  expires_at: number;
  consumed_at: number | null;
}

interface SessionRow {
  id: string;
  user_id: string;
  device_id: string;
  expires_at: number;
  revoked_at: number | null;
}

interface AccessTokenRecord {
  userId: string;
  deviceId: string;
  expiresAt: number;
}

export interface AccountStoreOptions {
  /** `:memory:` when omitted. */
  path?: string;
  now?: () => number;
}

export interface DeviceUpsertInput {
  userId: string;
  deviceId: string;
  role: DeviceRole;
  label?: string;
  e2eePublicKey?: string;
  /** RELAY_MAX_DEVICES_PER_USER */
  maxDevices: number;
}

export class AccountStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  /** Short-lived bearer tokens: hashed → session. In-memory by design. */
  private readonly accessTokens = new Map<string, AccessTokenRecord>();
  private closed = false;
  readonly path: string;

  constructor(options: AccountStoreOptions = {}) {
    this.path = options.path ?? ":memory:";
    this.now = options.now ?? (() => Date.now());
    if (this.path !== ":memory:") {
      // A fresh deploy should not fail just because the data directory is new.
      mkdirSync(dirname(this.path), { recursive: true });
    }
    this.db = new DatabaseSync(this.path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        email_verified_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS email_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS email_tokens_user_kind ON email_tokens(user_id, kind);
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        label TEXT,
        e2ee_public_key TEXT,
        device_token_hash TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS devices_user ON devices(user_id);
      CREATE UNIQUE INDEX IF NOT EXISTS devices_token ON devices(device_token_hash);
      CREATE TABLE IF NOT EXISTS refresh_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        rotated_from TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS refresh_sessions_device ON refresh_sessions(device_id);
      CREATE TABLE IF NOT EXISTS admin_audit (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        detail TEXT,
        actor_ip TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS admin_audit_created ON admin_audit(created_at);
    `);

    // Account bans predate existing deployments: add `disabled_at` in place
    // instead of recreating the table (keeps ids and device rows intact).
    const userColumns = this.db.prepare("PRAGMA table_info(users)").all() as unknown as { name?: string }[];
    if (!userColumns.some((column) => column.name === "disabled_at")) {
      this.db.exec("ALTER TABLE users ADD COLUMN disabled_at INTEGER");
    }
  }

  /** True once `close()` ran — callers must stop touching the database. */
  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.accessTokens.clear();
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---------------------------------------------------------------- users --

  createUser(input: { email: string; password: string }): StoreResult<{ user: AccountUser }> {
    const email = normalizeEmail(input.email);
    if (this.findUserByEmail(email)) {
      return { ok: false, code: "email_exists", message: "email already registered" };
    }
    const now = this.now();
    const id = randomUUID();
    try {
      this.db
        .prepare(
          "INSERT INTO users (id, email, password_hash, email_verified_at, created_at) VALUES (?, ?, ?, NULL, ?)",
        )
        .run(id, email, hashPassword(input.password), now);
    } catch {
      // UNIQUE race between the check above and the insert.
      return { ok: false, code: "email_exists", message: "email already registered" };
    }
    return { ok: true, user: { id, email, emailVerified: false, createdAt: now } };
  }

  findUserByEmail(email: string): UserRecord | undefined {
    const row = this.db.prepare("SELECT * FROM users WHERE email = ?").get(normalizeEmail(email)) as
      UserRow | undefined;
    return row ? toUserRecord(row) : undefined;
  }

  findUserById(userId: string): UserRecord | undefined {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow | undefined;
    return row ? toUserRecord(row) : undefined;
  }

  verifyUserPassword(userId: string, password: string): boolean {
    const row = this.db.prepare("SELECT password_hash FROM users WHERE id = ?").get(userId) as
      { password_hash: string } | undefined;
    return verifyPasswordHash(password, row?.password_hash);
  }

  /** Constant-ish-time login probe: null user still performs a scrypt round. */
  authenticate(email: string, password: string): { ok: true; user: UserRecord } | { ok: false } {
    const user = this.findUserByEmail(email);
    if (!user) {
      verifyPasswordHash(password, undefined);
      return { ok: false };
    }
    if (!verifyPasswordHash(password, user.passwordHash)) return { ok: false };
    return { ok: true, user };
  }

  /** Cheap ban probe for hot paths that only hold a userId. */
  isUserDisabled(userId: string): boolean {
    const row = this.db.prepare("SELECT disabled_at FROM users WHERE id = ?").get(userId) as
      { disabled_at: number | null } | undefined;
    return row?.disabled_at !== null && row?.disabled_at !== undefined;
  }

  /**
   * Apply (or clear) an account ban. Nothing else is touched here — the admin
   * API revokes devices/sessions/tokens and closes live sockets around it.
   */
  setUserDisabled(userId: string, disabled: boolean): { ok: boolean; disabledAt: number | null } {
    const disabledAt = disabled ? this.now() : null;
    const result = this.db.prepare("UPDATE users SET disabled_at = ? WHERE id = ?").run(disabledAt, userId);
    return { ok: Number(result.changes) > 0, disabledAt };
  }

  markEmailVerified(userId: string): void {
    this.db.prepare("UPDATE users SET email_verified_at = ? WHERE id = ?").run(this.now(), userId);
    this.db
      .prepare("UPDATE email_tokens SET consumed_at = ? WHERE user_id = ? AND kind = 'verify' AND consumed_at IS NULL")
      .run(this.now(), userId);
  }

  updatePassword(userId: string, password: string): void {
    this.db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(password), userId);
  }

  // --------------------------------------------------------- email tokens --

  issueEmailToken(userId: string, kind: EmailTokenKind, ttlMs: number): { token: string; expiresAt: number } {
    const token = newToken();
    const now = this.now();
    const expiresAt = now + ttlMs;
    // A fresh token supersedes any older unconsumed one of the same kind, so a
    // resend does not leave several live links in the wild.
    this.db
      .prepare("UPDATE email_tokens SET consumed_at = ? WHERE user_id = ? AND kind = ? AND consumed_at IS NULL")
      .run(now, userId, kind);
    this.db
      .prepare(
        "INSERT INTO email_tokens (id, user_id, kind, token_hash, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
      )
      .run(randomUUID(), userId, kind, sha256(token), now, expiresAt);
    return { token, expiresAt };
  }

  /** Verify (never consume) an email token; returns the owning user id. */
  peekEmailToken(token: string, kind: EmailTokenKind): StoreResult<{ userId: string }> {
    const row = this.db
      .prepare("SELECT * FROM email_tokens WHERE token_hash = ? AND kind = ?")
      .get(sha256(token), kind) as TokenRow | undefined;
    if (!row) return { ok: false, code: "invalid_token", message: "invalid token" };
    if (row.consumed_at !== null) return { ok: false, code: "invalid_token", message: "token already used" };
    if (row.expires_at <= this.now()) return { ok: false, code: "invalid_token", message: "token expired" };
    return { ok: true, userId: row.user_id };
  }

  consumeEmailToken(token: string, kind: EmailTokenKind): StoreResult<{ userId: string }> {
    const peeked = this.peekEmailToken(token, kind);
    if (!peeked.ok) return peeked;
    this.db.prepare("UPDATE email_tokens SET consumed_at = ? WHERE token_hash = ?").run(this.now(), sha256(token));
    return { ok: true, userId: peeked.userId };
  }

  // --------------------------------------------------------------- devices --

  /**
   * Upsert a device for `userId` and rotate its long-lived WS token.
   * Rejects (a) a deviceId already owned by another account and (b) a new
   * device beyond RELAY_MAX_DEVICES_PER_USER.
   */
  upsertDevice(input: DeviceUpsertInput): StoreResult<{ device: DeviceRecord; deviceToken: string; created: boolean }> {
    const now = this.now();
    const existing = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(input.deviceId) as DeviceRow | undefined;
    if (existing && existing.user_id !== input.userId) {
      return {
        ok: false,
        code: "device_id_conflict",
        message: "deviceId is already registered to another account",
      };
    }
    if (!existing || existing.revoked_at !== null) {
      const active = this.db
        .prepare("SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND revoked_at IS NULL")
        .get(input.userId) as { n: number } | undefined;
      if ((active?.n ?? 0) >= input.maxDevices) {
        return {
          ok: false,
          code: "device_limit_reached",
          message: `device limit reached (${input.maxDevices})`,
        };
      }
    }
    const deviceToken = newToken();
    const tokenHash = sha256(deviceToken);
    this.tx(() => {
      if (existing) {
        this.db
          .prepare(
            `UPDATE devices SET role = ?, label = COALESCE(?, label), e2ee_public_key = COALESCE(?, e2ee_public_key),
               device_token_hash = ?, last_seen_at = ?, revoked_at = NULL WHERE id = ?`,
          )
          .run(input.role, input.label ?? null, input.e2eePublicKey ?? null, tokenHash, now, input.deviceId);
      } else {
        this.db
          .prepare(
            `INSERT INTO devices (id, user_id, role, label, e2ee_public_key, device_token_hash, created_at, last_seen_at, revoked_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            input.deviceId,
            input.userId,
            input.role,
            input.label ?? null,
            input.e2eePublicKey ?? null,
            tokenHash,
            now,
            now,
          );
      }
    });
    const device = this.getDevice(input.deviceId);
    if (!device) {
      // Should be unreachable; keep the type honest instead of throwing.
      return { ok: false, code: "user_not_found", message: "device row vanished" };
    }
    return { ok: true, device, deviceToken, created: !existing || existing.revoked_at !== null };
  }

  getDevice(deviceId: string): DeviceRecord | undefined {
    const row = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId) as DeviceRow | undefined;
    return row ? toDeviceRecord(row) : undefined;
  }

  /** Resolve a live device token; revoked devices never resolve. */
  findDeviceByToken(deviceToken: string): { device: DeviceRecord; user: UserRecord } | undefined {
    if (!deviceToken) return undefined;
    const row = this.db.prepare("SELECT * FROM devices WHERE device_token_hash = ?").get(sha256(deviceToken)) as
      DeviceRow | undefined;
    if (!row || row.revoked_at !== null) return undefined;
    const user = this.findUserById(row.user_id);
    if (!user) return undefined;
    return { device: toDeviceRecord(row), user };
  }

  /**
   * Same lookup including revoked rows — only used to pick the right WS close
   * reason ("device revoked" vs "account auth failed"). Never authorizes.
   */
  findRevokedDeviceByToken(deviceToken: string): DeviceRecord | undefined {
    if (!deviceToken) return undefined;
    const row = this.db.prepare("SELECT * FROM devices WHERE device_token_hash = ?").get(sha256(deviceToken)) as
      DeviceRow | undefined;
    if (!row || row.revoked_at === null) return undefined;
    return toDeviceRecord(row);
  }

  /** Authorizing device-token lookup: banned accounts never resolve. */
  verifyDeviceToken(deviceToken: string): { device: DeviceRecord; user: UserRecord } | undefined {
    const resolved = this.findDeviceByToken(deviceToken);
    if (!resolved || resolved.user.disabled) return undefined;
    return resolved;
  }

  updateDeviceMeta(
    deviceId: string,
    patch: { label?: string; e2eePublicKey?: string; lastSeenAt?: number; role?: DeviceRole },
  ): void {
    this.db
      .prepare(
        `UPDATE devices SET label = COALESCE(?, label), e2ee_public_key = COALESCE(?, e2ee_public_key),
           last_seen_at = COALESCE(?, last_seen_at), role = COALESCE(?, role) WHERE id = ?`,
      )
      .run(patch.label ?? null, patch.e2eePublicKey ?? null, patch.lastSeenAt ?? null, patch.role ?? null, deviceId);
  }

  listDevices(userId: string): DeviceRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at ASC")
      .all(userId) as unknown as DeviceRow[];
    return rows.map(toDeviceRecord);
  }

  devicesOfRole(userId: string, role: DeviceRole): DeviceRecord[] {
    return this.listDevices(userId).filter((device) => device.role === role);
  }

  revokeDevice(userId: string, deviceId: string): boolean {
    const now = this.now();
    const row = this.db.prepare("SELECT * FROM devices WHERE id = ? AND user_id = ?").get(deviceId, userId) as
      DeviceRow | undefined;
    if (!row || row.revoked_at !== null) return false;
    this.tx(() => {
      // Keep the token hash on a revoked row so a reconnecting client can be
      // told "device revoked" (lookup filters revoked_at) instead of the
      // generic auth failure.
      this.db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?").run(now, deviceId);
      this.db
        .prepare("UPDATE refresh_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL")
        .run(now, deviceId);
    });
    this.revokeAccessTokensForDevice(deviceId);
    return true;
  }

  /** Drop the long-lived WS credential of one device (logout). */
  clearDeviceToken(deviceId: string): void {
    this.db.prepare("UPDATE devices SET device_token_hash = NULL WHERE id = ?").run(deviceId);
  }

  /** Revoke every device of an account (password reset / account deletion). */
  revokeAllDevices(userId: string): string[] {
    const now = this.now();
    const ids = this.listDevices(userId).map((device) => device.deviceId);
    this.tx(() => {
      this.db.prepare("UPDATE devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(now, userId);
      this.db
        .prepare("UPDATE refresh_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
        .run(now, userId);
    });
    for (const id of ids) this.revokeAccessTokensForDevice(id);
    return ids;
  }

  // ------------------------------------------------------ refresh sessions --

  createRefreshSession(input: { userId: string; deviceId: string; ttlMs: number }): {
    token: string;
    expiresAt: number;
  } {
    const token = newToken();
    const now = this.now();
    const expiresAt = now + input.ttlMs;
    this.db
      .prepare(
        "INSERT INTO refresh_sessions (id, user_id, device_id, token_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
      )
      .run(randomUUID(), input.userId, input.deviceId, sha256(token), now, expiresAt);
    return { token, expiresAt };
  }

  /** Rotate a refresh token: the old row dies, a new one is minted. */
  rotateRefreshSession(
    refreshToken: string,
    ttlMs: number,
  ): StoreResult<{ userId: string; deviceId: string; token: string; expiresAt: number }> {
    const row = this.db.prepare("SELECT * FROM refresh_sessions WHERE token_hash = ?").get(sha256(refreshToken)) as
      SessionRow | undefined;
    if (!row || row.revoked_at !== null || row.expires_at <= this.now()) {
      return { ok: false, code: "invalid_refresh_token", message: "invalid refresh token" };
    }
    const device = this.getDevice(row.device_id);
    if (!device || device.revokedAt !== undefined) {
      return { ok: false, code: "invalid_refresh_token", message: "device revoked" };
    }
    const user = this.findUserById(row.user_id);
    if (!user || !user.emailVerified || user.disabled) {
      return { ok: false, code: "invalid_refresh_token", message: "account cannot refresh" };
    }
    const token = newToken();
    const now = this.now();
    const expiresAt = now + ttlMs;
    this.tx(() => {
      this.db.prepare("UPDATE refresh_sessions SET revoked_at = ? WHERE id = ?").run(now, row.id);
      this.db
        .prepare(
          "INSERT INTO refresh_sessions (id, user_id, device_id, token_hash, created_at, expires_at, revoked_at, rotated_from) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
        )
        .run(randomUUID(), row.user_id, row.device_id, sha256(token), now, expiresAt, row.id);
    });
    return { ok: true, userId: row.user_id, deviceId: row.device_id, token, expiresAt };
  }

  resolveRefreshSession(refreshToken: string): { userId: string; deviceId: string } | undefined {
    const row = this.db.prepare("SELECT * FROM refresh_sessions WHERE token_hash = ?").get(sha256(refreshToken)) as
      SessionRow | undefined;
    if (!row || row.revoked_at !== null || row.expires_at <= this.now()) return undefined;
    return { userId: row.user_id, deviceId: row.device_id };
  }

  revokeRefreshSession(refreshToken: string): boolean {
    const result = this.db
      .prepare("UPDATE refresh_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .run(this.now(), sha256(refreshToken));
    return Number(result.changes) > 0;
  }

  revokeSessionsForDevice(deviceId: string): number {
    const result = this.db
      .prepare("UPDATE refresh_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL")
      .run(this.now(), deviceId);
    return Number(result.changes);
  }

  revokeSessionsForUser(userId: string): number {
    const result = this.db
      .prepare("UPDATE refresh_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
      .run(this.now(), userId);
    return Number(result.changes);
  }

  // --------------------------------------------------------- access tokens --

  issueAccessToken(input: { userId: string; deviceId: string; ttlMs: number }): {
    token: string;
    expiresAt: number;
  } {
    const token = newToken();
    const expiresAt = this.now() + input.ttlMs;
    this.accessTokens.set(sha256(token), { userId: input.userId, deviceId: input.deviceId, expiresAt });
    return { token, expiresAt };
  }

  resolveAccessToken(token: string): { userId: string; deviceId: string } | undefined {
    const key = sha256(token);
    const record = this.accessTokens.get(key);
    if (!record) return undefined;
    if (record.expiresAt <= this.now()) {
      this.accessTokens.delete(key);
      return undefined;
    }
    return { userId: record.userId, deviceId: record.deviceId };
  }

  /**
   * Authorizing access-token lookup: banned/deleted accounts never resolve.
   * Returns the user row so callers do not have to hit SQLite twice.
   */
  verifyAccessToken(token: string): { userId: string; deviceId: string; user: UserRecord } | undefined {
    const session = this.resolveAccessToken(token);
    if (!session) return undefined;
    const user = this.findUserById(session.userId);
    if (!user || user.disabled || !user.emailVerified) return undefined;
    return { ...session, user };
  }

  revokeAccessToken(token: string): void {
    this.accessTokens.delete(sha256(token));
  }

  revokeAccessTokensForDevice(deviceId: string): void {
    for (const [key, record] of this.accessTokens) {
      if (record.deviceId === deviceId) this.accessTokens.delete(key);
    }
  }

  revokeAccessTokensForUser(userId: string): void {
    for (const [key, record] of this.accessTokens) {
      if (record.userId === userId) this.accessTokens.delete(key);
    }
  }

  // ------------------------------------------------------------ account ops --

  /** Password reset: new hash, every device + session revoked. */
  resetPasswordByToken(token: string, newPassword: string): StoreResult<{ userId: string }> {
    const consumed = this.consumeEmailToken(token, "reset");
    if (!consumed.ok) return consumed;
    this.tx(() => {
      this.updatePassword(consumed.userId, newPassword);
    });
    this.revokeAllDevices(consumed.userId);
    this.revokeAccessTokensForUser(consumed.userId);
    return { ok: true, userId: consumed.userId };
  }

  /** Hard delete: user row + tokens + devices + sessions. */
  deleteAccount(userId: string): { deleted: boolean; deviceIds: string[] } {
    const deviceIds = this.listDevices(userId).map((device) => device.deviceId);
    const deleted = this.tx(() => {
      this.db.prepare("DELETE FROM refresh_sessions WHERE user_id = ?").run(userId);
      this.db.prepare("DELETE FROM email_tokens WHERE user_id = ?").run(userId);
      this.db.prepare("DELETE FROM devices WHERE user_id = ?").run(userId);
      const result = this.db.prepare("DELETE FROM users WHERE id = ?").run(userId);
      return Number(result.changes) > 0;
    });
    this.revokeAccessTokensForUser(userId);
    return { deleted, deviceIds };
  }

  // ----------------------------------------------------------------- admin --

  /**
   * Paginated user directory for the admin console. `deviceCount` counts every
   * device row (revoked tombstones included); `activeDeviceCount` only the
   * non-revoked ones. The online flag is merged in by the caller (registry).
   */
  listUsers(query: {
    search?: string;
    filter?: "all" | "verified" | "unverified" | "disabled";
    limit: number;
    offset: number;
  }): { users: AdminUserListEntry[]; total: number } {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    const search = (query.search ?? "").trim().toLowerCase();
    if (search) {
      clauses.push("(lower(u.email) LIKE ? OR lower(u.id) LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like);
    }
    switch (query.filter ?? "all") {
      case "verified":
        clauses.push("u.email_verified_at IS NOT NULL");
        break;
      case "unverified":
        clauses.push("u.email_verified_at IS NULL");
        break;
      case "disabled":
        clauses.push("u.disabled_at IS NOT NULL");
        break;
      default:
        break;
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM users u ${where}`).get(...params) as
      { n: number } | undefined;
    const rows = this.db
      .prepare(
        `SELECT u.*,
           (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) AS device_count,
           (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.revoked_at IS NULL) AS active_device_count
         FROM users u ${where}
         ORDER BY u.created_at DESC, u.id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, query.limit, query.offset) as unknown as AdminUserRow[];
    return {
      users: rows.map((row) => ({
        id: row.id,
        email: row.email,
        emailVerified: row.email_verified_at !== null,
        disabled: isDisabledRow(row),
        disabledAt: row.disabled_at ?? null,
        createdAt: row.created_at,
        deviceCount: row.device_count,
        activeDeviceCount: row.active_device_count,
      })),
      total: totalRow?.n ?? 0,
    };
  }

  /** Admin user detail: the account row plus every device (revoked included). */
  getUserDetail(userId: string): { user: AdminUserRecord; devices: DeviceRecord[] } | undefined {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow | undefined;
    if (!row) return undefined;
    const devices = (
      this.db
        .prepare("SELECT * FROM devices WHERE user_id = ? ORDER BY created_at ASC, id ASC")
        .all(userId) as unknown as DeviceRow[]
    ).map(toDeviceRecord);
    return {
      user: {
        id: row.id,
        email: row.email,
        emailVerified: row.email_verified_at !== null,
        disabled: isDisabledRow(row),
        disabledAt: row.disabled_at ?? null,
        createdAt: row.created_at,
      },
      devices,
    };
  }

  /** Aggregate counters for `GET /v1/admin/overview`. */
  adminStats(): {
    totalUsers: number;
    verifiedUsers: number;
    unverifiedUsers: number;
    disabledUsers: number;
    totalDevices: number;
    activeSessions: number;
  } {
    const one = (sql: string): number => {
      const row = this.db.prepare(sql).get() as { n: number } | undefined;
      return row?.n ?? 0;
    };
    const now = this.now();
    const sessions = this.db
      .prepare("SELECT COUNT(*) AS n FROM refresh_sessions WHERE revoked_at IS NULL AND expires_at > ?")
      .get(now) as { n: number } | undefined;
    return {
      totalUsers: one("SELECT COUNT(*) AS n FROM users"),
      verifiedUsers: one("SELECT COUNT(*) AS n FROM users WHERE email_verified_at IS NOT NULL"),
      unverifiedUsers: one("SELECT COUNT(*) AS n FROM users WHERE email_verified_at IS NULL"),
      disabledUsers: one("SELECT COUNT(*) AS n FROM users WHERE disabled_at IS NOT NULL"),
      // Revoked device rows are tombstones (kept for close-reason lookups).
      totalDevices: one("SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL"),
      activeSessions: sessions?.n ?? 0,
    };
  }

  /** Revoke one device of one account (admin action). */
  revokeUserDevice(userId: string, deviceId: string): boolean {
    return this.revokeDevice(userId, deviceId);
  }

  /** Append an admin action to the durable audit trail. */
  appendAdminAudit(input: { action: string; target: string; detail?: string; actorIp?: string }): AdminAuditEvent {
    const event: AdminAuditEvent = {
      id: randomUUID(),
      action: input.action,
      target: input.target,
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.actorIp ? { actorIp: input.actorIp } : {}),
      createdAt: this.now(),
    };
    this.db
      .prepare("INSERT INTO admin_audit (id, action, target, detail, actor_ip, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(event.id, event.action, event.target, input.detail ?? null, input.actorIp ?? null, event.createdAt);
    return event;
  }

  /** Newest-first admin audit slice. */
  listAdminAudit(limit = 100): AdminAuditEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM admin_audit ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as unknown as AdminAuditRow[];
    return rows.map((row) => ({
      id: row.id,
      action: row.action,
      target: row.target,
      ...(row.detail !== null ? { detail: row.detail } : {}),
      ...(row.actor_ip !== null ? { actorIp: row.actor_ip } : {}),
      createdAt: row.created_at,
    }));
  }

  /** Opportunistic housekeeping, safe to call from a timer. */
  pruneExpired(): void {
    const now = this.now();
    this.db.prepare("DELETE FROM email_tokens WHERE expires_at <= ? OR consumed_at IS NOT NULL").run(now);
    this.db.prepare("DELETE FROM refresh_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL").run(now);
    for (const [key, record] of this.accessTokens) {
      if (record.expiresAt <= now) this.accessTokens.delete(key);
    }
  }

  /** Row counts, for health/logging only. */
  stats(): { users: number; devices: number; sessions: number } {
    const one = (sql: string): number => {
      const row = this.db.prepare(sql).get() as { n: number } | undefined;
      return row?.n ?? 0;
    };
    return {
      users: one("SELECT COUNT(*) AS n FROM users"),
      devices: one("SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL"),
      sessions: one("SELECT COUNT(*) AS n FROM refresh_sessions WHERE revoked_at IS NULL"),
    };
  }
}

function toUserRecord(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    emailVerified: row.email_verified_at !== null,
    createdAt: row.created_at,
    passwordHash: row.password_hash,
    disabled: isDisabledRow(row),
    disabledAt: row.disabled_at ?? null,
  };
}

/** Pre-migration rows read back without the column; treat that as enabled. */
function isDisabledRow(row: Pick<UserRow, "disabled_at">): boolean {
  return row.disabled_at !== null && row.disabled_at !== undefined;
}

function toDeviceRecord(row: DeviceRow): DeviceRecord {
  return {
    deviceId: row.id,
    userId: row.user_id,
    role: row.role === "host" ? "host" : "device",
    ...(row.label ? { label: row.label } : {}),
    ...(row.e2ee_public_key ? { e2eePublicKey: row.e2ee_public_key } : {}),
    createdAt: row.created_at,
    ...(row.last_seen_at !== null ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  };
}

/** Public DTO (contract `AccountDeviceDTO`) without leaking user ids. */
export function toAccountDeviceDTO(device: DeviceRecord, online: boolean): AccountDevice {
  return {
    deviceId: device.deviceId,
    role: device.role,
    ...(device.label ? { label: device.label } : {}),
    ...(device.e2eePublicKey ? { e2eePublicKey: device.e2eePublicKey } : {}),
    online,
    ...(device.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {}),
    createdAt: device.createdAt,
  };
}

export function toAccountUserDTO(user: Pick<UserRecord, "id" | "email" | "createdAt" | "emailVerified">): AccountUser {
  return { id: user.id, email: user.email, emailVerified: user.emailVerified, createdAt: user.createdAt };
}
