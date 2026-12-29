/** Direct file/project tools (Tier 1). */
import { randomUUID } from "node:crypto";
import type { ExternalAgentTool } from "../mcp-server.ts";
import type { ExternalAgentRpcPort } from "../rpc-port.ts";

export interface FileProjectToolDeps {
  rpc: ExternalAgentRpcPort;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required`);
  return value;
}

/** Line-based slice for files.read offset/limit (the Host RPC has no paging). */
function sliceLines(content: string, offset: number, limit: number): string {
  const lines = content.split("\n");
  return lines.slice(offset, limit > 0 ? offset + limit : undefined).join("\n");
}

export function createFileProjectTools(deps: FileProjectToolDeps): ExternalAgentTool[] {
  const { rpc } = deps;
  return [
    {
      name: "pi_files_list",
      description: "List a directory's entries.",
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: { path: { type: "string", description: "Directory path" } },
        additionalProperties: false,
      },
      handler: async (args, ctx) =>
        rpc.call("files.list", { path: requireString(args, "path") }, { signal: ctx.signal }),
    },
    {
      name: "pi_files_read",
      description:
        "Read a file's text content. offset/limit optionally slice by lines (0-based offset, max line count) after the read.",
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" },
          offset: { type: "number", description: "0-based starting line" },
          limit: { type: "number", description: "Max lines to return" },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const result = await rpc.call("files.read", { path: requireString(args, "path") }, { signal: ctx.signal });
        const offset =
          typeof args.offset === "number" && Number.isFinite(args.offset) ? Math.max(0, Math.floor(args.offset)) : 0;
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.max(0, Math.floor(args.limit)) : 0;
        if (
          (offset > 0 || limit > 0) &&
          result &&
          typeof result === "object" &&
          typeof (result as { content?: unknown }).content === "string"
        ) {
          const record = result as Record<string, unknown>;
          return { ...record, content: sliceLines(record.content as string, offset, limit) };
        }
        return result;
      },
    },
    {
      name: "pi_projects_list",
      description: "List all projects.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async (_args, ctx) => rpc.call("projects.list", undefined, { signal: ctx.signal }),
    },
    {
      name: "pi_project_create",
      description:
        "Create a project. Mirrors CreateProjectRequest: roots are ProjectRoot objects {id, path, label?, role?}; primaryRootId defaults to the first root's id; requestId is generated when omitted.",
      inputSchema: {
        type: "object",
        required: ["name", "roots"],
        properties: {
          requestId: { type: "string" },
          name: { type: "string" },
          roots: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "path"],
              properties: {
                id: { type: "string" },
                path: { type: "string" },
                label: { type: "string" },
                role: { type: "string" },
                hostId: { type: "string" },
              },
            },
          },
          primaryRootId: { type: "string" },
          shared: { type: "boolean" },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const name = requireString(args, "name");
        const roots = args.roots;
        if (!Array.isArray(roots) || roots.length === 0) throw new Error("roots must be a non-empty array");
        for (const root of roots) {
          if (!root || typeof root !== "object" || typeof (root as { path?: unknown }).path !== "string") {
            throw new Error("each root requires a path");
          }
        }
        const firstId = (roots[0] as { id?: unknown }).id;
        const primaryRootId =
          typeof args.primaryRootId === "string" && args.primaryRootId.length > 0
            ? args.primaryRootId
            : typeof firstId === "string" && firstId.length > 0
              ? firstId
              : undefined;
        if (!primaryRootId) throw new Error("primaryRootId is required when the first root has no id");
        const params: Record<string, unknown> = {
          requestId: typeof args.requestId === "string" && args.requestId.length > 0 ? args.requestId : randomUUID(),
          name,
          roots,
          primaryRootId,
        };
        if (typeof args.shared === "boolean") params.shared = args.shared;
        return rpc.call("projects.create", params, { signal: ctx.signal });
      },
    },
  ];
}
