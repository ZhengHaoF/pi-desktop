/**
 * ExternalAgentController — owns the loopback external-agent MCP server
 * lifecycle inside the agent-host, mirroring RemoteControlController:
 * enablement config arrives via applyConfig (host RPC setConfig in Stage
 * 1+2; uiState forwarding from main lands with the Stage 4 settings UI),
 * status flows back through onStatus (the host re-emits it as the
 * `externalAgent.status` stream). Default off.
 *
 * The bearer token lives only in `<desktopDataRoot>/external-agent.json`
 * (mode 0o600 where supported) — never in uiState, never in settings
 * exports. The enabled/port/fallback config persists beside it in
 * `external-agent-config.json` so a restart restores the user's settings.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  ExternalAgentAuditEntry,
  ExternalAgentConfig,
  ExternalAgentModelTarget,
  ExternalAgentSnapshot,
  ExternalAgentState,
  ExternalAgentStatus,
} from "../../contract/external-agent.ts";
import { desktopDataRoot } from "../desktop-data-root.ts";
import { createDefaultExternalAgentTools } from "./capabilities.ts";
import {
  EXTERNAL_AGENT_DEFAULT_PORT,
  ExternalAgentMcpServer,
  LOOPBACK_HOST,
  probePortFree,
  type ExternalAgentTool,
} from "./mcp-server.ts";
import { ExternalAgentAudit } from "./policy.ts";

export const EXTERNAL_AGENT_DEFAULT_CONFIG: ExternalAgentConfig = {
  enabled: false,
  port: EXTERNAL_AGENT_DEFAULT_PORT,
  fallbackEnabled: false,
  fallbackModel: null,
};

/** Read-only shape consumed by the delegate tools through `getFallbackConfig`. */
export interface ExternalAgentFallbackConfig {
  enabled: boolean;
  model: ExternalAgentModelTarget | null;
}

export interface ExternalAgentControllerOptions {
  /** Test hook: explicit token/config directory (defaults to desktopDataRoot()). */
  dataDir?: string;
  /** Server version reported by MCP initialize (caller reads package.json). */
  version?: string;
  log?: (message: string) => void;
  /** Status sink: the host re-emits each transition as `externalAgent.status`. */
  onStatus?: (status: ExternalAgentStatus) => void;
  /**
   * Tool factory receiving this controller's audit (default: capabilities only).
   * May return a bare tool array or `{ tools, dispose }`; dispose (when
   * present) runs whenever the previous tools set is torn down.
   */
  tools?: (audit: ExternalAgentAudit) => ExternalAgentTool[] | { tools: ExternalAgentTool[]; dispose?: () => void };
  /** Test hook: allow port 0 (ephemeral). Live configs must use 1024–65535. */
  allowEphemeralPort?: boolean;
}

interface TokenFile {
  token: string;
  createdAt: number;
}

export class ExternalAgentController {
  private config: ExternalAgentConfig = { ...EXTERNAL_AGENT_DEFAULT_CONFIG };
  private server: ExternalAgentMcpServer | null = null;
  private state: ExternalAgentState = "disabled";
  private detail: string | undefined;
  private disposed = false;
  private tokenCache: string | null = null;
  private toolsDispose: (() => void) | undefined;
  private readonly auditRing = new ExternalAgentAudit();
  private readonly auditSources = new Set<() => ExternalAgentAuditEntry[]>();
  /** Host-side audit entries (e.g. modelFallback) that are not RPC calls. */
  private readonly extraAudit: ExternalAgentAuditEntry[] = [];
  /** Serialises start/stop transitions so applyConfig races cannot double-bind. */
  private transition: Promise<void> = Promise.resolve();

  constructor(private readonly options: ExternalAgentControllerOptions = {}) {
    this.config = this.readPersistedConfig();
  }

  private get dataDir(): string {
    return this.options.dataDir ?? desktopDataRoot();
  }

  private get tokenFile(): string {
    return path.join(this.dataDir, "external-agent.json");
  }

  private get configFile(): string {
    return path.join(this.dataDir, "external-agent-config.json");
  }

  /** Persisted enablement config restored at construction (no token read). */
  getConfig(): ExternalAgentConfig {
    return {
      ...this.config,
      ...(this.config.fallbackModel ? { fallbackModel: { ...this.config.fallbackModel } } : {}),
    };
  }

  /** Read-only fallback settings for the internal delegate-tools Host callback. */
  getFallbackConfig(): ExternalAgentFallbackConfig {
    return {
      enabled: this.config.fallbackEnabled === true,
      model: this.config.fallbackModel ? { ...this.config.fallbackModel } : null,
    };
  }

  /** Current live status (no token). */
  status(): ExternalAgentStatus {
    const port = this.server?.port ?? this.config.port;
    const enabled = this.config.enabled;
    return {
      state: this.state,
      port,
      url: enabled ? `http://${LOOPBACK_HOST}:${port}/mcp` : "",
      ...(this.detail ? { detail: this.detail } : {}),
    };
  }

