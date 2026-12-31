/**
 * Peer request handler: the code that runs on the host *receiving* a peer call.
 *
 * The caller (session host on the other PC) can only reach what this host
 * declares in `roots`; every path is canonicalized (symlinks resolved) and
 * compared against those roots, so `../../` and link tricks fail closed. This
 * layer knows nothing about projects, sessions or models — it is a narrow
 * file/shell gateway, which keeps the blast radius of "完全访问 on another PC"
 * auditable.
 *
 * M2 adds the mutating half:
 * - `peer.fs.write` / `peer.fs.edit` change files inside a root,
 * - `peer.shell.exec` runs one bounded command, `peer.shell.abort` kills it,
 * - mutating calls can require an approval ticket. The ticket is issued by
 *   *this* host and bound to the exact request digest, so the caller cannot
 *   approve one content and then send another.
 * - every meaningful call is recorded for `peer.audit.list` and for the host's
 *   own audit sink.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { WireMessage } from "../../contract/rpc.ts";
import { canonicalPathForComparison } from "../directory-validation.ts";
import {
  isPeerMethodAllowed,
  isPeerMutatingMethod,
  PEER_APPROVAL_MAX_TICKETS,
  PEER_APPROVAL_TICKET_TTL_MS,
  PEER_AUDIT_MAX_ENTRIES,
  PEER_MAX_BINARY_CHUNK_BYTES,
  PEER_MAX_FIND_RESULTS,
  PEER_MAX_GREP_FILE_BYTES,
  PEER_MAX_GREP_MATCHES,
  PEER_MAX_LIST_ENTRIES,
  PEER_MAX_READ_BYTES,
  PEER_MAX_WALK_DEPTH,
  PEER_MAX_WALK_ENTRIES,
  PEER_MAX_WRITE_BYTES,
  PEER_SHELL_TIMEOUT_MS,
  peerMethodNeedsPath,
} from "./policy.ts";
import {
  createPeerShellRunner,
  type PeerShellResolver,
  type PeerShellResult,
  type PeerShellRunner,
} from "./peer-shell.ts";
import { getGitFileDiff, getGitStatus } from "../../shared/worktree.ts";
import type { PeerPolicyOverride } from "../../contract/desktop.ts";

export interface PeerSharedProjectRoot {
  projectId: string;
  path: string;
}

export interface EffectivePeerPolicy {
  allowWrite: boolean;
  allowShell: boolean;
  requireWriteApproval: boolean;
  requireShellApproval: boolean;
  source: "global" | "peer" | "project" | "conflict";
  matchedProjectIds: string[];
}

export function resolveEffectivePeerPolicy(input: {
  globalAllow: PeerCapabilityFloor;
  globalRequireApproval: PeerApprovalRequirement;
  peerPolicy?: PeerPolicyOverride;
  matchedProjects?: ReadonlyArray<{ projectId: string; policy?: PeerPolicyOverride }>;
}): EffectivePeerPolicy {
  const peerAllowWrite = input.peerPolicy?.allow?.write;
  const peerAllowShell = input.peerPolicy?.allow?.shell;
  const peerReqWrite = input.peerPolicy?.requireApproval?.write;
  const peerReqShell = input.peerPolicy?.requireApproval?.shell;
  const hasPeerOverride =
    peerAllowWrite !== undefined ||
    peerAllowShell !== undefined ||
    peerReqWrite !== undefined ||
    peerReqShell !== undefined;

  const baseAllowWrite = peerAllowWrite ?? input.globalAllow.write;
  const baseAllowShell = peerAllowShell ?? input.globalAllow.shell;
  const baseReqWrite = peerReqWrite ?? input.globalRequireApproval.write;
  const baseReqShell = peerReqShell ?? input.globalRequireApproval.shell;

  const withOverrides = (input.matchedProjects ?? []).filter(
    (entry): entry is { projectId: string; policy: PeerPolicyOverride } =>
      Boolean(
        entry.policy &&
        (entry.policy.allow?.write !== undefined ||
          entry.policy.allow?.shell !== undefined ||
          entry.policy.requireApproval?.write !== undefined ||
          entry.policy.requireApproval?.shell !== undefined),
      ),
  );
  if (withOverrides.length === 0) {
    return {
      allowWrite: baseAllowWrite,
      allowShell: baseAllowShell,
      requireWriteApproval: baseReqWrite,
      requireShellApproval: baseReqShell,
      source: hasPeerOverride ? "peer" : "global",
      matchedProjectIds: (input.matchedProjects ?? []).map((entry) => entry.projectId),
    };
  }
  const allowWrite = withOverrides.every((entry) => (entry.policy.allow?.write ?? baseAllowWrite) === true);
  const allowShell = withOverrides.every((entry) => (entry.policy.allow?.shell ?? baseAllowShell) === true);
  const requireWriteApproval = withOverrides.some(
    (entry) => (entry.policy.requireApproval?.write ?? baseReqWrite) === true,
  );
  const requireShellApproval = withOverrides.some(
    (entry) => (entry.policy.requireApproval?.shell ?? baseReqShell) === true,
  );
  return {
    allowWrite,
    allowShell,
    requireWriteApproval,
    requireShellApproval,
    source: withOverrides.length > 1 ? "conflict" : "project",
    matchedProjectIds: withOverrides.map((entry) => entry.projectId),
  };
}

export interface PeerCapabilityFloor {
  /** Allow peers to write/edit files inside the exposed roots. */
  write: boolean;
  /** Allow peers to run commands on this machine. */
  shell: boolean;
}

