/**
 * Peer plane configuration (host ↔ host).
 *
 * Kept out of uiState on purpose: this file is owned by the machine, not the
 * renderer. It lists which PCs have been paired with this one — their pinned
 * static keys — and which directories this PC exposes to them. Main reads it
 * and forwards it only to the agent-host child (the renderer never sees it).
 *
 * Parsing is strict: one malformed entry disables the peer plane rather than
 * silently widening access.
 */
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PeerDeviceInput, PeerPlaneConfig, PeerPlanePeer, PeerPlaneSecurity } from "../contract/desktop.ts";

export const PEER_PLANE_FILE = "peer-plane.json";
/** No sane peer list is bigger than this; a huge file means something is wrong. */
export const PEER_PLANE_FILE_LIMIT_BYTES = 64 * 1024;
export const PEER_PLANE_MAX_PEERS = 16;
export const PEER_PLANE_MAX_ROOTS = 32;

function isHostId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 64;
}

/** Optional boolean switches: present but not boolean invalidates the file. */
function parseBooleans(
  value: unknown,
): { write?: boolean; shell?: boolean; sessionHistory?: boolean; sessionWrite?: boolean } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.write !== undefined && typeof record.write !== "boolean") return undefined;
  if (record.shell !== undefined && typeof record.shell !== "boolean") return undefined;
  if (record.sessionHistory !== undefined && typeof record.sessionHistory !== "boolean") return undefined;
  if (record.sessionWrite !== undefined && typeof record.sessionWrite !== "boolean") return undefined;
  return {
    ...(typeof record.write === "boolean" ? { write: record.write } : {}),
    ...(typeof record.shell === "boolean" ? { shell: record.shell } : {}),
    ...(typeof record.sessionHistory === "boolean" ? { sessionHistory: record.sessionHistory } : {}),
    ...(typeof record.sessionWrite === "boolean" ? { sessionWrite: record.sessionWrite } : {}),
  };
}

/** Canonical base64url of exactly 32 bytes (a raw X25519 public key). */
function isRawPublicKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const raw = Buffer.from(value, "base64url");
    return raw.length === 32 && raw.toString("base64url") === value;
  } catch {
    return false;
  }
}

export function parsePeerPlaneConfig(value: unknown): PeerPlaneConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const rawPeers = record.peers;
  if (!Array.isArray(rawPeers) || rawPeers.length === 0 || rawPeers.length > PEER_PLANE_MAX_PEERS) return undefined;

  const peers: PeerPlanePeer[] = [];
  const seen = new Set<string>();
  for (const entry of rawPeers) {
    if (!entry || typeof entry !== "object") return undefined;
    const peer = entry as Record<string, unknown>;
    if (!isHostId(peer.hostId) || !isRawPublicKey(peer.e2eePublicKey)) return undefined;
    if (seen.has(peer.hostId)) return undefined;
    seen.add(peer.hostId);
    peers.push({
      hostId: peer.hostId,
      e2eePublicKey: peer.e2eePublicKey,
      ...(isLabel(peer.label) ? { label: peer.label.trim() } : {}),
    });
  }

  let roots: string[] | undefined;
  if (record.roots !== undefined) {
    if (!Array.isArray(record.roots) || record.roots.length > PEER_PLANE_MAX_ROOTS) return undefined;
    roots = [];
    for (const root of record.roots) {
      if (typeof root !== "string" || root.length === 0 || !path.isAbsolute(root)) return undefined;
      roots.push(root);
    }
  }

  const label = isLabel(record.label) ? record.label.trim() : undefined;
  const allow = parseBooleans(record.allow);
  if (record.allow !== undefined && !allow) return undefined;
  const requireApproval = parseBooleans(record.requireApproval);
  if (record.requireApproval !== undefined && !requireApproval) return undefined;
  return {
    peers,
    ...(roots ? { roots } : {}),
    ...(label ? { label } : {}),
    ...(allow ? { allow } : {}),
    ...(requireApproval ? { requireApproval } : {}),
  };
}

/** Narrow fs surface so tests can pass a stub. */
export interface PeerPlaneFileSystem {
  readFileSync(file: string, encoding: "utf8"): string;
}

/**
 * Reads `<userData>/peer-plane.json`. A missing file is the normal "no peers"
 * case (undefined, not an error); an unreadable or invalid file also yields
 * undefined — never a half-configured plane.
 */
