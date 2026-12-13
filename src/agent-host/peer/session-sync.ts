/**
 * Cross-machine session mirroring — read path (P3-1). Sessions bound to
 * SHARED projects replicate to paired hosts as append-only JSONL chunks over
 * the existing E2EE peer plane; the relay stores nothing. Replicas live in
 * the private mesh store (outside the session index) and stay read-only here;
 * writing/takeover arrives with the writer lease (P3-2).
 *
 * Privacy floor: `allow.sessionHistory` (default on) refuses every method and
 * drops local replicas when switched off. Caps: 50 MiB per session, 1 MiB per
 * chunk (base64 ≈ 1.37 MiB < the 4 MiB peer read cap). Reconcile keeps a
 * chunk-frame budget so the relay's 240 frames/60s limit is respected.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import type { MirrorSessionInfo, SessionInfo } from "../../contract/types.ts";
import {
  MESH_MIRROR_CHUNK_BYTES,
  MESH_SESSION_MAX_BYTES,
  appendSessionChunk,
  assertMeshSessionId,
  isSessionDeleted,
  meshReplicaPath,
  readJsonlHeaderId,
  readMeshIndex,
  readMirrorMeta,
  readSessionTombstones,
  recordSessionTombstone,
  resetReplica,
  writeMeshIndex,
  type MeshSessionEntry,
} from "../mesh-session-store.ts";
import type { PeerRoutedResponse } from "./peer-router.ts";
import { PEER_SESSION_LIST_MAX } from "./session-history.ts";

export const MESH_PUSH_DEBOUNCE_MS = 2_000;
export const MESH_POLL_INTERVAL_MS = 3_000;
/** Chunk frames one reconcile run may spend (relay budget: 240 frames/60s). */
const RECONCILE_FRAME_BUDGET = 150;

