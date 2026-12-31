/**
 * Official account HTTP API (docs/official-account-contract.md).
 *
 * Every endpoint is JSON in / JSON out (except `GET /verify-email`, which is a
 * human-friendly HTML page). Security posture:
 * - email verification is mandatory before login succeeds (403);
 * - IP and per-email token buckets bound brute force and mail spam;
 * - request bodies are size-capped before parsing;
 * - access tokens are Bearer + short-lived, refresh tokens rotate;
 * - destructive actions kick live WebSockets with close code 4003.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RelayConfig } from "./config.ts";
import {
  type AccountDevice,
  type AccountStore,
  type DeviceRole,
  isValidEmail,
  normalizeEmail,
  toAccountUserDTO,
} from "./account-store.ts";
import type { Mailer } from "./mailer.ts";

/** What the auth API needs from the live relay hub. */
export interface AccountRealtimeHooks {
  /** Devices of the account with live online flags. */
  accountDevices(userId: string): AccountDevice[];
  /** Push `account.devices.changed` to every online peer of the account. */
  broadcastAccountDevices(userId: string): void;
  /** Close every live socket of the account. */
  closeUserPeers(userId: string, code: number, reason: string): number;
  /** Close the live socket of one device. */
  closeDevicePeers(userId: string, deviceId: string, code: number, reason: string): number;
}

export interface RateLimit {
  max: number;
  windowMs: number;
}

export interface AuthHttpOptions {
  config: RelayConfig;
  store: AccountStore;
  mailer: Mailer;
  hooks: AccountRealtimeHooks;
  /** JSON body cap (default 64 KiB). */
  maxBodyBytes?: number;
  rateLimits?: { ip?: RateLimit; email?: RateLimit };
  onEvent?: (event: string, detail: Record<string, unknown>) => void;
}

interface Bucket {
  count: number;
  windowStart: number;
}

class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly limit: RateLimit;
  private readonly now: () => number;

  constructor(limit: RateLimit, now: () => number) {
    this.limit = limit;
    this.now = now;
  }

  /** true → allowed. */
  consume(key: string): boolean {
    if (!key) return true;
    const now = this.now();
    const bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStart >= this.limit.windowMs) {
      this.buckets.set(key, { count: 1, windowStart: now });
      if (this.buckets.size > 20_000) this.sweep(now);
      return true;
    }
    bucket.count += 1;
    return bucket.count <= this.limit.max;
  }

  private sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStart >= this.limit.windowMs) this.buckets.delete(key);
    }
  }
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

interface AuthContext {
  userId: string;
  deviceId: string;
}

const ACCESS_CLOSE_CODE = 4003;

