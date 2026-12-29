/**
 * ExternalAgentMcpServer — hand-rolled MCP Streamable HTTP server (spec
 * 2025-06-18 / 2025-11-25) bound to loopback only. This is the ONLY file in
 * the external-agent plane allowed to open a listener; the controller and
 * policy files must stay listener-free (enforced by
 * scripts/check-desktop-security.mjs). No `@modelcontextprotocol/sdk` —
 * it is not installed, and the surface we need (initialize, tools/list,
 * tools/call, ping, progress notifications) is small.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { ExternalAgentAudit, isExternalAgentMethodAllowed } from "./policy.ts";

export const EXTERNAL_AGENT_SERVER_NAME = "pi-desktop-external-agent";
export const EXTERNAL_AGENT_DEFAULT_PORT = 8789;
export const LOOPBACK_HOST = "127.0.0.1";

/** Protocol versions this server can speak; the client's is echoed when listed. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ["2025-03-26", "2025-06-18", "2025-11-25"];
export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

/** Tool-result text budget (~10 KiB) shared with the Stage 3 tool layer. */
export const MAX_RESULT_CHARS = 10_000;
/** Structured-content string fields are individually capped well below the text budget. */
export const MAX_STRUCTURED_FIELD_CHARS = 4_096;
/** Total serialized structuredContent budget (~40 KiB); nested arrays shrink past it. */
export const MAX_STRUCTURED_CONTENT_BYTES = 40 * 1024;
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNAUTHORIZED = -32001;

export interface ExternalAgentProgressInfo {
  progress: number;
  total?: number;
  message?: string;
}

export interface ExternalAgentToolContext {
  /** Raw MCP progressToken when the client supplied one, else undefined. */
  progressToken?: string | number;
  reportProgress: (info: ExternalAgentProgressInfo) => void;
  signal: AbortSignal;
  audit: ExternalAgentAudit;
}

export interface ExternalAgentTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: ExternalAgentToolContext) => Promise<unknown> | unknown;
}

export interface ShapedToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** First pointer-shaped identifier on a result object, for follow-up reads. */
function pointerSuffix(value: Record<string, unknown>): string {
  for (const key of ["sessionId", "taskId", "id"]) {
    const raw = value[key];
    if (typeof raw === "string" && raw.length > 0) return `\n[pointer: ${key}=${raw}]`;
  }
  return "";
}

function truncateMiddle(text: string, budget: number): string {
  if (text.length <= budget || budget <= 0) return text;
  const dropped = text.length;
  // Marker length depends on the (fixed) dropped count, so budget once.
  const marker = `…${dropped} chars truncated…`;
  const keep = Math.max(0, budget - marker.length);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  const truncated = dropped - keep;
  return `${text.slice(0, head)}…${truncated} chars truncated…${tail > 0 ? text.slice(text.length - tail) : ""}`;
}

function capValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MAX_STRUCTURED_FIELD_CHARS ? truncateMiddle(value, MAX_STRUCTURED_FIELD_CHARS) : value;
  }
  if (Array.isArray(value)) return value.map(capValue);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value)) out[key] = capValue(field);
    return out;
  }
  return value;
}

function serializedBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Enforce the total structured budget: repeatedly replace the largest nested
 * array with a truncated copy `{items, truncated: true, dropped}` keeping
 * the first half of its elements. Returns undefined when no array can shrink
 * enough (caller then drops structuredContent entirely).
 */
function enforceStructuredBudget(value: Record<string, unknown>): Record<string, unknown> | undefined {
  for (let pass = 0; pass < 64 && serializedBytes(value) > MAX_STRUCTURED_CONTENT_BYTES; pass += 1) {
    let best: { parent: Record<string, unknown> | unknown[]; key: string | number; size: number } | undefined;
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach((item, index) => {
          if (Array.isArray(item) && item.length > 1) {
            const size = serializedBytes(item);
            if (!best || size > best.size) best = { parent: node, key: index, size };
          }
          visit(item);
        });
      } else if (isPlainObject(node)) {
        for (const [key, field] of Object.entries(node)) {
          if (Array.isArray(field) && field.length > 1) {
            const size = serializedBytes(field);
            if (!best || size > best.size) best = { parent: node, key, size };
          }
          visit(field);
        }
      }
    };
    visit(value);
    if (!best) return undefined;
    const parent = best.parent as Record<string, unknown>;
    const target = parent[best.key as string] as unknown[];
    const keep = Math.max(1, Math.floor(target.length / 2));
    if (parent.truncated === true && best.key === "items" && Array.isArray(parent.items)) {
      // Already a truncated wrapper: shrink `items` in place, accumlate `dropped`.
      parent.items = target.slice(0, keep);
      parent.dropped = (typeof parent.dropped === "number" ? parent.dropped : 0) + (target.length - keep);
    } else {
      parent[best.key as string] = {
        items: target.slice(0, keep),
        truncated: true,
        dropped: target.length - keep,
      };
    }
  }
  return serializedBytes(value) <= MAX_STRUCTURED_CONTENT_BYTES ? value : undefined;
}