  /** Renderer snapshot: status + enablement + token (trusted local renderer only). */
  snapshot(): ExternalAgentSnapshot {
    return {
      ...this.status(),
      enabled: this.config.enabled,
      token: this.ensureToken(),
      fallbackEnabled: this.config.fallbackEnabled === true,
      fallbackModel: this.config.fallbackModel ? { ...this.config.fallbackModel } : null,
    };
  }

  /** Record a host-originated audit row (model fallback) in the merged audit log. */
  recordAuditEntry(entry: ExternalAgentAuditEntry): void {
    this.extraAudit.push({ ...entry, ts: entry.ts || Date.now() });
    while (this.extraAudit.length > 200) this.extraAudit.shift();
  }

  auditEntries() {
    return this.auditRing.list();
  }

  /** Register an extra audit source (e.g. auto-approvals); returns an unregister fn. */
  registerAuditSource(fn: () => ExternalAgentAuditEntry[]): () => void {
    this.auditSources.add(fn);
    return () => {
      this.auditSources.delete(fn);
    };
  }

  /** Merged audit log, newest first, capped at `limit` (default 50, max 200). Never contains the token. */
  auditLog(limit = 50): ExternalAgentAuditEntry[] {
    const capped = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const merged: ExternalAgentAuditEntry[] = this.auditRing
      .list()
      .map((entry) => ({ ...entry, kind: "call" as const }));
    for (const entry of this.extraAudit) merged.push({ ...entry });
    for (const source of this.auditSources) {
      try {
        for (const entry of source()) merged.push({ ...entry });
      } catch {
        /* a broken source must not break the audit RPC */
      }
    }
    merged.sort((a, b) => b.ts - a.ts);
    return merged.slice(0, capped);
  }

  /** The controller's audit ring (shared with the RPC port / tool layer). */
  get audit(): ExternalAgentAudit {
    return this.auditRing;
  }

  /**
   * Apply enablement config (mirrors RemoteControlController.applyConfig):
   * disabled stops the server; enabled starts or restarts it on port change.
   * The server only ever starts through the `config.enabled` gate below.
   */
  async applyConfig(config: ExternalAgentConfig): Promise<ExternalAgentSnapshot> {
    if (this.disposed) return this.snapshot();
    const next: ExternalAgentConfig = {
      enabled: config.enabled === true,
      port: normalizePort(config.port, this.options.allowEphemeralPort === true),
      fallbackEnabled: config.fallbackEnabled === true,
      fallbackModel: normalizeFallbackModel(config.fallbackModel),
    };
    const previous = this.config;
    this.config = next;
    this.persistConfig();
    this.transition = this.transition.then(() => this.reconcile(previous, next));
    return this.transition.then(() => this.snapshot());
  }

  /** Partial update used by the `externalAgent.setConfig` RPC. */
  setConfig(patch: {
    enabled?: boolean;
    port?: number;
    fallbackEnabled?: boolean;
    fallbackModel?: ExternalAgentModelTarget | null;
  }): Promise<ExternalAgentSnapshot> {
    return this.applyConfig({
      enabled: patch.enabled ?? this.config.enabled,
      port: patch.port ?? this.config.port,
      fallbackEnabled: patch.fallbackEnabled ?? this.config.fallbackEnabled === true,
      fallbackModel: patch.fallbackModel === undefined ? this.config.fallbackModel : patch.fallbackModel,
    });
  }

  /** Regenerate the bearer token; a running server restarts with the new secret. */
  async rotateToken(): Promise<ExternalAgentSnapshot> {
    const token = randomBytes(32).toString("base64url");
    this.tokenCache = token;
    this.writeTokenFile(token, Date.now());
    if (this.config.enabled && !this.disposed) {
      const current = this.config;
      this.transition = this.transition.then(async () => {
        await this.stopServer();
        await this.startServer(current);
      });
      await this.transition;
    }
    return this.snapshot();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.transition.catch(() => {});
    await this.stopServer();
    this.setState("disabled");
  }

  private async reconcile(previous: ExternalAgentConfig, config: ExternalAgentConfig): Promise<void> {
    if (this.disposed) return;
    if (!config.enabled) {
      await this.stopServer();
      this.setState("disabled");
      return;
    }
    // config.enabled is true here: the only path that starts the server.
    if (this.server && this.state === "running" && previous.port === config.port) return;
    await this.stopServer();
    await this.startServer(config);
  }

