/** Tier-2 discovery/invocation tools: `pi_tools(query)` -> `pi_call(name, args)`. */
import {
  assertExternalAgentMethodAllowed,
  type ExternalAgentTool,
  type ExternalAgentToolContext,
} from "../mcp-server.ts";
import { describeMethod, searchMethods } from "../method-catalog.ts";
import type { ExternalAgentRpcPort } from "../rpc-port.ts";

export interface RpcToolDeps {
  rpc: ExternalAgentRpcPort;
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function createRpcTools(deps: RpcToolDeps): ExternalAgentTool[] {
  return [
    {
      name: "pi_tools",
      description:
        "Discover allowlisted Host RPC methods by keyword (max 20, ranked). Empty query returns the first 20. Pair with pi_call.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keyword(s) to match method names/descriptions, e.g. 'session delete'",
          },
          limit: { type: "number", description: "Max results (default 20, max 20)" },
        },
        additionalProperties: false,
      },
      handler: (args) => {
        const limitRaw = args.limit;
        const limit =
          typeof limitRaw === "number" && Number.isFinite(limitRaw)
            ? Math.max(1, Math.min(20, Math.floor(limitRaw)))
            : 20;
        const methods = searchMethods(stringArg(args, "query"), limit);
        return { total: methods.length, methods };
      },
    },
    {
      name: "pi_call",
      description:
        "Invoke an allowlisted Host RPC method by name with an args object. Denied (non-allowlisted) methods and forbidden agent.command types are rejected. Use pi_tools to discover names.",
      inputSchema: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", description: "Host RPC method, e.g. 'git.status'" },
          args: { type: "object", description: "Method params object" },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx: ExternalAgentToolContext) => {
        const name = stringArg(args, "name");
        if (!name) throw new Error("pi_call requires a method name");
        const callArgs = args.args !== undefined ? args.args : {};
        if (callArgs === null || typeof callArgs !== "object" || Array.isArray(callArgs)) {
          throw new Error("pi_call args must be an object");
        }
        assertExternalAgentMethodAllowed(name);
        const result = await deps.rpc.call(name, callArgs, { signal: ctx.signal });
        return { method: name, result };
      },
    },
  ];
}

export { describeMethod };