function capStructured(value: Record<string, unknown>): Record<string, unknown> | undefined {
  return enforceStructuredBudget(capValue(value) as Record<string, unknown>);
}

/**
 * Shape an arbitrary tool-handler return value into an MCP CallToolResult:
 * text content capped at MAX_RESULT_CHARS (middle truncation + pointer note)
 * and, for plain-object results, a structuredContent twin with oversized
 * string fields capped individually.
 */
export function shapeToolResult(value: unknown): ShapedToolResult {
  if (value instanceof Error) {
    return { content: [{ type: "text", text: value.message }], isError: true };
  }
  const pointer = isPlainObject(value) ? pointerSuffix(value) : "";
  const rawText =
    typeof value === "string"
      ? value
      : (() => {
          try {
            return JSON.stringify(value, null, 2) ?? String(value);
          } catch {
            return String(value);
          }
        })();
  const text = truncateMiddle(rawText, MAX_RESULT_CHARS - pointer.length) + pointer;
  const result: ShapedToolResult = { content: [{ type: "text", text }] };
  if (isPlainObject(value)) {
    const structured = capStructured(value);
    if (structured !== undefined) result.structuredContent = structured;
  }
  return result;
}

/**
 * Policy gate for the Stage 3 `pi_call` tool: a Host RPC method may only be
 * forwarded when the external-agent allowlist admits it. Kept here (not only
 * in policy.ts) so the security gate can pin the server file to this check.
 */
export function assertExternalAgentMethodAllowed(method: unknown): string {
  if (typeof method !== "string" || !isExternalAgentMethodAllowed(method)) {
    throw new Error(`external-agent policy denied method: ${String(method)}`);
  }
  return method;
}

/** Constant-time bearer comparison: hash both sides so lengths never leak. */
export function tokenMatches(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function bearerToken(req: IncomingMessage): string {
  const header = req.headers.authorization;
  if (typeof header !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : "";
}

/** True when nothing else holds the TCP port (exclusive bind probe, relay precedent). */
export function probePortFree(port: number, host: string = LOOPBACK_HOST): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host, exclusive: true }, () => {
      probe.close(() => resolve(true));
    });
  });
}

export interface ExternalAgentMcpServerOptions {
  token: string;
  /** Server version reported in `initialize` (caller reads package.json). */
  version: string;
  tools?: ExternalAgentTool[];
  audit?: ExternalAgentAudit;
  log?: (message: string) => void;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}

