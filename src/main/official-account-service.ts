/**
 * Official account service (main process).
 *
 * Owns the email+password account session used by `mode: "official"`:
 * registration, email verification, login, token refresh, device management
 * and same-account host auto-linking. Tokens live in the CredentialVault
 * (OS safeStorage), never in uiState and never in anything the renderer can
 * read. Contract: docs/official-account-contract.md.
 */
import type {
  AccountActionResult,
  AccountDevice,
  AccountEmailInput,
  AccountLoginInput,
  AccountRegisterInput,
  AccountResetPasswordInput,
  AccountState,
  AccountUser,
  AccountVerifyEmailInput,
} from "../contract/desktop.ts";
import { syncAccountPeersInPeerPlane, type AccountPeerInput } from "./peer-plane-config.ts";

/** Hosted account service used when neither the env nor uiState overrides it. */
export const DEFAULT_OFFICIAL_ACCOUNT_URL = process.env.PI_OFFICIAL_ACCOUNT_URL || "https://relay.infocloud.top";

/**
 * Vault slot for the account session. CredentialVault keys are namespaced for
 * channel secrets, so the account session gets its own vault file and uses a
 * stable slot id inside it.
 */
export const OFFICIAL_ACCOUNT_VAULT_KEY = "channel:telegram:official-account-session";

/** Minimal CredentialVault surface (structurally compatible with the real one). */
export interface AccountCredentialVault {
  get(key: string): Record<string, unknown> | null;
  set(key: string, value: Record<string, unknown>): void;
  delete(key: string): void;
}

/** Session persisted by the vault. Exactly the fields the contract names. */
export interface OfficialAccountSession {
  accessToken: string;
  refreshToken: string;
  deviceToken: string;
  apiUrl: string;
  userId: string;
  email: string;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface ApiResponse {
  status: number;
  data: unknown;
}

class ApiFailure extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = "ApiFailure";
    this.code = code;
    this.status = status;
  }
}

export interface OfficialAccountHostInfo {
  hostId?: string;
  label?: string;
  e2eePublicKey?: string;
}

export interface OfficialAccountServiceOptions {
  /** safeStorage-backed store (main passes a CredentialVault in production). */
  vault: AccountCredentialVault;
  /** Directory holding peer-plane.json. */
  dataDir: string;
  /** Current local host identity, read lazily so it follows uiState edits. */
  getHostInfo: () => OfficialAccountHostInfo;
  /** Account API URL configured in uiState (may be undefined). */
  getConfiguredApiUrl?: () => string | undefined;
  /** Push a new AccountState towards the renderer. */
  onStateChanged?: (state: AccountState) => void;
  /** Ask main to push the refreshed peer plane to the agent-host child. */
  onPeersUpdated?: () => void | Promise<void>;
  /** Injectable peer-file writer (tests). */
  syncPeers?: (directory: string, hosts: AccountPeerInput[]) => unknown;
  /** Injectable fetch (tests). */
  fetch?: FetchLike;
  defaultApiUrl?: string;
  now?: () => number;
  log?: (message: string) => void;
}

const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Strip trailing slashes and fall back to the hosted default. */
export function normalizeAccountApiUrl(apiUrl: string | undefined, fallback = DEFAULT_OFFICIAL_ACCOUNT_URL): string {
  const trimmed = (apiUrl ?? "").trim();
  if (!trimmed) return fallback.replace(/\/+$/, "");
  return trimmed.replace(/\/+$/, "");
}

/** http(s) API base URL → relay WebSocket endpoint (`wss://host/ws`). */
export function toOfficialWsUrl(apiUrl: string, fallback = DEFAULT_OFFICIAL_ACCOUNT_URL): string {
  const base = normalizeAccountApiUrl(apiUrl, fallback).replace(/\/ws$/i, "");
  const socketBase = base.replace(/^http/i, "ws").replace(/\/+$/, "");
  return `${socketBase}/ws`;
}

function normalizeEmail(value: unknown): string {
  if (typeof value !== "string") throw new ApiFailure("invalid_input", "Email is required");
  const email = value.trim().toLowerCase();
  if (email.length > 320 || !EMAIL_PATTERN.test(email)) {
    throw new ApiFailure("invalid_input", "Enter a valid email address");
  }
  return email;
}

function requirePassword(value: unknown, label = "Password"): string {
  if (typeof value !== "string" || value.length < PASSWORD_MIN || value.length > PASSWORD_MAX) {
    throw new ApiFailure("invalid_input", `${label} must be ${PASSWORD_MIN}-${PASSWORD_MAX} characters`);
  }
  return value;
}

