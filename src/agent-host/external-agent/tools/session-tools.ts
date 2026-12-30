/** Direct session/agent tools (Tier 1). */
import type { ExternalAgentTool, ExternalAgentToolContext } from "../mcp-server.ts";
import type { ExternalAgentRpcPort } from "../rpc-port.ts";

export interface SessionToolDeps {
  rpc: ExternalAgentRpcPort;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const sessionIdProp = { type: "string", description: "Session id" };

const SESSION_FIRST_MESSAGE_MAX_CHARS = 120;

/** Compact session summary for external agents (omits long jsonl paths and duplicate projectContext). */
function summarizeSession(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const session = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["id", "name", "cwd", "projectId", "modified", "messageCount"]) {
    if (session[key] !== undefined) out[key] = session[key];
  }
  if (typeof session.firstMessage === "string" && session.firstMessage.length > 0) {
    out.firstMessage =
      session.firstMessage.length > SESSION_FIRST_MESSAGE_MAX_CHARS
        ? `${session.firstMessage.slice(0, SESSION_FIRST_MESSAGE_MAX_CHARS)}…`
        : session.firstMessage;
  }
  return out;
}

export function createSessionTools(deps: SessionToolDeps): ExternalAgentTool[] {
  const { rpc } = deps;
  return [
    {
      name: "pi_sessions_list",
      description:
        "List Pi Desktop sessions (compact summary by default; filter by cwd/projectId, cap by limit, or set detail:true for raw records).",
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          cwd: { type: "string" },
          limit: { type: "number" },
          detail: { type: "boolean", description: "Return raw session records instead of compact summaries" },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx: ExternalAgentToolContext) => {
        const cwd = optionalString(args, "cwd");
        const result = (await rpc.call("sessions.list", cwd ? { cwd } : {}, { signal: ctx.signal })) as Record<
          string,
          unknown
        >;
        const projectId = optionalString(args, "projectId");
        let sessions = Array.isArray(result?.sessions) ? result.sessions : [];
        if (projectId) {
          sessions = sessions.filter(
            (s) => s && typeof s === "object" && (s as Record<string, unknown>).projectId === projectId,
          );
        }
        const total = sessions.length;
        const limitRaw = args.limit;
        if (typeof limitRaw === "number" && Number.isFinite(limitRaw) && limitRaw >= 0) {
          sessions = sessions.slice(0, Math.floor(limitRaw));
        }
        const detail = args.detail === true;
        return {
          ...result,
          sessions: detail ? sessions : sessions.map(summarizeSession),
          ...(sessions.length < total ? { total } : {}),
        };
      },
    },
    {
      name: "pi_session_get",
      description: "Get one session's detail; includeState also returns runtime state.",
      inputSchema: {
        type: "object",
        required: ["sessionId"],
        properties: { sessionId: sessionIdProp, includeState: { type: "boolean" } },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const params: Record<string, unknown> = { id: requireString(args, "sessionId") };
        if (typeof args.includeState === "boolean") params.includeState = args.includeState;
        return rpc.call("sessions.get", params, { signal: ctx.signal });
      },
    },
    {
      name: "pi_session_rename",
      description: "Rename a session.",
      inputSchema: {
        type: "object",
        required: ["sessionId", "name"],
        properties: { sessionId: sessionIdProp, name: { type: "string" } },
        additionalProperties: false,
      },
      handler: async (args, ctx) =>
        rpc.call(
          "sessions.rename",
          { id: requireString(args, "sessionId"), name: requireString(args, "name") },
          { signal: ctx.signal },
        ),
    },
    {
      name: "pi_session_delete",
      description: "Delete a session; force=true skips running-state checks.",
      inputSchema: {
        type: "object",
        required: ["sessionId"],
        properties: { sessionId: sessionIdProp, force: { type: "boolean" } },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const params: Record<string, unknown> = { id: requireString(args, "sessionId") };
        if (args.force !== undefined) params.force = args.force === true;
        return rpc.call("sessions.delete", params, { signal: ctx.signal });
      },
    },
    {
      name: "pi_agent_state",
      description: "Runtime state (running?) of a session.",
      inputSchema: {
        type: "object",
        required: ["sessionId"],
        properties: { sessionId: sessionIdProp },
        additionalProperties: false,
      },
      handler: async (args, ctx) =>
        rpc.call("agent.state", { sessionId: requireString(args, "sessionId") }, { signal: ctx.signal }),
    },
    {
      name: "pi_agent_prompt",
      description:
        "Send a message to a session agent. behavior: 'prompt' (default, new turn), 'steer' (queue ahead of current turn), 'follow_up' (queue after current turn).",
      inputSchema: {
        type: "object",
        required: ["sessionId", "message"],
        properties: {
          sessionId: sessionIdProp,
          message: { type: "string" },
          behavior: { type: "string", enum: ["prompt", "steer", "follow_up"] },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const sessionId = requireString(args, "sessionId");
        const message = requireString(args, "message");
        const behavior = args.behavior === undefined ? "prompt" : String(args.behavior);
        if (behavior !== "prompt" && behavior !== "steer" && behavior !== "follow_up") {
          throw new Error(`unsupported behavior: ${behavior}`);
        }
        return rpc.call("agent.command", { sessionId, command: { type: behavior, message } }, { signal: ctx.signal });
      },
    },
    {
      name: "pi_agent_abort",
      description: "Abort the current turn of a session.",
      inputSchema: {
        type: "object",
        required: ["sessionId"],
        properties: { sessionId: sessionIdProp },
        additionalProperties: false,
      },
      handler: async (args, ctx) =>
        rpc.call(
          "agent.command",
          { sessionId: requireString(args, "sessionId"), command: { type: "abort" } },
          { signal: ctx.signal },
        ),
    },
  ];
}
