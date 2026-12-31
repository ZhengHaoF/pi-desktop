import { randomUUID } from "node:crypto";
import type {
  ComputerUseCapabilityLease,
  ComputerUseCapabilitySnapshot,
  ComputerUsePermission,
  ComputerUseSettings,
  ComputerUseSource,
} from "../../contract/computer-use.ts";
import { DesktopControlError } from "./desktop-error.ts";

const PERMISSION_RANK: Record<ComputerUsePermission, number> = { none: 0, read: 1, interact: 2 };
const DEFAULT_GRANT_TTL_MS = 8 * 60 * 60 * 1_000;
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1_000;

type SessionGrant = {
  sessionId: string;
  permission: Exclude<ComputerUsePermission, "none">;
  source: ComputerUseSource;
  expiresAt: number;
};

export interface DesktopPolicyEngineOptions {
  now?: () => number;
  createId?: () => string;
  grantTtlMs?: number;
  leaseTtlMs?: number;
}

export class DesktopPolicyEngine {
  private revision = 0;
  private settings: ComputerUseSettings;
  private readonly grants = new Map<string, SessionGrant>();
  private readonly leases = new Map<string, ComputerUseCapabilityLease>();
  private readonly listeners = new Set<(snapshot: ComputerUseCapabilitySnapshot) => void>();
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly grantTtlMs: number;
  private readonly leaseTtlMs: number;
  private ready: boolean;

  constructor(settings: ComputerUseSettings, ready: boolean, options: DesktopPolicyEngineOptions = {}) {
    this.settings = structuredClone(settings);
    this.ready = ready;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
    this.grantTtlMs = options.grantTtlMs ?? DEFAULT_GRANT_TTL_MS;
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  }

  subscribe(listener: (snapshot: ComputerUseCapabilitySnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => this.listeners.delete(listener);
  }

  getSettings(): ComputerUseSettings {
    return structuredClone(this.settings);
  }

  update(settings: ComputerUseSettings, ready: boolean): ComputerUseCapabilitySnapshot {
    this.settings = structuredClone(settings);
    this.ready = ready;
    if (!settings.enabled || !ready) this.grants.clear();
    this.bumpRevision();
    return this.getSnapshot();
  }

  grantSession(
    sessionId: string,
    permission: Exclude<ComputerUsePermission, "none">,
    source: ComputerUseSource,
  ): ComputerUseCapabilityLease {
    const normalized = validateSessionId(sessionId);
    if (!this.settings.enabled) throw new DesktopControlError("COMPUTER_USE_DISABLED", "Computer Use is disabled");
    if (!this.ready) throw new DesktopControlError("CAPABILITY_DISABLED", "Computer Use is not ready on this platform");
    if (source !== "local") throw new DesktopControlError("CAPABILITY_DISABLED", "Computer Use is local-only");
    const ttl = Math.max(1_000, Math.min(this.grantTtlMs, this.grantTtlMs));
    this.grants.set(normalized, {
      sessionId: normalized,
      permission,
      source,
      expiresAt: this.now() + ttl,
    });
    this.bumpRevision();
    return this.issueLease(normalized);
  }

  revokeSession(sessionId: string): ComputerUseCapabilitySnapshot {
    const normalized = validateSessionId(sessionId);
    this.grants.delete(normalized);
    for (const [id, lease] of this.leases) {
      if (lease.sessionId === normalized) this.leases.delete(id);
    }
    this.bumpRevision();
    return this.getSnapshot();
  }

  revokeAll(): ComputerUseCapabilitySnapshot {
    this.grants.clear();
    this.bumpRevision();
    return this.getSnapshot();
  }

  issueLease(sessionId: string): ComputerUseCapabilityLease {
    this.pruneExpired();
    const normalized = validateSessionId(sessionId);
    const grant = this.grants.get(normalized);
    if (!grant) throw new DesktopControlError("CAPABILITY_DISABLED", "This session has no Computer Use permission");
    const lease: ComputerUseCapabilityLease = {
      id: this.createId(),
      sessionId: normalized,
      permission: grant.permission,
      policyRevision: this.revision,
      expiresAt: Math.min(grant.expiresAt, this.now() + this.leaseTtlMs),
    };
    this.leases.set(lease.id, lease);
    return structuredClone(lease);
  }

  getLeaseForSession(sessionId: string): ComputerUseCapabilityLease | undefined {
    this.pruneExpired();
    const normalized = validateSessionId(sessionId);
    const lease = [...this.leases.values()]
      .filter((candidate) => candidate.sessionId === normalized && candidate.policyRevision === this.revision)
      .sort((left, right) => right.expiresAt - left.expiresAt)[0];
    return lease ? structuredClone(lease) : undefined;
  }

  assertRequest(
    context: { sessionId: string; capabilityLeaseId: string; policyRevision: number; requestId: string },
    required: Exclude<ComputerUsePermission, "none">,
  ): ComputerUseCapabilityLease {
    this.pruneExpired();
    if (!this.settings.enabled) throw new DesktopControlError("COMPUTER_USE_DISABLED", "Computer Use is disabled");
    if (!this.ready) throw new DesktopControlError("CAPABILITY_DISABLED", "Computer Use is not ready on this platform");
    if (!context.requestId || context.requestId.length > 256 || /[\0\r\n]/u.test(context.requestId)) {
      throw new DesktopControlError("INVALID_REQUEST", "Computer Use requestId is invalid");
    }
    if (context.policyRevision !== this.revision) {
      throw new DesktopControlError("POLICY_REVISION_MISMATCH", "Computer Use policy changed; refresh capabilities", {
        retryable: true,
      });
    }
    const lease = this.leases.get(context.capabilityLeaseId);
    if (!lease || lease.expiresAt <= this.now()) {
      throw new DesktopControlError("CAPABILITY_LEASE_EXPIRED", "Computer Use capability lease expired", {
        retryable: true,
      });
    }
    if (lease.policyRevision !== this.revision || lease.sessionId !== context.sessionId) {
      throw new DesktopControlError("CAPABILITY_LEASE_EXPIRED", "Computer Use capability lease is no longer valid", {
        retryable: true,
      });
    }
    if (PERMISSION_RANK[lease.permission] < PERMISSION_RANK[required]) {
      throw new DesktopControlError("CAPABILITY_DISABLED", `Computer Use ${required} permission is required`);
    }
    return structuredClone(lease);
  }

  getSnapshot(): ComputerUseCapabilitySnapshot {
    this.pruneExpired();
    const sessionPermissions: Record<string, Exclude<ComputerUsePermission, "none">> = {};
    for (const [sessionId, grant] of this.grants) sessionPermissions[sessionId] = grant.permission;
    return {
      revision: this.revision,
      enabled: this.settings.enabled,
      mode: this.settings.mode,
      ready: this.ready,
      sessionPermissions,
      generatedAt: this.now(),
    };
  }

  private bumpRevision(): void {
    this.revision += 1;
    this.leases.clear();
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [sessionId, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(sessionId);
    }
    for (const [id, lease] of this.leases) {
      if (lease.expiresAt <= now) this.leases.delete(id);
    }
  }
}

function validateSessionId(sessionId: string): string {
  const normalized = sessionId.trim();
  if (!normalized || normalized.length > 256 || /[\0\r\n]/u.test(normalized)) {
    throw new DesktopControlError("INVALID_REQUEST", "Computer Use sessionId is invalid");
  }
  return normalized;
}