export function loadPeerPlaneConfig(
  directory: string,
  fileSystem: PeerPlaneFileSystem = { readFileSync },
): PeerPlaneConfig | undefined {
  let raw: string;
  try {
    raw = String(fileSystem.readFileSync(path.join(directory, PEER_PLANE_FILE), "utf8"));
  } catch {
    return undefined;
  }
  if (raw.length > PEER_PLANE_FILE_LIMIT_BYTES) return undefined;
  try {
    return parsePeerPlaneConfig(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/**
 * Strict read used before a write. `undefined` means the file does not exist;
 * an unreadable, oversized, or malformed file throws instead of being replaced
 * with defaults, so a hand-edit typo never silently drops pinned keys.
 */
function readPeerPlaneForWrite(directory: string): PeerPlaneConfig | undefined {
  const file = path.join(directory, PEER_PLANE_FILE);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Unable to read ${PEER_PLANE_FILE}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (raw.length > PEER_PLANE_FILE_LIMIT_BYTES) throw new Error(`${PEER_PLANE_FILE} is too large`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${PEER_PLANE_FILE} is not valid JSON`);
  }
  const config = parsePeerPlaneConfig(parsed);
  if (!config) throw new Error(`${PEER_PLANE_FILE} is invalid; fix it before linking devices`);
  return config;
}

/** Replace the peer file atomically so a crash never leaves a half-written pin list. */
function writePeerPlaneFile(directory: string, config: PeerPlaneConfig): void {
  const file = path.join(directory, PEER_PLANE_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, file);
}

/**
 * Pin a relay-confirmed host. A different key under an existing hostId is
 * refused rather than silently rotated: key changes require an explicit remove
 * (and a new pairing), which keeps the trust anchor visible to the user.
 */
export function addPeerToPeerPlane(directory: string, input: PeerDeviceInput): PeerPlaneConfig {
  const existing = readPeerPlaneForWrite(directory);
  const peers = existing?.peers ?? [];
  const current = peers.find((peer) => peer.hostId === input.hostId);
  if (current && current.e2eePublicKey !== input.e2eePublicKey) {
    throw new Error("This computer is already linked with a different key; remove it before pairing again");
  }
  if (!current && peers.length >= PEER_PLANE_MAX_PEERS) {
    throw new Error(`At most ${PEER_PLANE_MAX_PEERS} linked computers are supported`);
  }
  const nextPeer: PeerPlanePeer = {
    hostId: input.hostId,
    e2eePublicKey: input.e2eePublicKey,
    ...(input.label?.trim() ? { label: input.label.trim().slice(0, 64) } : {}),
  };
  const nextPeers = current
    ? peers.map((peer) => (peer.hostId === input.hostId ? { ...peer, ...nextPeer } : peer))
    : [...peers, nextPeer];
  const normalized = parsePeerPlaneConfig({ ...existing, peers: nextPeers });
  if (!normalized) throw new Error("The linked device entry is invalid");
  writePeerPlaneFile(directory, normalized);
  return normalized;
}

/** Remove a pinned host. Removing the last peer deletes the file (no half-plane). */
export function removePeerFromPeerPlane(directory: string, hostId: string): boolean {
  const existing = readPeerPlaneForWrite(directory);
  if (!existing) return false;
  const peers = existing.peers.filter((peer) => peer.hostId !== hostId);
  if (peers.length === existing.peers.length) return false;
  if (peers.length === 0) {
    try {
      unlinkSync(path.join(directory, PEER_PLANE_FILE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return true;
  }
  const normalized = parsePeerPlaneConfig({ ...existing, peers });
  if (!normalized) throw new Error("The peer file is invalid after removing this device");
  writePeerPlaneFile(directory, normalized);
  return true;
}

/**
 * Update the machine-wide capability floor. `allow` / `requireApproval` are
 * top-level in the current schema (not per-peer); the UI states that explicitly.
 */
export function setPeerPlaneSecurity(directory: string, security: PeerPlaneSecurity): PeerPlaneConfig {
  const existing = readPeerPlaneForWrite(directory);
  if (!existing) throw new Error("Link a computer before changing its permissions");
  const requireWriteApproval = existing.requireApproval?.write === true;
  const sessionHistory =
    typeof security.allowSessionHistory === "boolean" ? security.allowSessionHistory : existing.allow?.sessionHistory;
  const sessionWrite =
    typeof security.allowSessionWrite === "boolean" ? security.allowSessionWrite : existing.allow?.sessionWrite;
  const normalized = parsePeerPlaneConfig({
    ...existing,
    allow: {
      write: security.allowWrite,
      shell: security.allowShell,
      ...(typeof sessionHistory === "boolean" ? { sessionHistory } : {}),
      ...(typeof sessionWrite === "boolean" ? { sessionWrite } : {}),
    },
    requireApproval: { write: requireWriteApproval, shell: security.requireShellApproval },
  });
  if (!normalized) throw new Error("The capability switches are invalid");
  writePeerPlaneFile(directory, normalized);
  return normalized;
}
