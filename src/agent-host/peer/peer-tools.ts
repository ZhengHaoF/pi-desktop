/**
 * Session-tool bridge: `read`/`grep`/`find`/`ls` and `write`/`edit`/`bash`/
 * `powershell` gain an optional `host` parameter. Without it (or with this
 * machine's own id) the local tool runs untouched; with a paired host id the
 * call goes over the peer plane and the answer is formatted like the local
 * result.
 *
 * Two M2 behaviors live here rather than in the peer service:
 * - **approval**: the remote host answers PEER_APPROVAL_REQUIRED with a ticket;
 *   the human driving this session confirms through the normal UI dialog (so
 *   the card also reaches the phone through the existing approval mirror), and
 *   the call is retried with that one-use ticket.
 * - **abort**: a stopped turn sends `peer.shell.abort` for the tool-call id, so
 *   the process tree dies on the machine that is actually running it.
 *
 * Paths stay absolute: a peer path is meaningful only on that machine, and the
 * remote side re-checks it against its own exposed roots.
 */
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { PEER_REQUEST_TIMEOUT_MS, PEER_SHELL_REQUEST_TIMEOUT_MS } from "./policy.ts";
import { getPeerToolRouter, type PeerRoutedResponse } from "./peer-router.ts";

export interface PeerHostRoutingDefaults {
  remoteOnly?: boolean;
  defaultHostId?: string;
  defaultCwd?: string;
  anchorCwd?: string;
  hostLabels?: Record<string, string>;
}

const REMOTE_APPROVAL_ALLOW_ONCE = "允许本次";
const REMOTE_APPROVAL_ALLOW_SESSION = "本会话允许此电脑执行命令";
const REMOTE_APPROVAL_DENY = "拒绝";

/** Session-scoped in-memory shell approval memory (never persisted, cleared on PEER_SHELL_DISABLED). */
const rememberedRemoteShellHosts = new Map<string, Set<string>>();

export function clearRememberedRemoteShellApprovals(sessionId?: string): void {
  if (sessionId) rememberedRemoteShellHosts.delete(sessionId);
  else rememberedRemoteShellHosts.clear();
}

function isRememberedForSession(sessionId: string | undefined, hostId: string): boolean {
  if (!sessionId) return false;
  return rememberedRemoteShellHosts.get(sessionId)?.has(hostId) === true;
}

function rememberForSession(sessionId: string | undefined, hostId: string): void {
  if (!sessionId) return;
  let hosts = rememberedRemoteShellHosts.get(sessionId);
  if (!hosts) {
    hosts = new Set();
    rememberedRemoteShellHosts.set(sessionId, hosts);
  }
  hosts.add(hostId);
}

function forgetForSession(sessionId: string | undefined, hostId: string): void {
  if (!sessionId) return;
  const hosts = rememberedRemoteShellHosts.get(sessionId);
  if (!hosts) return;
  hosts.delete(hostId);
  if (hosts.size === 0) rememberedRemoteShellHosts.delete(sessionId);
}

function formatHostDisplay(hostId: string, hostLabels?: Record<string, string>): string {
  const label = hostLabels?.[hostId]?.trim();
  return label && label !== hostId ? `${label} (${hostId})` : hostId;
}

function compactSummary(summary: string): string {
  return summary.length > 320 ? `${summary.slice(0, 320)}…` : summary;
}

const ROUTED_TOOLS = new Set(["read", "grep", "find", "ls", "write", "edit", "bash", "powershell"]);

const METHODS: Record<string, string> = {
  read: "peer.fs.read",
  grep: "peer.fs.grep",
  find: "peer.fs.find",
  ls: "peer.fs.list",
  write: "peer.fs.write",
  edit: "peer.fs.edit",
  bash: "peer.shell.exec",
  powershell: "peer.shell.exec",
};

const SHELL_TOOLS = new Set(["bash", "powershell"]);

type Params = Record<string, unknown>;

interface ToolUi {
  confirm?: (title: string, message: string, options?: { signal?: AbortSignal; timeout?: number }) => Promise<boolean>;
  select?: (
    title: string,
    options: string[],
    opts?: { signal?: AbortSignal; timeout?: number },
  ) => Promise<string | undefined>;
}

interface ToolContext {
  ui?: ToolUi;
  hasUI?: boolean;
  sessionManager?: { getSessionId?: () => string };
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: {} };
}

