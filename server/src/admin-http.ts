/**
 * Admin console HTTP surface.
 *
 *   GET /admin            → HTML shell (renderAdminHtml) + strict CSP
 *   /v1/admin/*           → JSON API
 *
 * Security posture:
 * - the whole surface answers 404 unless `RELAY_ADMIN_TOKEN` is configured, so
 *   a deployment that does not want it has no reachable admin endpoints;
 * - every `/v1/admin/*` call needs `Authorization: Bearer <token>`, compared
 *   as SHA-256 digests with `timingSafeEqual` (constant time, no length leak);
 * - failed attempts are counted per client IP (10 per 15 min → 429), which
 *   bounds online token guessing from a single address;
 * - the HTML page is same-origin only (`default-src 'self'`, no framing) and
 *   never cached;
 * - every mutation is appended to the durable `admin_audit` table with the
 *   real client IP (behind local nginx: `x-real-ip` / `x-forwarded-for`).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import type { RelayConfig } from "./config.ts";
import type { AccountStore, AdminAuditAction } from "./account-store.ts";
import type { Mailer } from "./mailer.ts";
import { renderAdminHtml } from "./admin-ui.ts";

/** Exact CSP for `GET /admin` (frozen with the admin UI worker). */
export const ADMIN_CSP =
  "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'";

const ADMIN_CLOSE_CODE = 4003;

/** Everything the admin API needs from the live relay. */
export interface AdminRealtimeHooks {
  relayStats(): { onlineHosts: number; onlineDevices: number; activeTransfers: number };
  /** Live socket ids of one account (rows shown as `online` in the console). */
  onlineDeviceIds(userId: string): string[];
  closeUserPeers(userId: string, code: number, reason: string): number;
  closeDevicePeers(userId: string, deviceId: string, code: number, reason: string): number;
  broadcastAccountDevices(userId: string): void;
}

export interface AdminHttpOptions {
  config: RelayConfig;
  store: AccountStore;
  mailer: Mailer;
  hooks: AdminRealtimeHooks;
  /** JSON body cap (default 16 KiB — admin bodies are tiny). */
  maxBodyBytes?: number;
  /** Failed bearer attempts per IP before 429 (default 10 per 15 min). */
  authFailureLimit?: { max: number; windowMs: number };
  now?: () => number;
  onEvent?: (event: string, detail: Record<string, unknown>) => void;
}

interface AttemptBucket {
  count: number;
  windowStart: number;
}

type JsonBody = Record<string, unknown>;

interface JsonResult {
  ok: true;
  body: JsonBody;
}

interface JsonFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}

const USERS_FILTERS = new Set(["all", "verified", "unverified", "disabled"]);

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time bearer comparison (both sides are fixed-size digests). */
export function tokensMatch(expected: string, presented: string): boolean {
  return timingSafeEqual(sha256(expected), sha256(presented));
}

/** Real client IP; production runs behind a local nginx reverse proxy. */
export function readClientIp(req: IncomingMessage): string {
  const realIp = req.headers["x-real-ip"];
  const real = (Array.isArray(realIp) ? realIp[0] : realIp)?.split(",")[0]?.trim();
  if (real) return real;
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  if (first) return first;
  return req.socket.remoteAddress ?? "";
}

export class AdminHttpHandler {
  private readonly config: RelayConfig;
  private readonly store: AccountStore;
  private readonly mailer: Mailer;
  private readonly hooks: AdminRealtimeHooks;
  private readonly maxBodyBytes: number;
  private readonly failureLimit: { max: number; windowMs: number };
  private readonly failures = new Map<string, AttemptBucket>();
  private readonly now: () => number;
  private readonly onEvent: (event: string, detail: Record<string, unknown>) => void;

  constructor(options: AdminHttpOptions) {
    this.config = options.config;
    this.store = options.store;
    this.mailer = options.mailer;
    this.hooks = options.hooks;
    this.maxBodyBytes = options.maxBodyBytes ?? 16 * 1024;
    this.failureLimit = options.authFailureLimit ?? { max: 10, windowMs: 15 * 60_000 };
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent ?? (() => {});
  }

  /** The configured admin token, or "" when the surface is disabled. */
  private get adminToken(): string {
    return (this.config.adminToken ?? "").trim();
  }