function requireToken(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4_096) {
    throw new ApiFailure("invalid_input", "Missing verification token");
  }
  return value.trim();
}

function optionalApiUrl(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 2_048) throw new ApiFailure("invalid_input", "Invalid API URL");
  return value;
}

function apiFailure(response: ApiResponse): ApiFailure {
  const body = response.data as { error?: { code?: unknown; message?: unknown } } | undefined;
  const code = typeof body?.error?.code === "string" && body.error.code ? body.error.code : `http_${response.status}`;
  const message =
    typeof body?.error?.message === "string" && body.error.message
      ? body.error.message
      : `Account request failed (${response.status})`;
  return new ApiFailure(code, message, response.status);
}

function readSession(vault: AccountCredentialVault): OfficialAccountSession | null {
  let stored: Record<string, unknown> | null;
  try {
    stored = vault.get(OFFICIAL_ACCOUNT_VAULT_KEY);
  } catch {
    return null;
  }
  if (!stored) return null;
  const fields = ["accessToken", "refreshToken", "deviceToken", "apiUrl", "userId", "email"] as const;
  for (const field of fields) {
    if (typeof stored[field] !== "string" || !(stored[field] as string)) return null;
  }
  return {
    accessToken: stored.accessToken as string,
    refreshToken: stored.refreshToken as string,
    deviceToken: stored.deviceToken as string,
    apiUrl: stored.apiUrl as string,
    userId: stored.userId as string,
    email: stored.email as string,
  };
}

export class OfficialAccountService {
  private session: OfficialAccountSession | null;
  private devices: AccountDevice[] = [];
  private pendingEmail: string | undefined;
  private lastError: string | undefined;
  private readonly options: OfficialAccountServiceOptions;
  private readonly fetchImpl: FetchLike;
  private readonly defaultApiUrl: string;

  constructor(options: OfficialAccountServiceOptions) {
    this.options = options;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.defaultApiUrl = normalizeAccountApiUrl(options.defaultApiUrl);
    this.session = readSession(options.vault);
  }

  // ---------------------------------------------------------------------------
  // State surface
  // ---------------------------------------------------------------------------

  getState(): AccountState {
    return this.buildState();
  }

  /** Device token for the host-bound gateway config (never renderer-bound). */
  getDeviceToken(): string | undefined {
    return this.session?.deviceToken;
  }

  getSession(): OfficialAccountSession | null {
    return this.session ? { ...this.session } : null;
  }

  isLoggedIn(): boolean {
    return this.session !== null;
  }

  /** Start-up reconciliation: logged in but no device list until we ask. */
  async refreshOnStartup(): Promise<void> {
    if (!this.session) return;
    await this.refreshDevices();
  }

  // ---------------------------------------------------------------------------
  // Account lifecycle
  // ---------------------------------------------------------------------------

  async register(input: AccountRegisterInput): Promise<AccountActionResult> {
    try {
      const email = normalizeEmail(input?.email);
      const password = requirePassword(input?.password);
      const apiUrl = this.resolveApiUrl(optionalApiUrl(input?.apiUrl));
      await this.request("/v1/auth/register", {
        body: { email, password },
        apiUrl,
        auth: false,
      });
      this.pendingEmail = email;
      this.lastError = undefined;
      this.options.log?.(`account register pending verification email=${email}`);
      return this.success();
    } catch (error) {
      return this.failure(error);
    }
  }

  async verifyEmail(input: AccountVerifyEmailInput): Promise<AccountActionResult> {
    try {
      const token = requireToken(input?.token);
      const apiUrl = this.resolveApiUrl(optionalApiUrl(input?.apiUrl));
      await this.request("/v1/auth/verify-email", { body: { token }, apiUrl, auth: false });
      this.pendingEmail = undefined;
      this.lastError = undefined;
      if (this.session) await this.refreshDevices();
      return this.success();
    } catch (error) {
      return this.failure(error);
    }
  }

  async resendVerification(input: AccountEmailInput): Promise<AccountActionResult> {
    try {
      const email = normalizeEmail(input?.email);
      const apiUrl = this.resolveApiUrl(optionalApiUrl(input?.apiUrl));
      await this.request("/v1/auth/resend-verification", { body: { email }, apiUrl, auth: false });
      this.pendingEmail = email;
      this.options.log?.("account verification email re-requested");
      return this.success();
    } catch (error) {
      return this.failure(error);
    }
  }