function numberParam(params: Params, key: string): number | undefined {
  const raw = params[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function boolParam(params: Params, key: string): boolean | undefined {
  const raw = params[key];
  return typeof raw === "boolean" ? raw : undefined;
}

function isRemoteAbsolutePath(candidate: string): boolean {
  return path.posix.isAbsolute(candidate) || path.win32.isAbsolute(candidate);
}

function remotePathApi(baseCwd: string) {
  return baseCwd.startsWith("/") ? path.posix : path.win32;
}

function normalizeComparisonPath(candidate: string): string {
  const resolved = path.resolve(candidate);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function remapAnchorPath(candidate: string, anchorCwd: string | undefined, remoteCwd: string): string {
  if (!anchorCwd || !path.isAbsolute(candidate)) return candidate;
  const rel = path.relative(normalizeComparisonPath(anchorCwd), normalizeComparisonPath(candidate));
  if (rel === "") return remoteCwd;
  if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
    const api = remotePathApi(remoteCwd);
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    return api.resolve(remoteCwd, ...segments);
  }
  return candidate;
}

function resolveRemoteInput(
  toolName: string,
  args: Params,
  hostId: string,
  defaults?: PeerHostRoutingDefaults,
): Params {
  if (!defaults?.defaultCwd || hostId !== defaults.defaultHostId) return args;
  const remoteCwd = defaults.defaultCwd;
  const api = remotePathApi(remoteCwd);
  if (SHELL_TOOLS.has(toolName)) {
    const rawCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    if (!rawCwd || rawCwd === ".") return { ...args, cwd: remoteCwd };
    const mapped = remapAnchorPath(rawCwd, defaults.anchorCwd, remoteCwd);
    return { ...args, cwd: isRemoteAbsolutePath(mapped) ? mapped : api.resolve(remoteCwd, mapped) };
  }
  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!rawPath || rawPath === ".") {
    if (toolName === "ls" || toolName === "grep" || toolName === "find") {
      return { ...args, path: remoteCwd };
    }
    return args;
  }
  const mapped = remapAnchorPath(rawPath, defaults.anchorCwd, remoteCwd);
  return { ...args, path: isRemoteAbsolutePath(mapped) ? mapped : api.resolve(remoteCwd, mapped) };
}

/** Forward only what the peer service understands; unknown tool params stay local. */
function remoteParams(toolName: string, args: Params, id: string): Params {
  if (toolName === "read") {
    const path = String(args.path ?? "");
    const offset = numberParam(args, "offset");
    const limit = numberParam(args, "limit");
    return { path, ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) };
  }
  if (toolName === "grep") {
    return {
      path: String(args.path ?? ""),
      pattern: String(args.pattern ?? ""),
      ...(boolParam(args, "ignoreCase") ? { ignoreCase: true } : {}),
    };
  }
  if (toolName === "find") return { path: String(args.path ?? ""), pattern: String(args.pattern ?? "") };
  if (toolName === "ls") return { path: String(args.path ?? "") };
  if (toolName === "write") return { path: String(args.path ?? ""), content: String(args.content ?? "") };
  if (toolName === "edit") {
    const edits = Array.isArray(args.edits)
      ? args.edits.filter(
          (entry): entry is { oldText: string; newText: string } =>
            Boolean(entry) &&
            typeof (entry as { oldText?: unknown }).oldText === "string" &&
            typeof (entry as { newText?: unknown }).newText === "string",
        )
      : [];
    return {
      path: String(args.path ?? ""),
      edits,
      ...(boolParam(args, "replaceAll") ? { replaceAll: true } : {}),
    };
  }
  // bash / powershell
  const timeoutSeconds = numberParam(args, "timeout");
  const explicitShell = args.shell === "powershell" || args.shell === "bash" ? args.shell : undefined;
  return {
    command: String(args.command ?? ""),
    shell: explicitShell ?? toolName,
    ...(typeof args.cwd === "string" && args.cwd ? { cwd: args.cwd } : {}),
    requestId: id,
    ...(timeoutSeconds !== undefined ? { timeoutMs: Math.trunc(timeoutSeconds * 1000) } : {}),
  };
}

