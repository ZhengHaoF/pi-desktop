import path from "node:path";
import type { ApiHandler } from "../../contract/rpc";
import type { PeerPresenceState } from "../../contract/desktop";
import { projectIsRemoteOnly, type DesktopProject } from "../../contract/project-types";
import type { SessionInfo } from "../../contract/types";
import { RpcError } from "../../contract/types";
import type { DesktopProjectRegistry } from "../project-registry";
import { cleanupRemoteWorkspaceDirectory, withLocalSessionCwd } from "../projects";

interface ProjectHandlerDependencies {
  registry: DesktopProjectRegistry;
  listSessions: () => Promise<SessionInfo[]>;
  migrateSessions: (sessions: SessionInfo[]) => Promise<void>;
  resolveProjectRoot: (directory: string) => Promise<string>;
  allowRoot: (directory: string) => void;
  selfHostId?: () => string;
  deleteSession?: (sessionId: string) => Promise<void>;
  /** Paired hosts a draft root may be placed on (empty = local only). */
  hosts?: () =>
    | Array<{ hostId: string; label?: string; online?: boolean; state?: PeerPresenceState }>
    | Promise<Array<{ hostId: string; label?: string; online?: boolean; state?: PeerPresenceState }>>;
  /** Folders a paired host already authorized for a project. */
  hostRoots?: (hostId: string) => Promise<Array<{ path: string; label?: string }>>;
  /** Fan a freshly created local definition out to paired hosts. */
  onProjectCreated?: (project: DesktopProject) => void;
  /** Fan an updated shared/replica project out to paired hosts and notify UI. */
  onProjectUpdated?: (project: DesktopProject) => void;
  /** Notify paired hosts when a shared project becomes private. */
  onProjectUnshared?: (project: DesktopProject) => void;
  /** Fan a deleted shared/replica project out to paired hosts and notify UI. */
  onProjectDeleted?: (project: DesktopProject) => void;
}

type ProjectHandlers = {
  list: NonNullable<ApiHandler["projects.list"]>;
  get: NonNullable<ApiHandler["projects.get"]>;
  validateRoots: NonNullable<ApiHandler["projects.validateRoots"]>;
  create: NonNullable<ApiHandler["projects.create"]>;
  update: NonNullable<ApiHandler["projects.update"]>;
  delete: NonNullable<ApiHandler["projects.delete"]>;
  importLegacy: NonNullable<ApiHandler["projects.importLegacy"]>;
  hosts: NonNullable<ApiHandler["projects.hosts"]>;
  hostRoots: NonNullable<ApiHandler["projects.hostRoots"]>;
};

function readPaths(params: { paths: string[] }): string[] {
  if (
    !params ||
    !Array.isArray(params.paths) ||
    params.paths.some((entry) => typeof entry !== "string" || !entry.trim() || entry.includes("\0"))
  ) {
    throw new RpcError({ code: "BAD_REQUEST", message: "Expected an array of directory paths" });
  }
  return params.paths;
}

export function createProjectHandlers(deps: ProjectHandlerDependencies): ProjectHandlers {
  const { registry } = deps;
  const migrateSessions = async () => {
    const sessions = await deps.listSessions();
    await deps.migrateSessions(sessions);
    return sessions;
  };
  const authorize = async (projects: DesktopProject[]) => {
    // Remote roots belong to another host; authorizing them locally would
    // widen this machine's file access to paths that do not exist here.
    const roots = projects.flatMap((project) =>
      project.roots.filter((root) => root.hostId === undefined).map((root) => root.path),
    );
    if (!roots.length) return;
    const validations = await registry.validateRoots(roots);
    for (const validation of validations) {
      if (!validation.error && validation.canonicalPath) deps.allowRoot(validation.canonicalPath);
    }
  };

  return {
    list: async () => {
      await migrateSessions();
      const projects = await registry.list();
      await authorize(projects);
      return projects.map(withLocalSessionCwd);
    },
    get: async (params) => {
      if (!params || typeof params.projectId !== "string" || !params.projectId) {
        throw new RpcError({ code: "BAD_REQUEST", message: "Project ID is required" });
      }
      const project = await registry.get(params.projectId);
      if (project) await authorize([project]);
      return project ? withLocalSessionCwd(project) : null;
    },
    validateRoots: async (params) => registry.validateRoots(readPaths(params)),
    create: async (params) => {
      const project = await registry.create(params);
      await authorize([project]);
      deps.onProjectCreated?.(project);
      return withLocalSessionCwd(project);
    },
    update: async (params) => {
      const { project, unshared } = await registry.update(params, deps.selfHostId?.() || undefined);
      await authorize([project]);
      if (unshared) deps.onProjectUnshared?.(project);
      else deps.onProjectUpdated?.(project);
      return withLocalSessionCwd(project);
    },
    delete: async (params) => {
      if (!params || typeof params.projectId !== "string" || !params.projectId.trim()) {
        throw new RpcError({ code: "BAD_REQUEST", message: "Project ID is required" });
      }
      const { projectId } = params;
      const sessions = await deps.listSessions();
      const listedSessionIds = sessions.filter((s) => s.projectId === projectId).map((s) => s.id);
      const outcome = await registry.deleteProject(projectId, {
        deletedByHostId: deps.selfHostId?.() || undefined,
      });
      if (!outcome.deleted || !outcome.project) {
        return { deleted: false, deletedSessionIds: [] };
      }
      const deletedSessionIds = [...new Set([...outcome.sessionIds, ...listedSessionIds])];
      for (const sessionId of deletedSessionIds) {
        await deps.deleteSession?.(sessionId);
      }
      if (projectIsRemoteOnly(outcome.project)) {
        cleanupRemoteWorkspaceDirectory(projectId);
      }
      deps.onProjectDeleted?.(outcome.project);
      return { deleted: true, deletedSessionIds };
    },
    hosts: async () => ({ hosts: (await deps.hosts?.()) ?? [] }),
    hostRoots: async (params) => {
      if (!params || typeof params.hostId !== "string" || !params.hostId) {
        throw new RpcError({ code: "BAD_REQUEST", message: "A computer id is required" });
      }
      return { roots: (await deps.hostRoots?.(params.hostId)) ?? [] };
    },
    importLegacy: async (params) => {
      const paths = readPaths(params);
      const sessions = await migrateSessions();
      const groups = await Promise.all(
        paths.map(async (directory) => {
          const absolute = path.resolve(directory);
          const rootPath = await deps.resolveProjectRoot(absolute);
          return { directory, rootPath };
        }),
      );
      await registry.migrateLegacyGroups(
        groups.map(({ rootPath }) => ({
          legacyKey: rootPath,
          rootPath,
          name: path.basename(rootPath) || rootPath,
        })),
      );
      // Host discovery may have completed before the renderer's old cache arrived.
      await deps.migrateSessions(sessions);
      const mappings: Record<string, string> = {};
      const projects = await registry.list();
      for (const { directory, rootPath } of groups) {
        const project = projects.find((candidate) => candidate.roots.some((root) => root.path === rootPath));
        if (project) mappings[directory] = project.id;
      }
      await authorize(projects);
      return { projects, mappings };
    },
  };
}
