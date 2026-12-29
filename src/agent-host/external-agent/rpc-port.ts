/**
 * External-agent RPC port — an in-process worker_threads MessageChannel whose
 * port1 is attached to the Agent Host RpcServer (same pattern as the remote
 * gateway); the external plane speaks the standard WireMessage protocol over
 * port2. Every call passes the external-agent allowlist first, `agent.command`
 * payloads pass the remote-plane command gate, and each attempt is audited.
 */
import { MessageChannel } from "node:worker_threads";
import { createRpcClient, type RpcServer, type WireEvent } from "../../contract/rpc.ts";
import { assertExternalAgentMethodAllowed } from "./mcp-server.ts";
import { ExternalAgentAudit, isExternalAgentMutatingMethod } from "./policy.ts";
import { isAgentCommandPayloadAllowed } from "../remote/policy.ts";

export type WireEventMessage = WireEvent;

export interface ExternalAgentRpcCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExternalAgentRpcPort {
  call(method: string, params?: unknown, options?: ExternalAgentRpcCallOptions): Promise<unknown>;
  onEvents(handler: (event: WireEventMessage) => void): () => void;
  dispose(): void;
}

export const EXTERNAL_AGENT_RPC_DEFAULT_TIMEOUT_MS = 60_000;
/** prompt/steer/follow_up turns can stay busy far longer than a plain RPC. */
export const EXTERNAL_AGENT_RPC_COMMAND_TIMEOUT_MS = 300_000;

function defaultTimeoutMs(method: string, params: unknown): number {
  if (method === "agent.command" && params && typeof params === "object") {
    const command = (params as { command?: { type?: unknown } }).command;
    if (command?.type === "prompt" || command?.type === "steer" || command?.type === "follow_up") {
      return EXTERNAL_AGENT_RPC_COMMAND_TIMEOUT_MS;
    }
  }
  return EXTERNAL_AGENT_RPC_DEFAULT_TIMEOUT_MS;
}

export function createExternalAgentRpcPort(
  server: Pick<RpcServer, "attachPort" | "detachPort">,
  audit: ExternalAgentAudit,
  options: { defaultTimeoutMs?: number } = {},
): ExternalAgentRpcPort {
  const channel = new MessageChannel();
  const port1 = channel.port1;
  const port2 = channel.port2;
  server.attachPort(port1 as never);
  const client = createRpcClient(port2 as never, {
    callTimeoutMs: options.defaultTimeoutMs ?? EXTERNAL_AGENT_RPC_DEFAULT_TIMEOUT_MS,
  });

  const handlers = new Set<(event: WireEventMessage) => void>();
  let disposed = false;

  const onPortMessage = (raw: unknown): void => {
    const message = raw as WireEventMessage;
    if (!message || typeof message !== "object" || message.kind !== "event") return;
    for (const handler of [...handlers]) {
      try {
        handler(message);
      } catch {
        /* one bad consumer must not starve the others */
      }
    }
  };
  port2.on("message", onPortMessage);
  // Trusted in-process wildcard subscription (the remote-plane wildcard ban
  // applies to device subscriptions only); this is what feeds approvals.
  port2.postMessage({ kind: "subscribe", id: "external-agent:agent.events", topic: "agent.events", key: "*" });

  return {
    async call(method, params, callOptions = {}) {
      const started = Date.now();
      const mutating = typeof method === "string" ? isExternalAgentMutatingMethod(method) : false;
      const record = (entry: { allowed: boolean; ok: boolean; error?: string }) => {
        audit.record({
          method: typeof method === "string" ? method : String(method),
          mutating,
          allowed: entry.allowed,
          ok: entry.ok,
          ms: Date.now() - started,
          ...(entry.error ? { error: entry.error } : {}),
        });
      };
      let allowedMethod: string;
      try {
        allowedMethod = assertExternalAgentMethodAllowed(method);
      } catch (error) {
        record({ allowed: false, ok: false, error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      if (
        params !== null &&
        typeof params === "object" &&
        !Array.isArray(params) &&
        typeof (params as { hostId?: unknown }).hostId === "string" &&
        (params as { hostId: string }).hostId.length > 0
      ) {
        const error = new Error("cross-host access is not available on the external-agent plane");
        record({ allowed: false, ok: false, error: error.message });
        throw error;
      }
      if (allowedMethod === "agent.command" && !isAgentCommandPayloadAllowed(params)) {
        const error = new Error("external-agent policy denied agent.command payload");
        record({ allowed: false, ok: false, error: error.message });
        throw error;
      }
      if (disposed) {
        const error = new Error("external-agent RPC port is disposed");
        record({ allowed: true, ok: false, error: error.message });
        throw error;
      }
      if (callOptions.signal?.aborted) {
        const error = new Error("cancelled");
        record({ allowed: true, ok: false, error: error.message });
        throw error;
      }
      const timeoutMs =
        typeof callOptions.timeoutMs === "number" && Number.isFinite(callOptions.timeoutMs) && callOptions.timeoutMs > 0
          ? callOptions.timeoutMs
          : defaultTimeoutMs(allowedMethod, params);
      try {
        const result = await Promise.race([
          client.callWithTimeout(allowedMethod as never, timeoutMs, params as never),
          ...(callOptions.signal
            ? [
                new Promise<never>((_resolve, reject) => {
                  const onAbort = () => reject(new Error("cancelled"));
                  if (callOptions.signal?.aborted) onAbort();
                  else callOptions.signal?.addEventListener("abort", onAbort, { once: true });
                }),
              ]
            : []),
        ]);
        record({ allowed: true, ok: true });
        return result;
      } catch (error) {
        record({ allowed: true, ok: false, error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    },

    onEvents(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      handlers.clear();
      try {
        port2.off?.("message", onPortMessage);
        port2.removeListener?.("message", onPortMessage);
      } catch {
        /* ignore */
      }
      try {
        client.close();
      } catch {
        /* ignore */
      }
      try {
        server.detachPort(port1 as never);
      } catch {
        /* ignore */
      }
      try {
        port1.close();
      } catch {
        /* ignore */
      }
      try {
        port2.close();
      } catch {
        /* ignore */
      }
    },
  };
}