  /** Returns true when the request belonged to this handler. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const { pathname } = url;
    const isShell = pathname === "/admin" || pathname === "/admin/";
    const isApi = pathname === "/v1/admin" || pathname.startsWith("/v1/admin/");
    if (!isShell && !isApi) return false;

    // No token → the surface does not exist (not even the shell).
    if (!this.adminToken) {
      this.sendError(res, 404, "not_found", "not found");
      return true;
    }
    const method = (req.method ?? "GET").toUpperCase();

    if (isShell) {
      if (method !== "GET" && method !== "HEAD") {
        this.sendError(res, 405, "method_not_allowed", "only GET is supported");
        return true;
      }
      this.sendAdminShell(res);
      return true;
    }

    res.setHeader("cache-control", "no-store");
    const ip = readClientIp(req);
    if (this.isLockedOut(ip)) {
      this.sendError(res, 429, "rate_limited", "too many failed admin auth attempts, retry later");
      return true;
    }
    if (!this.authorized(req)) {
      this.recordFailure(ip);
      this.onEvent("admin.auth.failed", { ip });
      this.sendError(res, 401, "unauthorized", "missing or invalid admin token");
      return true;
    }

    try {
      let segments: string[];
      try {
        segments = pathname
          .slice("/v1/admin".length)
          .split("/")
          .filter((part) => part.length > 0)
          .map((part) => decodeURIComponent(part));
      } catch {
        this.sendError(res, 400, "invalid_input", "malformed path");
        return true;
      }
      let json: JsonResult | JsonFailure | undefined;
      if (method !== "GET" && method !== "HEAD") json = await this.readJson(req);
      if (json && !json.ok) {
        this.sendError(res, json.status, json.code, json.message);
        return true;
      }
      await this.route(method, segments, url, json && json.ok ? json.body : {}, res, ip);
    } catch (error) {
      this.onEvent("admin.request.error", {
        path: pathname,
        message: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) this.sendError(res, 500, "internal_error", "internal server error");
    }
    return true;
  }

  // ----------------------------------------------------------- transports --

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const presented = match?.[1]?.trim();
    if (!presented) return false;
    return tokensMatch(this.adminToken, presented);
  }

  private isLockedOut(ip: string): boolean {
    if (!ip) return false;
    const bucket = this.failures.get(ip);
    if (!bucket) return false;
    if (this.now() - bucket.windowStart >= this.failureLimit.windowMs) {
      this.failures.delete(ip);
      return false;
    }
    return bucket.count >= this.failureLimit.max;
  }

  private recordFailure(ip: string): void {
    const now = this.now();
    const bucket = this.failures.get(ip);
    if (!bucket || now - bucket.windowStart >= this.failureLimit.windowMs) {
      this.failures.set(ip, { count: 1, windowStart: now });
      if (this.failures.size > 20_000) {
        for (const [key, entry] of this.failures) {
          if (now - entry.windowStart >= this.failureLimit.windowMs) this.failures.delete(key);
        }
      }
      return;
    }
    bucket.count += 1;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  private sendError(res: ServerResponse, status: number, code: string, message: string): void {
    this.sendJson(res, status, { error: { code, message } });
  }

  private sendAdminShell(res: ServerResponse): void {
    const html = renderAdminHtml();
    res.setHeader("content-security-policy", ADMIN_CSP);
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(html),
    });
    res.end(html);
  }

  private async readJson(req: IncomingMessage): Promise<JsonResult | JsonFailure> {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > this.maxBodyBytes) {
      return { ok: false, status: 413, code: "payload_too_large", message: "request body too large" };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
      total += buffer.length;
      if (total > this.maxBodyBytes) {
        return { ok: false, status: 413, code: "payload_too_large", message: "request body too large" };
      }
      chunks.push(buffer);
    }
    if (total === 0) return { ok: true, body: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return { ok: false, status: 400, code: "invalid_input", message: "body must be valid JSON" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, code: "invalid_input", message: "body must be a JSON object" };
    }
    return { ok: true, body: parsed as JsonBody };
  }

  // -------------------------------------------------------------- routing --

  private async route(
    method: string,
    segments: string[],
    url: URL,
    body: JsonBody,
    res: ServerResponse,
    ip: string,
  ): Promise<void> {
    const [first, second, third, fourth, fifth] = segments;

    if (method === "GET" && first === "overview" && segments.length === 1) {
      return this.handleOverview(res);
    }
    if (method === "GET" && first === "users" && segments.length === 1) {
      return this.handleListUsers(res, url);
    }
    if (method === "GET" && first === "users" && second && segments.length === 2) {
      return this.handleUserDetail(res, second);
    }
    if (method === "POST" && first === "users" && second && third === "verify" && segments.length === 3) {
      return this.handleVerify(second, ip, res);
    }
    if (method === "POST" && first === "users" && second && third === "disable" && segments.length === 3) {
      return this.handleDisable(second, body, ip, res);
    }
    if (method === "POST" && first === "users" && second && third === "enable" && segments.length === 3) {
      return this.handleEnable(second, ip, res);
    }
    if (method === "POST" && first === "users" && second && third === "kick" && segments.length === 3) {
      return this.handleKick(second, ip, res);
    }
    if (method === "DELETE" && first === "users" && second && segments.length === 2) {
      return this.handleDelete(second, ip, res);
    }
    if (
      method === "POST" &&
      first === "users" &&
      second &&
      third === "devices" &&
      fourth &&
      fifth === "revoke" &&
      segments.length === 5
    ) {
      return this.handleRevokeDevice(second, fourth, ip, res);
    }
    if (method === "POST" && first === "prune" && segments.length === 1) {
      return this.handlePrune(ip, res);
    }
    if (method === "GET" && first === "audit" && segments.length === 1) {
      return this.handleAudit(res, url);
    }
    this.sendError(res, 404, "not_found", "unknown admin endpoint");
  }

  // ------------------------------------------------------------- overview --

  private handleOverview(res: ServerResponse): void {
    const relay = this.hooks.relayStats();
    this.sendJson(res, 200, {
      ok: true,
      stats: this.store.adminStats(),
      relay: {
        onlineHosts: relay.onlineHosts,
        onlineDevices: relay.onlineDevices,
        activeTransfers: relay.activeTransfers,
        cipherRequired: this.config.cipherRequired,
        authEnabled: this.config.authEnabled === true,
        authRequired: this.config.authRequired === true,
        mailerEnabled: this.mailer.enabled,
      },
      smtp: this.mailer.stats(),
      now: this.now(),
    });
  }

  // ---------------------------------------------------------------- users --

  private handleListUsers(res: ServerResponse, url: URL): void {
    const search = (url.searchParams.get("search") ?? "").trim().slice(0, 200);
    const filterRaw = (url.searchParams.get("filter") ?? "all").trim().toLowerCase();
    const filter = (USERS_FILTERS.has(filterRaw) ? filterRaw : "all") as "all" | "verified" | "unverified" | "disabled";
    const limit = clampInt(url.searchParams.get("limit"), 50, 1, 200);
    const offset = clampInt(url.searchParams.get("offset"), 0, 0, 1_000_000);
    const listed = this.store.listUsers({ ...(search ? { search } : {}), filter, limit, offset });
    const users = listed.users.map((user) => ({
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      disabled: user.disabled,
      disabledAt: user.disabledAt,
      createdAt: user.createdAt,
      deviceCount: user.deviceCount,
      activeDeviceCount: user.activeDeviceCount,
      onlineDeviceCount: this.hooks.onlineDeviceIds(user.id).length,
    }));
    this.sendJson(res, 200, { ok: true, users, total: listed.total });
  }

  private handleUserDetail(res: ServerResponse, userId: string): void {
    const detail = this.store.getUserDetail(userId);
    if (!detail) return this.sendError(res, 404, "user_not_found", "no such user");
    const online = new Set(this.hooks.onlineDeviceIds(userId));
    const devices = detail.devices.map((device) => ({
      deviceId: device.deviceId,
      role: device.role,
      ...(device.label ? { label: device.label } : {}),
      ...(device.e2eePublicKey ? { e2eePublicKey: device.e2eePublicKey } : {}),
      online: online.has(device.deviceId),
      ...(device.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {}),
      createdAt: device.createdAt,
      ...(device.revokedAt !== undefined ? { revokedAt: device.revokedAt } : {}),
    }));
    this.sendJson(res, 200, { ok: true, user: detail.user, devices });
  }

  // ------------------------------------------------------------ mutations --

  private handleVerify(userId: string, ip: string, res: ServerResponse): void {
    const user = this.store.findUserById(userId);
    if (!user) return this.sendError(res, 404, "user_not_found", "no such user");
    this.store.markEmailVerified(userId);
    this.audit("verify", userId, ip);
    this.sendJson(res, 200, { ok: true });
  }

  private handleDisable(userId: string, body: JsonBody, ip: string, res: ServerResponse): void {
    const user = this.store.findUserById(userId);
    if (!user) return this.sendError(res, 404, "user_not_found", "no such user");
    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 200) : "";
    this.store.setUserDisabled(userId, true);
    // A ban is immediate everywhere: devices, refresh sessions, access tokens
    // and the live socket all die together.
    const revoked = this.store.revokeAllDevices(userId);
    this.store.revokeSessionsForUser(userId);
    this.store.revokeAccessTokensForUser(userId);
    this.hooks.closeUserPeers(userId, ADMIN_CLOSE_CODE, "account disabled");
    this.hooks.broadcastAccountDevices(userId);
    this.audit("disable", userId, ip, reason || `revoked ${revoked.length} device(s)`);
    this.sendJson(res, 200, { ok: true });
  }

  private handleEnable(userId: string, ip: string, res: ServerResponse): void {
    const user = this.store.findUserById(userId);
    if (!user) return this.sendError(res, 404, "user_not_found", "no such user");
    this.store.setUserDisabled(userId, false);
    this.audit("enable", userId, ip);
    this.sendJson(res, 200, { ok: true });
  }

  private handleKick(userId: string, ip: string, res: ServerResponse): void {
    const user = this.store.findUserById(userId);
    if (!user) return this.sendError(res, 404, "user_not_found", "no such user");
    const revoked = this.store.revokeAllDevices(userId);
    this.store.revokeSessionsForUser(userId);
    this.store.revokeAccessTokensForUser(userId);
    this.hooks.closeUserPeers(userId, ADMIN_CLOSE_CODE, "device revoked");
    this.hooks.broadcastAccountDevices(userId);
    this.audit("kick", userId, ip, `revoked ${revoked.length} device(s)`);
    this.sendJson(res, 200, { ok: true, kickedDevices: revoked.length });
  }

  private handleDelete(userId: string, ip: string, res: ServerResponse): void {
    const user = this.store.findUserById(userId);
    if (!user) return this.sendError(res, 404, "user_not_found", "no such user");
    // Kick first: the rows (and the user) are about to disappear.
    this.hooks.closeUserPeers(userId, ADMIN_CLOSE_CODE, "account deleted");
    this.store.deleteAccount(userId);
    this.audit("delete", userId, ip);
    this.sendJson(res, 200, { ok: true });
  }

  private handleRevokeDevice(userId: string, deviceId: string, ip: string, res: ServerResponse): void {
    const user = this.store.findUserById(userId);
    if (!user) return this.sendError(res, 404, "user_not_found", "no such user");
    if (!this.store.revokeUserDevice(userId, deviceId)) {
      return this.sendError(res, 404, "device_not_found", "device is not registered to this account");
    }
    this.hooks.closeDevicePeers(userId, deviceId, ADMIN_CLOSE_CODE, "device revoked");
    this.hooks.broadcastAccountDevices(userId);
    this.audit("revoke", `${userId}/${deviceId}`, ip);
    this.sendJson(res, 200, { ok: true });
  }

  private handlePrune(ip: string, res: ServerResponse): void {
    this.store.pruneExpired();
    this.audit("prune", "expired-tokens-and-sessions", ip);
    this.sendJson(res, 200, { ok: true });
  }

  private handleAudit(res: ServerResponse, url: URL): void {
    const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);
    this.sendJson(res, 200, { ok: true, events: this.store.listAdminAudit(limit) });
  }

  private audit(action: AdminAuditAction, target: string, actorIp: string, detail?: string): void {
    try {
      this.store.appendAdminAudit({
        action,
        target,
        ...(detail ? { detail } : {}),
        ...(actorIp ? { actorIp } : {}),
      });
    } catch (error) {
      // Never fail the action because bookkeeping failed; log instead.
      this.onEvent("admin.audit.failed", {
        action,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}
