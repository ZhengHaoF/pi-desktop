/**
 * Pairing: one-time high-entropy tokens approved on the PC side.
 * Tokens are stored hashed; failed attempts are capped and lock the token.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { RelayConfig } from "./config.ts";
import type { AuditLog } from "./audit.ts";

export interface PairingRecord {
  tokenHash: string;
  hostId: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  status: "pending" | "approved" | "consumed" | "expired" | "locked";
  deviceId?: string;
  devicePublicKey?: string;
}

/** Device's X25519 public key captured at pairing time (metadata only). */
export interface PendingRotation {
  secretHash: string;
  publicKey?: string;
  label?: string;
  pairedAt: number;
}

/**
 * One host binding for a device; the secret never leaves the relay hashed.
 * `pending` stages a re-pair: the rotated credential activates only once the
 * device presents it (verifyDevice promotes it). Until then the previous
 * secret keeps authenticating — a lost pairing hello_ack can no longer lock
 * a previously paired phone out.
 */
export interface DeviceBinding {
  deviceId: string;
  hostId: string;
  secretHash: string;
  label?: string;
  /** Device's X25519 public key captured at pairing time (metadata only). */
  publicKey?: string;
  pairedAt: number;
  pending?: PendingRotation;
}

/**
 * One-time token that lets a second host join this host's peer group. The
 * issuer only mints it; the joiner must submit it, which is what makes the
 * binding bidirectional (nobody can drag another PC into a group alone).
 */
interface PeerTokenRecord {
  tokenHash: string;
  issuerHostId: string;
  issuerLabel?: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  status: "pending" | "consumed" | "expired" | "locked";
}

/**
 * Symmetric host↔host binding. `hostA`/`hostB` are the two ids in sorted
 * order, so lookups never depend on who initiated. There is no secret: hosts
 * are identified by their self-declared stable hostId (same trust level as the
 * existing host role), so the one-time token is the only gate.
 */
export interface PeerBinding {
  hostA: string;
  hostB: string;
  labelA?: string;
  labelB?: string;
  pairedAt: number;
}

export class PairingService {
  private readonly config: RelayConfig;
  private readonly audit: AuditLog;
  private readonly pairings = new Map<string, PairingRecord>();
  private readonly unknownAttempts = new Map<string, { count: number; windowStart: number }>();
  /** One binding per (deviceId, hostId): a phone may pair with several PCs. */
  private readonly devices = new Map<string, DeviceBinding>();
  /** Pending host↔host join tokens, keyed by token hash. */
  private readonly peerTokens = new Map<string, PeerTokenRecord>();
  /** Established host↔host bindings, keyed by the sorted host pair. */
  private readonly peerBindings = new Map<string, PeerBinding>();

  /** Composite key keeps per-host bindings independent for the same device. */
  private bindingKey(deviceId: string, hostId: string): string {
    return `${deviceId}\u0000${hostId}`;
  }

  /** Order-independent key for a host pair. */
  static peerKey(first: string, second: string): string {
    const [a, b] = first <= second ? [first, second] : [second, first];
    return `${a}\u0000${b}`;
  }

  constructor(config: RelayConfig, audit: AuditLog) {
    this.config = config;
    this.audit = audit;
    this.loadPersisted();
  }

