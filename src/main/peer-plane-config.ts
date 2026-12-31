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
import type {
  PeerDeviceInput,
  PeerPlaneConfig,
  PeerPlanePeer,
  PeerPlaneSecurity,
  PeerPolicyOverride,
} from "../contract/desktop.ts";

export const PEER_PLANE_FILE = "peer-plane.json";
/** No sane peer list is bigger than this; a huge file means something is wrong. */
export const PEER_PLANE_FILE_LIMIT_BYTES = 64 * 1024;
export const PEER_PLANE_MAX_PEERS = 16;
export const PEER_PLANE_MAX_ROOTS = 32;
export const PEER_PLANE_MAX_PROJECT_POLICIES = 64;

function isHostId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

function isProjectId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Optional boolean pair for write/shell overrides; rejects non-booleans. */
function parseWriteShellBooleans(value: unknown): { write?: boolean; shell?: boolean } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.write !== undefined && typeof record.write !== "boolean") return undefined;
  if (record.shell !== undefined && typeof record.shell !== "boolean") return undefined;
  const result: { write?: boolean; shell?: boolean } = {};
  if (typeof record.write === "boolean") result.write = record.write;
  if (typeof record.shell === "boolean") result.shell = record.shell;
  return result;
}

/** Returns null when malformed, undefined when empty, or the normalized override object. */
export function parsePeerPolicyOverride(value: unknown): PeerPolicyOverride | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const allow = parseWriteShellBooleans(record.allow);
  if (record.allow !== undefined && !allow) return null;
  const requireApproval = parseWriteShellBooleans(record.requireApproval);
  if (record.requireApproval !== undefined && !requireApproval) return null;
  const normalized: PeerPolicyOverride = {};
  if (allow && Object.keys(allow).length > 0) normalized.allow = allow;
  if (requireApproval && Object.keys(requireApproval).length > 0) normalized.requireApproval = requireApproval;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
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
    const policy = parsePeerPolicyOverride(peer.policy);
    if (policy === null) return undefined;
    let source: PeerPlanePeer["source"];
    if (peer.source === "account" || peer.source === "manual") source = peer.source;
    else if (peer.source !== undefined) return undefined;
    peers.push({
      hostId: peer.hostId,
      e2eePublicKey: peer.e2eePublicKey,
      ...(isLabel(peer.label) ? { label: peer.label.trim() } : {}),
      ...(policy ? { policy } : {}),
      ...(source ? { source } : {}),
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
  let projectPolicies: Record<string, PeerPolicyOverride> | undefined;
  if (record.projectPolicies !== undefined) {
    if (
      !record.projectPolicies ||
      typeof record.projectPolicies !== "object" ||
      Array.isArray(record.projectPolicies)
    ) {
      return undefined;
    }
    const rawPolicies = Object.entries(record.projectPolicies as Record<string, unknown>);
    if (rawPolicies.length > PEER_PLANE_MAX_PROJECT_POLICIES) return undefined;
    const normalizedPolicies: Record<string, PeerPolicyOverride> = {};
    for (const [projectId, rawPolicy] of rawPolicies) {
      if (!isProjectId(projectId)) return undefined;
      const parsedPolicy = parsePeerPolicyOverride(rawPolicy);
      if (parsedPolicy === null) return undefined;
      if (parsedPolicy) normalizedPolicies[projectId] = parsedPolicy;
    }
    if (Object.keys(normalizedPolicies).length > 0) projectPolicies = normalizedPolicies;
  }
  return {
    peers,
    ...(roots ? { roots } : {}),
    ...(label ? { label } : {}),
    ...(allow ? { allow } : {}),
    ...(requireApproval ? { requireApproval } : {}),
    ...(projectPolicies ? { projectPolicies } : {}),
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
    source: current?.source ?? "manual",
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

/** Same-account host offered by the official account service. */
export interface AccountPeerInput {
  hostId: string;
  label?: string;
  e2eePublicKey: string;
}

/**
 * Merge same-account hosts into peer-plane.json.
 *
 * Only entries tagged `source: "account"` are replaced: manual pairings keep
 * their pinned key, label, capability floor (`allow` / `requireApproval`),
 * exposed roots, project policies and per-device policy overrides. Account
 * hosts are the one place where a key may rotate — the account service is the
 * trust anchor, and a stale pinned key would break the link forever.
 *
 * Returns the written config, or undefined when nothing remains (the file is
 * then removed, exactly like unpairing the last host).
 */
export function syncAccountPeersInPeerPlane(
  directory: string,
  accountHosts: readonly AccountPeerInput[],
): PeerPlaneConfig | undefined {
  const existing = readPeerPlaneForWrite(directory);
  const existingPeers = existing?.peers ?? [];
  const manualPeers = existingPeers.filter((peer) => peer.source !== "account");
  const previousAccount = new Map(
    existingPeers.filter((peer) => peer.source === "account").map((peer) => [peer.hostId, peer] as const),
  );
  const manualIds = new Set(manualPeers.map((peer) => peer.hostId));
  const synced: PeerPlanePeer[] = [];
  const seen = new Set<string>();
  for (const host of accountHosts) {
    if (!isHostId(host.hostId) || seen.has(host.hostId) || manualIds.has(host.hostId)) continue;
    if (!isRawPublicKey(host.e2eePublicKey)) continue;
    seen.add(host.hostId);
    const previous = previousAccount.get(host.hostId);
    synced.push({
      hostId: host.hostId,
      e2eePublicKey: host.e2eePublicKey,
      ...(isLabel(host.label) ? { label: host.label.trim() } : {}),
      ...(previous?.policy ? { policy: previous.policy } : {}),
      source: "account",
    });
  }
  const capacity = Math.max(0, PEER_PLANE_MAX_PEERS - manualPeers.length);
  const peers = [...manualPeers, ...synced.slice(0, capacity)];
  if (peers.length === 0) {
    if (existing) {
      // No manual peer and no account host is left: drop the file rather than
      // persisting a hollow plane that the parser would reject on next load.
      try {
        unlinkSync(path.join(directory, PEER_PLANE_FILE));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return undefined;
  }
  const candidate = { ...existing, peers };
  if (existing && JSON.stringify(existing.peers) === JSON.stringify(peers)) return existing;
  const normalized = parsePeerPlaneConfig(candidate);
  if (!normalized) throw new Error("The account peer update is invalid");
  writePeerPlaneFile(directory, normalized);
  return normalized;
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

/** Set or clear per-device capability/approval overrides (preserves all other fields). */
export function setPeerDevicePolicy(
  directory: string,
  hostId: string,
  policy: PeerPolicyOverride | null,
): PeerPlaneConfig {
  if (!isHostId(hostId)) throw new Error("Invalid peer host id");
  const existing = readPeerPlaneForWrite(directory);
  if (!existing) throw new Error("Link a computer before changing its permissions");
  const target = existing.peers.find((peer) => peer.hostId === hostId);
  if (!target) throw new Error("That computer is not linked");
  const parsed = policy === null ? undefined : parsePeerPolicyOverride(policy);
  if (parsed === null) throw new Error("Invalid peer device policy");
  const peers = existing.peers.map((peer) => {
    if (peer.hostId !== hostId) return peer;
    const { policy: _ignored, ...rest } = peer;
    return parsed ? { ...rest, policy: parsed } : rest;
  });
  const normalized = parsePeerPlaneConfig({ ...existing, peers });
  if (!normalized) throw new Error("The peer policy update is invalid");
  writePeerPlaneFile(directory, normalized);
  return normalized;
}

/** Set or clear per-project capability/approval overrides (local only; never synced). */
export function setPeerProjectPolicy(
  directory: string,
  projectId: string,
  policy: PeerPolicyOverride | null,
): PeerPlaneConfig {
  if (!isProjectId(projectId)) throw new Error("Invalid project id");
  const existing = readPeerPlaneForWrite(directory);
  if (!existing) throw new Error("Link a computer before changing its permissions");
  const parsed = policy === null ? undefined : parsePeerPolicyOverride(policy);
  if (parsed === null) throw new Error("Invalid peer project policy");
  const projectPolicies: Record<string, PeerPolicyOverride> = { ...(existing.projectPolicies ?? {}) };
  if (parsed) projectPolicies[projectId] = parsed;
  else delete projectPolicies[projectId];
  const { projectPolicies: _ignored, ...rest } = existing;
  const normalized = parsePeerPlaneConfig({
    ...rest,
    ...(Object.keys(projectPolicies).length > 0 ? { projectPolicies } : {}),
  });
  if (!normalized) throw new Error("The project policy update is invalid");
  writePeerPlaneFile(directory, normalized);
  return normalized;
}
