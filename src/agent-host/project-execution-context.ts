import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  getAgentDir,
  loadProjectContextFiles,
  type InlineExtension,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

export interface ProjectExecutionFolder {
  id: string;
  name?: string;
  /** Human label for the folder (falls back to role/id). */
  label?: string;
  /** Architectural role injected into the project manifest. */
  role?: "frontend" | "backend" | "shared" | "other";
  /** Paired host that owns this folder; absent means this machine. */
  hostId?: string;
  path: string;
}

export interface RemoteContextFile {
  hostId: string;
  rootPath: string;
  path: string;
  content: string;
}

export interface ProjectExecutionContextOptions {
  /** The persisted session cwd, including worktrees; never replaced by the primary folder. */
  cwd: string;
  folders: readonly ProjectExecutionFolder[];
  agentDir?: string;
  primaryFolderId?: string;
  /** This machine's host id, used to orient the model in a multi-machine project. */
  selfHostId?: string;
  /** Display labels for paired hosts, keyed by host id. */
  hostLabels?: Readonly<Record<string, string>>;
  /** Preloaded remote root instruction files (e.g., AGENTS.md from paired hosts). */
  remoteContextFiles?: readonly RemoteContextFile[];
}

type ContextFile = { path: string; content: string };
type ToolsForCwd = (cwd: string) => readonly ToolDefinition[] | Promise<readonly ToolDefinition[]>;
type RemoteInstructionReader = {
  request(
    hostId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<{ ok: boolean; result?: unknown }>;
};
const DIRECTORY_TOOLS = new Set(["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"]);
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const PROMPT_SECTION = /\n*<pi-desktop-project-context>[\s\S]*?<\/pi-desktop-project-context>\n*/g;
const SCOPE_MARKER = "Project instructions apply only within this directory and its descendants:";

const ROLE_TITLES: Record<NonNullable<ProjectExecutionFolder["role"]>, string> = {
  frontend: "frontend",
  backend: "backend",
  shared: "shared",
  other: "other",
};

function folderTitle(folder: ProjectExecutionFolder): string {
  return folder.label ?? folder.name ?? (folder.role ? ROLE_TITLES[folder.role] : folder.id);
}

/** Project brief shown to the model; roles make cross-machine intent explicit. */
function buildManifest(input: {
  cwd: string;
  primary: ProjectExecutionFolder;
  folders: readonly ProjectExecutionFolder[];
  selfHostId?: string;
  hostLabels?: Readonly<Record<string, string>>;
}): string {
  const labelFor = (hostId: string) => input.hostLabels?.[hostId] ?? hostId;
  const remoteOnly = input.folders.every((folder) => folder.hostId !== undefined);
  const remoteFolders = input.folders.filter((folder) => folder.hostId !== undefined);
  const memberHosts = [...new Set(input.folders.map((folder) => folder.hostId).filter(Boolean))] as string[];
  const self = input.selfHostId;
  const topology = remoteOnly
    ? [
        `Remote-only project: this session runs on ${self ? `${labelFor(self)} (${self})` : "this computer"}, while every project folder lives on remote computer(s).`,
        `The local working directory (${input.cwd}) is only an empty session anchor and contains no project files.`,
        `All directory and shell tools (read/grep/find/ls/write/edit/bash/powershell) automatically route to ${labelFor(input.primary.hostId!)} [${input.primary.hostId!}] in ${input.primary.path} when \`host\` is omitted; pass \`host\` explicitly when targeting another remote computer.`,
        "Roles describe intent, not permissions.",
      ]
    : remoteFolders.length === 0
      ? []
      : [
          `Multi-machine project: this session runs on ${self ? `${labelFor(self)} (${self})` : "this computer"} and works across ${memberHosts.length + 1} computers.`,
          "Folders on another computer are remote: always pass the matching `host` parameter to read/grep/find/ls/write/edit/bash/powershell. Their files are never available at a local cwd.",
          "Roles describe intent, not permissions: when a request spans frontend and backend, update both sides and keep their contracts aligned.",
        ];
  const primaryLine =
    remoteOnly && input.primary.hostId !== undefined
      ? `Primary remote folder: ${folderTitle(input.primary)}: ${input.primary.path} (on ${labelFor(input.primary.hostId)} [${input.primary.hostId}])`
      : `Primary project folder: ${folderTitle(input.primary)}: ${input.primary.path}`;
  const lines = [
    "<pi-desktop-project-context>",
    ...topology,
    ...(remoteOnly ? [] : [`Default execution cwd (session snapshot): ${input.cwd}`]),
    primaryLine,
    "Project folders:",
    ...input.folders.map((folder) => {
      const title = folderTitle(folder);
      if (folder.hostId !== undefined) {
        return `- ${title}${folder.role ? ` [${folder.role}]` : ""}: ${folder.path} (on ${labelFor(folder.hostId)} [${folder.hostId}]; pass host="${folder.hostId}")`;
      }
      return `- ${title}${folder.role ? ` [${folder.role}]` : ""}: ${folder.path} (this computer)`;
    }),
    ...(remoteOnly
      ? []
      : ["Use an explicit cwd when operating in another local directory. Relative paths resolve against that cwd."]),
    "Folder membership grants no additional permissions. Existing tool approvals and restrictions apply.",
    "Directory instruction files apply only to their own subtree. Before shell commands descend into another subtree, read its applicable AGENTS files.",
    "</pi-desktop-project-context>",
  ];
  return lines.join("\n");
}

function contains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function ruleKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isAnyAbsolutePath(value: string): boolean {
  return path.posix.isAbsolute(value) || path.win32.isAbsolute(value);
}

function absolute(value: string): string {
  if (!path.isAbsolute(value)) throw new Error(`Project cwd/directory must be absolute: ${value}`);
  return path.resolve(value);
}

function normalizeRemotePath(value: string): string {
  if (!value.trim() || !isAnyAbsolutePath(value)) {
    throw new Error(`Remote project directory must be absolute: ${value}`);
  }
  return value;
}

function joinRemotePath(rootPath: string, fileName: string): string {
  return rootPath.startsWith("/") ? path.posix.join(rootPath, fileName) : path.win32.join(rootPath, fileName);
}

/**
 * Best-effort read of root-level `AGENTS.md` from each remote project folder.
 * Uses a short timeout so offline or slow peers never stall session startup.
 */
export async function loadRemoteRootContextFiles(
  folders: readonly ProjectExecutionFolder[],
  reader: RemoteInstructionReader,
  timeoutMs = 2_000,
): Promise<RemoteContextFile[]> {
  const remoteFolders = folders.filter((folder): folder is ProjectExecutionFolder & { hostId: string } =>
    Boolean(folder.hostId),
  );
  if (remoteFolders.length === 0) return [];
  const loaded = await Promise.all(
    remoteFolders.map(async (folder): Promise<RemoteContextFile | null> => {
      const targetPath = joinRemotePath(folder.path, "AGENTS.md");
      try {
        const response = await reader.request(folder.hostId, "peer.fs.read", { path: targetPath }, timeoutMs);
        if (!response.ok || !response.result || typeof response.result !== "object") return null;
        const body = response.result as { content?: unknown; truncated?: unknown; path?: unknown };
        if (body.truncated === true || typeof body.content !== "string" || !body.content.trim()) return null;
        return {
          hostId: folder.hostId,
          rootPath: folder.path,
          path: typeof body.path === "string" && body.path ? body.path : targetPath,
          content: body.content,
        };
      } catch {
        return null;
      }
    }),
  );
  return loaded.filter((entry): entry is RemoteContextFile => entry !== null);
}

/**
 * Session-local SDK adaptation. Folder membership routes execution; it grants no permission.
 * Callers must retain their tool_call permission extension and the original tool factories.
 */
export function createProjectExecutionContext(options: ProjectExecutionContextOptions) {
  const agentDir = path.resolve(options.agentDir ?? getAgentDir());
  const folders = options.folders.map((folder) =>
    Object.freeze({
      ...folder,
      path: folder.hostId === undefined ? absolute(folder.path) : normalizeRemotePath(folder.path),
    }),
  );
  const localFolders = folders.filter((folder) => folder.hostId === undefined);
  const remoteOnly = localFolders.length === 0;
  const primary = folders.find((folder) => folder.id === options.primaryFolderId) ?? folders[0];
  if (!primary) throw new Error("Project execution context requires at least one folder");
  if (!remoteOnly && primary.hostId !== undefined) throw new Error("Project primary folder must be local");
  // Remote folders belong to other machines: they never take part in local
  // filesystem assertions, cwd validation or instruction-file loading. They
  // stay in the manifest so the model knows to pass `host`.
  const roots = [...new Set(localFolders.map((folder) => folder.path))];
  const anchorCwd = absolute(options.cwd);
  function assertRootsAvailable(): void {
    if (remoteOnly) {
      try {
        if (!statSync(anchorCwd).isDirectory()) throw new Error("Not a directory");
      } catch (error) {
        throw new Error(
          `Project directory unavailable: ${anchorCwd} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      return;
    }
    for (const root of roots) {
      try {
        if (!statSync(root).isDirectory()) throw new Error("Not a directory");
        const canonical = (realpathSync.native ?? realpathSync)(root);
        if (!contains(root, canonical) || !contains(canonical, root)) throw new Error("Directory target changed");
      } catch (error) {
        throw new Error(
          `Project directory unavailable: ${root} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
  }
  assertRootsAvailable();

  const knownRules = new Map<string, string>();
  const promptRules = new Map<string, string>();
  const cwd = resolveCwd(options.cwd);

  /** Resolve historical context only. Explicit tool targets use strict validation below. */
  function resolveCwd(requested: string = cwd): string {
    if (remoteOnly) return anchorCwd;
    if (!path.isAbsolute(requested)) return primary.path;
    const normalized = path.resolve(requested);
    return roots.some((root) => contains(root, normalized)) ? normalized : primary.path;
  }

  function toolCwd(requested?: string): string {
    assertRootsAvailable();
    const selected = requested === undefined ? cwd : absolute(requested);
    // Any absolute local directory may be an execution cwd (path/command arguments already
    // reach project-external files, so containment here would only be inconsistent friction).
    // Missing directories fail loudly instead of falling back to the session cwd.
    let stat;
    try {
      stat = statSync(selected);
    } catch (error) {
      throw new Error(
        `Project cwd is not an available directory: ${selected} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (!stat.isDirectory()) throw new Error(`Project cwd is not a directory: ${selected}`);
    try {
      realpathSync(selected);
    } catch (error) {
      throw new Error(
        `Project cwd is not an available directory: ${selected} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    return selected;
  }

  function scopeFile(file: ContextFile): ContextFile {
    const raw = file.content.startsWith(SCOPE_MARKER)
      ? file.content.slice(file.content.indexOf("\n\n") + 2)
      : file.content;
    knownRules.set(ruleKey(file.path), raw);
    if (path.resolve(path.dirname(file.path)) === agentDir || file.content.startsWith(SCOPE_MARKER)) return file;
    return {
      ...file,
      content: `${SCOPE_MARKER}\n${path.dirname(file.path)}\nThey do not apply to sibling directories. More specific directory instructions take precedence.\n\n${file.content}`,
    };
  }

  let remoteContextFiles: RemoteContextFile[] = [...(options.remoteContextFiles ?? [])];

  function scopeRemoteFile(file: RemoteContextFile): ContextFile {
    const hostDisplay = options.hostLabels?.[file.hostId]
      ? `${options.hostLabels[file.hostId]} [${file.hostId}]`
      : file.hostId;
    const raw = file.content.startsWith(SCOPE_MARKER)
      ? file.content.slice(file.content.indexOf("\n\n") + 2)
      : file.content;
    return {
      path: `[${file.hostId}]${file.path}`,
      content: `${SCOPE_MARKER}\n${file.rootPath} (on ${hostDisplay})\nThey do not apply to sibling directories. More specific directory instructions take precedence.\n\n${raw}`,
    };
  }

  function contextFilesOverride(input: { contextFiles: ContextFile[] }): { contextFiles: ContextFile[] } {
    // Load instruction files for every root without loading its settings, extensions, skills or MCP.
    knownRules.clear();
    const unique = new Map(input.contextFiles.map((file) => [ruleKey(file.path), file]));
    for (const root of roots) {
      for (const file of loadProjectContextFiles({ cwd: root, agentDir })) {
        if (!unique.has(ruleKey(file.path))) unique.set(ruleKey(file.path), file);
      }
    }
    const localScoped = [...unique.values()].map(scopeFile);
    const remoteScoped = remoteContextFiles.map(scopeRemoteFile);
    const contextFiles = [...localScoped, ...remoteScoped];
    promptRules.clear();
    for (const [file, content] of knownRules) promptRules.set(file, content);
    return { contextFiles };
  }

  async function loadRemoteContextFiles(reader: RemoteInstructionReader, timeoutMs = 2_000): Promise<void> {
    remoteContextFiles = await loadRemoteRootContextFiles(folders, reader, timeoutMs);
  }

  function unseenRules(input: Record<string, unknown>, selected: string): ContextFile[] {
    let directory = typeof input.path === "string" ? path.resolve(selected, input.path) : selected;
    // Project-external directories intentionally do not inject instruction files into this session.
    if (!roots.some((root) => contains(root, directory))) return [];
    // Writes may target a missing file or subtree. Find the nearest existing directory first.
    for (;;) {
      try {
        if (statSync(directory).isDirectory()) break;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    // Only instruction files: this API does not load settings, skills, extensions or MCP.
    return loadProjectContextFiles({ cwd: directory, agentDir }).filter(
      (file) => knownRules.get(ruleKey(file.path)) !== file.content,
    );
  }

  function instructions(files: ContextFile[]): string {
    return files
      .map(scopeFile)
      .map((file) => `${file.path}\n${file.content}`)
      .join("\n\n");
  }

  function adaptTools(tools: readonly ToolDefinition[], toolsForCwd: ToolsForCwd): ToolDefinition[] {
    if (remoteOnly) return [...tools];
    const byCwd = new Map<string, Promise<readonly ToolDefinition[]>>();
    return tools.map((tool) => {
      if (!DIRECTORY_TOOLS.has(tool.name)) return tool;
      const parameters = tool.parameters as typeof tool.parameters & { properties?: Record<string, unknown> };
      return {
        ...tool,
        description: `${tool.description}\nOptional cwd selects an absolute local directory. Omit it to use the original session cwd. Existing permissions still apply.`,
        parameters: {
          ...parameters,
          properties: {
            ...parameters.properties,
            cwd: {
              type: "string",
              description: "Absolute execution directory; defaults to the persisted session cwd.",
            },
          },
        },
        async execute(id, input, signal, update, context) {
          const { cwd: requested, ...args } = input as Record<string, unknown>;
          if (requested !== undefined && typeof requested !== "string") throw new Error("Project cwd must be a string");
          const selected = toolCwd(requested);
          let target = tool;
          if (selected !== cwd) {
            let pending = byCwd.get(selected);
            if (!pending) {
              pending = Promise.resolve().then(() => toolsForCwd(selected));
              byCwd.set(selected, pending);
              void pending.catch(() => {
                if (byCwd.get(selected) === pending) byCwd.delete(selected);
              });
            }
            const found = (await pending).find((entry) => entry.name === tool.name);
            if (!found) throw new Error(`Project tool ${tool.name} is unavailable in cwd ${selected}`);
            target = found;
          }
          // SDK native tools prefer ctx.cwd over their factory cwd. Derive one call only;
          // never mutate the shared context or SessionManager, including for parallel calls.
          const rules = READ_ONLY_TOOLS.has(tool.name) ? unseenRules(args, selected) : [];
          const result = await target.execute(id, args, signal, update, { ...context, cwd: selected });
          if (!rules.length) return result;
          return {
            ...result,
            content: [
              { type: "text", text: `Scoped project instructions for this operation:\n\n${instructions(rules)}` },
              ...result.content,
            ],
          };
        },
      };
    });
  }

  const manifest = buildManifest({
    cwd,
    primary,
    folders,
    selfHostId: options.selfHostId,
    hostLabels: options.hostLabels,
  });

  const resetKnownRulesToPrompt = () => {
    // Tool-result instructions may have been compacted away or discarded across branches.
    knownRules.clear();
    for (const [file, content] of promptRules) knownRules.set(file, content);
  };

  const extension: InlineExtension = {
    name: "pi-desktop-project-context",
    hidden: true,
    factory(pi) {
      pi.on("before_agent_start", (event) => {
        assertRootsAvailable();
        return { systemPrompt: `${event.systemPrompt.replace(PROMPT_SECTION, "")}\n\n${manifest}` };
      });
      pi.on("session_compact", resetKnownRulesToPrompt);
      pi.on("session_tree", resetKnownRulesToPrompt);
      pi.on("tool_call", (event) => {
        if (!DIRECTORY_TOOLS.has(event.toolName)) return;
        const input = event.input as Record<string, unknown>;
        if (remoteOnly) {
          if (typeof input.host === "string" && options.selfHostId && input.host === options.selfHostId) {
            return {
              block: true,
              reason: "This is a remote-only project with no local folders; run tools on the remote host instead.",
            };
          }
          return;
        }
        if (READ_ONLY_TOOLS.has(event.toolName)) return;
        // A `host` call runs on another machine: its paths are already verified
        // against that machine's exposed roots by the peer plane, so local cwd
        // and instruction-file checks must not reinterpret them.
        if (typeof input.host === "string") return;
        try {
          if (input.cwd !== undefined && typeof input.cwd !== "string") throw new Error("Project cwd must be a string");
          const selected = toolCwd(input.cwd);
          const unseen = unseenRules(input, selected);
          if (!unseen.length) return;
          return {
            block: true,
            reason: `TOOL_CALL_BLOCKED (command/tool not executed): Apply these scoped instructions before retrying this tool call:\n\n${instructions(unseen)}`,
          };
        } catch (error) {
          return { block: true, reason: error instanceof Error ? error.message : String(error) };
        }
      });
    },
  };

  const defaultRemoteTarget =
    remoteOnly && primary.hostId !== undefined ? { hostId: primary.hostId, cwd: primary.path } : undefined;

  return {
    cwd,
    folders: Object.freeze(folders),
    remoteOnly,
    defaultRemoteTarget,
    resolveCwd,
    adaptTools,
    contextFilesOverride,
    loadRemoteContextFiles,
    extension,
  };
}