export interface SessionSyncPorts {
  hosts: () => string[];
  request: (
    hostId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<PeerRoutedResponse>;
  listSessions: () => Promise<SessionInfo[]>;
  resolveSessionPath: (sessionId: string) => Promise<string | null>;
  isSharedProject: (projectId: string) => Promise<boolean>;
  allowSessionHistory: () => boolean;
  onChange: (sessions: MirrorSessionInfo[]) => void;
  /** Skip pulling into a native origin while it is actively streaming a turn. */
  isSessionBusy?: (sessionId: string) => boolean;
  /** Called after an inbound pull appends peer turns into a native local file. */
  onOriginUpdated?: (sessionId: string) => void | Promise<void>;
  /** Called when a peer deletes a shared session so local UI & native file drop too. */
  onPeerDeleted?: (sessionId: string) => void | Promise<void>;
  log?: (message: string) => void;
  /** Test hook: slow the background poll down (default 3 s). */
  pollIntervalMs?: number;
}

interface RemoteMirrorSummary {
  sessionId: string;
  projectId: string;
  name?: string;
  size: number;
  modified: string;
}

export function createSessionSync(ports: SessionSyncPorts) {
  const entries = new Map<string, MeshSessionEntry>();
  const pushedSizes = new Map<string, number>();
  for (const entry of readMeshIndex()) {
    if (isSessionDeleted(entry.sessionId)) {
      resetReplica(entry.sessionId);
      continue;
    }
    entries.set(entry.sessionId, entry);
    pushedSizes.set(entry.sessionId, entry.syncedSize);
  }
  const pulling = new Map<string, Promise<void>>();
  const repull = new Set<string>();
  const metaCache = new Map<string, { size: number; meta: ReturnType<typeof readMirrorMeta> }>();
  let pushTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function replicaMeta(entry: MeshSessionEntry): ReturnType<typeof readMirrorMeta> | undefined {
    if (entry.syncedSize <= 0) return undefined;
    const cached = metaCache.get(entry.sessionId);
    if (cached && cached.size === entry.syncedSize) return cached.meta;
    const replica = meshReplicaPath(entry.sessionId);
    if (!existsSync(replica)) return undefined;
    const meta = readMirrorMeta(replica);
    metaCache.set(entry.sessionId, { size: entry.syncedSize, meta });
    return meta;
  }

  function snapshot(): MirrorSessionInfo[] {
    return [...entries.values()]
      .sort((a, b) => b.modified.localeCompare(a.modified))
      .map((entry) => {
        const meta = replicaMeta(entry);
        const name = meta?.name ?? entry.name;
        return {
          sessionId: entry.sessionId,
          projectId: entry.projectId,
          ...(name ? { name } : {}),
          originHostId: entry.originHostId,
          size: entry.syncedSize,
          modified: entry.modified,
          state: entry.state,
          ...(meta?.firstMessage ? { firstMessage: meta.firstMessage } : {}),
          ...(meta ? { messageCount: meta.messageCount } : {}),
        };
      });
  }

  function persist(): void {
    try {
      writeMeshIndex([...entries.values()]);
    } catch (error) {
      ports.log?.(`mesh index write failed: ${String(error)}`);
    }
    ports.onChange(snapshot());
  }

  function dropEntry(sessionId: string): void {
    entries.delete(sessionId);
    metaCache.delete(sessionId);
    pushedSizes.delete(sessionId);
    resetReplica(sessionId);
  }

  function sharedChecker(): (projectId: string) => Promise<boolean> {
    const cache = new Map<string, boolean>();
    return async (projectId) => {
      const cached = cache.get(projectId);
      if (cached !== undefined) return cached;
      const value = await ports.isSharedProject(projectId);
      cache.set(projectId, value);
      return value;
    };
  }

  async function collectExportableSessions(isShared: (projectId: string) => Promise<boolean>) {
    const out: Array<{
      sessionId: string;
      projectId: string;
      name?: string;
      filePath: string;
      size: number;
      modified: string;
    }> = [];
    const seen = new Set<string>();
    const native = (await ports.listSessions())
      .filter((session) => session.projectId && !isSessionDeleted(session.id))
      .sort((a, b) => b.modified.localeCompare(a.modified));
    for (const session of native) {
      if (!session.projectId || !(await isShared(session.projectId))) continue;
      const filePath = await ports.resolveSessionPath(session.id);
      if (!filePath) continue;
      let size = 0;
      try {
        size = statSync(filePath).size;
      } catch {
        continue;
      }
      seen.add(session.id);
      out.push({
        sessionId: session.id,
        projectId: session.projectId,
        ...(session.name ? { name: session.name } : {}),
        filePath,
        size,
        modified: session.modified,
      });
    }
    for (const entry of entries.values()) {
      if (seen.has(entry.sessionId) || isSessionDeleted(entry.sessionId)) continue;
      if (!(await isShared(entry.projectId))) continue;
      const replica = meshReplicaPath(entry.sessionId);
      if (!existsSync(replica)) continue;
      let size = 0;
      try {
        size = statSync(replica).size;
      } catch {
        continue;
      }
      const meta = replicaMeta(entry);
      const name = meta?.name ?? entry.name;
      out.push({
        sessionId: entry.sessionId,
        projectId: entry.projectId,
        ...(name ? { name } : {}),
        filePath: replica,
        size,
        modified: entry.modified,
      });
    }
    out.sort((a, b) => b.modified.localeCompare(a.modified));
    return out;
  }

  async function mirrorList(_fromHostId: string, params: Record<string, unknown>) {
    if (!ports.allowSessionHistory()) {
      throw new Error("session history sharing is disabled on this computer");
    }
    const projectId = typeof params.projectId === "string" ? params.projectId : "";
    const isShared = sharedChecker();
    const out: RemoteMirrorSummary[] = [];
    for (const item of await collectExportableSessions(isShared)) {
      if (projectId && item.projectId !== projectId) continue;
      out.push({
        sessionId: item.sessionId,
        projectId: item.projectId,
        ...(item.name ? { name: item.name } : {}),
        size: item.size,
        modified: item.modified,
      });
      if (out.length >= PEER_SESSION_LIST_MAX) break;
    }
    return {
      sessions: out,
      deletedIds: Object.keys(readSessionTombstones()).slice(-500),
    };
  }

  async function mirrorPull(_fromHostId: string, params: Record<string, unknown>) {
    if (!ports.allowSessionHistory()) {
      throw new Error("session history sharing is disabled on this computer");
    }
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    assertMeshSessionId(sessionId);
    if (isSessionDeleted(sessionId)) throw new Error("session not found");
    const offset =
      typeof params.offset === "number" && Number.isSafeInteger(params.offset) && params.offset >= 0
        ? params.offset
        : 0;
    const maxBytesRaw = typeof params.maxBytes === "number" ? Math.trunc(params.maxBytes) : MESH_MIRROR_CHUNK_BYTES;
    const maxBytes = Math.min(Math.max(1, maxBytesRaw), MESH_MIRROR_CHUNK_BYTES);
    let filePath = await ports.resolveSessionPath(sessionId);
    let projectId: string | undefined;
    if (filePath) {
      projectId = (await ports.listSessions()).find((candidate) => candidate.id === sessionId)?.projectId;
    } else {
      const entry = entries.get(sessionId);
      if (entry && existsSync(meshReplicaPath(sessionId))) {
        filePath = meshReplicaPath(sessionId);
        projectId = entry.projectId;
      }
    }
    if (!filePath || !projectId) throw new Error("session not found");
    if (!(await ports.isSharedProject(projectId))) {
      throw new Error("session history is only available for shared projects");
    }
    const size = statSync(filePath).size;
    if (offset >= size) return { chunk: "", size, eof: true };
    const length = Math.min(maxBytes, size - offset);
    const buffer = Buffer.alloc(length);
    const fd = openSync(filePath, "r");
    let read = 0;
    try {
      while (read < length) {
        const bytes = readSync(fd, buffer, read, length - read, offset + read);
        if (bytes <= 0) break;
        read += bytes;
      }
    } finally {
      closeSync(fd);
    }
    return {
      chunk: buffer.subarray(0, read).toString("base64"),
      size,
      eof: offset + read >= size,
      ...(offset === 0 ? { headerId: readJsonlHeaderId(filePath) } : {}),
    };
  }

  async function mirrorChanged(fromHostId: string, params: Record<string, unknown>) {
    if (!ports.allowSessionHistory()) {
      throw new Error("session history sharing is disabled on this computer");
    }
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    assertMeshSessionId(sessionId);
    if (isSessionDeleted(sessionId)) return { ok: true };
    const projectId = typeof params.projectId === "string" ? params.projectId : "";
    if (!projectId || !(await ports.isSharedProject(projectId))) {
      throw new Error("session history is only available for shared projects");
    }
    const size =
      typeof params.size === "number" && Number.isSafeInteger(params.size) && params.size >= 0 ? params.size : 0;
    const name = typeof params.name === "string" ? params.name.slice(0, 200) : undefined;
    const modified = typeof params.modified === "string" ? params.modified : new Date().toISOString();
    const nativePath = await ports.resolveSessionPath(sessionId);
    if (nativePath) {
      let localSize = 0;
      try {
        localSize = existsSync(nativePath) ? statSync(nativePath).size : 0;
      } catch {
        localSize = 0;
      }
      if (size > localSize) {
        void pullSession(fromHostId, sessionId);
      }
      return { ok: true };
    }
    const existing = entries.get(sessionId);
    // Two-machine phase: one origin per session; a second claimant is ignored.
    if (existing && existing.originHostId !== fromHostId) return { ok: true };
    const upToDate = existing !== undefined && existing.syncedSize === size && existsSync(meshReplicaPath(sessionId));
    entries.set(sessionId, {
      sessionId,
      projectId,
      ...(name ? { name } : existing?.name ? { name: existing.name } : {}),
      originHostId: fromHostId,
      syncedSize: existing?.syncedSize ?? 0,
      originSize: Math.max(size, existing?.originSize ?? 0),
      modified,
      state: upToDate ? "synced" : "syncing",
    });
    persist();
    if (!upToDate) void pullSession(fromHostId, sessionId);
    return { ok: true };
  }

  async function applyPeerDelete(sessionId: string): Promise<void> {
    assertMeshSessionId(sessionId);
    recordSessionTombstone(sessionId);
    const hadEntry = entries.has(sessionId);
    if (hadEntry) {
      dropEntry(sessionId);
      persist();
    } else {
      resetReplica(sessionId);
      pushedSizes.delete(sessionId);
    }
    await ports.onPeerDeleted?.(sessionId);
  }

  async function peerSessionDelete(_fromHostId: string, params: Record<string, unknown>) {
    if (!ports.allowSessionHistory()) {
      throw new Error("session history sharing is disabled on this computer");
    }
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    await applyPeerDelete(sessionId);
    return { ok: true };
  }

  function pullSession(hostId: string, sessionId: string): Promise<void> {
    if (isSessionDeleted(sessionId)) return Promise.resolve();
    const active = pulling.get(sessionId);
    if (active) {
      repull.add(sessionId);
      return active;
    }
    const task = doPull(hostId, sessionId).finally(() => {
      pulling.delete(sessionId);
      if (repull.delete(sessionId)) void pullSession(hostId, sessionId).catch(() => {});
    });
    pulling.set(sessionId, task);
    return task;
  }

  async function doPull(hostId: string, sessionId: string): Promise<void> {
    if (disposed || isSessionDeleted(sessionId)) return;
    const nativePath = await ports.resolveSessionPath(sessionId);
    const isNative = Boolean(nativePath);
    const entry = isNative ? undefined : entries.get(sessionId);
    if (!isNative && !entry) return;
    if (isNative && ports.isSessionBusy?.(sessionId)) return;
    const targetFile = nativePath ?? meshReplicaPath(sessionId);
    // The file is the truth: self-heal watermark drift after a crash.
    let offset = 0;
    try {
      offset = existsSync(targetFile) ? statSync(targetFile).size : 0;
    } catch {
      offset = 0;
    }
    if (entry) entry.syncedSize = offset;
    if (offset >= MESH_SESSION_MAX_BYTES) {
      if (entry) {
        entry.state = "stale";
        persist();
      }
      return;
    }
    let appendedBytes = false;
    try {
      for (let guard = 0; guard < 64 && !disposed; guard += 1) {
        const response = await ports.request(
          hostId,
          "peer.session.mirrorPull",
          { sessionId, offset, maxBytes: MESH_MIRROR_CHUNK_BYTES },
          30_000,
        );
        if (!response.ok) throw new Error(response.error?.message ?? "mirror pull failed");
        const result = (response.result ?? {}) as { chunk?: string; size?: number; eof?: boolean; headerId?: string };
        const size = typeof result.size === "number" && result.size >= 0 ? result.size : 0;
        if (size < offset) {
          if (isNative) break;
          // Origin shrank (rewrite/compaction): restart the replica from zero.
          resetReplica(sessionId);
          offset = 0;
          if (entry) entry.syncedSize = 0;
          continue;
        }
        const chunk = Buffer.from(typeof result.chunk === "string" ? result.chunk : "", "base64");
        if (chunk.length > 0) {
          if (offset === 0 && result.headerId !== undefined && result.headerId !== sessionId) {
            throw new Error("replica header mismatch");
          }
          if (isNative && ports.isSessionBusy?.(sessionId)) break;
          appendSessionChunk(targetFile, sessionId, chunk);
          offset += chunk.length;
          if (entry) entry.syncedSize = offset;
          appendedBytes = true;
        }
        if (entry) entry.originSize = size;
        if (result.eof === true || offset >= size) {
          if (entry) entry.state = "synced";
          break;
        }
        if (offset >= MESH_SESSION_MAX_BYTES) {
          if (entry) entry.state = "stale";
          break;
        }
        if (entry) entry.state = "syncing";
      }
    } catch (error) {
      if (entry) entry.state = "stale";
      ports.log?.(`mirror pull ${sessionId}: ${String(error)}`);
    }
    pushedSizes.set(sessionId, offset);
    if (!isNative) persist();
    if (appendedBytes) await ports.onOriginUpdated?.(sessionId);
  }

  async function reconcile(): Promise<void> {
    if (disposed || !ports.allowSessionHistory()) return;
    let budget = RECONCILE_FRAME_BUDGET;
    for (const hostId of ports.hosts()) {
      if (disposed) return;
      let remote: RemoteMirrorSummary[] = [];
      let deletedIds: string[] = [];
      try {
        const response = await ports.request(hostId, "peer.session.mirrorList", {}, 15_000);
        if (!response.ok) continue;
        const result = response.result as { sessions?: RemoteMirrorSummary[]; deletedIds?: string[] } | undefined;
        remote = result && Array.isArray(result.sessions) ? result.sessions : [];
        deletedIds = result && Array.isArray(result.deletedIds) ? result.deletedIds : [];
      } catch {
        continue; // Offline/unreachable: keep replicas, never prune on failure.
      }
      for (const deletedId of deletedIds) {
        if (typeof deletedId !== "string") continue;
        try {
          await applyPeerDelete(deletedId);
        } catch {
          /* ignore malformed id */
        }
      }
      const seen = new Set<string>();
      for (const item of remote.slice(0, PEER_SESSION_LIST_MAX)) {
        if (!item || typeof item.sessionId !== "string" || typeof item.projectId !== "string") continue;
        try {
          assertMeshSessionId(item.sessionId);
        } catch {
          continue;
        }
        if (isSessionDeleted(item.sessionId)) {
          void ports.request(hostId, "peer.session.delete", { sessionId: item.sessionId }, 10_000).catch(() => {});
          continue;
        }
        // The local sharing state is authoritative: a project unshared here
        // never keeps a replica (the prune loop below drops any existing one).
        if (!(await ports.isSharedProject(item.projectId))) continue;
        seen.add(item.sessionId);
        const nativePath = await ports.resolveSessionPath(item.sessionId);
        if (nativePath) {
          let localSize = 0;
          try {
            localSize = statSync(nativePath).size;
          } catch {
            localSize = 0;
          }
          const originSize = typeof item.size === "number" && item.size >= 0 ? item.size : 0;
          if (originSize > localSize && !ports.isSessionBusy?.(item.sessionId)) {
            const frames = Math.ceil((originSize - localSize) / MESH_MIRROR_CHUNK_BYTES) + 1;
            if (budget >= frames) {
              budget -= frames;
              await pullSession(hostId, item.sessionId);
            }
          }
          continue;
        }
        const existing = entries.get(item.sessionId);
        if (existing && existing.originHostId !== hostId) continue;
        const replicaExists = existsSync(meshReplicaPath(item.sessionId));
        const syncedSize = replicaExists ? (existing?.syncedSize ?? 0) : 0;
        const originSize = typeof item.size === "number" && item.size >= 0 ? item.size : 0;
        const entry: MeshSessionEntry = {
          sessionId: item.sessionId,
          projectId: item.projectId,
          ...(item.name ? { name: item.name } : existing?.name ? { name: existing.name } : {}),
          originHostId: hostId,
          syncedSize,
          originSize,
          modified: typeof item.modified === "string" ? item.modified : new Date().toISOString(),
          state: existing?.state ?? "syncing",
        };
        entries.set(item.sessionId, entry);
        if (!replicaExists || syncedSize < originSize) {
          const frames = Math.ceil(Math.max(0, originSize - syncedSize) / MESH_MIRROR_CHUNK_BYTES) + 1;
          if (budget >= frames) {
            budget -= frames;
            await pullSession(hostId, item.sessionId);
          } else {
            entry.state = "syncing"; // The next push/reconcile continues the pull.
          }
        } else {
          entry.state = "synced";
        }
      }
      // Origin deleted the session: drop its replica (two-machine phase).
      for (const [sessionId, entry] of [...entries]) {
        if (entry.originHostId === hostId && !seen.has(sessionId) && !ports.isSessionBusy?.(sessionId)) {
          dropEntry(sessionId);
        }
      }
    }
    persist();
  }

  function schedulePush(): void {
    if (disposed || pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = undefined;
      void maintain().catch((error) => ports.log?.(`mesh push failed: ${String(error)}`));
    }, MESH_PUSH_DEBOUNCE_MS);
    pushTimer.unref?.();
  }

