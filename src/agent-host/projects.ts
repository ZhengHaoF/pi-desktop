import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { projectIsRemoteOnly, type DesktopProject, type SessionProjectBinding } from "../contract/project-types";
import type { SessionInfo } from "../contract/types";
import { existsSync } from "node:fs";
import { desktopDataRoot } from "./desktop-data-root";
import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { DesktopProjectRegistry, projectRegistryPath } from "./project-registry";
import { canonicalPathForComparison, validateExistingDirectory } from "./directory-validation";
import { resolveProject } from "../shared/worktree";
import { createProjectExecutionContext } from "./project-execution-context";
import { getPeerToolRouter } from "./peer/peer-router";
import { meshReplicaPath, readMeshIndex } from "./mesh-session-store";
import { listAllSessions, resolveSessionPath } from "./session-reader";

let singleton: DesktopProjectRegistry | undefined;
let singletonPath: string | undefined;

/** One serialized registry writer per desktop data directory. */
export function getProjectRegistry(): DesktopProjectRegistry {
  const filePath = projectRegistryPath();
  if (!singleton || singletonPath !== filePath) {
    singleton = new DesktopProjectRegistry(filePath, {
      // A directory newly created by `createDirectory: true` starts empty and
      // was made at the caller's request, so persist trust for exactly that
      // folder in the SDK trust store (`<agentDir>/trust.json`). Pre-existing
      // folders are never reported here and keep their existing trust state.
      onDirectoryCreated: (canonicalPath) => {
        new ProjectTrustStore(getAgentDir()).set(canonicalPath, true);
      },
    });
    singletonPath = filePath;
  }
  return singleton;
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(canonicalPathForComparison(root), canonicalPathForComparison(candidate));
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function directory(candidate: string): string {
  const result = validateExistingDirectory(candidate);
  if (!result.ok) throw new Error(`Project directory unavailable: ${candidate} (${result.error})`);
  return result.canonicalPath;
}

function safeWorkspaceSegment(projectId: string): string {
  const sanitized = projectId.replace(/[^A-Za-z0-9._-]/g, "_");
  return sanitized || "remote-project";
}

/** Empty local anchor directory for a pure-remote replica; never stores project code. */
export function remoteWorkspaceDirectory(projectId: string): string {
  return path.join(desktopDataRoot(), "remote-workspaces", safeWorkspaceSegment(projectId));
}

export function ensureRemoteWorkspaceDirectory(projectId: string): string {
  const target = remoteWorkspaceDirectory(projectId);
  mkdirSync(target, { recursive: true });
  return directory(target);
}

/** Remove an empty remote-only anchor directory once the project itself is deleted. */
export function cleanupRemoteWorkspaceDirectory(projectId: string): void {
  const target = remoteWorkspaceDirectory(projectId);
  try {
    if (readdirSync(target).length === 0) {
      rmSync(target, { recursive: true, force: true });
    }
  } catch {
    /* ignore missing or busy anchor directories */
  }
}

export function withLocalSessionCwd(project: DesktopProject): DesktopProject {
  if (!projectIsRemoteOnly(project)) return project;
  return { ...project, sessionCwd: ensureRemoteWorkspaceDirectory(project.id) };
}

export function projectSnapshot(project: DesktopProject): SessionProjectBinding["context"] {
  const roots = project.roots.map((root) =>
    root.hostId === undefined ? { ...root, path: directory(root.path) } : { ...root },
  );
  if (projectIsRemoteOnly({ roots })) {
    const primaryRemote = roots.find((root) => root.id === project.primaryRootId) ?? roots[0];
    return {
      cwd: ensureRemoteWorkspaceDirectory(project.id),
      roots,
      primaryRootId: primaryRemote.id,
    };
  }
  // A member may start a session from a replica whose stored primary belongs
  // to the owner. Prefer the configured primary when it is local, otherwise use
  // the first local folder.
  const primary =
    roots.find((root) => root.id === project.primaryRootId && root.hostId === undefined) ??
    roots.find((root) => root.hostId === undefined);
  if (!primary) throw new Error(`Project ${project.id} has no local primary folder`);
  return { cwd: primary.path, roots, primaryRootId: primary.id };
}

/** Preserve the source snapshot; only an explicit directory fork rebuilds it. */
export async function rebuildProjectSnapshot(
  source: SessionProjectBinding["context"],
  targetCwd: string,
): Promise<SessionProjectBinding["context"]> {
  if (projectIsRemoteOnly({ roots: source.roots })) {
    if (canonicalPathForComparison(source.cwd) !== canonicalPathForComparison(targetCwd)) {
      throw new Error("Remote-only project sessions cannot be forked to a local folder");
    }
    return {
      cwd: directory(source.cwd),
      roots: source.roots.map((root) => ({ ...root })),
      primaryRootId: source.primaryRootId,
    };
  }
  const cwd = directory(targetCwd);
  const [from, to] = await Promise.all([resolveProject(source.cwd), resolveProject(cwd)]);
  const sameRepository = canonicalPathForComparison(from.projectRoot) === canonicalPathForComparison(to.projectRoot);
  // A worktree's root is its own execution tree, while projectRoot is the shared main repository.
  const checkoutRoot = async (cwd: string, isGit: boolean) => {
    if (!isGit) return cwd;
    const { stdout } = await promisify(execFile)("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 5000,
    });
    return stdout.trim();
  };
  const [fromTree, toTree] = await Promise.all([
    checkoutRoot(source.cwd, from.branch !== null || from.isWorktree),
    checkoutRoot(cwd, to.branch !== null || to.isWorktree),
  ]);
  const roots = source.roots.map((root) => {
    // A remote root lives on another machine: a local fork cannot remap it.
    if (root.hostId !== undefined) return { ...root };
    if (sameRepository && within(fromTree, root.path)) {
      return { ...root, path: path.resolve(toTree, path.relative(fromTree, root.path)) };
    }
    return { ...root };
  });
  if (!roots.some((root) => root.hostId === undefined && within(root.path, cwd))) {
    const primary =
      roots.find((root) => root.id === source.primaryRootId && root.hostId === undefined) ??
      roots.find((root) => root.hostId === undefined);
    if (!primary) throw new Error("Session project snapshot has no local primary folder");
    primary.path = cwd;
  }
  for (const root of roots) {
    if (root.hostId === undefined) root.path = directory(root.path);
  }
  return { cwd, roots, primaryRootId: source.primaryRootId };
}

