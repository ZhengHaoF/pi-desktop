/**
 * Cross-machine session writer lease (P3-2). A session is an append-only JSONL
 * log; to keep history continuous only ONE host may append at a time. This
 * service implements the two-machine single-writer lease: a peer grants write
 * permission only when no other valid lease exists and both copies are aligned
 * at `baseSize` (optimistic lock). The holder heartbeats to renew the TTL and
 * releases at the turn boundary so the other side can continue promptly.
 *
 * Privacy floor: `allow.sessionWrite` (default on for shared projects) refuses
 * every method; private-project sessions never cross. Diverged copies (split
 * brain after a partition) are resolved by preserving both tails as fork files
 * — history is never silently truncated.
 */
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { SessionWriter, WriterAcquireResult, WriterStateResult } from "../../contract/types.ts";
import { assertMeshSessionId, forkReplicaTail } from "../mesh-session-store.ts";
import type { PeerRoutedResponse } from "./peer-router.ts";

export const WRITER_LEASE_TTL_MS = 30_000;
export const WRITER_HEARTBEAT_MS = 10_000;

export interface SessionWriterPorts {
  selfHostId: () => string;
  hosts: () => string[];
  request: (
    hostId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<PeerRoutedResponse>;
  /** Local byte size of the session copy (origin file or mesh replica). */
  sessionSize: (sessionId: string) => Promise<number | null>;
  /** Absolute path of the local copy, for the writer audit line. */
  sessionPath: (sessionId: string) => Promise<string | null>;
  sessionProjectId: (sessionId: string) => Promise<string | null>;
  isSharedProject: (projectId: string) => Promise<boolean>;
  allowSessionWrite: () => boolean;
  /** Pull the local replica up to the peer's size before writing. */
  catchUp: (sessionId: string, hostId: string, targetSize: number) => Promise<void>;
  /** Push the local tail so a behind peer can catch up. */
  announce: (sessionId: string, hostId: string, size: number) => Promise<void>;
  onChange: (sessionId: string, writer: SessionWriter | undefined) => void;
  log?: (message: string) => void;
  ttlMs?: number;
  heartbeatMs?: number;
  now?: () => number;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createSessionWriter(ports: SessionWriterPorts) {
  const ttl = ports.ttlMs ?? WRITER_LEASE_TTL_MS;
  const heartbeatMs = ports.heartbeatMs ?? WRITER_HEARTBEAT_MS;
  const now = ports.now ?? (() => Date.now());
  /** Known writer per session (this host or a peer), with TTL. */
  const leases = new Map<string, SessionWriter>();
  /** Leases this host currently holds and must heartbeat/release. */
  const held = new Map<string, { leaseId: string; baseSize: number; peers: string[] }>();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  const clockValid = (writer: SessionWriter | undefined): writer is SessionWriter =>
    writer !== undefined && Date.parse(writer.expiresAt) > now();

  /** A self-held lease is authoritative while this process lives; a peer-held
   *  record is valid until its TTL expires (renewed by received heartbeats). */
  function isActive(sessionId: string, writer: SessionWriter | undefined): writer is SessionWriter {
    if (!writer) return false;
    if (writer.hostId === ports.selfHostId()) return held.has(sessionId);
    return clockValid(writer);
  }

  function setLease(sessionId: string, writer: SessionWriter | undefined): void {
    if (writer) leases.set(sessionId, writer);
    else leases.delete(sessionId);
    ports.onChange(sessionId, writer);
  }

  async function guard(sessionId: string): Promise<void> {
    if (!ports.allowSessionWrite()) {
      throw Object.assign(new Error("session writing is disabled on this computer"), { code: "PEER_SESSION_DISABLED" });
    }
    const projectId = await ports.sessionProjectId(sessionId);
    if (!projectId || !(await ports.isSharedProject(projectId))) {
      throw Object.assign(new Error("session writing is only available for shared projects"), {
        code: "PEER_SESSION_NOT_SHARED",
      });
    }
  }

  async function appendAudit(sessionId: string, writer: SessionWriter): Promise<void> {
    const file = await ports.sessionPath(sessionId);
    if (!file) return;
    const line = `${JSON.stringify({
      type: "desktop/writer",
      hostId: writer.hostId,
      leaseId: writer.leaseId,
      at: writer.acquiredAt,
    })}\n`;
    try {
      appendFileSync(file, line, "utf8");
    } catch (error) {
      ports.log?.(`writer audit append failed: ${String(error)}`);
    }
  }

  // ---- Peer-side extras: this host grants/records/releases for a requester ----

  async function acquire(fromHostId: string, params: Record<string, unknown>) {
    const sessionId = str(params.sessionId);
    assertMeshSessionId(sessionId);
    await guard(sessionId);
    const mySize = num(params.mySize);
    const leaseId = str(params.leaseId) || randomUUID();
    const force = params.force === true;
    const reqTtl = Math.min(Math.max(num(params.ttlMs) || ttl, 1_000), 120_000);
    const localSize = await ports.sessionSize(sessionId);
    if (localSize === null) throw new Error("session not found");
    const current = leases.get(sessionId);
    if (isActive(sessionId, current) && current.hostId !== fromHostId && !force) {
      return { granted: false, reason: "busy", currentWriter: current, size: localSize };
    }
    if (mySize !== localSize) {
      // Whoever is behind catches up via the mirror, then retries.
      return { granted: false, reason: "behind", size: localSize };
    }
    const writer: SessionWriter = {
      hostId: fromHostId,
      leaseId,
      baseSize: mySize,
      acquiredAt: iso(now()),
      expiresAt: iso(now() + reqTtl),
    };
    setLease(sessionId, writer);
    return { granted: true, baseSize: mySize };
  }

  async function release(fromHostId: string, params: Record<string, unknown>) {
    const sessionId = str(params.sessionId);
    assertMeshSessionId(sessionId);
    const current = leases.get(sessionId);
    if (current && current.hostId === fromHostId && current.leaseId === str(params.leaseId)) {
      setLease(sessionId, undefined);
    }
    return { ok: true };
  }

  async function heartbeat(fromHostId: string, params: Record<string, unknown>) {
    const sessionId = str(params.sessionId);
    assertMeshSessionId(sessionId);
    const current = leases.get(sessionId);
    if (current && current.hostId === fromHostId && current.leaseId === str(params.leaseId)) {
      const extended: SessionWriter = { ...current, expiresAt: iso(now() + ttl) };
      setLease(sessionId, extended);
      return { ok: true, expiresAt: extended.expiresAt };
    }
    return { ok: false, reason: "lost" };
  }

  async function state(_fromHostId: string, params: Record<string, unknown>) {
    const sessionId = str(params.sessionId);
    assertMeshSessionId(sessionId);
    const size = await ports.sessionSize(sessionId);
    const current = leases.get(sessionId);
    return { writer: isActive(sessionId, current) ? current : undefined, size: size ?? 0, updatedAt: iso(now()) };
  }

  // ---- Local orchestration: this host wants to write ----

  function ensureHeartbeat(): void {
    if (heartbeatTimer || disposed) return;
    heartbeatTimer = setInterval(() => {
      void tickHeartbeat().catch((error) => ports.log?.(`writer heartbeat failed: ${String(error)}`));
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }

  async function tickHeartbeat(): Promise<void> {
    for (const [sessionId, lease] of [...held]) {
      for (const peer of lease.peers) {
        try {
          const response = await ports.request(
            peer,
            "peer.session.heartbeat",
            { sessionId, leaseId: lease.leaseId },
            10_000,
          );
          if (response.ok && (response.result as { ok?: boolean })?.ok === false) {
            // The peer no longer recognises our lease (taken over / expired).
            await releaseLocal(sessionId);
            break;
          }
        } catch {
          // Offline: keep trying; the peer-side TTL expires on its own.
        }
      }
    }
  }

  async function acquireLocal(sessionId: string, opts: { force?: boolean } = {}): Promise<WriterAcquireResult> {
    await guard(sessionId);
    const existing = held.get(sessionId);
    if (existing) return { granted: true, baseSize: existing.baseSize };
    let mySize = await ports.sessionSize(sessionId);
    if (mySize === null) return { granted: false, reason: "not-found" };
    const peers = ports.hosts().filter((hostId) => hostId !== ports.selfHostId());
    const leaseId = randomUUID();
    const selfGrant = async (grantPeers: string[], size: number): Promise<WriterAcquireResult> => {
      const writer: SessionWriter = {
        hostId: ports.selfHostId(),
        leaseId,
        baseSize: size,
        acquiredAt: iso(now()),
        expiresAt: iso(now() + ttl),
      };
      held.set(sessionId, { leaseId, baseSize: size, peers: grantPeers });
      setLease(sessionId, writer);
      await appendAudit(sessionId, writer);
      if (grantPeers.length > 0) ensureHeartbeat();
      return { granted: true, baseSize: size };
    };
    if (peers.length === 0) return selfGrant([], mySize);
    // A peer-held lease that expired locally means the holder is presumed gone
    // (crash/partition); take over without waiting for an unreachable grant.
    const known = leases.get(sessionId);
    if (known && known.hostId !== ports.selfHostId() && !clockValid(known)) {
      return selfGrant(peers, mySize);
    }
    const peer = peers[0]; // two-machine point-to-point phase
    for (let attempt = 0; attempt < 6 && !disposed; attempt += 1) {
      let response: PeerRoutedResponse;
      try {
        response = await ports.request(
          peer,
          "peer.session.acquire",
          { sessionId, mySize, leaseId, ttlMs: ttl, force: opts.force === true },
          15_000,
        );
      } catch {
        return { granted: false, reason: "offline" };
      }
      if (!response.ok) return { granted: false, reason: "offline", size: mySize };
      const result = response.result as WriterAcquireResult;
      if (result.granted) {
        const baseSize = result.baseSize ?? mySize;
        const writer: SessionWriter = {
          hostId: ports.selfHostId(),
          leaseId,
          baseSize,
          acquiredAt: iso(now()),
          expiresAt: iso(now() + ttl),
        };
        held.set(sessionId, { leaseId, baseSize, peers });
        setLease(sessionId, writer);
        await appendAudit(sessionId, writer);
        ensureHeartbeat();
        return { granted: true, baseSize };
      }
      if (result.reason === "busy") {
        return {
          granted: false,
          reason: "busy",
          ...(result.currentWriter ? { currentWriter: result.currentWriter } : {}),
        };
      }
      if (result.reason === "diverged") {
        forkReplicaTail(sessionId, ports.selfHostId(), result.baseSize ?? mySize);
        return { granted: false, reason: "diverged" };
      }
      if (result.reason === "behind") {
        const target = typeof result.size === "number" ? result.size : mySize;
        if (target > mySize) await ports.catchUp(sessionId, peer, target);
        else if (target < mySize) {
          await ports.announce(sessionId, peer, mySize);
          await delay(200);
        }
        const next = await ports.sessionSize(sessionId);
        mySize = next ?? mySize;
        continue;
      }
      return { granted: false, reason: result.reason ?? "busy" };
    }
    return { granted: false, reason: "behind" };
  }

  async function releaseLocal(sessionId: string): Promise<void> {
    const lease = held.get(sessionId);
    if (!lease) return;
    held.delete(sessionId);
    const size = (await ports.sessionSize(sessionId)) ?? lease.baseSize;
    for (const peer of lease.peers) {
      try {
        await ports.request(peer, "peer.session.release", { sessionId, leaseId: lease.leaseId, size }, 10_000);
      } catch {
        // Offline peer: its TTL expires on its own.
      }
    }
    const current = leases.get(sessionId);
    if (current && current.hostId === ports.selfHostId() && current.leaseId === lease.leaseId) {
      setLease(sessionId, undefined);
    }
    if (held.size === 0) stopHeartbeat();
  }

  async function getState(sessionId: string): Promise<WriterStateResult & { held: boolean }> {
    const current = leases.get(sessionId);
    const size = (await ports.sessionSize(sessionId)) ?? 0;
    return {
      writer: isActive(sessionId, current) ? current : undefined,
      size,
      updatedAt: iso(now()),
      held: held.has(sessionId),
    };
  }

  function heldSessions(): string[] {
    return [...held.keys()];
  }

  function snapshot(): Array<{ sessionId: string; writer: SessionWriter }> {
    return [...leases.entries()]
      .filter(([sessionId, writer]) => isActive(sessionId, writer))
      .map(([sessionId, writer]) => ({ sessionId, writer }));
  }

  function stop(): void {
    disposed = true;
    stopHeartbeat();
  }

  const extras: Record<string, (fromHostId: string, params: Record<string, unknown>) => Promise<unknown>> = {
    "peer.session.acquire": acquire,
    "peer.session.release": release,
    "peer.session.heartbeat": heartbeat,
    "peer.session.state": state,
  };
  return { extras, acquireLocal, releaseLocal, getState, heldSessions, snapshot, stop };
}
