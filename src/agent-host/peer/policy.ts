/**
 * Peer-plane policy (host ↔ host).
 *
 * Deliberately separate from `remote/policy.ts`: the phone plane is "read
 * sessions + drive the agent", while a peer may read, write and run shells in
 * the directories this host explicitly exposes. Mixing the two lists would
 * silently widen the phone surface, so this file is the only allowlist for
 * peer requests.
 *
 * There is no wildcard: an unknown method is denied.
 */

export const PEER_METHODS = [
  "peer.ping",
  "peer.fs.stat",
  "peer.fs.read",
  "peer.fs.readBinary",
  "peer.fs.list",
  "peer.fs.grep",
  "peer.fs.find",
  "peer.fs.write",
  "peer.fs.edit",
  "peer.git.status",
  "peer.git.diff",
  "peer.shell.exec",
  "peer.shell.abort",
  "peer.audit.list",
  "peer.project.list",
  "peer.project.roots",
  "peer.project.upsert",
  "peer.project.delete",
  "peer.settings.export",
  "peer.activity.update",
  "peer.activity.get",
  "peer.session.list",
  "peer.session.context",
  "peer.session.summary",
  "peer.session.mirrorList",
  "peer.session.mirrorPull",
  "peer.session.mirrorChanged",
  "peer.session.acquire",
  "peer.session.release",
  "peer.session.heartbeat",
  "peer.session.state",
  "peer.session.delete",
  "peer.transfer.offer",
  "peer.transfer.ack",
  "peer.transfer.requestFile",
] as const;

export type PeerMethod = (typeof PEER_METHODS)[number];

/** Largest single read a peer may pull; bigger files return metadata only. */
export const PEER_MAX_READ_BYTES = 4 * 1024 * 1024;

/** Largest single write a peer may push through one encrypted frame. */
export const PEER_MAX_WRITE_BYTES = 4 * 1024 * 1024;

/** Largest raw slice one binary read may return (base64 expands ~4/3). */
export const PEER_MAX_BINARY_CHUNK_BYTES = 2 * 1024 * 1024;

/** Bounds for directory walks: a peer never gets an unbounded scan. */
export const PEER_MAX_LIST_ENTRIES = 2000;
export const PEER_MAX_GREP_MATCHES = 200;
export const PEER_MAX_GREP_FILE_BYTES = 1024 * 1024;
export const PEER_MAX_FIND_RESULTS = 500;
export const PEER_MAX_WALK_ENTRIES = 20_000;
export const PEER_MAX_WALK_DEPTH = 16;

/** Peer requests are tool calls, not UI round-trips: allow slower links. */
export const PEER_REQUEST_TIMEOUT_MS = 15_000;

/** Shell output kept per stream; the model gets the head and a truncation note. */
export const PEER_MAX_SHELL_OUTPUT_BYTES = 256 * 1024;

/** Default run time for one remote command; the caller may only shrink it. */
export const PEER_SHELL_TIMEOUT_MS = 120_000;

/** The request carrying a shell run must outlive the shell itself. */
export const PEER_SHELL_REQUEST_TIMEOUT_MS = PEER_SHELL_TIMEOUT_MS + 20_000;

/** One approval ticket covers exactly one request, matching the approved content. */
export const PEER_APPROVAL_TICKET_TTL_MS = 60_000;
export const PEER_APPROVAL_MAX_TICKETS = 64;

/** Audit ring kept in memory for `peer.audit.list`. */
export const PEER_AUDIT_MAX_ENTRIES = 200;

export function isPeerMethodAllowed(method: unknown): method is PeerMethod {
  return typeof method === "string" && (PEER_METHODS as readonly string[]).includes(method);
}

/** File requests must resolve inside a declared root; ping and control-free calls do not. */
export function peerMethodNeedsPath(method: PeerMethod): boolean {
  return method.startsWith("peer.fs.") || method.startsWith("peer.git.");
}

/** Methods that change the remote machine and therefore may need an approval. */
export function isPeerMutatingMethod(method: PeerMethod): boolean {
  return method === "peer.fs.write" || method === "peer.fs.edit" || method === "peer.shell.exec";
}