export async function projectBindingForCreation(
  projectId: string,
  requestedCwd: string,
): Promise<SessionProjectBinding> {
  const project = await getProjectRegistry().get(projectId);
  if (!project) throw new Error(`Unknown desktop project: ${projectId}`);
  let context = projectSnapshot(project);
  if (projectIsRemoteOnly(project)) {
    if (canonicalPathForComparison(context.cwd) !== canonicalPathForComparison(requestedCwd)) {
      throw new Error("The requested session cwd is outside the project folders");
    }
    return { projectId, context };
  }
  const cwd = directory(requestedCwd);
  if (context.roots.some((root) => root.hostId === undefined && within(root.path, cwd))) context = { ...context, cwd };
  else {
    const [from, to] = await Promise.all([resolveProject(context.cwd), resolveProject(cwd)]);
    if (canonicalPathForComparison(from.projectRoot) !== canonicalPathForComparison(to.projectRoot)) {
      throw new Error("The requested session cwd is outside the project folders");
    }
    context = await rebuildProjectSnapshot(context, cwd);
  }
  return { projectId, context };
}

export async function resolveAnySessionPath(
  sessionId: string,
): Promise<{ filePath: string; isMirror: boolean; projectId?: string } | null> {
  const local = await resolveSessionPath(sessionId);
  if (local) return { filePath: local, isMirror: false };
  const meshEntry = readMeshIndex().find((entry) => entry.sessionId === sessionId);
  if (!meshEntry) return null;
  try {
    const replica = meshReplicaPath(sessionId);
    if (existsSync(replica)) return { filePath: replica, isMirror: true, projectId: meshEntry.projectId };
  } catch {
    return null;
  }
  return null;
}

