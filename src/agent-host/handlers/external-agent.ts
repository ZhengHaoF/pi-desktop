/**
 * External-agent MCP handlers (`externalAgent.*`): the trusted renderer
 * surface over ExternalAgentController (status/config/token rotation).
 * The token itself is only ever read from the controller (backed by
 * `<desktopDataRoot>/external-agent.json`) — never from uiState.
 */
import type { ApiHandler } from "../../contract/rpc";
import { RpcError } from "../../contract/types";
import type {
  ExternalAgentAuditEntry,
  ExternalAgentModelTarget,
  ExternalAgentSnapshot,
} from "../../contract/external-agent";

/** Controller surface fulfilled by ExternalAgentController in the app. */
export interface ExternalAgentPort {
  snapshot(): ExternalAgentSnapshot;
  setConfig(patch: {
    enabled?: boolean;
    port?: number;
    fallbackEnabled?: boolean;
    fallbackModel?: ExternalAgentModelTarget | null;
  }): Promise<ExternalAgentSnapshot>;
  rotateToken(): Promise<ExternalAgentSnapshot>;
  auditLog?(limit: number): ExternalAgentAuditEntry[];
}

type ExternalAgentHandlers = {
  snapshot: NonNullable<ApiHandler["externalAgent.snapshot"]>;
  setConfig: NonNullable<ApiHandler["externalAgent.setConfig"]>;
  rotateToken: NonNullable<ApiHandler["externalAgent.rotateToken"]>;
  audit: NonNullable<ApiHandler["externalAgent.audit"]>;
};

function requirePort(port: ExternalAgentPort | undefined): ExternalAgentPort {
  if (!port) throw new RpcError({ code: "UNAVAILABLE", message: "External-agent MCP is unavailable" });
  return port;
}

/** Strict `null | { provider, modelId }` validation for `externalAgent.setConfig`. */
function parseFallbackModel(value: unknown): ExternalAgentModelTarget | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new RpcError({
      code: "INVALID_ARGUMENT",
      message: "fallbackModel must be null or { provider, modelId } with non-empty strings",
    });
  }
  const { provider, modelId } = value as { provider?: unknown; modelId?: unknown };
  if (typeof provider !== "string" || provider.trim().length === 0) {
    throw new RpcError({
      code: "INVALID_ARGUMENT",
      message: "fallbackModel.provider must be a non-empty string",
    });
  }
  if (typeof modelId !== "string" || modelId.trim().length === 0) {
    throw new RpcError({
      code: "INVALID_ARGUMENT",
      message: "fallbackModel.modelId must be a non-empty string",
    });
  }
  return { provider: provider.trim(), modelId: modelId.trim() };
}

export function createExternalAgentHandlers(port: ExternalAgentPort | undefined): ExternalAgentHandlers {
  return {
    snapshot: () => requirePort(port).snapshot(),
    setConfig: async (params) => {
      const body = (params ?? {}) as {
        enabled?: unknown;
        port?: unknown;
        fallbackEnabled?: unknown;
        fallbackModel?: unknown;
      };
      if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "enabled must be a boolean" });
      }
      if (
        body.port !== undefined &&
        (typeof body.port !== "number" || !Number.isInteger(body.port) || body.port < 1024 || body.port > 65_535)
      ) {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "port must be an integer between 1024 and 65535" });
      }
      if (body.fallbackEnabled !== undefined && typeof body.fallbackEnabled !== "boolean") {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "fallbackEnabled must be a boolean" });
      }
      let fallbackModel: ExternalAgentModelTarget | null | undefined;
      if (body.fallbackModel !== undefined) {
        fallbackModel = parseFallbackModel(body.fallbackModel);
      }
      return requirePort(port).setConfig({
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.port === "number" ? { port: body.port } : {}),
        ...(typeof body.fallbackEnabled === "boolean" ? { fallbackEnabled: body.fallbackEnabled } : {}),
        ...(body.fallbackModel !== undefined ? { fallbackModel: fallbackModel ?? null } : {}),
      });
    },
    rotateToken: () => requirePort(port).rotateToken(),
    audit: async (params) => {
      const p = requirePort(port);
      const raw = (params ?? {}) as { limit?: unknown };
      let limit = 50;
      if (raw.limit !== undefined) {
        if (typeof raw.limit !== "number" || !Number.isInteger(raw.limit) || raw.limit < 1) {
          throw new RpcError({ code: "INVALID_ARGUMENT", message: "limit must be a positive integer" });
        }
        limit = Math.min(200, raw.limit);
      }
      const entries = p.auditLog ? p.auditLog(limit) : [];
      // Strip anything unexpected (and any token-shaped field) defensively.
      return {
        entries: entries.slice(0, limit).map((e) => ({
          ts: e.ts,
          kind: e.kind,
          ...(e.tool !== undefined ? { tool: e.tool } : {}),
          ...(e.method !== undefined ? { method: e.method } : {}),
          ...(e.mutating !== undefined ? { mutating: e.mutating } : {}),
          ...(e.allowed !== undefined ? { allowed: e.allowed } : {}),
          ...(e.ok !== undefined ? { ok: e.ok } : {}),
          ...(e.ms !== undefined ? { ms: e.ms } : {}),
          ...(e.error !== undefined ? { error: e.error } : {}),
          ...(e.title !== undefined ? { title: e.title } : {}),
          ...(e.sessionId !== undefined ? { sessionId: e.sessionId } : {}),
          ...(e.fromModel !== undefined ? { fromModel: e.fromModel } : {}),
          ...(e.toModel !== undefined ? { toModel: e.toModel } : {}),
        })),
      };
    },
  } satisfies ExternalAgentHandlers;
}