  /** Floor enforcement + replica pruning + change push (poll and debounce). */
  async function maintain(): Promise<void> {
    if (disposed) return;
    if (!ports.allowSessionHistory()) {
      // Floor switched off: mirrors of peer data must not linger locally.
      if (entries.size) {
        for (const sessionId of [...entries.keys()]) dropEntry(sessionId);
        persist();
      }
      return;
    }
    const isShared = sharedChecker();
    let dropped = false;
    for (const [sessionId, entry] of [...entries]) {
      if (!(await isShared(entry.projectId))) {
        dropEntry(sessionId);
        dropped = true;
      }
    }
    if (dropped) persist();
    const hostIds = ports.hosts();
    if (!hostIds.length) return;
    let entryUpdated = false;
    for (const item of await collectExportableSessions(isShared)) {
      if (pushedSizes.get(item.sessionId) === item.size) continue;
      pushedSizes.set(item.sessionId, item.size);
      const entry = entries.get(item.sessionId);
      if (entry) {
        entry.syncedSize = item.size;
        entry.originSize = Math.max(entry.originSize, item.size);
        entry.modified = new Date().toISOString();
        entry.state = "synced";
        entryUpdated = true;
      }
      for (const hostId of hostIds) {
        void ports
          .request(
            hostId,
            "peer.session.mirrorChanged",
            {
              sessionId: item.sessionId,
              projectId: item.projectId,
              size: item.size,
              modified: entry?.modified ?? item.modified,
              ...(item.name ? { name: item.name } : {}),
            },
            10_000,
          )
          .catch(() => {}); // Offline peers catch up on reconcile.
      }
    }
    if (entryUpdated) persist();
  }

