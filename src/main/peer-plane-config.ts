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
import { readFileSync } from "node:fs";
import path from "node:path";
import type { PeerPlaneConfig, PeerPlanePeer } from "../contract/desktop.ts";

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
function parseBooleans(value: unknown): { write?: boolean; shell?: boolean } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.write !== undefined && typeof record.write !== "boolean") return undefined;
  if (record.shell !== undefined && typeof record.shell !== "boolean") return undefined;
  return {
    ...(typeof record.write === "boolean" ? { write: record.write } : {}),
    ...(typeof record.shell === "boolean" ? { shell: record.shell } : {}),
  };
}

/** Canonical base64url of exactly 32 bytes (a raw X25519 public key). */
function isRawPublicKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return Buffer.from(value, "base64url").toString("base64url") === value;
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