function describeError(hostId: string, response: PeerRoutedResponse): string {
  const code = response.error?.code ?? "PEER_ERROR";
  const message = response.error?.message ?? "peer request failed";
  return `${code} on ${hostId}: ${message}`;
}

/**
 * The project's default directory is routed implicitly, so once it is missing
 * on the remote machine every tool call fails the same way. Name the directory
 * and the way to create it instead of leaving the caller to guess.
 */
function missingDefaultDirectoryHint(
  toolName: string,
  resolvedInput: Params,
  defaults: PeerHostRoutingDefaults | undefined,
  response: PeerRoutedResponse,
): string {
  if (response.error?.code !== "PEER_NOT_FOUND" || !defaults?.defaultCwd) return "";
  const isShell = SHELL_TOOLS.has(toolName);
  const target = isShell ? resolvedInput.cwd : resolvedInput.path;
  if (target !== defaults.defaultCwd) return "";
  const created = `mkdir -p '${defaults.defaultCwd.replace(/\\/g, "/")}'`;
  return ` This is the project's default directory on the remote host and it has not been created there yet. Create it on that machine first (for example bash: ${created}; writing a file with an absolute path inside it creates the directory too), or pass an explicit ${isShell ? "cwd" : "path"} inside the host's exposed directories.`;
}

function formatRemote(toolName: string, hostId: string, result: unknown): string {
  const body = (result ?? {}) as Record<string, unknown>;
  if (toolName === "read") {
    const content = typeof body.content === "string" ? body.content : "";
    const header = `<${hostId}:${String(body.path ?? "")}>`;
    if (body.truncated === true) {
      return `${header}\n[file is ${String(body.size ?? "?")} bytes, larger than the peer read cap; content omitted]`;
    }
    return `${header}\n${content}`;
  }
  if (toolName === "ls") {
    const entries = Array.isArray(body.entries) ? (body.entries as Array<Record<string, unknown>>) : [];
    const lines = entries.map((entry) => {
      const type = entry.type === "directory" ? "dir" : entry.type === "file" ? "file" : "other";
      return `${type} ${String(entry.name ?? "")}`;
    });
    return [`<${hostId}:${String(body.path ?? "")}>`, ...lines].join("\n");
  }
  if (toolName === "write") {
    const created = body.created === true ? "created" : "overwritten";
    return `<${hostId}:${String(body.path ?? "")}>\nWrote ${String(body.bytes ?? 0)} bytes (${created}).`;
  }
  if (toolName === "edit") {
    return `<${hostId}:${String(body.path ?? "")}>\nApplied ${String(body.replacements ?? 0)} replacement(s); file is now ${String(body.bytes ?? 0)} bytes.`;
  }
  if (SHELL_TOOLS.has(toolName)) {
    const stdout = typeof body.stdout === "string" ? body.stdout : "";
    const stderr = typeof body.stderr === "string" ? body.stderr : "";
    const lines = [`<${hostId}:${String(body.cwd ?? "")}>`];
    if (stdout) lines.push(stdout.trimEnd());
    if (stderr) lines.push(stderr.trimEnd());
    if (body.truncated === true) lines.push("[output truncated]");
    if (body.timedOut === true) lines.push("[timed out; process tree killed]");
    if (body.aborted === true) lines.push("[aborted by the session]");
    lines.push(`Exit code: ${body.exitCode === null ? "none" : String(body.exitCode ?? "?")}`);
    return lines.join("\n");
  }
  const matches = Array.isArray(body.matches) ? (body.matches as Array<Record<string, unknown>>) : [];
  if (toolName === "grep") {
    return matches.map((match) => `${String(match.path)}:${String(match.line)}: ${String(match.text)}`).join("\n");
  }
  return matches.map((match) => `${String(match.path)}`).join("\n");
}

function abortReason(signal: AbortSignal): Error {
  const reason = (signal as AbortSignal & { reason?: unknown }).reason;
  return reason instanceof Error ? reason : new Error("aborted");
}

/**
 * Send the call; when the peer demands an approval, ask this session's user and
 * retry with the issued one-use ticket. A denied or unavailable dialog fails
 * the tool call instead of silently running on the other PC.
 */