  const pollTimer = setInterval(() => {
    void maintain().catch((error) => ports.log?.(`mesh poll failed: ${String(error)}`));
  }, ports.pollIntervalMs ?? MESH_POLL_INTERVAL_MS);
  pollTimer.unref?.();

  function stop(): void {
    disposed = true;
    if (pushTimer) clearTimeout(pushTimer);
    clearInterval(pollTimer);
  }

  /** Writer-lease support: pull a replica up to the origin's current tail. */
  function pullTo(hostId: string, sessionId: string): Promise<void> {
    return pullSession(hostId, sessionId);
  }

  /** Writer-lease support: announce the local tail so a behind peer catches up. */
  async function announceTo(hostId: string, sessionId: string, size: number): Promise<void> {
    if (isSessionDeleted(sessionId)) return;
    const native = (await ports.listSessions()).find((candidate) => candidate.id === sessionId);
    const entry = entries.get(sessionId);
    const projectId = native?.projectId ?? entry?.projectId;
    if (!projectId) return;
    const modified = entry?.modified ?? native?.modified ?? new Date().toISOString();
    const name = entry?.name ?? native?.name;
    pushedSizes.set(sessionId, size);
    try {
      await ports.request(
        hostId,
        "peer.session.mirrorChanged",
        {
          sessionId,
          projectId,
          size,
          modified,
          ...(name ? { name } : {}),
        },
        10_000,
      );
    } catch {
      // Offline peer catches up on reconcile.
    }
  }

