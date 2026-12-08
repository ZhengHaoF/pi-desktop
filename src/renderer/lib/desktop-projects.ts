import type { DesktopProject, ProjectRoot, SessionProjectBinding } from "../../contract/project-types";
import type { SessionInfo } from "./types";
import { worktreePathsEqual } from "../../shared/worktree-path.ts";

export function primaryProjectPath(project: DesktopProject): string {
  const primary = project.roots.find((root) => root.id === project.primaryRootId);
  if (primary && !primary.hostId) return primary.path;
  return (project.roots.find((root) => !root.hostId) ?? primary ?? project.roots[0])?.path ?? "";
}

/**
 * Working directory for a *new* session on this machine. A multi-machine
 * project has a local primary on every member host; a pure-remote replica
 * falls back to the local anchor directory (`sessionCwd`) provisioned by the
 * agent host so model loading and sessions still run here while tools route
 * to the remote computer.
 */
export function localPrimaryProjectPath(project: DesktopProject): string {
  const primary = project.roots.find((entry) => entry.id === project.primaryRootId);
  const local = primary && !primary.hostId ? primary : project.roots.find((entry) => !entry.hostId);
  return local?.path ?? project.sessionCwd ?? "";
}

/** Identity comes from the binding, never from a project's directory combination. */
export function sessionBelongsToProject(
  session: SessionInfo,
  projectId: string | null,
  legacyRoot: string | null,
): boolean {
  if (projectId) return session.projectId === projectId;
  return !session.projectId && !!legacyRoot && worktreePathsEqual(session.projectRoot ?? session.cwd, legacyRoot);
}

export function sessionProjectRoots(
  session: SessionInfo | null,
  project: DesktopProject | null,
  cwd: string | null,
): ProjectRoot[] {
  if (session)
    return session.projectContext?.roots.length
      ? session.projectContext.roots
      : session.cwd
        ? [{ id: "legacy-cwd", path: session.cwd }]
        : [];
  return project?.roots ?? (cwd ? [{ id: "cwd", path: cwd }] : []);
}

export function projectContextForDraft(
  project: DesktopProject | null,
  cwd: string,
): SessionProjectBinding["context"] | undefined {
  return project
    ? { cwd, roots: project.roots.map((root) => ({ ...root })), primaryRootId: project.primaryRootId }
    : undefined;
}

/**
 * Tab labels for files opened from project roots: identical basenames fall
 * back to the full root path so duplicate names stay distinguishable (§5.4).
 * Keyed by root basename — callers look files up by their display name.
 */
export function rootDisplayLabels(roots: readonly ProjectRoot[]): Map<string, string> {
  const basename = (path: string) =>
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1) || path;
  const counts = new Map<string, number>();
  for (const root of roots) counts.set(basename(root.path), (counts.get(basename(root.path)) ?? 0) + 1);
  return new Map(
    roots.map((root) => {
      const name = basename(root.path);
      return [name, counts.get(name) === 1 ? name : root.path];
    }),
  );
}