async function sendWithApproval(
  hostId: string,
  method: string,
  params: Params,
  timeoutMs: number,
  ctx: ToolContext | undefined,
  signal: AbortSignal | undefined,
  hostLabels?: Record<string, string>,
): Promise<PeerRoutedResponse> {
  const router = getPeerToolRouter();
  if (!router) throw new Error("peer plane is not configured");
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  const isShell = method === "peer.shell.exec";
  const first = await router.request(hostId, method, params, timeoutMs);
  if (!first.ok && first.error?.code === "PEER_SHELL_DISABLED") {
    forgetForSession(sessionId, hostId);
    return first;
  }
  if (first.ok || first.error?.code !== "PEER_APPROVAL_REQUIRED") return first;

  const detail = (first.error?.detail ?? {}) as { ticket?: unknown; summary?: unknown };
  if (typeof detail.ticket !== "string" || !detail.ticket) {
    throw new Error(`PEER_APPROVAL_REQUIRED on ${hostId}: the peer did not issue an approval ticket`);
  }
  const summary = typeof detail.summary === "string" ? detail.summary : `${method} on ${hostId}`;
  const displayHost = formatHostDisplay(hostId, hostLabels);

  if (isShell && isRememberedForSession(sessionId, hostId)) {
    const retried = await router.request(hostId, method, { ...params, approval: { ticket: detail.ticket } }, timeoutMs);
    if (!retried.ok && retried.error?.code === "PEER_SHELL_DISABLED") forgetForSession(sessionId, hostId);
    return retried;
  }

  const ui = ctx?.ui;
  const hasUi = ctx?.hasUI !== false;
  let rememberSession = false;
  let confirmed = false;
  if (hasUi && isShell && sessionId && typeof ui?.select === "function") {
    const choice = await ui.select(
      `允许在 ${displayHost} 上执行远程命令？\n\n${compactSummary(summary)}`,
      [REMOTE_APPROVAL_ALLOW_ONCE, REMOTE_APPROVAL_ALLOW_SESSION, REMOTE_APPROVAL_DENY],
      signal ? { signal } : undefined,
    );
    if (choice === REMOTE_APPROVAL_ALLOW_SESSION) {
      confirmed = true;
      rememberSession = true;
    } else if (choice === REMOTE_APPROVAL_ALLOW_ONCE) {
      confirmed = true;
    }
  } else if (hasUi && typeof ui?.confirm === "function") {
    confirmed = await ui.confirm(
      `允许在 ${displayHost} 上执行远程操作？`,
      `${summary}\n\n这是已关联的远程电脑，仅在你本机确认后才会继续执行。`,
      signal ? { signal } : undefined,
    );
  }
  if (!confirmed) throw new Error(`PEER_APPROVAL_DENIED on ${hostId}: ${summary}`);
  const retried = await router.request(hostId, method, { ...params, approval: { ticket: detail.ticket } }, timeoutMs);
  if (!retried.ok && retried.error?.code === "PEER_SHELL_DISABLED") {
    forgetForSession(sessionId, hostId);
    return retried;
  }
  if (rememberSession) rememberForSession(sessionId, hostId);
  return retried;
}

/**
 * Wrap directory and shell tools with `host` routing. A host that is not in the
 * paired list fails here instead of leaking an unanswerable frame to the relay.
 */