export interface PeerApprovalRequirement {
  write: boolean;
  shell: boolean;
}

export interface PeerServiceOptions {
  /** This host's stable id (echoed in peer.ping). */
  hostId: string;
  label?: string;
  /** Absolute directories exposed to paired peers. Nothing else is reachable. */
  roots: readonly string[];
  /**
   * Extra roots granted by shared projects, evaluated per request so sharing or
   * unsharing a project takes effect without rebuilding the peer handler. These
   * widen the allowlist only; the capability floor still applies.
   */
  sharedRoots?: () => readonly string[];
  /** Shared project roots paired with projectId for per-project policy lookup. */
  sharedProjectRoots?: () => readonly PeerSharedProjectRoot[];
  /** Local-only per-device overrides keyed by peer hostId. */
  peerPolicies?: Record<string, PeerPolicyOverride>;
  /** Local-only per-project overrides keyed by projectId. */
  projectPolicies?: Record<string, PeerPolicyOverride>;
  /** Injected for tests / non-default platforms. */
  platform?: NodeJS.Platform;
  /** Byte cap for a single read; defaults to PEER_MAX_READ_BYTES. */
  maxReadBytes?: number;
  /** Hard floor for this machine: what peers may do at all. Default: both on. */
  allow?: Partial<PeerCapabilityFloor>;
  /** Which mutating calls need a caller-side approval. Default: shell only. */
  requireApproval?: Partial<PeerApprovalRequirement>;
  /** Longest command run; callers may only shrink it. */
  shellTimeoutMs?: number;
  /** Environment for spawned shells. */
  env?: NodeJS.ProcessEnv;
  /** Append-only audit sink (the host writes JSONL). */
  audit?: (entry: PeerAuditEntry) => void;
  /** Injected for tests / alternate executors. */
  shell?: PeerShellRunner;
  /** Optional toolchain-aware shell binary/environment resolver. */
  resolveShell?: PeerShellResolver;
  /** Optional probe reporting which shells exist on this host. */
  availableShells?: () => Promise<Array<"bash" | "powershell">> | Array<"bash" | "powershell">;
  /**
   * Extra handlers for app-level allowlisted methods (`peer.project.*`). The
   * service owns transport, allowlist and audit; the app owns the semantics.
   */
  extras?: Record<string, (fromHostId: string, params: Record<string, unknown>) => Promise<unknown>>;
}

export interface PeerAuditEntry {
  ts: number;
  fromHostId: string;
  method: string;
  target?: string;
  requestId?: string;
  outcome: "ok" | "denied" | "error" | "pending";
  code?: string;
  durationMs: number;
  approval: boolean;
  policySource?: string;
  detail?: string;
}

export type PeerTransferAuthResult =
  | { ok: true; canonical: string; approved?: boolean }
  | { ok: false; code: string; message: string; detail?: Record<string, unknown> };

export type PeerRequestHandler = ((fromHostId: string, request: WireMessage) => Promise<WireMessage | undefined>) & {
  /** Kill commands still running for a peer (unpair, disable, gateway rebuild). */
  dispose?: () => void;
  /** Reuse the peer plane's exposed roots + audit log for `peer.transfer.requestFile`. */
  authorizeTransferRead?: (fromHostId: string, candidatePath: string) => PeerTransferAuthResult;
  /** Reuse the peer plane's roots + allow.write + requireApproval.write tickets for `peer.transfer.offer` (root mode). */
  authorizeTransferWrite?: (
    fromHostId: string,
    input: {
      targetPath: string;
      fileName: string;
      size: number;
      sha256: string;
      approvalTicket?: string;
      consumeApproval?: boolean;
    },
  ) => PeerTransferAuthResult;
};

type Resolved = { canonical: string; root: string };
type Entry = { name: string; type: "file" | "directory" | "other"; size?: number };

/** True when `rel` stays inside the root (empty means the root itself). */
function staysInside(rel: string): boolean {
  if (rel === "") return true;
  const first = rel.split(path.sep)[0];
  return first !== ".." && !path.isAbsolute(rel);
}

function looksLikePath(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Directories that are never worth walking from a remote call. */
const SKIP_DIRECTORIES = new Set([".git", "node_modules", ".venv", "__pycache__", "dist", "build", ".cache"]);

function matchesGlob(value: string, pattern: string): boolean {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "i").test(value);
}

/**
 * Stable digest of one request's *effect*; the approval ticket is bound to it.
 * Transport-only fields are excluded: `requestId` is an abort handle and
 * `sessionId` is a label, so a retry after approval must still match while a
 * different command, path, cwd or content must not.
 */
function requestDigest(method: string, params: Record<string, unknown>): string {
  const copy = { ...params };
  delete copy.approval;
  delete copy.requestId;
  delete copy.sessionId;
  return createHash("sha256")
    .update(`${method}\u0000${JSON.stringify(copy)}`)
    .digest("hex");
}

function summarize(method: string, params: Record<string, unknown>): string {
  if (method === "peer.shell.exec") {
    const command = typeof params.command === "string" ? params.command : "";
    const clipped = command.length > 500 ? `${command.slice(0, 500)}…` : command;
    return `run ${String(params.shell ?? "bash")} in ${String(params.cwd ?? "root")}:\n${clipped}`;
  }
  const target = typeof params.path === "string" ? params.path : "";
  if (method === "peer.fs.write") {
    const size = typeof params.content === "string" ? params.content.length : 0;
    return `write ${size} chars to ${target}`;
  }
  if (method === "peer.fs.edit") {
    const count = Array.isArray(params.edits) ? params.edits.length : 0;
    return `apply ${count} edit(s) to ${target}`;
  }
  return `${method} ${target}`;
}

