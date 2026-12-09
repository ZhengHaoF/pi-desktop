/**
 * Local store for session replicas mirrored from paired hosts (mesh sync).
 * Replicas live in their own directory tree OUTSIDE the session-index scan,
 * so mirrored transcripts never surface as local sessions and cannot be
 * resumed here by accident. `index.json` tracks per-replica sync watermarks.
 *
 * The store is deliberately self-contained (no session-reader imports) to
 * keep the session-index exclusion free of import cycles.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { desktopDataRoot } from "./desktop-data-root.ts";
import type { MirrorSyncState } from "../contract/types.ts";

/** Hard cap for one mirrored session; beyond it the replica is marked stale. */
export const MESH_SESSION_MAX_BYTES = 50 * 1024 * 1024;
/** One pull chunk; base64 inflates ~1.37 MiB, under the 4 MiB peer read cap. */
export const MESH_MIRROR_CHUNK_BYTES = 1024 * 1024;

export interface MeshSessionEntry {
  sessionId: string;
  projectId: string;
  name?: string;
  originHostId: string;
  /** Bytes already replicated (append watermark). */
  syncedSize: number;
  /** Origin file size observed at the last sync. */
  originSize: number;
  modified: string;
  state: MirrorSyncState;
}

export function meshSessionsRoot(): string {
  return path.resolve(desktopDataRoot(), "mesh-sessions");
}

/** Session ids are file-name material: reject anything that could escape the store. */
export function assertMeshSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(sessionId)) {
    throw new Error("invalid session id");
  }
}

export function meshReplicaPath(sessionId: string): string {
  assertMeshSessionId(sessionId);
  return path.join(meshSessionsRoot(), `${sessionId}.jsonl`);
}

export function isMeshSessionFile(filePath: string): boolean {
  const rel = path.relative(meshSessionsRoot(), path.resolve(filePath));
  return !rel || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function isMeshEntry(value: unknown): value is MeshSessionEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<MeshSessionEntry>;
  return (
    typeof entry.sessionId === "string" &&
    typeof entry.projectId === "string" &&
    typeof entry.originHostId === "string" &&
    typeof entry.syncedSize === "number" &&
    typeof entry.originSize === "number" &&
    typeof entry.modified === "string" &&
    (entry.state === "syncing" || entry.state === "synced" || entry.state === "stale" || entry.state === "conflict")
  );
}

export function readMeshIndex(): MeshSessionEntry[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(path.join(meshSessionsRoot(), "index.json"), "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter(isMeshEntry);
  } catch {
    return [];
  }
}

export function writeMeshIndex(entries: MeshSessionEntry[]): void {
  const root = meshSessionsRoot();
  mkdirSync(root, { recursive: true });
  const file = path.join(root, "index.json");
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(entries, null, 2), "utf8");
  renameSync(tmp, file);
}