export function withPeerHostRouting(
  tools: readonly ToolDefinition[],
  defaults?: PeerHostRoutingDefaults,
): ToolDefinition[] {
  const router = getPeerToolRouter();
  const remoteOnly = defaults?.remoteOnly === true && Boolean(defaults.defaultHostId);
  if (!router) {
    if (!remoteOnly) return [...tools];
    return tools.map((tool) => {
      if (!ROUTED_TOOLS.has(tool.name) || !METHODS[tool.name]) return tool;
      return {
        ...tool,
        async execute() {
          throw new Error("Peer plane is not connected; cannot execute tools on a remote-only project.");
        },
      };
    });
  }
  return tools.map((tool) => {
    if (!ROUTED_TOOLS.has(tool.name) || !METHODS[tool.name]) return tool;
    const parameters = tool.parameters as typeof tool.parameters & { properties?: Record<string, unknown> };
    const writable = !["read", "grep", "find", "ls"].includes(tool.name);
    const isShellTool = SHELL_TOOLS.has(tool.name);
    const defaultHint = remoteOnly
      ? ` Omit host to run on ${defaults!.defaultHostId}${defaults?.defaultCwd ? ` in ${defaults.defaultCwd}` : ""}.`
      : " Omit it to run on this machine.";
    const shellHint = isShellTool
      ? ' Optional shell="powershell" targets PowerShell on remote Windows hosts (even from bash).'
      : "";
    return {
      ...tool,
      description: `${tool.description}\nOptional host selects a paired machine (${router.hosts().join(", ") || "none"});${defaultHint} Remote paths are absolute on that machine and must stay inside its exposed directories.${writable ? " Remote writes and commands are checked again on the other machine and may require a confirmation there." : ""}${shellHint}`,
      parameters: {
        ...parameters,
        properties: {
          ...parameters.properties,
          host: {
            type: "string",
            description: remoteOnly
              ? `Paired host id to execute on; defaults to ${defaults!.defaultHostId}.`
              : "Paired host id to execute on; omit for this machine.",
          },
          ...(isShellTool
            ? {
                shell: {
                  type: "string",
                  enum: ["bash", "powershell"],
                  description:
                    'Optional shell to use on the paired host ("bash" or "powershell"); pass "powershell" for Windows hosts without bash.',
                },
              }
            : {}),
        },
      },
      async execute(id, input, signal, update, context) {
        const { host: rawHost, cwd: requestedCwd, shell: rawShell, ...args } = input as Params;
        if (requestedCwd !== undefined && typeof requestedCwd !== "string")
          throw new Error("Project cwd must be a string");
        if (rawHost !== undefined && typeof rawHost !== "string") throw new Error("host must be a string");
        if (rawShell !== undefined && rawShell !== "bash" && rawShell !== "powershell") {
          throw new Error("shell must be bash or powershell");
        }
        const requestedHost = typeof rawHost === "string" ? rawHost.trim() : "";
        const self = router.selfHostId();
        if (remoteOnly && requestedHost === self) {
          throw new Error("This project has no local folders; run tools on the remote host instead.");
        }
        const host = remoteOnly ? requestedHost || defaults!.defaultHostId! : requestedHost;
        if (!remoteOnly && (!host || host === self)) {
          if (rawShell !== undefined && rawShell !== tool.name) {
            throw new Error(`shell="${rawShell}" is only supported when targeting a paired remote host.`);
          }
          const localInput = requestedCwd !== undefined ? { ...args, cwd: requestedCwd } : args;
          return tool.execute(id, localInput, signal, update, context);
        }
        if (!router.hosts().includes(host)) {
          throw new Error(`unknown host: ${host} (paired: ${router.hosts().join(", ") || "none"})`);
        }
        if (signal?.aborted) throw abortReason(signal);

        const method = METHODS[tool.name] as string;
        const resolvedInput = resolveRemoteInput(
          tool.name,
          {
            ...args,
            ...(requestedCwd !== undefined ? { cwd: requestedCwd } : {}),
            ...(rawShell !== undefined ? { shell: rawShell } : {}),
          },
          host,
          defaults,
        );
        const remote = remoteParams(tool.name, resolvedInput, id);
        const timeoutMs = SHELL_TOOLS.has(tool.name) ? PEER_SHELL_REQUEST_TIMEOUT_MS : PEER_REQUEST_TIMEOUT_MS;
        const shellRun = SHELL_TOOLS.has(tool.name) && typeof remote.requestId === "string";

        let onAbort: (() => void) | undefined;
        const aborted = new Promise<never>((_resolve, reject) => {
          if (!signal) return;
          onAbort = () => {
            if (shellRun) {
              // Best effort: the peer kills the tree even if this frame is slow.
              void router
                .request(host, "peer.shell.abort", { requestId: remote.requestId }, PEER_REQUEST_TIMEOUT_MS)
                .catch(() => undefined);
            }
            reject(abortReason(signal!));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });

        try {
          const response = await Promise.race([
            sendWithApproval(host, method, remote, timeoutMs, context, signal, defaults?.hostLabels),
            aborted,
          ]);
          if (!response.ok) {
            const hint = missingDefaultDirectoryHint(tool.name, resolvedInput, defaults, response);
            throw new Error(
              hint ? `${describeError(host, response).replace(/\.+$/, "")}.${hint}` : describeError(host, response),
            );
          }
          return text(formatRemote(tool.name, host, response.result));
        } finally {
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        }
      },
    };
  });
}