export function createPeerRequestHandler(options: PeerServiceOptions): PeerRequestHandler {
  const platform = options.platform ?? process.platform;
  const maxReadBytes = options.maxReadBytes ?? PEER_MAX_READ_BYTES;
  const allow: PeerCapabilityFloor = { write: options.allow?.write ?? true, shell: options.allow?.shell ?? true };
  const requireApproval: PeerApprovalRequirement = {
    write: options.requireApproval?.write ?? false,
    shell: options.requireApproval?.shell ?? true,
  };
  const shell =
    options.shell ??
    createPeerShellRunner({
      platform,
      ...(options.env ? { env: options.env } : {}),
      ...(options.shellTimeoutMs ? { defaultTimeoutMs: options.shellTimeoutMs } : {}),
      ...(options.resolveShell ? { resolveShell: options.resolveShell } : {}),
    });
  const staticRoots = options.roots.map((root) => ({ raw: root, canonical: canonicalPathForComparison(root) }));
  function activeRoots(): Array<{ raw: string; canonical: string }> {
    const extra = options.sharedRoots?.() ?? [];
    if (!extra.length) return staticRoots;
    const roots = [...staticRoots];
    for (const raw of extra) {
      const canonical = canonicalPathForComparison(raw);
      if (!roots.some((root) => root.canonical === canonical)) roots.push({ raw, canonical });
    }
    return roots;
  }
  const auditRing: PeerAuditEntry[] = [];
  const tickets = new Map<string, { digest: string; expiresAt: number }>();

  function contains(rootCanonical: string, candidate: string): boolean {
    return staysInside(path.relative(rootCanonical, candidate));
  }

  /**
   * Real path for execution/display (keeps the platform's original casing),
   * plus the lowered form used only for root comparison on Windows.
   */
  function realPath(candidate: string): string {
    try {
      return (realpathSync.native ?? realpathSync)(candidate);
    } catch {
      return candidate;
    }
  }

  function resolveInsideRoots(candidate: string): Resolved | { error: string; code: string } {
    const compare = canonicalPathForComparison(candidate);
    for (const root of activeRoots()) {
      if (contains(root.canonical, compare)) return { canonical: realPath(candidate), root: root.raw };
    }
    return { error: `path is outside the exposed roots: ${candidate}`, code: "PEER_OUTSIDE_ROOT" };
  }

  /**
   * Mutation-safe resolution: canonicalize the nearest *existing* ancestor and
   * re-attach the missing tail. A symlinked parent that points outside the
   * root is therefore rejected instead of followed on write.
   */
  function resolveForMutation(candidate: string): Resolved | { error: string; code: string } {
    const absolute = path.resolve(candidate);
    const missing: string[] = [];
    let probe = absolute;
    for (;;) {
      let exists = false;
      try {
        exists = statSync(probe).isDirectory() || statSync(probe).isFile();
      } catch {
        exists = false;
      }
      if (exists) break;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      missing.unshift(path.basename(probe));
      probe = parent;
    }
    const canonicalProbe = realPath(probe);
    const canonical = path.join(canonicalProbe, ...missing);
    const compare = canonicalPathForComparison(canonical);
    for (const root of activeRoots()) {
      if (contains(root.canonical, compare)) return { canonical, root: root.raw };
    }
    return { error: `path is outside the exposed roots: ${candidate}`, code: "PEER_OUTSIDE_ROOT" };
  }

  function record(entry: Omit<PeerAuditEntry, "ts">): void {
    const full: PeerAuditEntry = { ts: Date.now(), ...entry };
    auditRing.push(full);
    if (auditRing.length > PEER_AUDIT_MAX_ENTRIES) auditRing.shift();
    try {
      options.audit?.(full);
    } catch {
      /* an audit sink failure must never fail the tool call */
    }
  }

  function fail(id: string, code: string, message: string, detail?: Record<string, unknown>): WireMessage {
    return {
      kind: "response",
      id,
      ok: false,
      error: { code, message, ...(detail ? { detail } : {}) },
    };
  }

  function ok(id: string, result: unknown): WireMessage {
    return { kind: "response", id, ok: true, result };
  }

  /** Issue a one-use ticket for exactly this digest; prune expired ones first. */
  function issueTicket(digest: string): { ticket: string; expiresInMs: number } {
    const now = Date.now();
    for (const [key, value] of tickets) {
      if (value.expiresAt <= now) tickets.delete(key);
    }
    while (tickets.size >= PEER_APPROVAL_MAX_TICKETS) {
      const oldest = tickets.keys().next().value;
      if (oldest === undefined) break;
      tickets.delete(oldest);
    }
    const ticket = randomUUID();
    tickets.set(ticket, { digest, expiresAt: now + PEER_APPROVAL_TICKET_TTL_MS });
    return { ticket, expiresInMs: PEER_APPROVAL_TICKET_TTL_MS };
  }

  /** Consume a ticket only when it matches this exact request; one-shot. */
  function consumeTicket(candidate: unknown, digest: string): boolean {
    if (typeof candidate !== "string" || !candidate) return false;
    const entry = tickets.get(candidate);
    if (!entry) return false;
    tickets.delete(candidate);
    return entry.expiresAt > Date.now() && entry.digest === digest;
  }

  function policyFor(fromHostId: string, candidatePath?: string): EffectivePeerPolicy {
    const projectEntries = options.sharedProjectRoots?.() ?? [];
    const matchedProjects: Array<{ projectId: string; policy?: PeerPolicyOverride }> = [];
    if (candidatePath && projectEntries.length > 0 && options.projectPolicies) {
      const compare = canonicalPathForComparison(realPath(candidatePath));
      const seen = new Set<string>();
      for (const entry of projectEntries) {
        if (seen.has(entry.projectId)) continue;
        const rootCanonical = canonicalPathForComparison(entry.path);
        if (contains(rootCanonical, compare)) {
          seen.add(entry.projectId);
          const policy = Object.hasOwn(options.projectPolicies, entry.projectId)
            ? options.projectPolicies[entry.projectId]
            : undefined;
          matchedProjects.push({ projectId: entry.projectId, policy });
        }
      }
    }
    return resolveEffectivePeerPolicy({
      globalAllow: allow,
      globalRequireApproval: requireApproval,
      peerPolicy:
        options.peerPolicies && Object.hasOwn(options.peerPolicies, fromHostId)
          ? options.peerPolicies[fromHostId]
          : undefined,
      matchedProjects,
    });
  }

  function approvalNeeded(method: string, policy: EffectivePeerPolicy): boolean {
    if (!isPeerMethodAllowed(method) || !isPeerMutatingMethod(method)) return false;
    return method === "peer.shell.exec" ? policy.requireShellApproval : policy.requireWriteApproval;
  }

  /**
   * Depth-first walk bounded by entry count and depth. Directory symlinks are
   * skipped rather than followed: a link could otherwise point outside the
   * exposed root after canonicalization.
   */
  function walk(
    directory: string,
    depth: number,
    state: { seen: number; truncated: boolean },
    onEntry: (absolute: string, entry: Entry) => "stop" | void,
    maxDepth?: number,
  ): void {
    if (depth > PEER_MAX_WALK_DEPTH || state.seen >= PEER_MAX_WALK_ENTRIES) {
      state.truncated = true;
      return;
    }
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      state.seen += 1;
      if (state.seen > PEER_MAX_WALK_ENTRIES) {
        state.truncated = true;
        return;
      }
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (onEntry(absolute, { name: entry.name, type: "directory" }) === "stop") return;
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        if (maxDepth === undefined || depth + 1 < maxDepth) {
          walk(absolute, depth + 1, state, onEntry, maxDepth);
        }
        continue;
      }
      if (entry.isFile()) {
        let size: number | undefined;
        try {
          size = statSync(absolute).size;
        } catch {
          size = undefined;
        }
        if (onEntry(absolute, { name: entry.name, type: "file", size }) === "stop") return;
        continue;
      }
      onEntry(absolute, { name: entry.name, type: "other" });
    }
  }

  async function shellFailure(
    id: string,
    result: PeerShellResult,
    shellName: "bash" | "powershell",
  ): Promise<WireMessage> {
    let message = result.stderr.trim() || "shell failed";
    if (result.unavailable) {
      let available: Array<"bash" | "powershell"> | undefined;
      try {
        available = await options.availableShells?.();
      } catch {
        available = undefined;
      }
      const alt = shellName === "bash" ? "powershell" : "bash";
      const hasAlt = available ? available.includes(alt) : platform === "win32" && alt === "powershell";
      if (hasAlt) {
        message = `${message} (${shellName} is unavailable on ${options.label || options.hostId}; retry with shell="${alt}")`;
      }
    }
    return fail(id, result.unavailable ? "PEER_SHELL_UNAVAILABLE" : "PEER_SHELL_FAILED", message);
  }

  const handler: PeerRequestHandler = async (fromHostId, request) => {
    if (request.kind !== "request") return undefined;
    const id = request.id;
    const startedAt = Date.now();
    if (!isPeerMethodAllowed(request.method)) {
      return fail(id, "FORBIDDEN", `peer method not allowed: ${String(request.method)}`);
    }
    const method = request.method;
    const rawParams = (request.params ?? undefined) as Record<string, unknown> | undefined;

    if (method === "peer.ping") {
      let shells: Array<"bash" | "powershell"> | undefined;
      if (options.availableShells) {
        try {
          shells = await options.availableShells();
        } catch {
          shells = undefined;
        }
      }
      return ok(id, {
        pong: true,
        hostId: options.hostId,
        ...(options.label ? { label: options.label } : {}),
        platform,
        ...(shells ? { shells } : {}),
        roots: activeRoots().length,
        capabilities: { ...allow },
        requireApproval: { ...requireApproval },
      });
    }

    if (method === "peer.audit.list") {
      const limitRaw = typeof rawParams?.limit === "number" ? Math.trunc(rawParams.limit) : 50;
      const limit = Math.min(Math.max(1, limitRaw), PEER_AUDIT_MAX_ENTRIES);
      return ok(id, {
        hostId: options.hostId,
        entries: auditRing.slice(-limit).reverse(),
      });
    }

    if (method === "peer.shell.abort") {
      const requestId = typeof rawParams?.requestId === "string" ? rawParams.requestId : "";
      if (!requestId) return fail(id, "PEER_INVALID_PARAM", "requestId is required");
      const aborted = shell.abort(requestId);
      record({
        fromHostId,
        method,
        target: requestId,
        requestId,
        outcome: aborted ? "ok" : "error",
        code: aborted ? undefined : "PEER_NO_SUCH_RUN",
        durationMs: Date.now() - startedAt,
        approval: false,
      });
      return ok(id, { aborted, requestId });
    }

    const params = rawParams ?? {};

    // --- app-level methods (project definitions) ----------------------------
    const extra = options.extras?.[method];
    if (extra) {
      try {
        const result = await extra(fromHostId, params);
        record({
          fromHostId,
          method,
          outcome: "ok",
          durationMs: Date.now() - startedAt,
          approval: false,
        });
        return ok(id, result);
      } catch (error) {
        const structured = error as { code?: unknown; message?: unknown; detail?: unknown };
        const code =
          typeof structured?.code === "string" && structured.code.startsWith("PEER_")
            ? structured.code
            : "PEER_PROJECT_FAILED";
        const message = error instanceof Error ? error.message : String(error);
        const detail =
          structured?.detail && typeof structured.detail === "object" && !Array.isArray(structured.detail)
            ? (structured.detail as Record<string, unknown>)
            : undefined;
        record({
          fromHostId,
          method,
          outcome:
            code === "PEER_APPROVAL_REQUIRED"
              ? "pending"
              : code.includes("DENIED") || code === "PEER_OUTSIDE_ROOT" || code === "PEER_WRITE_DISABLED"
                ? "denied"
                : "error",
          code,
          durationMs: Date.now() - startedAt,
          approval: false,
          detail: message,
        });
        return fail(id, code, message, detail);
      }
    }
    if (method.startsWith("peer.project.")) {
      return fail(id, "PEER_UNSUPPORTED", `this host does not serve ${method}`);
    }
    if (method.startsWith("peer.session.")) {
      return fail(id, "PEER_UNSUPPORTED", `this host does not serve ${method}`);
    }
    if (method.startsWith("peer.transfer.")) {
      return fail(id, "PEER_UNSUPPORTED", `this host does not serve ${method}`);
    }

    if (peerMethodNeedsPath(method) && !looksLikePath(params.path)) {
      return fail(id, "PEER_INVALID_PARAM", "path parameter is required");
    }

    // --- capability floor (global → device → project) ---------------------
    const policyTargetPath =
      method === "peer.shell.exec"
        ? typeof params.cwd === "string" && params.cwd.length > 0
          ? params.cwd
          : activeRoots()[0]?.raw
        : typeof params.path === "string"
          ? params.path
          : undefined;
    const effectivePolicy = isPeerMutatingMethod(method) ? policyFor(fromHostId, policyTargetPath) : undefined;
    const policySource =
      effectivePolicy?.source === "project" && effectivePolicy.matchedProjectIds.length === 1
        ? `project:${effectivePolicy.matchedProjectIds[0]}`
        : effectivePolicy?.source;

    if (method === "peer.fs.write" || method === "peer.fs.edit") {
      if (!effectivePolicy!.allowWrite) {
        record({
          fromHostId,
          method,
          target: typeof params.path === "string" ? params.path : undefined,
          outcome: "denied",
          code: "PEER_WRITE_DISABLED",
          durationMs: Date.now() - startedAt,
          approval: false,
          policySource,
        });
        return fail(id, "PEER_WRITE_DISABLED", "this host does not accept remote writes");
      }
    }
    if (method === "peer.shell.exec" && !effectivePolicy!.allowShell) {
      record({
        fromHostId,
        method,
        target: typeof params.cwd === "string" ? params.cwd : undefined,
        outcome: "denied",
        code: "PEER_SHELL_DISABLED",
        durationMs: Date.now() - startedAt,
        approval: false,
        policySource,
      });
      return fail(id, "PEER_SHELL_DISABLED", "this host does not accept remote shell commands");
    }

    // --- approval challenge ------------------------------------------------
    const digest = isPeerMutatingMethod(method) ? requestDigest(method, params) : "";
    const ticket = (params.approval as { ticket?: unknown } | undefined)?.ticket;
    const approved = isPeerMutatingMethod(method) && consumeTicket(ticket, digest);
    if (effectivePolicy && approvalNeeded(method, effectivePolicy) && !approved) {
      const issued = issueTicket(digest);
      const summary = summarize(method, params);
      record({
        fromHostId,
        method,
        target: typeof params.path === "string" ? params.path : typeof params.cwd === "string" ? params.cwd : undefined,
        requestId: typeof params.requestId === "string" ? params.requestId : undefined,
        outcome: "pending",
        code: "PEER_APPROVAL_REQUIRED",
        durationMs: Date.now() - startedAt,
        approval: false,
        policySource,
        detail: summary,
      });
      return fail(id, "PEER_APPROVAL_REQUIRED", `approval required on ${options.hostId}`, {
        ticket: issued.ticket,
        expiresInMs: issued.expiresInMs,
        summary,
        method,
      });
    }

    // --- writes -------------------------------------------------------------
    if (method === "peer.fs.write") {
      const content = params.content;
      if (typeof content !== "string") {
        return fail(id, "PEER_INVALID_PARAM", "content parameter is required");
      }
      if (Buffer.byteLength(content, "utf8") > PEER_MAX_WRITE_BYTES) {
        return fail(id, "PEER_TOO_LARGE", `content exceeds ${PEER_MAX_WRITE_BYTES} bytes`);
      }
      const resolved = resolveForMutation(params.path as string);
      if ("error" in resolved) {
        record({
          fromHostId,
          method,
          target: String(params.path),
          outcome: "denied",
          code: resolved.code,
          durationMs: Date.now() - startedAt,
          approval: approved,
        });
        return fail(id, resolved.code, resolved.error);
      }
      try {
        const existed = existsSync(resolved.canonical) && statSync(resolved.canonical).isFile();
        if (params.createDirectories !== false) mkdirSync(path.dirname(resolved.canonical), { recursive: true });
        writeFileSync(resolved.canonical, content, "utf8");
        const bytes = Buffer.byteLength(content, "utf8");
        record({
          fromHostId,
          method,
          target: resolved.canonical,
          outcome: "ok",
          durationMs: Date.now() - startedAt,
          approval: approved,
        });
        return ok(id, { path: resolved.canonical, bytes, created: !existed });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        record({
          fromHostId,
          method,
          target: resolved.canonical,
          outcome: "error",
          code,
          durationMs: Date.now() - startedAt,
          approval: approved,
        });
        return fail(id, code === "EACCES" ? "PEER_DENIED" : "PEER_IO", `write failed: ${String(code ?? error)}`);
      }
    }

    if (method === "peer.fs.edit") {
      const edits = Array.isArray(params.edits) ? params.edits : [];
      if (edits.length === 0 || edits.length > 100) {
        return fail(id, "PEER_INVALID_PARAM", "edits must be a non-empty array (max 100)");
      }
      const resolved = resolveForMutation(params.path as string);
      if ("error" in resolved) {
        record({
          fromHostId,
          method,
          target: String(params.path),
          outcome: "denied",
          code: resolved.code,
          durationMs: Date.now() - startedAt,
          approval: approved,
        });
        return fail(id, resolved.code, resolved.error);
      }
      try {
        const before = readFileSync(resolved.canonical, "utf8");
        let after = before;
        let applied = 0;
        for (const edit of edits) {
          const candidate = edit as { oldText?: unknown; newText?: unknown };
          if (typeof candidate.oldText !== "string" || typeof candidate.newText !== "string") {
            return fail(id, "PEER_INVALID_PARAM", "each edit needs oldText and newText strings");
          }
          const occurrences = after.split(candidate.oldText).length - 1;
          if (occurrences === 0) return fail(id, "PEER_EDIT_NO_MATCH", `oldText not found in ${resolved.canonical}`);
          if (occurrences > 1 && params.replaceAll !== true) {
            return fail(id, "PEER_EDIT_NOT_UNIQUE", `oldText matches ${occurrences} times in ${resolved.canonical}`);
          }
          after =
            params.replaceAll === true
              ? after.split(candidate.oldText).join(candidate.newText)
              : after.replace(candidate.oldText, candidate.newText);
          applied += occurrences;
        }
        const bytes = Buffer.byteLength(after, "utf8");
        if (bytes > PEER_MAX_WRITE_BYTES) {
          return fail(id, "PEER_TOO_LARGE", `result exceeds ${PEER_MAX_WRITE_BYTES} bytes`);
        }
        writeFileSync(resolved.canonical, after, "utf8");
        record({
          fromHostId,
          method,
          target: resolved.canonical,
          outcome: "ok",
          durationMs: Date.now() - startedAt,
          approval: approved,
        });
        return ok(id, { path: resolved.canonical, replacements: applied, bytes });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        record({
          fromHostId,
          method,
          target: resolved.canonical,
          outcome: "error",
          code,
          durationMs: Date.now() - startedAt,
          approval: approved,
        });
        if (code === "ENOENT") return fail(id, "PEER_NOT_FOUND", "path does not exist");
        return fail(id, code === "EACCES" ? "PEER_DENIED" : "PEER_IO", `edit failed: ${String(code ?? error)}`);
      }
    }

    // --- shell --------------------------------------------------------------
    if (method === "peer.shell.exec") {
      const command = params.command;
      if (typeof command !== "string" || !command.trim()) {
        return fail(id, "PEER_INVALID_PARAM", "command parameter is required");
      }
      if (command.length > 16_000) return fail(id, "PEER_INVALID_PARAM", "command is too long");
      const shellName = params.shell === "powershell" ? "powershell" : params.shell === "bash" ? "bash" : undefined;
      if (!shellName) return fail(id, "PEER_INVALID_PARAM", "shell must be bash or powershell");
      let cwd: string;
      if (typeof params.cwd === "string" && params.cwd.length > 0) {
        const resolved = resolveInsideRoots(params.cwd);
        if ("error" in resolved) {
          record({
            fromHostId,
            method,
            target: params.cwd,
            outcome: "denied",
            code: resolved.code,
            durationMs: Date.now() - startedAt,
            approval: approved,
          });
          return fail(id, resolved.code, resolved.error);
        }
        try {
          if (!statSync(resolved.canonical).isDirectory()) {
            return fail(id, "PEER_NOT_A_DIR", "cwd is not a directory");
          }
        } catch {
          return fail(id, "PEER_NOT_FOUND", `cwd does not exist: ${resolved.canonical}`);
        }
        cwd = resolved.canonical;
      } else {
        const first = activeRoots()[0];
        if (!first) return fail(id, "PEER_NOT_CONFIGURED", "this host exposes no roots");
        cwd = first.raw;
      }
      const timeoutMs = Math.min(
        Math.max(
          1_000,
          typeof params.timeoutMs === "number"
            ? Math.trunc(params.timeoutMs)
            : (options.shellTimeoutMs ?? PEER_SHELL_TIMEOUT_MS),
        ),
        options.shellTimeoutMs ?? PEER_SHELL_TIMEOUT_MS,
      );
      const requestId = typeof params.requestId === "string" && params.requestId ? params.requestId : undefined;
      const result = await shell.run({
        shell: shellName,
        command,
        cwd,
        ...(requestId ? { requestId } : {}),
        timeoutMs,
      });
      record({
        fromHostId,
        method,
        target: cwd,
        requestId,
        outcome: result.unavailable || (result.exitCode !== 0 && !result.aborted) ? "error" : "ok",
        code: result.unavailable ? "PEER_SHELL_UNAVAILABLE" : result.timedOut ? "PEER_SHELL_TIMEOUT" : undefined,
        durationMs: Date.now() - startedAt,
        approval: approved,
        detail: command.length > 200 ? `${command.slice(0, 200)}…` : command,
      });
      if (result.unavailable) return shellFailure(id, result, shellName);
      return ok(id, {
        ...result,
        cwd,
        shell: shellName,
        requestId,
      });
    }

    // --- reads / stat / list / grep / find -----------------------------------
    const resolved = resolveInsideRoots(params.path as string);
    if ("error" in resolved) return fail(id, resolved.code, resolved.error);

    if (method === "peer.fs.stat") {
      try {
        const info = statSync(resolved.canonical);
        return ok(id, {
          exists: true,
          isFile: info.isFile(),
          isDirectory: info.isDirectory(),
          size: info.size,
          mtimeMs: info.mtimeMs,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return ok(id, { exists: false });
        return fail(id, code === "EACCES" ? "PEER_DENIED" : "PEER_IO", `stat failed: ${String(code ?? error)}`);
      }
    }

    if (method === "peer.fs.list") {
      try {
        if (!statSync(resolved.canonical).isDirectory()) return fail(id, "PEER_NOT_A_DIR", "path is not a directory");
        const maxDepth =
          typeof params.maxDepth === "number" && Number.isFinite(params.maxDepth) && params.maxDepth >= 1
            ? Math.trunc(params.maxDepth)
            : undefined;
        const entries: Entry[] = [];
        walk(
          resolved.canonical,
          0,
          { seen: 0, truncated: false },
          (absolute, entry) => {
            if (entries.length >= PEER_MAX_LIST_ENTRIES) return "stop";
            entries.push({ ...entry, name: path.relative(resolved.canonical, absolute) || entry.name });
          },
          maxDepth,
        );
        entries.sort((a, b) => a.name.localeCompare(b.name));
        return ok(id, {
          path: resolved.canonical,
          entries,
          truncated: entries.length >= PEER_MAX_LIST_ENTRIES,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return fail(id, "PEER_NOT_FOUND", `path does not exist: ${resolved.canonical}`);
        return fail(id, code === "EACCES" ? "PEER_DENIED" : "PEER_IO", `list failed: ${String(code ?? error)}`);
      }
    }

    if (method === "peer.fs.grep" || method === "peer.fs.find") {
      const pattern = typeof params.pattern === "string" ? params.pattern : "";
      if (!pattern) return fail(id, "PEER_INVALID_PARAM", "pattern parameter is required");
      const isGrep = method === "peer.fs.grep";
      let expression: RegExp | undefined;
      if (isGrep) {
        try {
          expression = new RegExp(pattern, params.ignoreCase === true ? "i" : "");
        } catch {
          return fail(id, "PEER_INVALID_PARAM", `invalid regular expression: ${pattern}`);
        }
      }
      const matches: Array<Record<string, unknown>> = [];
      const state = { seen: 0, truncated: false };
      walk(resolved.canonical, 0, state, (absolute, entry) => {
        if (entry.type === "directory") return;
        if (entry.type !== "file") return;
        if (!isGrep) {
          if (!matchesGlob(entry.name, pattern) && !absolute.includes(pattern)) return;
          matches.push({ path: absolute, type: "file", size: entry.size ?? 0 });
          if (matches.length >= PEER_MAX_FIND_RESULTS) return "stop";
          return;
        }
        const size = entry.size ?? 0;
        if (size > PEER_MAX_GREP_FILE_BYTES) return;
        let body: string;
        try {
          body = readFileSync(absolute, "utf8");
        } catch {
          return;
        }
        if (body.includes("\u0000")) return; // binary
        const lines = body.split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index] as string;
          if (!expression?.test(line)) continue;
          matches.push({ path: absolute, line: index + 1, text: line.trim().slice(0, 500) });
          if (matches.length >= PEER_MAX_GREP_MATCHES) return "stop";
        }
      });
      return ok(id, {
        path: resolved.canonical,
        matches,
        truncated: state.truncated || matches.length >= (isGrep ? PEER_MAX_GREP_MATCHES : PEER_MAX_FIND_RESULTS),
      });
    }

    if (method === "peer.fs.readBinary") {
      const offset = typeof params.offset === "number" ? Math.trunc(params.offset) : 0;
      const length = typeof params.length === "number" ? Math.trunc(params.length) : PEER_MAX_BINARY_CHUNK_BYTES;
      if (
        !Number.isFinite(offset) ||
        offset < 0 ||
        !Number.isFinite(length) ||
        length < 1 ||
        length > PEER_MAX_BINARY_CHUNK_BYTES
      ) {
        return fail(
          id,
          "PEER_INVALID_PARAM",
          `offset must be >= 0 and length within 1..${PEER_MAX_BINARY_CHUNK_BYTES}`,
        );
      }
      try {
        const info = statSync(resolved.canonical);
        if (!info.isFile()) return fail(id, "PEER_NOT_A_FILE", "path is not a regular file");
        if (offset >= info.size) {
          return ok(id, { path: resolved.canonical, size: info.size, offset, base64: "", eof: true });
        }
        const count = Math.min(length, info.size - offset);
        const buffer = Buffer.alloc(count);
        const fd = openSync(resolved.canonical, "r");
        let read = 0;
        try {
          while (read < count) {
            const n = readSync(fd, buffer, read, count - read, offset + read);
            if (n <= 0) break;
            read += n;
          }
        } finally {
          closeSync(fd);
        }
        return ok(id, {
          path: resolved.canonical,
          size: info.size,
          offset,
          base64: buffer.subarray(0, read).toString("base64"),
          eof: offset + read >= info.size,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return fail(id, "PEER_NOT_FOUND", "path does not exist");
        return fail(id, code === "EACCES" ? "PEER_DENIED" : "PEER_IO", `read failed: ${String(code ?? error)}`);
      }
    }

    if (method === "peer.git.status") {
      return ok(id, await getGitStatus(resolved.canonical));
    }

    if (method === "peer.git.diff") {
      return ok(id, await getGitFileDiff(path.dirname(resolved.canonical), resolved.canonical));
    }

    // peer.fs.read
    try {
      const info = statSync(resolved.canonical);
      if (!info.isFile()) return fail(id, "PEER_NOT_A_FILE", "path is not a regular file");
      if (info.size > maxReadBytes) {
        // Metadata only: the caller can decide to read a slice itself rather
        // than pulling megabytes into an encrypted frame.
        return ok(id, { path: resolved.canonical, size: info.size, truncated: true, content: "", maxReadBytes });
      }
      const raw = readFileSync(resolved.canonical, "utf8");
      const offset = typeof params.offset === "number" ? Math.max(1, Math.trunc(params.offset)) : undefined;
      const limit = typeof params.limit === "number" ? Math.max(1, Math.trunc(params.limit)) : undefined;
      if (offset === undefined && limit === undefined) {
        return ok(id, { path: resolved.canonical, size: info.size, truncated: false, content: raw });
      }
      const lines = raw.split(/\r?\n/);
      const startIndex = (offset ?? 1) - 1;
      const slice = lines.slice(startIndex, limit === undefined ? undefined : startIndex + limit);
      return ok(id, {
        path: resolved.canonical,
        size: info.size,
        truncated: false,
        startLine: startIndex + 1,
        totalLines: lines.length,
        content: slice.join("\n"),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return fail(id, "PEER_NOT_FOUND", "path does not exist");
      return fail(id, code === "EACCES" ? "PEER_DENIED" : "PEER_IO", `read failed: ${String(code ?? error)}`);
    }
  };

  handler.authorizeTransferRead = (fromHostId, candidatePath) => {
    const startedAt = Date.now();
    if (!looksLikePath(candidatePath)) {
      return { ok: false, code: "PEER_INVALID_PARAM", message: "path parameter is required" };
    }
    const resolved = resolveInsideRoots(candidatePath);
    if ("error" in resolved) {
      record({
        fromHostId,
        method: "peer.transfer.requestFile",
        target: candidatePath,
        outcome: "denied",
        code: resolved.code,
        durationMs: Date.now() - startedAt,
        approval: false,
      });
      return { ok: false, code: resolved.code, message: resolved.error };
    }
    return { ok: true, canonical: resolved.canonical };
  };

  handler.authorizeTransferWrite = (fromHostId, input) => {
    const startedAt = Date.now();
    if (!looksLikePath(input.targetPath)) {
      return { ok: false, code: "PEER_INVALID_PARAM", message: "targetPath parameter is required" };
    }
    const effectivePolicy = policyFor(fromHostId, input.targetPath);
    const policySource =
      effectivePolicy.source === "project" && effectivePolicy.matchedProjectIds.length === 1
        ? `project:${effectivePolicy.matchedProjectIds[0]}`
        : effectivePolicy.source;
    if (!effectivePolicy.allowWrite) {
      record({
        fromHostId,
        method: "peer.transfer.offer",
        target: input.targetPath,
        outcome: "denied",
        code: "PEER_WRITE_DISABLED",
        durationMs: Date.now() - startedAt,
        approval: false,
        policySource,
      });
      return { ok: false, code: "PEER_WRITE_DISABLED", message: "this host does not accept remote writes" };
    }
    const resolved = resolveForMutation(input.targetPath);
    if ("error" in resolved) {
      record({
        fromHostId,
        method: "peer.transfer.offer",
        target: input.targetPath,
        outcome: "denied",
        code: resolved.code,
        durationMs: Date.now() - startedAt,
        approval: false,
        policySource,
      });
      return { ok: false, code: resolved.code, message: resolved.error };
    }
    const digest = requestDigest("peer.transfer.offer", {
      path: resolved.canonical,
      sha256: input.sha256,
      size: input.size,
    });
    const consume = input.consumeApproval !== false;
    let approved = false;
    if (effectivePolicy.requireWriteApproval) {
      if (consume) {
        approved = consumeTicket(input.approvalTicket, digest);
      } else if (typeof input.approvalTicket === "string" && input.approvalTicket) {
        const entry = tickets.get(input.approvalTicket);
        approved = Boolean(entry && entry.expiresAt > Date.now() && entry.digest === digest);
      }
      if (!approved) {
        const issued = issueTicket(digest);
        const summary = `transfer ${input.fileName} (${input.size} bytes) -> ${resolved.canonical}`;
        record({
          fromHostId,
          method: "peer.transfer.offer",
          target: resolved.canonical,
          outcome: "pending",
          code: "PEER_APPROVAL_REQUIRED",
          durationMs: Date.now() - startedAt,
          approval: false,
          policySource,
          detail: summary,
        });
        return {
          ok: false,
          code: "PEER_APPROVAL_REQUIRED",
          message: `approval required on ${options.hostId}`,
          detail: {
            ticket: issued.ticket,
            expiresInMs: issued.expiresInMs,
            summary,
            method: "peer.transfer.offer",
          },
        };
      }
    }
    return { ok: true, canonical: resolved.canonical, approved };
  };

  handler.dispose = () => shell.abortAll();
  return handler;
}