  async login(input: AccountLoginInput): Promise<AccountActionResult> {
    try {
      const email = normalizeEmail(input?.email);
      const password = requirePassword(input?.password);
      const apiUrl = this.resolveApiUrl(optionalApiUrl(input?.apiUrl));
      const host = this.options.getHostInfo();
      if (!host.hostId) throw new ApiFailure("host_unavailable", "This computer has no host identity yet");
      const body = await this.request<{
        user?: unknown;
        accessToken?: unknown;
        refreshToken?: unknown;
        deviceToken?: unknown;
        devices?: unknown;
      }>("/v1/auth/login", {
        body: {
          email,
          password,
          deviceId: host.hostId,
          role: "host",
          ...(host.label ? { label: host.label } : {}),
          ...(host.e2eePublicKey ? { e2eePub: host.e2eePublicKey } : {}),
        },
        apiUrl,
        auth: false,
      });
      if (
        typeof body?.accessToken !== "string" ||
        typeof body?.refreshToken !== "string" ||
        typeof body?.deviceToken !== "string"
      ) {
        throw new ApiFailure("invalid_response", "The account service returned an incomplete session");
      }
      const user = body.user as { id?: unknown; email?: unknown } | undefined;
      const session: OfficialAccountSession = {
        accessToken: body.accessToken,
        refreshToken: body.refreshToken,
        deviceToken: body.deviceToken,
        apiUrl,
        userId: typeof user?.id === "string" && user.id ? user.id : "",
        email: typeof user?.email === "string" && user.email ? user.email : email,
      };
      if (!session.userId) throw new ApiFailure("invalid_response", "The account service returned no user id");
      this.setSession(session);
      this.devices = this.parseDevices(body.devices);
      this.pendingEmail = undefined;
      this.lastError = undefined;
      this.options.log?.(`account login ok user=${session.userId} devices=${this.devices.length}`);
      await this.syncPeersFromDevices();
      return this.success();
    } catch (error) {
      if (error instanceof ApiFailure && error.code === "email_not_verified") {
        this.pendingEmail = normalizeEmailSafe(input?.email);
        this.lastError = undefined;
        const state = this.buildState();
        this.emit(state);
        return { ok: false, code: error.code, message: error.message, state };
      }
      return this.failure(error);
    }
  }