export class ExternalAgentMcpServer {
  private readonly tools = new Map<string, ExternalAgentTool>();
  private readonly httpServer: Server;
  private actualPort: number | null = null;
  private running = false;
  private forceCloseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: ExternalAgentMcpServerOptions) {
    for (const tool of options.tools ?? []) this.registerTool(tool);
    this.httpServer = createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        this.options.log?.(`request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) this.sendJsonRpcError(res, null, INTERNAL_ERROR, "internal error");
      });
    });
  }

  get audit(): ExternalAgentAudit {
    return this.options.audit ?? new ExternalAgentAudit();
  }

  registerTool(tool: ExternalAgentTool): void {
    this.tools.set(tool.name, tool);
  }

  listTools(): ExternalAgentTool[] {
    return [...this.tools.values()];
  }

  get port(): number | null {
    return this.actualPort;
  }

  get url(): string {
    return this.actualPort === null ? "" : `http://${LOOPBACK_HOST}:${this.actualPort}/mcp`;
  }

  /**
   * Bind loopback only. Any other host is refused outright — this server
   * must never be reachable from the LAN. Port 0 (ephemeral) is allowed.
   */
  async start(port: number, host: string = LOOPBACK_HOST): Promise<{ port: number; url: string }> {
    if (host !== LOOPBACK_HOST) {
      throw new Error(`external-agent MCP server refuses non-loopback host: ${host}`);
    }
    if (this.running) return { port: this.actualPort ?? port, url: this.url };
    if (this.forceCloseTimer) {
      clearTimeout(this.forceCloseTimer);
      this.forceCloseTimer = null;
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.httpServer.once("error", onError);
      this.httpServer.listen(port, LOOPBACK_HOST, () => {
        this.httpServer.removeListener("error", onError);
        resolve();
      });
    });
    this.running = true;
    const address = this.httpServer.address();
    this.actualPort = typeof address === "object" && address ? address.port : port;
    return { port: this.actualPort, url: this.url };
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    // Grace timer: an SSE stream held open by a client would otherwise block
    // close() (and a same-port restart) indefinitely. Force-drop after 1.5 s.
    if (this.forceCloseTimer) clearTimeout(this.forceCloseTimer);
    this.forceCloseTimer = setTimeout(() => {
      this.forceCloseTimer = null;
      this.httpServer.closeAllConnections?.();
    }, 1500);
    this.forceCloseTimer.unref?.();
    try {
      await new Promise<void>((resolve) => {
        this.httpServer.close(() => resolve());
        // Drop idle keep-alive sockets so close() does not hang on clients.
        this.httpServer.closeIdleConnections?.();
      });
    } finally {
      if (this.forceCloseTimer) {
        clearTimeout(this.forceCloseTimer);
        this.forceCloseTimer = null;
      }
    }
    this.actualPort = null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
    if (pathname === "/healthz") {
      if (req.method !== "GET") return this.sendJson(res, 405, { error: "method not allowed" });
      return this.sendJson(res, 200, { ok: true });
    }
    if (pathname !== "/mcp") return this.sendJson(res, 404, { error: "not found" });

    // Every /mcp route requires the bearer token (checked before dispatch).
    if (!tokenMatches(bearerToken(req), this.options.token)) {
      return this.sendJsonRpcError(res, null, UNAUTHORIZED, "unauthorized", 401);
    }
    if (req.method === "GET") {
      res.setHeader("Allow", "POST, DELETE");
      return this.sendJsonRpcError(res, null, INVALID_REQUEST, "method not allowed: use POST", 405);
    }
    if (req.method === "DELETE") return this.sendJson(res, 200, {});
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, DELETE");
      return this.sendJsonRpcError(res, null, INVALID_REQUEST, "method not allowed", 405);
    }

    const body = await this.readBody(req, res);
    if (body === null) return; // 413 already sent
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return this.sendJsonRpcError(res, null, PARSE_ERROR, "parse error");
    }
    if (Array.isArray(parsed)) {
      return this.sendJsonRpcError(res, null, INVALID_REQUEST, "invalid request: batch arrays are not supported");
    }
    if (!isPlainObject(parsed)) {
      return this.sendJsonRpcError(res, null, INVALID_REQUEST, "invalid request");
    }
    const request = parsed as JsonRpcRequest;
    const id = typeof request.id === "string" || typeof request.id === "number" ? request.id : null;
    const method = typeof request.method === "string" ? request.method : "";
    const params = isPlainObject(request.params) ? request.params : {};

    // Notifications have no response payload: 202 with an empty body.
    if (method.startsWith("notifications/")) {
      res.writeHead(202).end();
      return;
    }
    if (!method) return this.sendJsonRpcError(res, id, INVALID_PARAMS, "missing method");

    const protocolVersion = this.negotiateProtocol(req, params);
    res.setHeader("MCP-Protocol-Version", protocolVersion);

    switch (method) {
      case "initialize":
        res.setHeader("Mcp-Session-Id", randomUUID());
        return this.sendJsonRpcResult(res, id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: EXTERNAL_AGENT_SERVER_NAME, version: this.options.version },
        });
      case "ping":
        return this.sendJsonRpcResult(res, id, {});
      case "tools/list":
        return this.sendJsonRpcResult(res, id, {
          tools: this.listTools().map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        });
      case "tools/call":
        return this.handleToolsCall(req, res, id, params);
      default:
        return this.sendJsonRpcError(res, id, METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  }

  private negotiateProtocol(req: IncomingMessage, params: Record<string, unknown>): string {
    const requested =
      typeof params.protocolVersion === "string"
        ? params.protocolVersion
        : typeof req.headers["mcp-protocol-version"] === "string"
          ? req.headers["mcp-protocol-version"]
          : undefined;
    return requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
  }

  private async handleToolsCall(
    req: IncomingMessage,
    res: ServerResponse,
    id: string | number | null,
    params: Record<string, unknown>,
  ): Promise<void> {
    const name = params.name;
    if (typeof name !== "string" || name.length === 0) {
      return this.sendJsonRpcError(res, id, INVALID_PARAMS, "tools/call requires a tool name");
    }
    const args = isPlainObject(params.arguments) ? params.arguments : {};
    const meta = isPlainObject(params._meta) ? params._meta : {};
    const progressToken =
      typeof meta.progressToken === "string" || typeof meta.progressToken === "number" ? meta.progressToken : undefined;

    const tool = this.tools.get(name);
    if (!tool) {
      const result: ShapedToolResult = {
        content: [{ type: "text", text: `unknown tool: ${name}` }],
        isError: true,
      };
      this.audit.record({ tool: name, allowed: false, ok: false, error: "unknown tool" });
      return this.respondToolResult(res, id, result, progressToken);
    }

    const sendSse = (payload: Record<string, unknown>) => {
      res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    let sseOpen = false;
    // Per-call abort: a client disconnect before the handler settles aborts
    // ctx.signal so long-running tools can stop work promptly.
    const controller = new AbortController();
    let settled = false;
    const onClose = () => {
      if (!settled) controller.abort();
    };
    const onReqClose = () => {
      // A completed request body also emits close; only a destroyed socket
      // means the client actually went away mid-call.
      if (!settled && req.socket?.destroyed) controller.abort();
    };
    req.on("close", onReqClose);
    res.on("close", onClose);
    const ctx: ExternalAgentToolContext = {
      progressToken,
      signal: controller.signal,
      audit: this.audit,
      reportProgress: (info) => {
        if (progressToken === undefined || !sseOpen) return;
        sendSse({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken, progress: info.progress, total: info.total, message: info.message },
        });
      },
    };
    if (progressToken !== undefined) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      sseOpen = true;
    }
    try {
      const value = await tool.handler(args, ctx);
      settled = true;
      if (controller.signal.aborted) {
        this.audit.record({ tool: name, allowed: true, ok: false, error: "cancelled" });
        const result: ShapedToolResult = { content: [{ type: "text", text: "cancelled" }], isError: true };
        if (!res.headersSent) this.sendJsonRpcResult(res, id, result);
        else if (sseOpen && !res.writableEnded) {
          sendSse({ jsonrpc: "2.0", id, result });
          res.end();
        }
        return;
      }
      this.audit.record({ tool: name, allowed: true, ok: true });
      const result = shapeToolResult(value);
      if (sseOpen) {
        sendSse({ jsonrpc: "2.0", id, result });
        res.end();
      } else {
        this.sendJsonRpcResult(res, id, result);
      }
    } catch (error) {
      settled = true;
      const message = controller.signal.aborted ? "cancelled" : error instanceof Error ? error.message : String(error);
      this.audit.record({ tool: name, allowed: true, ok: false, error: message });
      const result: ShapedToolResult = { content: [{ type: "text", text: message }], isError: true };
      if (sseOpen && !res.writableEnded) {
        sendSse({ jsonrpc: "2.0", id, result });
        res.end();
      } else if (!res.headersSent) {
        this.sendJsonRpcResult(res, id, result);
      }
    } finally {
      settled = true;
      req.off("close", onReqClose);
      res.off("close", onClose);
    }
  }

  private respondToolResult(
    res: ServerResponse,
    id: string | number | null,
    result: ShapedToolResult,
    progressToken: string | number | undefined,
  ): void {
    if (progressToken !== undefined) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
      res.end();
      return;
    }
    this.sendJsonRpcResult(res, id, result);
  }

  private readBody(req: IncomingMessage, res: ServerResponse): Promise<string | null> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      req.on("data", (chunk: Buffer) => {
        if (done) return;
        size += chunk.length;
        if (size > MAX_REQUEST_BODY_BYTES) {
          done = true;
          this.sendJsonRpcError(res, null, INVALID_REQUEST, "request body too large", 413);
          req.destroy();
          resolve(null);
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (!done) resolve(Buffer.concat(chunks).toString("utf8"));
      });
      req.on("error", () => {
        if (!done) resolve(null);
      });
    });
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
    res.end(text);
  }

  private sendJsonRpcResult(res: ServerResponse, id: string | number | null, result: unknown): void {
    this.sendJson(res, 200, { jsonrpc: "2.0", id, result });
  }

  private sendJsonRpcError(
    res: ServerResponse,
    id: string | number | null,
    code: number,
    message: string,
    status = 200,
  ): void {
    this.sendJson(res, status, { jsonrpc: "2.0", id, error: { code, message } });
  }
}