export async function resolveProjectWorkspaceForSession(
  sessionId: string,
  fallbackCwd?: string,
): Promise<{ projectId?: string; cwd?: string; context?: SessionProjectBinding["context"]; isMirror?: boolean }> {
  const registry = getProjectRegistry();
  const binding = await registry.bindingFor(sessionId);
  if (binding) {
    if (projectIsRemoteOnly({ roots: binding.context.roots })) {
      ensureRemoteWorkspaceDirectory(binding.projectId);
    }
    return { projectId: binding.projectId, cwd: binding.context.cwd, context: binding.context, isMirror: false };
  }
  const mirrorEntry = readMeshIndex().find((entry) => entry.sessionId === sessionId);
  if (mirrorEntry) {
    const project = await registry.get(mirrorEntry.projectId);
    if (project) {
      try {
        const context = projectSnapshot(project);
        return { projectId: project.id, cwd: context.cwd, context, isMirror: true };
      } catch {
        const localRoot = project.roots.find((root) => root.hostId === undefined);
        return { projectId: project.id, cwd: localRoot?.path ?? fallbackCwd, isMirror: true };
      }
    }
    return { projectId: mirrorEntry.projectId, cwd: fallbackCwd, isMirror: true };
  }
  return fallbackCwd ? { cwd: fallbackCwd } : {};
}

export async function ensureProjectWorkspaceForSession(sessionId: string): Promise<void> {
  await resolveProjectWorkspaceForSession(sessionId);
}

export async function projectExecutionForSession(sessionId: string, cwd: string) {
  const registry = getProjectRegistry();
  let binding = await registry.bindingFor(sessionId);
  if (!binding) {
    const mirrorEntry = readMeshIndex().find((entry) => entry.sessionId === sessionId);
    if (mirrorEntry) {
      const project = await registry.get(mirrorEntry.projectId);
      if (project) {
        binding = { projectId: project.id, context: projectSnapshot(project) };
      }
    }
  }
  if (!binding) return undefined;
  if (projectIsRemoteOnly({ roots: binding.context.roots })) {
    ensureRemoteWorkspaceDirectory(binding.projectId);
  }
  if (canonicalPathForComparison(binding.context.cwd) !== canonicalPathForComparison(cwd)) {
    throw new Error("Session project snapshot does not match the session working directory");
  }
  const router = getPeerToolRouter();
  return createProjectExecutionContext({
    cwd,
    folders: binding.context.roots,
    primaryFolderId: binding.context.primaryRootId,
    ...(router ? { selfHostId: router.selfHostId(), hostLabels: router.hostLabels?.() } : {}),
  });
}

export async function projectSessionProjection(
  sessionId: string,
): Promise<Partial<Pick<SessionInfo, "projectId" | "projectContext">>> {
  const binding = await getProjectRegistry().bindingFor(sessionId);
  return binding ? { projectId: binding.projectId, projectContext: binding.context } : {};
}

export async function listBoundSessions(): Promise<SessionInfo[]> {
  const sessions = await listAllSessions();
  const registry = getProjectRegistry();
  return Promise.all(
    sessions.map(async (session) => {
      if (session.projectId) return session;
      const binding = await registry.bindingFor(session.id);
      return binding ? { ...session, projectId: binding.projectId, projectContext: binding.context } : session;
    }),
  );
}

export async function ensureLegacySessionProjects(
  sessions: readonly Pick<SessionInfo, "id" | "cwd" | "projectRoot">[],
): Promise<void> {
  const groups = new Map<string, { path: string; name?: string; sessions: Array<{ id: string; cwd: string }> }>();
  for (const session of sessions) {
    if (!session.cwd) continue;
    const root = session.projectRoot ?? (await resolveProject(session.cwd)).projectRoot;
    const key = canonicalPathForComparison(root);
    let group = groups.get(key);
    if (!group) {
      group = { path: root, name: path.basename(root) || root, sessions: [] };
      groups.set(key, group);
    }
    group.sessions.push({ id: session.id, cwd: session.cwd });
  }
  await getProjectRegistry().migrateLegacySessions([...groups.values()]);
}

export async function inheritSessionProject(sourceId: string, targetId: string, targetCwd?: string): Promise<void> {
  const registry = getProjectRegistry();
  const binding = await registry.bindingFor(sourceId);
  if (!binding) return;
  const context = targetCwd ? await rebuildProjectSnapshot(binding.context, targetCwd) : binding.context;
  await registry.bindSession(targetId, binding.projectId, context);
}