  async logout(): Promise<AccountActionResult> {
    try {
      if (this.session) {
        try {
          await this.request("/v1/auth/logout", { method: "POST", body: {}, apiUrl: this.session.apiUrl, auth: true });
        } catch (error) {
          // A revoked/expired session must still log out locally.
          this.options.log?.(
            `account logout server call failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      this.clearSession();
      this.devices = [];
      this.pendingEmail = undefined;
      this.lastError = undefined;
      await this.syncPeers([]);
      return this.success();
    } catch (error) {
      return this.failure(error);
    }
  }

  async forgotPassword(input: AccountEmailInput): Promise<AccountActionResult> {
    try {
      const email = normalizeEmail(input?.email);
      const apiUrl = this.resolveApiUrl(optionalApiUrl(input?.apiUrl));
      await this.request("/v1/auth/password/forgot", { body: { email }, apiUrl, auth: false });
      this.lastError = undefined;
      return this.success();
    } catch (error) {
      return this.failure(error);
    }
  }

  async resetPassword(input: AccountResetPasswordInput): Promise<AccountActionResult> {
    try {
      const token = requireToken(input?.token);
      const newPassword = requirePassword(input?.newPassword, "New password");
      const apiUrl = this.resolveApiUrl(optionalApiUrl(input?.apiUrl) ?? this.session?.apiUrl);
      await this.request("/v1/auth/password/reset", { body: { token, newPassword }, apiUrl, auth: false });
      // The server revokes every device and session on a password reset.
      this.clearSession();
      this.devices = [];
      this.pendingEmail = undefined;
      this.lastError = undefined;
      await this.syncPeers([]);
      return this.success();
    } catch (error) {
      return this.failure(error);
    }
  }

  async refreshDevices(): Promise<AccountActionResult> {
    try {
      if (!this.session) throw new ApiFailure("not_logged_in", "Sign in to manage devices");
      const body = await this.request<{ devices?: unknown }>("/v1/devices", {
        method: "GET",
        apiUrl: this.session.apiUrl,
        auth: true,
      });
      this.devices = this.parseDevices(body?.devices);
      this.lastError = undefined;
      await this.syncPeersFromDevices();
      return this.success();
    } catch (error) {
      return this.failure(error);
    }
  }

  async removeDevice(deviceId: string): Promise<AccountActionResult> {
    try {
      if (!this.session) throw new ApiFailure("not_logged_in", "Sign in to manage devices");
      if (typeof deviceId !== "string" || !deviceId.trim() || deviceId.length > 128) {
        throw new ApiFailure("invalid_input", "Invalid device id");
      }
      await this.request(`/v1/devices/${encodeURIComponent(deviceId.trim())}`, {
        method: "DELETE",
        apiUrl: this.session.apiUrl,
        auth: true,
      });
      const body = await this.request<{ devices?: unknown }>("/v1/devices", {
        method: "GET",
        apiUrl: this.session.apiUrl,
        auth: true,
      });
      this.devices = this.parseDevices(body?.devices);
      this.lastError = undefined;
      await this.syncPeersFromDevices();
      return this.success();
    } catch (error) {
      return this.failure(error);
    }
  }

  async deleteAccount(password: string): Promise<AccountActionResult> {
    try {
      if (!this.session) throw new ApiFailure("not_logged_in", "Sign in to delete the account");
      const body = requirePassword(password);
      await this.request("/v1/account", {
        method: "DELETE",
        body: { password: body },
        apiUrl: this.session.apiUrl,
        auth: true,
      });
      this.clearSession();
      this.devices = [];
      this.pendingEmail = undefined;
      this.lastError = undefined;
      await this.syncPeers([]);
      return this.success();
    } catch (error) {
      return this.failure(error);
    }
  }

  // ---------------------------------------------------------------------------
  // Relay-driven events (forwarded from the agent-host gateway)
  // ---------------------------------------------------------------------------

  /** Terminal 4003 from the relay: the token is dead, stop believing it. */
  async handleAuthRevoked(reason: string): Promise<void> {
    const message = typeof reason === "string" && reason.trim() ? reason.trim() : "account auth failed";
    this.options.log?.(`account auth revoked: ${message}`);
    const hadSession = this.session !== null;
    this.clearSession();
    this.devices = [];
    this.lastError = message;
    if (hadSession) await this.syncPeers([]);
    this.emit(this.buildState());
  }

  /** `account.devices.changed` push: refresh the list and the same-account peers. */
  async handleDevicesChanged(devices: unknown): Promise<void> {
    if (!this.session || !Array.isArray(devices)) return;
    this.devices = this.parseDevices(devices);
    try {
      await this.syncPeersFromDevices();
    } catch (error) {
      this.options.log?.(`account device sync failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.emit(this.buildState());
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private buildState(): AccountState {
    const hostId = this.options.getHostInfo().hostId;
    const devices = this.devices.map((device) => ({
      ...device,
      ...(hostId && device.deviceId === hostId ? { isCurrentDevice: true } : {}),
    }));
    if (!this.session) {
      const status: AccountState["status"] = this.lastError
        ? "error"
        : this.pendingEmail
          ? "needs_verification"
          : "logged_out";
      return {
        status,
        apiUrl: this.resolveApiUrl(this.options.getConfiguredApiUrl?.()),
        ...(this.pendingEmail ? { pendingEmail: this.pendingEmail } : {}),
        devices,
        ...(this.lastError ? { lastError: this.lastError } : {}),
      };
    }
    const user: AccountUser = {
      id: this.session.userId,
      email: this.session.email,
      emailVerified: true,
      createdAt: 0,
    };
    return {
      status: "logged_in",
      apiUrl: this.session.apiUrl,
      user,
      devices,
      ...(this.pendingEmail ? { pendingEmail: this.pendingEmail } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private success(): AccountActionResult {
    this.lastError = undefined;
    const state = this.buildState();
    this.emit(state);
    return { ok: true, state };
  }

  private failure(error: unknown): AccountActionResult {
    const failure =
      error instanceof ApiFailure
        ? error
        : new ApiFailure(
            "network_error",
            error instanceof Error ? error.message : "The account service is unreachable",
          );
    this.lastError = failure.message;
    const state = this.buildState();
    this.emit(state);
    return { ok: false, code: failure.code, message: failure.message, state };
  }

  private emit(state: AccountState): void {
    try {
      this.options.onStateChanged?.(state);
    } catch {
      /* renderer delivery is best-effort */
    }
  }

  private setSession(session: OfficialAccountSession): void {
    this.options.vault.set(OFFICIAL_ACCOUNT_VAULT_KEY, { ...session });
    this.session = session;
  }

  private clearSession(): void {
    this.session = null;
    try {
      this.options.vault.delete(OFFICIAL_ACCOUNT_VAULT_KEY);
    } catch (error) {
      this.options.log?.(`account session erase failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private resolveApiUrl(apiUrl: string | undefined): string {
    if (apiUrl) return normalizeAccountApiUrl(apiUrl, this.defaultApiUrl);
    if (this.session?.apiUrl) return this.session.apiUrl;
    return normalizeAccountApiUrl(this.options.getConfiguredApiUrl?.(), this.defaultApiUrl);
  }

  private parseDevices(value: unknown): AccountDevice[] {
    if (!Array.isArray(value)) return [];
    const devices: AccountDevice[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.deviceId !== "string" || !record.deviceId) continue;
      const role = record.role === "host" || record.role === "device" ? record.role : undefined;
      if (!role) continue;
      devices.push({
        deviceId: record.deviceId,
        role,
        ...(typeof record.label === "string" && record.label ? { label: record.label } : {}),
        ...(typeof record.e2eePublicKey === "string" && record.e2eePublicKey
          ? { e2eePublicKey: record.e2eePublicKey }
          : {}),
        online: record.online === true,
        ...(typeof record.lastSeenAt === "number" && Number.isFinite(record.lastSeenAt)
          ? { lastSeenAt: record.lastSeenAt }
          : {}),
        createdAt: typeof record.createdAt === "number" && Number.isFinite(record.createdAt) ? record.createdAt : 0,
      });
    }
    return devices;
  }

  private async syncPeersFromDevices(): Promise<void> {
    const selfHostId = this.options.getHostInfo().hostId;
    const hosts: AccountPeerInput[] = this.devices.flatMap((device) => {
      if (device.role !== "host" || !device.e2eePublicKey) return [];
      if (selfHostId && device.deviceId === selfHostId) return [];
      return [
        {
          hostId: device.deviceId,
          e2eePublicKey: device.e2eePublicKey,
          ...(device.label ? { label: device.label } : {}),
        },
      ];
    });
    await this.syncPeers(hosts);
  }

  private async syncPeers(hosts: AccountPeerInput[]): Promise<void> {
    try {
      (this.options.syncPeers ?? syncAccountPeersInPeerPlane)(this.options.dataDir, hosts);
    } catch (error) {
      this.options.log?.(`account peer sync failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    try {
      await this.options.onPeersUpdated?.();
    } catch (error) {
      this.options.log?.(`account peer push failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async request<T>(
    pathname: string,
    options: { method?: string; body?: unknown; apiUrl: string; auth: boolean; retry?: boolean },
  ): Promise<T> {
    const method = options.method ?? "POST";
    const token = options.auth ? (this.session?.accessToken ?? undefined) : undefined;
    let response = await this.send(options.apiUrl, pathname, method, token, options.body);
    if (
      response.status === 401 &&
      options.auth &&
      options.retry !== false &&
      (await this.refreshTokens(options.apiUrl))
    ) {
      response = await this.send(options.apiUrl, pathname, method, this.session?.accessToken, options.body);
    }
    if (response.status >= 400) throw apiFailure(response);
    return response.data as T;
  }

  private async send(
    apiUrl: string,
    pathname: string,
    method: string,
    token: string | undefined,
    body: unknown,
  ): Promise<ApiResponse> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${apiUrl}${pathname}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      throw new ApiFailure(
        "network_error",
        error instanceof Error ? error.message : "The account service is unreachable",
      );
    }
    const text = await response.text();
    let data: unknown;
    try {
      data = text ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      data = undefined;
    }
    return { status: response.status, data };
  }

  /** Rotate the refresh token. A rejected refresh logs the device out. */
  private async refreshTokens(apiUrl: string): Promise<boolean> {
    const session = this.session;
    if (!session?.refreshToken) return false;
    let response: ApiResponse;
    try {
      response = await this.send(apiUrl, "/v1/auth/refresh", "POST", undefined, {
        refreshToken: session.refreshToken,
      });
    } catch (error) {
      this.options.log?.(`account refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (response.status >= 400) {
      await this.handleAuthRevoked("session expired");
      return false;
    }
    const body = response.data as
      { accessToken?: unknown; refreshToken?: unknown; user?: { id?: unknown; email?: unknown } } | undefined;
    if (typeof body?.accessToken !== "string" || typeof body.refreshToken !== "string") return false;
    const user = body.user;
    const next: OfficialAccountSession = {
      ...session,
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      ...(typeof user?.id === "string" && user.id ? { userId: user.id } : {}),
      ...(typeof user?.email === "string" && user.email ? { email: user.email } : {}),
    };
    try {
      this.setSession(next);
    } catch (error) {
      this.options.log?.(`account session persist failed: ${error instanceof Error ? error.message : String(error)}`);
      this.session = next;
    }
    return true;
  }
}

function normalizeEmailSafe(value: unknown): string | undefined {
  try {
    return normalizeEmail(value);
  } catch {
    return undefined;
  }
}

export function createOfficialAccountService(options: OfficialAccountServiceOptions): OfficialAccountService {
  return new OfficialAccountService(options);
}
