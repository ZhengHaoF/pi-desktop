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

/** Compact project summary for external agents (keeps large lists under the 10 KiB cap). */
function summarizeProject(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const project = raw as Record<string, unknown>;
  const roots = Array.isArray(project.roots)
    ? project.roots.filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    : [];
  const primaryId = typeof project.primaryRootId === "string" ? project.primaryRootId : undefined;
  const primaryRoot = (primaryId ? roots.find((r) => r.id === primaryId) : undefined) ?? roots[0];
  const out: Record<string, unknown> = {};
  if (typeof project.id === "string") out.id = project.id;
  if (typeof project.name === "string") out.name = project.name;
  if (typeof primaryRoot?.path === "string") out.path = primaryRoot.path;
  if (project.shared === true) out.shared = true;
  if (roots.length > 1) {
    out.roots = roots.map((r) => {
      const entry: Record<string, unknown> = {};
      if (typeof r.path === "string") entry.path = r.path;
      if (typeof r.label === "string") entry.label = r.label;
      if (typeof r.hostId === "string") entry.hostId = r.hostId;
      return entry;
    });
  }
  if (typeof project.sessionCwd === "string") out.sessionCwd = project.sessionCwd;
  return out;
}

function projectMatchesQuery(raw: unknown, queryLower: string): boolean {
  if (!raw || typeof raw !== "object") return false;
  const project = raw as Record<string, unknown>;
  if (typeof project.name === "string" && project.name.toLowerCase().includes(queryLower)) return true;
  if (Array.isArray(project.roots)) {
    return project.roots.some(
      (r) =>
        r &&
        typeof r === "object" &&
        typeof (r as { path?: unknown }).path === "string" &&
        (r as { path: string }).path.toLowerCase().includes(queryLower),
    );
  }
  return false;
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
      description:
        "List projects (compact summary by default: id, name, path, shared?, multi-root roots?, sessionCwd?). Use query/limit to narrow, or detail:true for raw records.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Case-insensitive substring match on project name or root path" },
          limit: { type: "number", description: "Max projects to return" },
          detail: { type: "boolean", description: "Return raw project records instead of compact summaries" },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const raw = await rpc.call("projects.list", undefined, { signal: ctx.signal });
        const list = Array.isArray(raw)
          ? raw
          : raw && typeof raw === "object" && Array.isArray((raw as { projects?: unknown }).projects)
            ? (raw as { projects: unknown[] }).projects
            : undefined;
        if (!list) return raw;
        const query =
          typeof args.query === "string" && args.query.trim().length > 0 ? args.query.trim().toLowerCase() : undefined;
        let filtered = query ? list.filter((item) => projectMatchesQuery(item, query)) : list;
        const total = filtered.length;
        const limitRaw = args.limit;
        if (typeof limitRaw === "number" && Number.isFinite(limitRaw) && limitRaw >= 0) {
          filtered = filtered.slice(0, Math.floor(limitRaw));
        }
        const detail = args.detail === true;
        const projects = detail ? filtered : filtered.map(summarizeProject);
        return {
          total,
          projects,
          ...(filtered.length < total ? { truncated: true } : {}),
        };
      },
    },
    {
      name: "pi_project_create",
      description:
        "Create a project. Either pass roots (ProjectRoot objects {id, path, label?, role?, hostId?}, primaryRootId defaults to the first root's id) or a single simplified path ({path, label?, role?} becomes one root with id 'root' and primaryRootId 'root'); not both. createDirectory:true creates missing local root directories first. requestId is generated when omitted.",
      inputSchema: {
        type: "object",
        required: ["name"],
        properties: {
          requestId: { type: "string" },
          name: { type: "string" },
          path: {
            type: "string",
            description: "Single root directory (simplified form; mutually exclusive with roots)",
          },
          label: { type: "string", description: "Label for the simplified single root" },
          role: { type: "string", description: "Role for the simplified single root" },
          createDirectory: {
            type: "boolean",
            description: "Create missing local root directories before validation (local roots only)",
          },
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
        const hasPath = args.path !== undefined;
        const hasRoots = args.roots !== undefined;
        if (hasPath && hasRoots) throw new Error("provide either path or roots, not both");
        if (!hasPath && !hasRoots) throw new Error("either path or roots is required");
        if (args.createDirectory !== undefined && typeof args.createDirectory !== "boolean") {
          throw new Error("createDirectory must be a boolean");
        }
        let roots: unknown;
        let primaryRootId: string | undefined;
        if (hasPath) {
          const rootPath = requireString(args, "path");
          if (args.label !== undefined && typeof args.label !== "string") throw new Error("label must be a string");
          if (args.role !== undefined && typeof args.role !== "string") throw new Error("role must be a string");
          roots = [
            {
              id: "root",
              path: rootPath,
              ...(typeof args.label === "string" && args.label.length > 0 ? { label: args.label } : {}),
              ...(typeof args.role === "string" && args.role.length > 0 ? { role: args.role } : {}),
            },
          ];
          primaryRootId =
            typeof args.primaryRootId === "string" && args.primaryRootId.length > 0 ? args.primaryRootId : "root";
        } else {
          roots = args.roots;
          if (!Array.isArray(roots) || roots.length === 0) throw new Error("roots must be a non-empty array");
          for (const root of roots) {
            if (!root || typeof root !== "object" || typeof (root as { path?: unknown }).path !== "string") {
              throw new Error("each root requires a path");
            }
          }
          const firstId = (roots[0] as { id?: unknown }).id;
          primaryRootId =
            typeof args.primaryRootId === "string" && args.primaryRootId.length > 0
              ? args.primaryRootId
              : typeof firstId === "string" && firstId.length > 0
                ? firstId
                : undefined;
          if (!primaryRootId) throw new Error("primaryRootId is required when the first root has no id");
        }
        const params: Record<string, unknown> = {
          requestId: typeof args.requestId === "string" && args.requestId.length > 0 ? args.requestId : randomUUID(),
          name,
          roots,
          primaryRootId,
        };
        if (typeof args.shared === "boolean") params.shared = args.shared;
        if (typeof args.createDirectory === "boolean") params.createDirectory = args.createDirectory;
        return rpc.call("projects.create", params, { signal: ctx.signal });
      },
    },
  ];
}