/** First-line `{type:"session",id,...}` header id of a JSONL transcript. */
export function readJsonlHeaderId(filePath: string): string | undefined {
  try {
    const fd = openSync(filePath, "r");
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const bytes = readSync(fd, buffer, 0, buffer.length, 0);
      const line = buffer.subarray(0, bytes).toString("utf8").split("\n", 1)[0];
      const header = JSON.parse(line) as { type?: string; id?: string };
      return header?.type === "session" && typeof header.id === "string" ? header.id : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function readSessionTombstones(): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(readFileSync(path.join(meshSessionsRoot(), "deleted.json"), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeSessionTombstones(tombstones: Record<string, string>): void {
  const root = meshSessionsRoot();
  mkdirSync(root, { recursive: true });
  const file = path.join(root, "deleted.json");
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(tombstones, null, 2), "utf8");
  renameSync(tmp, file);
}

export function isSessionDeleted(sessionId: string): boolean {
  const tombstones = readSessionTombstones();
  return Object.hasOwn(tombstones, sessionId);
}

export function recordSessionTombstone(sessionId: string, deletedAt = new Date().toISOString()): void {
  assertMeshSessionId(sessionId);
  const tombstones = readSessionTombstones();
  if (Object.hasOwn(tombstones, sessionId)) return;
  const trimmedEntries = Object.entries(tombstones).slice(-499);
  trimmedEntries.push([sessionId, deletedAt]);
  writeSessionTombstones(Object.fromEntries(trimmedEntries));
}

export function removeMeshSession(sessionId: string): boolean {
  resetReplica(sessionId);
  const existing = readMeshIndex();
  const next = existing.filter((entry) => entry.sessionId !== sessionId);
  if (next.length === existing.length) return false;
  writeMeshIndex(next);
  return true;
}

export function readMirrorMeta(filePath: string): { firstMessage?: string; messageCount: number; name?: string } {
  try {
    const raw = readFileSync(filePath, "utf8");
    let firstMessage: string | undefined;
    let name: string | undefined;
    let messageCount = 0;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let parsed: {
        type?: string;
        name?: unknown;
        message?: { role?: string; content?: unknown };
      };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        continue;
      }
      if (parsed.type === "session_info" && typeof parsed.name === "string" && parsed.name.trim()) {
        name = parsed.name.trim();
      } else if (parsed.type === "message" && parsed.message) {
        messageCount += 1;
        if (!firstMessage && parsed.message.role === "user") {
          const content = parsed.message.content;
          if (typeof content === "string") {
            const trimmed = content.trim();
            if (trimmed) firstMessage = trimmed.slice(0, 200);
          } else if (Array.isArray(content)) {
            const text = content
              .map((block) =>
                block && typeof block === "object" && (block as { type?: unknown }).type === "text"
                  ? String((block as { text?: unknown }).text ?? "")
                  : "",
              )
              .join("")
              .trim();
            if (text) firstMessage = text.slice(0, 200);
          }
        }
      }
    }
    return { ...(firstMessage ? { firstMessage } : {}), messageCount, ...(name ? { name } : {}) };
  } catch {
    return { messageCount: 0 };
  }
}

/**
 * Append a chunk to a transcript file (`mesh-sessions/<id>.jsonl` or native
 * session file when pulling peer continuations back to the origin). Validates
 * the session header id on first write and every subsequent append.
 */
export function appendSessionChunk(file: string, expectedSessionId: string, chunk: Buffer): void {
  mkdirSync(path.dirname(file), { recursive: true });
  if (!existsSync(file) || statSync(file).size === 0) {
    let header: { type?: string; id?: string } | undefined;
    try {
      header = JSON.parse(chunk.toString("utf8").split("\n", 1)[0]) as { type?: string; id?: string };
    } catch {
      header = undefined;
    }
    if (header?.type !== "session" || header.id !== expectedSessionId) {
      throw new Error("replica header mismatch");
    }
  } else if (readJsonlHeaderId(file) !== expectedSessionId) {
    throw new Error("replica header mismatch");
  }
  appendFileSync(file, chunk);
}

export function appendReplicaChunk(sessionId: string, chunk: Buffer): void {
  appendSessionChunk(meshReplicaPath(sessionId), sessionId, chunk);
}

export function writerAuditPath(): string {
  return path.join(meshSessionsRoot(), "writer-audit.jsonl");
}

/** Record writer-lease grants in the private mesh dir instead of inside conversation JSONL logs. */
export function appendWriterAudit(record: { sessionId: string; hostId: string; leaseId: string; at: string }): void {
  const file = writerAuditPath();
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(
    file,
    `${JSON.stringify({
      type: "desktop/writer",
      sessionId: record.sessionId,
      hostId: record.hostId,
      leaseId: record.leaseId,
      at: record.at,
    })}\n`,
    "utf8",
  );
}

export function resetSessionFile(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Missing file is already reset.
  }
}

export function resetReplica(sessionId: string): void {
  resetSessionFile(meshReplicaPath(sessionId));
}

/**
 * Preserve a diverged tail as a standalone fork transcript (保尾 fork). The
 * common prefix [0, commonSize) stays in the main replica; the local tail beyond
 * it is copied into `<sessionId>.fork-<hostId>-<ts>.jsonl` with a fresh header
 * so it renders on its own. History is never silently dropped. Returns the fork
 * path, or null when there is no local tail to preserve.
 */
export function forkReplicaTail(sessionId: string, hostId: string, commonSize: number, ts = Date.now()): string | null {
  const file = meshReplicaPath(sessionId);
  if (!existsSync(file)) return null;
  const buffer = readFileSync(file);
  if (buffer.length <= commonSize || commonSize < 0) return null;
  const tail = buffer.subarray(commonSize);
  const forkId = `${sessionId}.fork-${hostId}-${ts}`;
  const forkFile = path.join(meshSessionsRoot(), `${forkId}.jsonl`);
  const headerLine = `${JSON.stringify({
    type: "session",
    id: forkId,
    cwd: "/",
    version: 3,
    conflictForkFrom: sessionId,
  })}\n`;
  mkdirSync(meshSessionsRoot(), { recursive: true });
  writeFileSync(forkFile, Buffer.concat([Buffer.from(headerLine, "utf8"), tail]));
  return forkFile;
}
