import { randomUUID } from "node:crypto";
import type {
  BrowserAgentAuthorizationDecision,
  BrowserAgentAuthorizationRequest,
  BrowserPermissionLevel,
  BrowserPersistentDefaultPermission,
} from "../../contract/browser.ts";
import { BrowserError } from "./browser-error.ts";

const RANK: Record<BrowserPermissionLevel | "ask" | "deny" | "auto" | "full-trust", number> = {
  ask: 0,
  deny: 0,
  none: 0,
  read: 1,
  interact: 2,
  auto: 2,
  advanced: 3,
  "full-trust": 3,
};
const DEFAULT_MAX_DENIED_COOLDOWNS = 1_024;
/** A decision arriving this long after expiry is dropped; earlier ones are honored. */
const DEFAULT_RESPONSE_GRACE_MS = 120_000;
const MAX_EXPIRED_RECORDS = 64;

type RequiredPermission = "read" | "interact" | "advanced";
type ResolveOutcome = "denied" | "allowed-session" | "persistent-policy" | "timeout" | "cancelled";
type Pending = {
  request: BrowserAgentAuthorizationRequest;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
type ExpiredRequest = {
  request: BrowserAgentAuthorizationRequest;
  /** Clock value at which the request expired (its `expiresAt`). */
  expiredAt: number;
};

export interface BrowserAuthorizationCoordinatorOptions {
  /** Global default permission from automation.defaultPermission. */
  getDefaultPermission: () => BrowserPersistentDefaultPermission;
  isRendererAvailable: () => boolean;
  grant: (
    sessionId: string,
    permission: RequiredPermission,
    source: "local" | "channel",
    grantSource: "user-prompt" | "persistent-policy",
  ) => void;
  emitRequest: (request: BrowserAgentAuthorizationRequest) => void;
  emitResolved: (requestId: string, outcome: ResolveOutcome) => void;
  now?: () => number;
  createId?: () => string;
  timeoutMs?: number;
  denyCooldownMs?: number;
  maxDeniedCooldowns?: number;
  responseGraceMs?: number;
}

export class BrowserAuthorizationCoordinator {
  private readonly pendingBySession = new Map<string, Pending>();
  private readonly pendingById = new Map<string, Pending>();
  private readonly queue: Pending[] = [];
  private active: Pending | null = null;
  private readonly deniedUntil = new Map<string, number>();
  /** Timed-out requests whose decisions are still honored inside the grace window. */
  private readonly recentlyExpired = new Map<string, ExpiredRequest>();
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly timeoutMs: number;
  private readonly denyCooldownMs: number;
  private readonly maxDeniedCooldowns: number;
  private readonly responseGraceMs: number;
  private readonly options: BrowserAuthorizationCoordinatorOptions;

  constructor(options: BrowserAuthorizationCoordinatorOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.denyCooldownMs = options.denyCooldownMs ?? 2_000;
    this.maxDeniedCooldowns = Math.max(1, options.maxDeniedCooldowns ?? DEFAULT_MAX_DENIED_COOLDOWNS);
    this.responseGraceMs = options.responseGraceMs ?? DEFAULT_RESPONSE_GRACE_MS;
  }

  async request(
    sessionId: string,
    source: "local" | "channel",
    minimumPermission: RequiredPermission,
    targetMethod?: string,
  ): Promise<void> {
    const policyOutcome = this.evaluatePersistentPolicy(source, minimumPermission);
    if (policyOutcome.decision === "deny") {
      throw new BrowserError("USER_DENIED", "Browser access is denied by the persistent policy");
    }
    if (policyOutcome.decision === "allow") {
      this.options.grant(sessionId, policyOutcome.grantedPermission, source, "persistent-policy");
      return;
    }
    const now = this.now();
    this.pruneDeniedUntil(now);
    if ((this.deniedUntil.get(sessionId) ?? 0) > now) {
      throw new BrowserError("USER_DENIED", "Browser access was recently denied");
    }
    if (!this.options.isRendererAvailable()) {
      throw new BrowserError("CAPABILITY_DISABLED", "The local authorization UI is unavailable");
    }

    const existing = this.pendingBySession.get(sessionId);
    if (existing) {
      if (RANK[existing.request.minimumPermission] >= RANK[minimumPermission]) {
        await existing.promise;
        return;
      }
      try {
        await existing.promise;
      } catch {
        // A higher-tier request is independently evaluated after the current
        // dialog resolves; it never stacks a second dialog.
      }
      return this.request(sessionId, source, minimumPermission, targetMethod);
    }

    const createdAt = this.now();
    const request: BrowserAgentAuthorizationRequest = {
      id: this.createId(),
      sessionId,
      source,
      methodCategory: minimumPermission,
      minimumPermission,
      ...(targetMethod ? { targetMethod } : {}),
      createdAt,
      expiresAt: createdAt + this.timeoutMs,
    };
    let resolvePromise!: () => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const pending: Pending = {
      request,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      timer: setTimeout(() => {
        this.finish(pending, "timeout", new BrowserError("AUTHORIZATION_TIMEOUT", "Browser authorization timed out"));
      }, this.timeoutMs),
    };
    this.pendingBySession.set(sessionId, pending);
    this.pendingById.set(request.id, pending);
    if (this.active) this.queue.push(pending);
    else this.activate(pending);
    return promise;
  }

  recheckPolicy(): void {
    for (const pending of [...this.pendingById.values()]) {
      const outcome = this.evaluatePersistentPolicy(pending.request.source, pending.request.minimumPermission);
      if (outcome.decision === "deny") {
        this.recordDenial(pending.request.sessionId);
        this.finish(
          pending,
          "denied",
          new BrowserError("USER_DENIED", "Browser access is denied by the persistent policy"),
        );
      } else if (outcome.decision === "allow") {
        try {
          this.grantAndFinish(pending, outcome.grantedPermission, "persistent-policy", "persistent-policy");
        } catch {
          // grantAndFinish settles and rejects the pending caller when grant fails.
        }
      }
    }
  }

  respond(requestId: string, decision: BrowserAgentAuthorizationDecision): void {
    if (decision !== "deny" && decision !== "allow-session") {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser authorization decision is invalid");
    }
    const pending = this.pendingById.get(requestId);
    if (pending && pending.request.expiresAt > this.now()) {
      this.resolveDecision(pending, decision);
      return;
    }
    if (pending) {
      // Expiry raced the decision and the timer has not fired yet: honor the
      // click inside the grace window and resolve the waiting caller.
      if (this.now() - pending.request.expiresAt > this.responseGraceMs) {
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser authorization request is stale");
      }
      this.resolveDecision(pending, decision);
      return;
    }
    // A decision for a request that already timed out: while the grace window
    // is open the user's click is honored instead of silently dropped — the
    // grant persists, so the agent's next attempt passes the lease check.
    const expired = this.recentlyExpired.get(requestId);
    if (!expired || this.now() - expired.expiredAt > this.responseGraceMs) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser authorization request is stale");
    }
    this.recentlyExpired.delete(requestId);
    this.options.emitResolved(requestId, decision === "deny" ? "denied" : "allowed-session");
    if (decision === "deny") {
      this.recordDenial(expired.request.sessionId);
      return;
    }
    this.options.grant(
      expired.request.sessionId,
      expired.request.minimumPermission,
      expired.request.source,
      "user-prompt",
    );
  }

  cancelSession(sessionId: string): void {
    const pending = this.pendingBySession.get(sessionId);
    if (pending) {
      this.finish(pending, "cancelled", new BrowserError("CAPABILITY_DISABLED", "Browser authorization was cancelled"));
    }
    this.deniedUntil.delete(sessionId);
    for (const [requestId, expired] of this.recentlyExpired) {
      if (expired.request.sessionId === sessionId) this.recentlyExpired.delete(requestId);
    }
  }

  cancelAll(): void {
    const active = this.active;
    for (const pending of [...this.pendingById.values()].filter((candidate) => candidate !== active)) {
      this.finish(pending, "cancelled", new BrowserError("CAPABILITY_DISABLED", "Browser authorization was cancelled"));
    }
    if (active) {
      this.finish(active, "cancelled", new BrowserError("CAPABILITY_DISABLED", "Browser authorization was cancelled"));
    }
    this.deniedUntil.clear();
    this.recentlyExpired.clear();
  }

  listPending(): BrowserAgentAuthorizationRequest[] {
    return [...this.pendingById.values()].map(({ request }) => structuredClone(request));
  }

  private finish(pending: Pending, outcome: ResolveOutcome, error?: Error): void {
    if (!this.pendingById.has(pending.request.id)) return;
    clearTimeout(pending.timer);
    this.pendingById.delete(pending.request.id);
    const queueIndex = this.queue.indexOf(pending);
    if (queueIndex >= 0) this.queue.splice(queueIndex, 1);
    if (this.pendingBySession.get(pending.request.sessionId) === pending) {
      this.pendingBySession.delete(pending.request.sessionId);
    }
    if (this.active === pending) this.active = null;
    if (outcome === "timeout") this.rememberExpired(pending.request);
    this.options.emitResolved(pending.request.id, outcome);
    if (error) pending.reject(error);
    else pending.resolve();
    if (!this.active) {
      const next = this.queue.shift();
      if (next && this.pendingById.has(next.request.id)) this.activate(next);
    }
  }

  /** Apply one decision to a live pending request (allow grants, deny records cooldown). */
  private resolveDecision(pending: Pending, decision: BrowserAgentAuthorizationDecision): void {
    if (decision === "deny") {
      this.recordDenial(pending.request.sessionId);
      this.finish(pending, "denied", new BrowserError("USER_DENIED", "The user denied Browser access"));
      return;
    }
    this.grantAndFinish(pending, pending.request.minimumPermission, "user-prompt", "allowed-session");
  }

  private evaluatePersistentPolicy(
    source: "local" | "channel",
    minimumPermission: RequiredPermission,
  ): { decision: "ask" } | { decision: "deny" } | { decision: "allow"; grantedPermission: RequiredPermission } {
    const persistent = this.options.getDefaultPermission();
    if (persistent === "deny") return { decision: "deny" };
    const effectivePersistent: BrowserPersistentDefaultPermission =
      source === "channel" && (persistent === "auto" || persistent === "full-trust") ? "ask" : persistent;
    if (effectivePersistent !== "ask" && RANK[effectivePersistent] >= RANK[minimumPermission]) {
      const grantedPermission: RequiredPermission =
        effectivePersistent === "full-trust"
          ? "advanced"
          : effectivePersistent === "auto" && minimumPermission === "read"
            ? "interact"
            : minimumPermission;
      return { decision: "allow", grantedPermission };
    }
    return { decision: "ask" };
  }

  private rememberExpired(request: BrowserAgentAuthorizationRequest): void {
    this.pruneExpiredRequests();
    this.recentlyExpired.set(request.id, { request, expiredAt: request.expiresAt });
    while (this.recentlyExpired.size > MAX_EXPIRED_RECORDS) {
      const oldest = this.recentlyExpired.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.recentlyExpired.delete(oldest);
    }
  }

  private pruneExpiredRequests(): void {
    const now = this.now();
    for (const [requestId, expired] of this.recentlyExpired) {
      if (now - expired.expiredAt > this.responseGraceMs) this.recentlyExpired.delete(requestId);
    }
  }

  private grantAndFinish(
    pending: Pending,
    grantedPermission: RequiredPermission,
    grantSource: "user-prompt" | "persistent-policy",
    outcome: "allowed-session" | "persistent-policy",
  ): void {
    try {
      this.options.grant(pending.request.sessionId, grantedPermission, pending.request.source, grantSource);
    } catch (error) {
      const failure =
        error instanceof Error
          ? error
          : new BrowserError("CAPABILITY_DISABLED", "Browser authorization grant failed", { cause: error });
      this.finish(pending, "denied", failure);
      throw failure;
    }
    this.finish(pending, outcome);
  }

  private activate(pending: Pending): void {
    this.active = pending;
    this.options.emitRequest(structuredClone(pending.request));
  }

  private recordDenial(sessionId: string): void {
    const now = this.now();
    this.pruneDeniedUntil(now);
    this.deniedUntil.delete(sessionId);
    while (this.deniedUntil.size >= this.maxDeniedCooldowns) {
      const oldestSessionId = this.deniedUntil.keys().next().value as string | undefined;
      if (oldestSessionId === undefined) break;
      this.deniedUntil.delete(oldestSessionId);
    }
    this.deniedUntil.set(sessionId, now + this.denyCooldownMs);
  }

  private pruneDeniedUntil(now: number): void {
    for (const [sessionId, expiresAt] of this.deniedUntil) {
      if (expiresAt <= now) this.deniedUntil.delete(sessionId);
    }
  }
}