  function notifyMetadataChanged(sessionId: string, meta?: { name?: string }): void {
    const entry = entries.get(sessionId);
    if (entry) {
      if (meta?.name) entry.name = meta.name;
      entry.modified = new Date().toISOString();
      metaCache.delete(sessionId);
      persist();
    }
    schedulePush();
  }

  async function remove(sessionId: string): Promise<void> {
    assertMeshSessionId(sessionId);
    recordSessionTombstone(sessionId);
    const hadEntry = entries.has(sessionId);
    if (hadEntry) {
      dropEntry(sessionId);
      persist();
    } else {
      resetReplica(sessionId);
      pushedSizes.delete(sessionId);
    }
    for (const hostId of ports.hosts()) {
      void ports.request(hostId, "peer.session.delete", { sessionId }, 10_000).catch(() => {});
    }
  }

  const extras: Record<string, (fromHostId: string, params: Record<string, unknown>) => Promise<unknown>> = {
    "peer.session.mirrorList": mirrorList,
    "peer.session.mirrorPull": mirrorPull,
    "peer.session.mirrorChanged": mirrorChanged,
    "peer.session.delete": peerSessionDelete,
  };
  return {
    extras,
    reconcile,
    maintain,
    pullTo,
    announceTo,
    snapshot,
    schedulePush,
    notifyMetadataChanged,
    remove,
    stop,
  };
}