  /**
   * Device bindings survive relay restarts (the desktop-hosted LAN relay
   * restarts with every app launch; with pairingRequired on, an in-memory
   * table would force a re-scan on every start).
   */
  private loadPersisted(): void {
    if (!this.config.statePath || !existsSync(this.config.statePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.config.statePath, "utf8")) as { devices?: unknown; peers?: unknown };
      if (Array.isArray(parsed.peers)) {
        for (const item of parsed.peers) {
          if (!item || typeof item !== "object") continue;
          const record = item as Partial<PeerBinding>;
          if (typeof record.hostA !== "string" || typeof record.hostB !== "string") continue;
          if (record.hostA === record.hostB) continue;
          const [hostA, hostB] =
            record.hostA <= record.hostB ? [record.hostA, record.hostB] : [record.hostB, record.hostA];
          this.peerBindings.set(PairingService.peerKey(hostA, hostB), {
            hostA,
            hostB,
            ...(typeof record.labelA === "string" ? { labelA: record.labelA } : {}),
            ...(typeof record.labelB === "string" ? { labelB: record.labelB } : {}),
            pairedAt: typeof record.pairedAt === "number" ? record.pairedAt : Date.now(),
          });
        }
      }
      if (!Array.isArray(parsed.devices)) return;
      for (const item of parsed.devices) {
        if (!item || typeof item !== "object") continue;
        const record = item as Partial<DeviceBinding> & { pending?: Partial<PendingRotation> };
        if (
          typeof record.deviceId !== "string" ||
          typeof record.hostId !== "string" ||
          typeof record.secretHash !== "string"
        )
          continue;
        const pending = record.pending;
        this.devices.set(this.bindingKey(record.deviceId, record.hostId), {
          deviceId: record.deviceId,
          hostId: record.hostId,
          secretHash: record.secretHash,
          ...(record.label ? { label: record.label } : {}),
          ...(record.publicKey ? { publicKey: record.publicKey } : {}),
          pairedAt: typeof record.pairedAt === "number" ? record.pairedAt : Date.now(),
          ...(pending && typeof pending.secretHash === "string"
            ? {
                pending: {
                  secretHash: pending.secretHash,
                  ...(pending.publicKey ? { publicKey: pending.publicKey } : {}),
                  ...(pending.label ? { label: pending.label } : {}),
                  pairedAt: typeof pending.pairedAt === "number" ? pending.pairedAt : Date.now(),
                },
              }
            : {}),
        });
      }
    } catch {
      // Corrupt state file: start empty (devices re-pair by scanning again).
    }
  }

  private persist(): void {
    if (!this.config.statePath) return;
    try {
      const payload = JSON.stringify({
        v: 1,
        devices: [...this.devices.values()],
        peers: [...this.peerBindings.values()],
      });
      mkdirSync(dirname(this.config.statePath), { recursive: true });
      writeFileSync(this.config.statePath, payload, "utf8");
    } catch {
      // Best-effort persistence; the in-memory table stays authoritative.
    }
  }

  static hashToken(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("hex");
  }

  static verifyToken(token: string, hash: string): boolean {
    const computed = Buffer.from(PairingService.hashToken(token), "hex");
    const expected = Buffer.from(hash, "hex");
    return computed.length === expected.length && timingSafeEqual(computed, expected);
  }

  /** PC requests a fresh pairing token; returns the plaintext token once. */
  create(hostId: string): { token: string; expiresAt: number } {
    const token = randomBytes(24).toString("base64url");
    const now = Date.now();
    const record: PairingRecord = {
      tokenHash: PairingService.hashToken(token),
      hostId,
      createdAt: now,
      expiresAt: now + this.config.pairingTtlMs,
      attempts: 0,
      status: "pending",
    };
    this.pairings.set(record.tokenHash, record);
    this.audit.append({
      actor: hostId,
      action: "pair.request",
      targetDigest: this.audit.digest(hostId),
      outcome: "ok",
      traceId: "pair",
    });
    return { token, expiresAt: record.expiresAt };
  }

  /**
   * Device submits a token + public key. The record stays "pending" until
   * the PC-side approve() flips it — matching the protocol flow in
   * docs/remote-control-plan.md §8.2. Failed attempts (wrong hostId) count
   * toward a per-token lockout keyed by the presented token hash.
   */
  submit(
    token: string,
    hostId: string,
    deviceId: string,
    publicKey: string,
  ): { ok: true; record: PairingRecord; awaitingApproval: boolean } | { ok: false; reason: string } {
    const hash = PairingService.hashToken(token);
    const record = this.pairings.get(hash);
    if (record) {
      if (record.status === "locked") return { ok: false, reason: "pairing locked" };
      if (record.status !== "pending") return { ok: false, reason: `pairing ${record.status}` };
      if (Date.now() > record.expiresAt) {
        record.status = "expired";
        return { ok: false, reason: "pairing expired" };
      }
      if (record.hostId !== hostId) {
        record.attempts += 1;
        if (record.attempts > this.config.pairingMaxAttempts) {
          record.status = "locked";
          this.audit.append({
            actor: deviceId,
            action: "pair.reject",
            targetDigest: this.audit.digest(hostId, deviceId),
            outcome: "denied",
            traceId: "pair",
          });
          return { ok: false, reason: "pairing locked" };
        }
        return { ok: false, reason: "pairing token bound to another host" };
      }
    } else {
      // Unknown token: track attempts under its own hash to enable lockout.
      const existing = this.unknownAttempts.get(hash);
      const now = Date.now();
      const count = existing && now - existing.windowStart < this.config.pairingTtlMs ? existing.count + 1 : 1;
      this.unknownAttempts.set(hash, { count, windowStart: existing?.windowStart ?? now });
      if (count > this.config.pairingMaxAttempts) {
        this.audit.append({
          actor: deviceId,
          action: "pair.reject",
          targetDigest: this.audit.digest(hostId, deviceId),
          outcome: "denied",
          traceId: "pair",
        });
        return { ok: false, reason: "pairing locked" };
      }
      return { ok: false, reason: "unknown pairing token" };
    }
    record.deviceId = deviceId;
    record.devicePublicKey = publicKey;
    this.audit.append({
      actor: deviceId,
      action: "pair.request",
      targetDigest: this.audit.digest(hostId, deviceId),
      outcome: "ok",
      traceId: "pair",
    });
    return { ok: true, record, awaitingApproval: true };
  }

  /** PC-side approval flips a submitted pairing into consumable state. */
  approve(token: string): boolean {
    const record = this.pairings.get(PairingService.hashToken(token));
    if (!record || record.status !== "pending") return false;
    record.status = "approved";
    return true;
  }

  consume(token: string): void {
    const record = this.pairings.get(PairingService.hashToken(token));
    if (record) record.status = "consumed";
  }

  /**
   * Bind a device to one host and issue its credential. Called after a
   * successful token submit + approve. Other host bindings for the same
   * device are kept.
   *
   * First binding for (device, host): active immediately — the phone holds
   * nothing else, so it must authenticate right away.
   * Re-pair: the new secret is staged as `pending` and activates only when
   * the device first presents it; the previous secret stays valid meanwhile.
   */
  pairDevice(
    hostId: string,
    deviceId: string,
    label?: string,
    publicKey?: string,
  ): { secret: string; binding: DeviceBinding } {
    const secret = randomBytes(24).toString("base64url");
    const key = this.bindingKey(deviceId, hostId);
    const existing = this.devices.get(key);
    if (!existing) {
      const binding: DeviceBinding = {
        deviceId,
        hostId,
        secretHash: PairingService.hashToken(secret),
        ...(label ? { label } : {}),
        ...(publicKey ? { publicKey } : {}),
        pairedAt: Date.now(),
      };
      this.devices.set(key, binding);
      this.persist();
      this.audit.append({
        actor: hostId,
        action: "pair.approve",
        targetDigest: this.audit.digest(hostId, deviceId),
        outcome: "ok",
        traceId: "pair",
      });
      return { secret, binding };
    }
    const binding: DeviceBinding = {
      ...existing,
      pending: {
        secretHash: PairingService.hashToken(secret),
        ...(publicKey ? { publicKey } : {}),
        ...(label ? { label } : {}),
        pairedAt: Date.now(),
      },
    };
    this.devices.set(key, binding);
    this.persist();
    this.audit.append({
      actor: hostId,
      action: "pair.approve",
      targetDigest: this.audit.digest(hostId, deviceId),
      outcome: "ok",
      traceId: "pair",
    });
    return { secret, binding };
  }

  /**
   * Check a device credential and return the binding it authenticates.
   * Accepts the active secret; a staged `pending` secret promotes itself to
   * active on first use (the device just proved it received the rotation).
   */
  private matchBinding(deviceId: string, secret: string, hostId: string): DeviceBinding | undefined {
    const key = this.bindingKey(deviceId, hostId);
    const binding = this.devices.get(key);
    if (!binding) return undefined;
    if (PairingService.verifyToken(secret, binding.secretHash)) return binding;
    const pending = binding.pending;
    if (!pending || !PairingService.verifyToken(secret, pending.secretHash)) return undefined;
    const promoted: DeviceBinding = {
      deviceId: binding.deviceId,
      hostId: binding.hostId,
      secretHash: pending.secretHash,
      ...((pending.label ?? binding.label) ? { label: pending.label ?? binding.label } : {}),
      ...((pending.publicKey ?? binding.publicKey) ? { publicKey: pending.publicKey ?? binding.publicKey } : {}),
      pairedAt: pending.pairedAt,
    };
    this.devices.set(key, promoted);
    this.persist();
    this.audit.append({
      actor: deviceId,
      action: "pair.approve",
      targetDigest: this.audit.digest(hostId, deviceId),
      outcome: "ok",
      traceId: "pair",
    });
    return promoted;
  }

  /** Reconnect credential check: the secret must belong to this exact host. */
  verifyDevice(deviceId: string, secret: string, hostId: string): DeviceBinding | undefined {
    return this.matchBinding(deviceId, secret, hostId);
  }

  /**
   * Diagnostic-only variant of verifyDevice: tells "no binding for this host"
   * apart from "binding exists but the secret is wrong" — the two cases need
   * completely different fixes (re-pair vs. relay state was reset/moved).
   * Never exposes the secret or its hash.
   */
  verifyReason(deviceId: string, secret: string, hostId: string): "ok" | "no-binding" | "secret-mismatch" {
    const binding = this.devices.get(this.bindingKey(deviceId, hostId));
    if (!binding) return "no-binding";
    return this.matchBinding(deviceId, secret, hostId) ? "ok" : "secret-mismatch";
  }

  /** Hosts this device holds a binding for (diagnostics: spot hostId mismatches). */
  bindingHostIds(deviceId: string): string[] {
    return [...this.devices.values()]
      .filter((binding) => binding.deviceId === deviceId)
      .map((binding) => binding.hostId);
  }

  /** Total persisted bindings, across all devices and hosts. */
  get bindingCount(): number {
    return this.devices.size;
  }

  /** Host-initiated revocation of one (device, host) binding. */
  revokeDevice(hostId: string, deviceId: string): boolean {
    const key = this.bindingKey(deviceId, hostId);
    if (!this.devices.has(key)) return false;
    this.devices.delete(key);
    this.persist();
    this.audit.append({
      actor: hostId,
      action: "device.revoke",
      targetDigest: this.audit.digest(hostId, deviceId),
      outcome: "ok",
      traceId: "pair",
    });
    return true;
  }

  /** Device-initiated unbind: a device may only drop its own binding for one host. */
  unbindDevice(deviceId: string, hostId: string): boolean {
    const key = this.bindingKey(deviceId, hostId);
    if (!this.devices.has(key)) return false;
    this.devices.delete(key);
    this.persist();
    this.audit.append({
      actor: deviceId,
      action: "device.unbind",
      targetDigest: this.audit.digest(hostId, deviceId),
      outcome: "ok",
      traceId: "pair",
    });
    return true;
  }

  /** Host-scoped device list (secrets excluded, staged rotations included as plain rows). */
  listDevices(hostId: string): Array<Omit<DeviceBinding, "secretHash" | "pending">> {
    return [...this.devices.values()]
      .filter((binding) => binding.hostId === hostId)
      .map((binding) => {
        const { secretHash, pending, ...rest } = binding;
        void secretHash;
        void pending;
        return rest;
      });
  }

  // -------------------------------------------------------------------------
  // Host↔host peer group
  // -------------------------------------------------------------------------

  /** Issuer mints a join token; only the *other* host may consume it. */
  createPeer(hostId: string, label?: string): { token: string; expiresAt: number } {
    const token = randomBytes(24).toString("base64url");
    const now = Date.now();
    const record: PeerTokenRecord = {
      tokenHash: PairingService.hashToken(token),
      issuerHostId: hostId,
      ...(label ? { issuerLabel: label } : {}),
      createdAt: now,
      expiresAt: now + this.config.pairingTtlMs,
      attempts: 0,
      status: "pending",
    };
    this.peerTokens.set(record.tokenHash, record);
    this.audit.append({
      actor: hostId,
      action: "pair.request",
      targetDigest: this.audit.digest(hostId),
      outcome: "ok",
      traceId: "peer",
    });
    return { token, expiresAt: record.expiresAt };
  }

  /**
   * Joiner consumes the issuer's token. Success binds the pair in both
   * directions; there is no secret exchange because the relay never holds
   * host credentials (host identity is the declared stable hostId).
   */
  submitPeer(
    token: string,
    hostId: string,
    label?: string,
  ): { ok: true; binding: PeerBinding } | { ok: false; reason: string } {
    const hash = PairingService.hashToken(token);
    const record = this.peerTokens.get(hash);
    if (!record) {
      const existing = this.unknownAttempts.get(hash);
      const now = Date.now();
      const count = existing && now - existing.windowStart < this.config.pairingTtlMs ? existing.count + 1 : 1;
      this.unknownAttempts.set(hash, { count, windowStart: existing?.windowStart ?? now });
      this.audit.append({
        actor: hostId,
        action: "pair.reject",
        targetDigest: this.audit.digest(hostId),
        outcome: "denied",
        traceId: "peer",
      });
      return { ok: false, reason: "unknown peer token" };
    }
    if (record.status === "locked") return { ok: false, reason: "peer pairing locked" };
    if (record.status !== "pending") return { ok: false, reason: `peer pairing ${record.status}` };
    if (Date.now() > record.expiresAt) {
      record.status = "expired";
      return { ok: false, reason: "peer pairing expired" };
    }
    if (record.issuerHostId === hostId) {
      record.attempts += 1;
      if (record.attempts > this.config.pairingMaxAttempts) record.status = "locked";
      return { ok: false, reason: "cannot pair a host with itself" };
    }
    record.status = "consumed";
    const issuer = record.issuerHostId;
    const [hostA, hostB] = issuer <= hostId ? [issuer, hostId] : [hostId, issuer];
    const binding: PeerBinding = {
      hostA,
      hostB,
      ...(issuer === hostA
        ? { ...(record.issuerLabel ? { labelA: record.issuerLabel } : {}) }
        : { ...(record.issuerLabel ? { labelB: record.issuerLabel } : {}) }),
      ...(hostId === hostA ? { ...(label ? { labelA: label } : {}) } : { ...(label ? { labelB: label } : {}) }),
      pairedAt: Date.now(),
    };
    this.peerBindings.set(PairingService.peerKey(hostA, hostB), binding);
    this.persist();
    this.audit.append({
      actor: issuer,
      action: "pair.approve",
      targetDigest: this.audit.digest(hostA, hostB),
      outcome: "ok",
      traceId: "peer",
    });
    return { ok: true, binding };
  }

  /** Same-role routing gate: true only for hosts that completed a peer pairing. */
  isPeer(first: string, second: string): boolean {
    if (first === second) return false;
    return this.peerBindings.has(PairingService.peerKey(first, second));
  }

  /** Peer bindings involving this host, with the *other* host's view. */
  peersOf(hostId: string): Array<{ hostId: string; label?: string; pairedAt: number }> {
    const out: Array<{ hostId: string; label?: string; pairedAt: number }> = [];
    for (const binding of this.peerBindings.values()) {
      if (binding.hostA === hostId) {
        out.push({
          hostId: binding.hostB,
          ...(binding.labelB ? { label: binding.labelB } : {}),
          pairedAt: binding.pairedAt,
        });
      } else if (binding.hostB === hostId) {
        out.push({
          hostId: binding.hostA,
          ...(binding.labelA ? { label: binding.labelA } : {}),
          pairedAt: binding.pairedAt,
        });
      }
    }
    return out;
  }

  /** Either host may unilaterally drop the pairing. */
  revokePeer(hostId: string, otherHostId: string): boolean {
    const key = PairingService.peerKey(hostId, otherHostId);
    if (!this.peerBindings.has(key)) return false;
    this.peerBindings.delete(key);
    this.persist();
    this.audit.append({
      actor: hostId,
      action: "device.revoke",
      targetDigest: this.audit.digest(hostId, otherHostId),
      outcome: "ok",
      traceId: "peer",
    });
    return true;
  }

  get peerCount(): number {
    return this.peerBindings.size;
  }

  prune(now = Date.now()): void {
    for (const [hash, record] of this.peerTokens) {
      // Consumed/locked tokens are already dead; expired pending ones get
      // dropped so a leaked QR code cannot be replayed hours later.
      if (record.status === "pending" && now > record.expiresAt) record.status = "expired";
      if (record.status !== "pending") this.peerTokens.delete(hash);
    }
    for (const [hash, record] of this.pairings) {
      if (record.status !== "pending") continue;
      if (now > record.expiresAt) {
        record.status = "expired";
        this.pairings.delete(hash);
      }
    }
  }

  get size(): number {
    return this.pairings.size;
  }
}