  private async startServer(config: ExternalAgentConfig): Promise<void> {
    if (this.disposed || !config.enabled) return;
    this.setState("starting");
    const free = await probePortFree(config.port);
    if (this.disposed || !this.config.enabled || this.config.port !== config.port) return;
    if (!free) {
      this.setState("port-conflict", `port ${config.port} is already in use`);
      return;
    }
    const produced = this.options.tools ? this.options.tools(this.auditRing) : createDefaultExternalAgentTools();
    const toolList = Array.isArray(produced) ? produced : produced.tools;
    const toolDispose = Array.isArray(produced) ? undefined : produced.dispose;
    const server = new ExternalAgentMcpServer({
      token: this.ensureToken(),
      version: this.options.version ?? "0.0.0",
      tools: toolList,
      audit: this.auditRing,
    });
    try {
      await server.start(config.port, LOOPBACK_HOST);
    } catch (error) {
      try {
        toolDispose?.();
      } catch {
        /* best-effort */
      }
      const message = error instanceof Error ? error.message : String(error);
      const conflict = /EADDRINUSE/.test(message);
      this.setState(conflict ? "port-conflict" : "error", conflict ? `port ${config.port} is already in use` : message);
      return;
    }
    if (this.disposed || !this.config.enabled) {
      await server.stop().catch(() => {});
      try {
        toolDispose?.();
      } catch {
        /* best-effort */
      }
      return;
    }
    this.server = server;
    this.toolsDispose = toolDispose;
    this.setState("running");
  }

  private async stopServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    const disposeTools = this.toolsDispose;
    this.toolsDispose = undefined;
    if (server) await server.stop().catch(() => {});
    try {
      disposeTools?.();
    } catch {
      /* tools teardown is best-effort */
    }
  }

  private setState(state: ExternalAgentState, detail?: string): void {
    this.state = state;
    this.detail = detail;
    const status = this.status();
    try {
      this.options.onStatus?.(status);
    } catch {
      /* status delivery is best-effort */
    }
    if (detail) this.options.log?.(`external-agent state=${state} detail=${detail}`);
  }

  /** Lazily create and cache the bearer token; never logged, never in uiState. */
  ensureToken(): string {
    if (this.tokenCache) return this.tokenCache;
    try {
      const parsed = JSON.parse(readFileSync(this.tokenFile, "utf8")) as Partial<TokenFile>;
      if (typeof parsed.token === "string" && parsed.token.length > 0) {
        this.tokenCache = parsed.token;
        return parsed.token;
      }
    } catch {
      /* missing or unreadable: create below */
    }
    const token = randomBytes(32).toString("base64url");
    this.tokenCache = token;
    this.writeTokenFile(token, Date.now());
    return token;
  }

  private writeTokenFile(token: string, createdAt: number): void {
    try {
      mkdirSync(this.dataDir, { recursive: true });
      writeFileSync(this.tokenFile, `${JSON.stringify({ token, createdAt }, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (error) {
      this.options.log?.(
        `external-agent token persist failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private readPersistedConfig(): ExternalAgentConfig {
    let parsed: Partial<ExternalAgentConfig>;
    try {
      parsed = JSON.parse(readFileSync(this.configFile, "utf8")) as Partial<ExternalAgentConfig>;
    } catch {
      return { ...EXTERNAL_AGENT_DEFAULT_CONFIG };
    }
    let fallbackModel: ExternalAgentModelTarget | null = null;
    let fallbackValid = true;
    try {
      fallbackModel = normalizeFallbackModel(parsed.fallbackModel);
    } catch (error) {
      fallbackValid = false;
      this.options.log?.(
        `external-agent persisted fallback model invalid, disabling fallback: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      return {
        enabled: parsed.enabled === true,
        port: normalizePort(parsed.port, this.options.allowEphemeralPort === true),
        fallbackEnabled: parsed.fallbackEnabled === true && fallbackValid,
        fallbackModel,
      };
    } catch (error) {
      // Corrupt persisted values fall back to the default (logged), unlike
      // live setConfig values which reject.
      this.options.log?.(
        `external-agent persisted config port invalid, falling back to ${EXTERNAL_AGENT_DEFAULT_PORT}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        enabled: parsed.enabled === true,
        port: EXTERNAL_AGENT_DEFAULT_PORT,
        fallbackEnabled: parsed.fallbackEnabled === true && fallbackValid,
        fallbackModel,
      };
    }
  }

  private persistConfig(): void {
    try {
      mkdirSync(this.dataDir, { recursive: true });
      writeFileSync(this.configFile, `${JSON.stringify(this.config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    } catch {
      /* config persistence is best-effort; in-memory state still applies */
    }
  }
}

function normalizeFallbackModel(model: unknown): ExternalAgentModelTarget | null {
  if (model === null || model === undefined) return null;
  if (typeof model !== "object" || Array.isArray(model)) {
    throw new Error("invalid external-agent fallbackModel: expected null or { provider, modelId }");
  }
  const { provider, modelId } = model as { provider?: unknown; modelId?: unknown };
  if (typeof provider !== "string" || provider.trim().length === 0) {
    throw new Error("invalid external-agent fallbackModel.provider: expected a non-empty string");
  }
  if (typeof modelId !== "string" || modelId.trim().length === 0) {
    throw new Error("invalid external-agent fallbackModel.modelId: expected a non-empty string");
  }
  return { provider: provider.trim(), modelId: modelId.trim() };
}

function normalizePort(port: unknown, allowEphemeralPort = false): number {
  if (port === 0 && allowEphemeralPort) return 0;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new Error(`invalid external-agent port: ${String(port)} (expected an integer 1024-65535)`);
  }
  return port;
}
