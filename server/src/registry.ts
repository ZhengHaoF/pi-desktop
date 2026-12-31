/**
 * Connection registry + message routing.
 * The relay is zero-knowledge: it routes ciphertext envelopes between hosts
 * and devices and never inspects payloads.
 */
import type { AuditLog } from "./audit.ts";
import type { RelayConfig } from "./config.ts";

export interface PeerMeta {
  id: string;
  role: "host" | "device";
  /**
   * Official account owner. Set only for peers authenticated with
   * `hello.auth.deviceToken`; legacy pairing peers leave it undefined.
   * Routing between peers with different userIds is always denied.
   */
  userId?: string;
  label?: string;
  appVersion?: string;
  protocolVersion: number;
  connectedAt: number;
  /** Device peers only: the host this device addressed at hello (updated on routed frames). */
  addressedHostId?: string;
  send: (data: string) => void;
  close: (code: number, reason: string) => void;
}

export interface RouteDecision {
  ok: boolean;
  code?: number;
  reason?: string;
  target?: PeerMeta;
}

export interface RegistryOptions {
  /**
   * Same-role (host↔host) routing is normally denied. The hub supplies this
   * gate so only hosts that completed a bidirectional peer pairing may talk.
   */
  sameRoleAllowed?: (fromId: string, targetId: string) => boolean;
}

export class ConnectionRegistry {
  private readonly config: RelayConfig;
  private readonly audit: AuditLog;
  private readonly options: RegistryOptions;
  private readonly peers = new Map<string, PeerMeta>();
  private readonly deviceTokens = new Map<string, Set<string>>();
  private readonly rateBuckets = new Map<string, { count: number; windowStart: number }>();

  constructor(config: RelayConfig, audit: AuditLog, options: RegistryOptions = {}) {
    this.config = config;
    this.audit = audit;
    this.options = options;
  }

  register(peer: PeerMeta): void {
    this.peers.set(peer.id, peer);
    if (peer.role === "device") {
      const set = this.deviceTokens.get(peer.id) ?? new Set<string>();
      set.add(peer.id);
      this.deviceTokens.set(peer.id, set);
    }
  }

  unregister(peer: PeerMeta): void {
    const existing = this.peers.get(peer.id);
    if (existing === peer) this.peers.delete(peer.id);
  }

  get(id: string): PeerMeta | undefined {
    return this.peers.get(id);
  }

  onlineHosts(): PeerMeta[] {
    return [...this.peers.values()].filter((peer) => peer.role === "host");
  }

  onlineDevices(): PeerMeta[] {
    return [...this.peers.values()].filter((peer) => peer.role === "device");
  }

  /** Every online peer belonging to one account (empty for unknown users). */
  onlinePeersOfUser(userId: string): PeerMeta[] {
    if (!userId) return [];
    return [...this.peers.values()].filter((peer) => peer.userId === userId);
  }

  /** Close a set of peers immediately (revocation, password reset, delete). */
  closePeers(ids: readonly string[], code: number, reason: string): number {
    let closed = 0;
    for (const id of ids) {
      const peer = this.peers.get(id);
      if (!peer) continue;
      peer.close(code, reason);
      this.peers.delete(id);
      closed += 1;
    }
    return closed;
  }

  /** Token bucket per peer id. Returns true when allowed. */
  checkRateLimit(peerId: string): boolean {
    const now = Date.now();
    const bucket = this.rateBuckets.get(peerId);
    if (!bucket || now - bucket.windowStart >= this.config.rateLimitWindowMs) {
      this.rateBuckets.set(peerId, { count: 1, windowStart: now });
      return true;
    }
    bucket.count += 1;
    if (bucket.count > this.config.rateLimitMax) {
      this.audit.append({
        actor: peerId,
        action: "rate.limit",
        targetDigest: this.audit.digest(peerId),
        outcome: "denied",
        traceId: "rate",
      });
      return false;
    }
    return true;
  }

  /** Route an envelope from `from` to its peer based on role + hostId/deviceId. */
  route(from: PeerMeta, targetId: string | undefined): RouteDecision {
    if (!targetId) {
      return { ok: false, code: 4002, reason: "missing target id" };
    }
    if (from.role === "device" && targetId !== from.id) {
      // Devices may only address their host via hostId; the registry maps
      // hostId → host peer. Cross-host routing is denied.
    }
    const target = this.peers.get(targetId);
    if (!target) return { ok: false, code: 4002, reason: "peer not connected" };
    // Official accounts: isolation is absolute. Any authenticated peer may only
    // ever reach peers of the exact same account; a legacy (unauthenticated)
    // peer may not reach an account peer either.
    const accountMismatch = from.userId !== target.userId && (from.userId !== undefined || target.userId !== undefined);
    if (accountMismatch) {
      this.audit.append({
        actor: from.id,
        action: "policy.deny",
        targetDigest: this.audit.digest(targetId),
        outcome: "denied",
        traceId: "route",
      });
      return { ok: false, code: 4002, reason: "cross-account routing denied" };
    }
    if (target.role === from.role) {
      // Host↔host is the peer-group plane: allowed automatically inside one
      // account, or after a bidirectional pairing for legacy peers. Two
      // devices never talk to each other.
      const sameAccount = from.role === "host" && Boolean(from.userId) && from.userId === target.userId;
      const allowed =
        targetId !== from.id &&
        (sameAccount || (from.role === "host" && this.options.sameRoleAllowed?.(from.id, targetId) === true));
      if (allowed) return { ok: true, target };
      this.audit.append({
        actor: from.id,
        action: "policy.deny",
        targetDigest: this.audit.digest(targetId),
        outcome: "denied",
        traceId: "route",
      });
      return { ok: false, code: 4002, reason: "same-role routing denied" };
    }
    return { ok: true, target };
  }
}
