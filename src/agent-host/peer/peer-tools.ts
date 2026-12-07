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
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { PEER_REQUEST_TIMEOUT_MS, PEER_SHELL_REQUEST_TIMEOUT_MS } from "./policy.ts";
import { getPeerToolRouter, type PeerRoutedResponse } from "./peer-router.ts";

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
  return {
    command: String(args.command ?? ""),
    shell: toolName,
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
  ctx: { ui?: ToolUi; hasUI?: boolean } | undefined,
  signal: AbortSignal | undefined,
): Promise<PeerRoutedResponse> {
  const router = getPeerToolRouter();
  if (!router) throw new Error("peer plane is not configured");
  const first = await router.request(hostId, method, params, timeoutMs);
  if (first.ok || first.error?.code !== "PEER_APPROVAL_REQUIRED") return first;

  const detail = (first.error?.detail ?? {}) as { ticket?: unknown; summary?: unknown };
  if (typeof detail.ticket !== "string" || !detail.ticket) {
    throw new Error(`PEER_APPROVAL_REQUIRED on ${hostId}: the peer did not issue an approval ticket`);
  }
  const summary = typeof detail.summary === "string" ? detail.summary : `${method} on ${hostId}`;
  const ui = ctx?.ui;
  const canAsk = ctx?.hasUI !== false && typeof ui?.confirm === "function";
  const confirmed = canAsk
    ? await ui!.confirm!(
        `Approve remote run on ${hostId}?`,
        `${summary}\n\nThis is a paired host: the request only continues if you approve it here.`,
        signal ? { signal } : undefined,
      )
    : false;
  if (!confirmed) throw new Error(`PEER_APPROVAL_DENIED on ${hostId}: ${summary}`);
  return router.request(hostId, method, { ...params, approval: { ticket: detail.ticket } }, timeoutMs);
}

/**
 * Wrap directory and shell tools with `host` routing. A host that is not in the
 * paired list fails here instead of leaking an unanswerable frame to the relay.
 */
export function withPeerHostRouting(tools: readonly ToolDefinition[]): ToolDefinition[] {
  const router = getPeerToolRouter();
  if (!router) return [...tools];
  return tools.map((tool) => {
    if (!ROUTED_TOOLS.has(tool.name) || !METHODS[tool.name]) return tool;
    const parameters = tool.parameters as typeof tool.parameters & { properties?: Record<string, unknown> };
    const writable = !["read", "grep", "find", "ls"].includes(tool.name);
    return {
      ...tool,
      description: `${tool.description}\nOptional host selects a paired machine (${router.hosts().join(", ") || "none"}); omit it to run on this machine. Remote paths are absolute on that machine and must stay inside its exposed directories.${writable ? " Remote writes and commands are checked again on the other machine and may require a confirmation there." : ""}`,
      parameters: {
        ...parameters,
        properties: {
          ...parameters.properties,
          host: {
            type: "string",
            description: "Paired host id to execute on; omit for this machine.",
          },
        },
      },
      async execute(id, input, signal, update, context) {
        const { host, cwd: requestedCwd, ...args } = input as Params;
        if (requestedCwd !== undefined && typeof requestedCwd !== "string")
          throw new Error("Project cwd must be a string");
        const self = router.selfHostId();
        if (host === undefined || host === "" || host === self) {
          const localInput = requestedCwd !== undefined ? { ...args, cwd: requestedCwd } : args;
          return tool.execute(id, localInput, signal, update, context);
        }
        if (typeof host !== "string") throw new Error("host must be a string");
        if (!router.hosts().includes(host)) {
          throw new Error(`unknown host: ${host} (paired: ${router.hosts().join(", ") || "none"})`);
        }
        if (signal?.aborted) throw abortReason(signal);

        const method = METHODS[tool.name] as string;
        const remote = remoteParams(
          tool.name,
          { ...args, ...(requestedCwd !== undefined ? { cwd: requestedCwd } : {}) },
          id,
        );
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
            sendWithApproval(host, method, remote, timeoutMs, context, signal),
            aborted,
          ]);
          if (!response.ok) throw new Error(describeError(host, response));
          return text(formatRemote(tool.name, host, response.result));
        } finally {
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        }
      },
    };
  });
}