/** Canonical base64url encoding of exactly 32 bytes (raw X25519 public key). */
function isValidE2eePub(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    return Buffer.from(value, "base64url").length === 32;
  } catch {
    return false;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlPage(title: string, body: string, status: "ok" | "error"): string {
  const accent = status === "ok" ? "#30d158" : "#ff453a";
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(title)}</title></head>`,
    "<body style=\"margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;\">",
    '<main style="max-width:420px;margin:24px;padding:32px;background:#fff;border-radius:16px;box-shadow:0 8px 30px rgba(0,0,0,0.08);text-align:center;">',
    `<div style="width:56px;height:56px;margin:0 auto 16px;border-radius:50%;background:${accent};display:flex;align-items:center;justify-content:center;color:#fff;font-size:28px;">${status === "ok" ? "✓" : "!"}</div>`,
    `<h1 style="font-size:20px;margin:0 0 12px;color:#1d1d1f">${escapeHtml(title)}</h1>`,
    `<div style="color:#3a3a3c;line-height:1.7;font-size:15px">${body}</div>`,
    "</main></body></html>",
  ].join("");
}

export class AuthHttpHandler {
  private readonly config: RelayConfig;
  private readonly store: AccountStore;
  private readonly mailer: Mailer;
  private readonly hooks: AccountRealtimeHooks;
  private readonly maxBodyBytes: number;
  private readonly ipLimiter: RateLimiter;
  private readonly emailLimiter: RateLimiter;
  private readonly now: () => number;
  private readonly onEvent: (event: string, detail: Record<string, unknown>) => void;

  constructor(options: AuthHttpOptions) {
    this.config = options.config;
    this.store = options.store;
    this.mailer = options.mailer;
    this.hooks = options.hooks;
    this.maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;
    this.now = () => Date.now();
    this.onEvent = options.onEvent ?? (() => {});
    this.ipLimiter = new RateLimiter(options.rateLimits?.ip ?? { max: 120, windowMs: 60_000 }, this.now);
    this.emailLimiter = new RateLimiter(options.rateLimits?.email ?? { max: 12, windowMs: 10 * 60_000 }, this.now);
  }

  private get accessTtlMs(): number {
    return this.config.accessTokenTtlMs ?? 60 * 60_000;
  }

  private get refreshTtlMs(): number {
    return this.config.refreshTokenTtlMs ?? 30 * 24 * 60 * 60_000;
  }

  private get emailTtlMs(): number {
    return this.config.emailTokenTtlMs ?? 24 * 60 * 60_000;
  }

  private get maxDevices(): number {
    return this.config.maxDevicesPerUser ?? 16;
  }

  /** Returns true when the request belonged to this handler. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const { pathname } = url;
    const method = (req.method ?? "GET").toUpperCase();
    const isAuthRoute = pathname === "/verify-email" || pathname.startsWith("/v1/");
    if (!isAuthRoute) return false;

    this.applyCors(res);
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return true;
    }
    try {
      if (pathname === "/verify-email") {
        if (method !== "GET") {
          this.sendError(res, 405, "method_not_allowed", "only GET is supported");
          return true;
        }
        await this.handleVerifyEmailPage(res, url);
        return true;
      }
      await this.route(method, pathname, req, res);
    } catch (error) {
      this.onEvent("auth.request.error", {
        path: pathname,
        message: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) this.sendError(res, 500, "internal_error", "internal server error");
    }
    return true;
  }

  private applyCors(res: ServerResponse): void {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-max-age", "600");
    res.setHeader("cache-control", "no-store");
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

  private sendHtml(res: ServerResponse, status: number, html: string): void {
    if (res.headersSent) return;
    res.writeHead(status, {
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

  private clientIp(req: IncomingMessage): string {
    // Production runs behind a local nginx: trust the proxy headers it sets
    // (`x-real-ip`, or the first hop of `x-forwarded-for`) and fall back to the
    // socket so direct/loopback requests still bucket correctly.
    const realIp = req.headers["x-real-ip"];
    const real = (Array.isArray(realIp) ? realIp[0] : realIp)?.split(",")[0]?.trim();
    if (real) return real;
    const forwarded = req.headers["x-forwarded-for"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
    if (first) return first;
    return req.socket.remoteAddress ?? "";
  }

  /** IP bucket for every route; the email bucket is applied per account route. */
  private rateLimited(req: IncomingMessage, res: ServerResponse, email?: string): boolean {
    if (!this.ipLimiter.consume(this.clientIp(req))) {
      this.sendError(res, 429, "rate_limited", "too many requests, retry later");
      return true;
    }
    if (email && !this.emailLimiter.consume(`email:${email}`)) {
      this.sendError(res, 429, "rate_limited", "too many requests for this address, retry later");
      return true;
    }
    return false;
  }

  private authenticate(req: IncomingMessage): AuthContext | undefined {
    const header = req.headers.authorization;
    if (typeof header !== "string") return undefined;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const token = match?.[1]?.trim();
    if (!token) return undefined;
    // verifyAccessToken also rejects banned (disabled) accounts and returns
    // the user row, so the hot path hits SQLite once.
    const session = this.store.verifyAccessToken(token);
    if (!session) return undefined;
    const device = this.store.getDevice(session.deviceId);
    if (!device || device.revokedAt !== undefined) return undefined;
    return { userId: session.userId, deviceId: session.deviceId };
  }

  private requireAuth(req: IncomingMessage, res: ServerResponse): AuthContext | undefined {
    const auth = this.authenticate(req);
    if (!auth) this.sendError(res, 401, "invalid_token", "missing or expired access token");
    return auth;
  }

  private async route(method: string, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (method === "POST" && pathname === "/v1/auth/register") return this.handleRegister(req, res);
    if (method === "POST" && pathname === "/v1/auth/verify-email") return this.handleVerifyEmail(req, res);
    if (method === "POST" && pathname === "/v1/auth/resend-verification")
      return this.handleResendVerification(req, res);
    if (method === "POST" && pathname === "/v1/auth/login") return this.handleLogin(req, res);
    if (method === "POST" && pathname === "/v1/auth/refresh") return this.handleRefresh(req, res);
    if (method === "POST" && pathname === "/v1/auth/logout") return this.handleLogout(req, res);
    if (method === "POST" && pathname === "/v1/auth/password/forgot") return this.handlePasswordForgot(req, res);
    if (method === "POST" && pathname === "/v1/auth/password/reset") return this.handlePasswordReset(req, res);
    if (method === "GET" && pathname === "/v1/devices") return this.handleListDevices(req, res);
    if (method === "DELETE" && pathname.startsWith("/v1/devices/")) return this.handleRevokeDevice(req, res, pathname);
    if (method === "DELETE" && pathname === "/v1/account") return this.handleDeleteAccount(req, res);
    this.sendError(res, 404, "not_found", "unknown endpoint");
  }

  // ------------------------------------------------------------- register --

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = await this.readJson(req);
    if (!json.ok) return this.sendError(res, json.status, json.code, json.message);
    const email = typeof json.body.email === "string" ? normalizeEmail(json.body.email) : "";
    const password = typeof json.body.password === "string" ? json.body.password : "";
    if (!isValidEmail(email)) return this.sendError(res, 400, "invalid_input", "a valid email is required");
    if (password.length < 8 || password.length > 128) {
      return this.sendError(res, 400, "invalid_input", "password must be 8..128 characters");
    }
    if (this.rateLimited(req, res, email)) return;
    if (!this.mailer.enabled) {
      return this.sendError(res, 503, "mailer_unavailable", "email delivery is not configured on this relay");
    }
    const created = this.store.createUser({ email, password });
    if (!created.ok) return this.sendError(res, 409, "email_exists", created.message);
    const issued = this.store.issueEmailToken(created.user.id, "verify", this.emailTtlMs);
    try {
      await this.mailer.sendVerificationEmail(email, { token: issued.token });
    } catch (error) {
      // Roll back the unverified user so retrying registration does not hit 409 email_exists.
      this.store.deleteAccount(created.user.id);
      this.onEvent("auth.register.mail_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      return this.sendError(res, 503, "mailer_unavailable", "could not send the verification email");
    }
    this.onEvent("auth.register", { userId: created.user.id });
    this.sendJson(res, 201, {
      ok: true,
      user: toAccountUserDTO(created.user),
      verificationRequired: true,
    });
  }

  private async handleVerifyEmail(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = await this.readJson(req);
    if (!json.ok) return this.sendError(res, json.status, json.code, json.message);
    const token = typeof json.body.token === "string" ? json.body.token : "";
    if (!token) return this.sendError(res, 400, "invalid_token", "token is required");
    if (this.rateLimited(req, res)) return;
    const consumed = this.store.consumeEmailToken(token, "verify");
    if (!consumed.ok) return this.sendError(res, 400, "invalid_token", "verification link is invalid or expired");
    this.store.markEmailVerified(consumed.userId);
    this.onEvent("auth.email_verified", { userId: consumed.userId });
    this.sendJson(res, 200, { ok: true, verified: true });
  }

  private async handleVerifyEmailPage(res: ServerResponse, url: URL): Promise<void> {
    const token = url.searchParams.get("token") ?? "";
    const consumed = token ? this.store.consumeEmailToken(token, "verify") : { ok: false as const };
    if (!consumed.ok) {
      this.sendHtml(
        res,
        400,
        htmlPage(
          "验证链接无效",
          "<p>这个验证链接无效、已使用或已过期。</p><p>请回到 Pi Desktop 或 Android 客户端重新发送验证邮件。</p>",
          "error",
        ),
      );
      return;
    }
    this.store.markEmailVerified(consumed.userId);
    this.onEvent("auth.email_verified", { userId: consumed.userId, via: "html" });
    this.sendHtml(
      res,
      200,
      htmlPage(
        "邮箱验证成功",
        "<p>你的 Pi Desktop 账号邮箱已通过验证。</p><p>现在可以回到 <strong>Pi Desktop</strong> 或 <strong>Android 客户端</strong> 使用邮箱和密码登录了。</p>",
        "ok",
      ),
    );
  }

  private async handleResendVerification(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = await this.readJson(req);
    if (!json.ok) return this.sendError(res, json.status, json.code, json.message);
    const email = typeof json.body.email === "string" ? normalizeEmail(json.body.email) : "";
    if (!isValidEmail(email)) return this.sendError(res, 400, "invalid_input", "a valid email is required");
    if (this.rateLimited(req, res, email)) return;
    // Anti-enumeration: answer 200 whether or not the account exists.
    const user = this.store.findUserByEmail(email);
    if (user && !user.emailVerified && this.mailer.enabled) {
      const issued = this.store.issueEmailToken(user.id, "verify", this.emailTtlMs);
      void this.mailer.sendVerificationEmail(email, { token: issued.token }).catch((error: unknown) => {
        this.onEvent("auth.resend.mail_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }
    this.sendJson(res, 200, { ok: true });
  }

  // ---------------------------------------------------------------- login --

  private async handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = await this.readJson(req);
    if (!json.ok) return this.sendError(res, json.status, json.code, json.message);
    const body = json.body;
    const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
    const password = typeof body.password === "string" ? body.password : "";
    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    const role: DeviceRole | undefined =
      body.role === "host" ? "host" : body.role === "device" || body.role === undefined ? "device" : undefined;
    if (!isValidEmail(email) || password.length === 0) {
      return this.sendError(res, 400, "invalid_input", "email and password are required");
    }
    if (!deviceId || deviceId.length > 128) {
      return this.sendError(res, 400, "invalid_input", "deviceId is required");
    }
    if (role === undefined) return this.sendError(res, 400, "invalid_input", "role must be host or device");
    const e2eePub = isValidE2eePub(body.e2eePub) ? body.e2eePub : undefined;
    if (role === "host" && !e2eePub) {
      return this.sendError(res, 400, "invalid_input", "e2eePub (base64url X25519 key) is required for host");
    }
    if (this.rateLimited(req, res, email)) return;

    const authenticated = this.store.authenticate(email, password);
    if (!authenticated.ok) {
      return this.sendError(res, 401, "invalid_credentials", "email or password is incorrect");
    }
    const user = authenticated.user;
    // Password already matched: it is safe to disclose the ban state now.
    if (user.disabled) {
      this.onEvent("auth.login.disabled", { userId: user.id });
      return this.sendError(res, 403, "account_disabled", "this account has been disabled");
    }
    if (!user.emailVerified) {
      return this.sendError(res, 403, "email_not_verified", "verify your email address before signing in");
    }
    const label = typeof body.label === "string" && body.label.length > 0 ? body.label.slice(0, 120) : undefined;
    const upserted = this.store.upsertDevice({
      userId: user.id,
      deviceId,
      role,
      maxDevices: this.maxDevices,
      ...(label ? { label } : {}),
      ...(e2eePub ? { e2eePublicKey: e2eePub } : {}),
    });
    if (!upserted.ok) {
      const status = upserted.code === "device_id_conflict" || upserted.code === "device_limit_reached" ? 409 : 400;
      return this.sendError(res, status, upserted.code, upserted.message);
    }
    const access = this.store.issueAccessToken({
      userId: user.id,
      deviceId: upserted.device.deviceId,
      ttlMs: this.accessTtlMs,
    });
    const refresh = this.store.createRefreshSession({
      userId: user.id,
      deviceId: upserted.device.deviceId,
      ttlMs: this.refreshTtlMs,
    });
    this.hooks.broadcastAccountDevices(user.id);
    if (upserted.created) {
      // Fire-and-forget: a slow SMTP server must never delay the login reply.
      void this.mailer
        .sendNewDeviceAlertEmail(user.email, {
          deviceId: upserted.device.deviceId,
          role,
          ...(label ? { label } : {}),
          at: this.now(),
        })
        .catch((error: unknown) => {
          this.onEvent("auth.login.mail_failed", {
            message: error instanceof Error ? error.message : String(error),
          });
        });
    }
    this.onEvent("auth.login", { userId: user.id, deviceId: upserted.device.deviceId, created: upserted.created });
    this.sendJson(res, 200, {
      user: toAccountUserDTO(user),
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken: refresh.token,
      deviceToken: upserted.deviceToken,
      devices: this.hooks.accountDevices(user.id),
    });
  }

  private async handleRefresh(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = await this.readJson(req);
    if (!json.ok) return this.sendError(res, json.status, json.code, json.message);
    const refreshToken = typeof json.body.refreshToken === "string" ? json.body.refreshToken : "";
    if (!refreshToken) return this.sendError(res, 400, "invalid_input", "refreshToken is required");
    if (this.rateLimited(req, res)) return;
    const rotated = this.store.rotateRefreshSession(refreshToken, this.refreshTtlMs);
    if (!rotated.ok) {
      return this.sendError(res, 401, "invalid_refresh_token", "refresh token is invalid, expired or revoked");
    }
    const user = this.store.findUserById(rotated.userId);
    if (!user || !user.emailVerified || user.disabled) {
      return this.sendError(res, 401, "invalid_refresh_token", "account cannot refresh");
    }
    const access = this.store.issueAccessToken({
      userId: user.id,
      deviceId: rotated.deviceId,
      ttlMs: this.accessTtlMs,
    });
    this.sendJson(res, 200, {
      user: toAccountUserDTO(user),
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken: rotated.token,
    });
  }

  private async handleLogout(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.rateLimited(req, res)) return;
    let context = this.authenticate(req);
    const json = await this.readJson(req);
    const bodyToken = json.ok && typeof json.body.refreshToken === "string" ? json.body.refreshToken : "";
    if (!context && bodyToken) {
      const session = this.store.resolveRefreshSession(bodyToken);
      if (session) context = { userId: session.userId, deviceId: session.deviceId };
    }
    if (!context) return this.sendError(res, 401, "invalid_token", "missing or expired access token");
    if (bodyToken) this.store.revokeRefreshSession(bodyToken);
    this.store.revokeSessionsForDevice(context.deviceId);
    // Wipe the long-lived WS credential: the device must log in again.
    this.store.clearDeviceToken(context.deviceId);
    this.hooks.closeDevicePeers(context.userId, context.deviceId, ACCESS_CLOSE_CODE, "logged out");
    this.hooks.broadcastAccountDevices(context.userId);
    this.onEvent("auth.logout", { userId: context.userId, deviceId: context.deviceId });
    this.sendJson(res, 200, { ok: true });
  }

  // ------------------------------------------------------------- password --

  private async handlePasswordForgot(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = await this.readJson(req);
    if (!json.ok) return this.sendError(res, json.status, json.code, json.message);
    const email = typeof json.body.email === "string" ? normalizeEmail(json.body.email) : "";
    if (!isValidEmail(email)) return this.sendError(res, 400, "invalid_input", "a valid email is required");
    if (this.rateLimited(req, res, email)) return;
    const user = this.store.findUserByEmail(email);
    if (user && this.mailer.enabled) {
      const issued = this.store.issueEmailToken(user.id, "reset", this.emailTtlMs);
      void this.mailer.sendPasswordResetEmail(email, { token: issued.token }).catch((error: unknown) => {
        this.onEvent("auth.forgot.mail_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }
    this.sendJson(res, 200, { ok: true });
  }

  private async handlePasswordReset(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = await this.readJson(req);
    if (!json.ok) return this.sendError(res, json.status, json.code, json.message);
    const token = typeof json.body.token === "string" ? json.body.token : "";
    const newPassword = typeof json.body.newPassword === "string" ? json.body.newPassword : "";
    if (!token) return this.sendError(res, 400, "invalid_token", "token is required");
    if (newPassword.length < 8 || newPassword.length > 128) {
      return this.sendError(res, 400, "invalid_input", "password must be 8..128 characters");
    }
    if (this.rateLimited(req, res)) return;
    const reset = this.store.resetPasswordByToken(token, newPassword);
    if (!reset.ok) return this.sendError(res, 400, "invalid_token", "reset link is invalid or expired");
    // Every device and session is gone: kick the live sockets, then broadcast
    // the (now empty) device list.
    this.hooks.closeUserPeers(reset.userId, ACCESS_CLOSE_CODE, "password reset");
    this.hooks.broadcastAccountDevices(reset.userId);
    this.onEvent("auth.password_reset", { userId: reset.userId });
    this.sendJson(res, 200, { ok: true });
  }

  // -------------------------------------------------------------- devices --

  private handleListDevices(req: IncomingMessage, res: ServerResponse): void {
    const auth = this.requireAuth(req, res);
    if (!auth) return;
    this.sendJson(res, 200, { devices: this.hooks.accountDevices(auth.userId) });
  }

  private async handleRevokeDevice(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (this.rateLimited(req, res)) return;
    const auth = this.requireAuth(req, res);
    if (!auth) return;
    const raw = pathname.slice("/v1/devices/".length);
    let deviceId = raw;
    try {
      deviceId = decodeURIComponent(raw);
    } catch {
      deviceId = raw;
    }
    if (!deviceId) return this.sendError(res, 400, "invalid_input", "deviceId is required");
    const revoked = this.store.revokeDevice(auth.userId, deviceId);
    if (!revoked) return this.sendError(res, 404, "device_not_found", "device is not registered to this account");
    this.hooks.closeDevicePeers(auth.userId, deviceId, ACCESS_CLOSE_CODE, "device revoked");
    this.hooks.broadcastAccountDevices(auth.userId);
    this.onEvent("auth.device_revoked", { userId: auth.userId, deviceId });
    this.sendJson(res, 200, { ok: true, revoked: true });
  }

  private async handleDeleteAccount(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = this.requireAuth(req, res);
    if (!auth) return;
    const json = await this.readJson(req);
    if (!json.ok) return this.sendError(res, json.status, json.code, json.message);
    const password = typeof json.body.password === "string" ? json.body.password : "";
    if (!password) return this.sendError(res, 400, "invalid_input", "password is required");
    if (this.rateLimited(req, res)) return;
    if (!this.store.verifyUserPassword(auth.userId, password)) {
      return this.sendError(res, 401, "invalid_credentials", "password is incorrect");
    }
    const user = this.store.findUserById(auth.userId);
    // Kick the sockets first: the store rows (and the user) are about to vanish.
    this.hooks.closeUserPeers(auth.userId, ACCESS_CLOSE_CODE, "account deleted");
    this.store.deleteAccount(auth.userId);
    this.hooks.broadcastAccountDevices(auth.userId);
    this.onEvent("auth.account_deleted", { userId: auth.userId, email: user?.email ? "redacted" : null });
    this.sendJson(res, 200, { ok: true });
  }
}
