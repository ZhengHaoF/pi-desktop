import { CHANNEL_ATTACHMENT_PROMPT_PLACEHOLDER } from "../../shared/channel-message.ts";
import type { DesktopProject } from "../../contract/project-types";
import type { SessionInfo } from "./types";
import { normalizeWorktreePathForComparison, worktreePathsEqual } from "../../shared/worktree-path.ts";

export type SessionDateGroup = "today" | "recent" | "older";

export type InitialSessionRestoreDecision =
  { status: "wait" | "none" | "not-found" } | { status: "restore"; session: SessionInfo };

export function resolveInitialSessionRestore(
  sessions: SessionInfo[],
  initialSessionId: string | null | undefined,
  loading: boolean,
  hasLoadError: boolean,
  alreadyRestored: boolean,
): InitialSessionRestoreDecision {
  if (loading || hasLoadError) return { status: "wait" };
  if (!initialSessionId || alreadyRestored) return { status: "none" };
  const session = sessions.find((item) => item.id === initialSessionId);
  return session ? { status: "restore", session } : { status: "not-found" };
}

type Translate = (key: string, fallback: string) => string;
const english: Translate = (_key, fallback) => fallback;

function sessionPreview(session: SessionInfo, t: Translate): string {
  const count = session.firstMessageImageCount;
  if (count && count > 0) return t("imageMessageTitle", "Image message ({count})").replace("{count}", String(count));
  if (session.firstMessage === CHANNEL_ATTACHMENT_PROMPT_PLACEHOLDER) return t("channelAttachment", "Attachment");
  return session.firstMessage?.trim() ?? "";
}

export function getSessionDisplayTitle(session: SessionInfo, maxLength = 72, t: Translate = english): string {
  const source = session.name?.trim() || sessionPreview(session, t) || session.id;
  const normalized = source.replace(/\s+/g, " ");
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function sessionDateGroup(modified: string, now = new Date()): SessionDateGroup {
  const date = new Date(modified);
  if (Number.isNaN(date.getTime())) return "older";

  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const recentStart = new Date(todayStart);
  recentStart.setDate(recentStart.getDate() - 6);

  if (date >= todayStart) return "today";
  if (date >= recentStart) return "recent";
  return "older";
}

/** Whether a search query names the project itself (display name, root label, or root path). */
export function projectMatchesSearchQuery(project: DesktopProject, rawQuery: string): boolean {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) return false;
  const texts = [project.name, ...project.roots.flatMap((root) => [root.label, root.path])];
  return texts.some((text) => text?.toLocaleLowerCase().includes(query));
}

export function filterSessionsForQuery(
  sessions: SessionInfo[],
  rawQuery: string,
  bodyMatches?: ReadonlyMap<string, string>,
  projects: readonly DesktopProject[] = [],
  t: Translate = english,
): SessionInfo[] {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) return sessions;

  // A query naming a project (e.g. "SMT" for UNIAPP-SMT) matches all of its
  // sessions, even when no title/path contains it — the display name often
  // differs from the folder path. Legacy rows join their unique-owner
  // project by root, mirroring groupSessionsByProject.
  const projectIdsByRoot = new Map<string, Set<string>>();
  const matchingProjectIds = new Set<string>();
  for (const project of projects) {
    if (projectMatchesSearchQuery(project, query)) matchingProjectIds.add(project.id);
    for (const root of project.roots) {
      const key = normalizeWorktreePathForComparison(root.path);
      const owners = projectIdsByRoot.get(key);
      if (owners) owners.add(project.id);
      else projectIdsByRoot.set(key, new Set([project.id]));
    }
  }
  const sessionMatchesProjectQuery = (session: SessionInfo): boolean => {
    if (matchingProjectIds.size === 0) return false;
    if (session.projectId) return matchingProjectIds.has(session.projectId);
    const root = session.projectRoot ?? session.cwd;
    if (!root) return false;
    const owners = projectIdsByRoot.get(normalizeWorktreePathForComparison(root));
    return owners?.size === 1 && matchingProjectIds.has(owners.values().next().value as string);
  };

  const byId = new Map(sessions.map((session) => [session.id, session]));
  const visibleIds = new Set<string>();

  for (const session of sessions) {
    const searchText = [session.name, sessionPreview(session, t), session.id, session.cwd, session.worktreeBranch]
      .filter(Boolean)
      .join("\n")
      .toLocaleLowerCase();
    if (!searchText.includes(query) && !bodyMatches?.has(session.id) && !sessionMatchesProjectQuery(session)) continue;

    visibleIds.add(session.id);
    let parentId = session.parentSessionId;
    const visited = new Set<string>();
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      visibleIds.add(parent.id);
      parentId = parent.parentSessionId;
    }
  }

  return sessions.filter((session) => visibleIds.has(session.id));
}

/**
 * Every session that belongs to the project, across all of its worktrees.
 * Removing a project deletes exactly these session records.
 */
export function collectProjectSessions(sessions: readonly SessionInfo[], projectRoot: string): SessionInfo[] {
  return sessions.filter((session) => {
    const root = session.projectRoot ?? session.cwd;
    return Boolean(root) && worktreePathsEqual(root, projectRoot);
  });
}

/**
 * Return all projects (deduped by normalized path so worktrees and spelling
 * drift collapse into their main repo) sorted by most recent session activity.
 */
export function getRecentProjects(sessions: readonly SessionInfo[]): string[] {
  const latestByRoot = new Map<string, { display: string; modified: string }>(); // normalized root -> latest
  for (const s of sessions) {
    const root = s.projectRoot ?? s.cwd;
    if (!root) continue;
    const key = normalizeWorktreePathForComparison(root);
    const prev = latestByRoot.get(key);
    if (!prev || s.modified > prev.modified) {
      latestByRoot.set(key, { display: root, modified: s.modified });
    }
  }
  return [...latestByRoot.values()].sort((a, b) => b.modified.localeCompare(a.modified)).map((entry) => entry.display);
}

export interface SessionProjectGroup {
  /** Stable desktop project identity when the session has an explicit binding. */
  projectId?: string;
  /** Main repo root shared by all worktrees of the project (cwd for non-git dirs). */
  projectRoot: string;
  sessions: SessionInfo[];
  /** Most recent `modified` in the group — drives group ordering. */
  latestModified: string;
}

/**
 * Group explicitly bound sessions by desktop project identity. A legacy session
 * joins a known project only when its root has exactly one owner; ambiguous
 * shared roots retain the historic Git-root grouping, including worktree collapse.
 */
export function groupSessionsByProject(
  sessions: SessionInfo[],
  projects: readonly DesktopProject[] = [],
): SessionProjectGroup[] {
  const projectIdsByRoot = new Map<string, Set<string>>();
  for (const project of projects) {
    for (const root of project.roots) {
      const key = normalizeWorktreePathForComparison(root.path);
      const owners = projectIdsByRoot.get(key);
      if (owners) owners.add(project.id);
      else projectIdsByRoot.set(key, new Set([project.id]));
    }
  }

  const groups = new Map<string, SessionProjectGroup>();
  for (const session of sessions) {
    let projectId = session.projectId;
    const context = session.projectContext;
    const root = projectId
      ? (context?.roots.find((item) => item.id === context.primaryRootId)?.path ?? session.projectRoot ?? session.cwd)
      : (session.projectRoot ?? session.cwd);
    if (!root) continue;
    if (!projectId) {
      const owners = projectIdsByRoot.get(normalizeWorktreePathForComparison(root));
      if (owners?.size === 1) projectId = owners.values().next().value;
    }
    const key = projectId ? `project:${projectId}` : `root:${normalizeWorktreePathForComparison(root)}`;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.sessions.push(session);
      if (session.modified > bucket.latestModified) bucket.latestModified = session.modified;
    } else {
      groups.set(key, {
        ...(projectId ? { projectId } : {}),
        projectRoot: root,
        sessions: [session],
        latestModified: session.modified,
      });
    }
  }
  return [...groups.values()].sort((a, b) => b.latestModified.localeCompare(a.latestModified));
}

/**
 * Projects that must appear in aggregated mode without any sessions: the
 * active project (so a freshly opened one shows up immediately) plus projects
 * opened earlier, most recent first. The active project leads so it is easy to
 * spot; session-backed groups render ahead of these.
 */
export function resolveEmptyProjectRoots(
  sessionRoots: readonly string[],
  selectedProject: string | null,
  knownRoots: readonly string[],
): string[] {
  const extras: string[] = [];
  const seen = (root: string) =>
    sessionRoots.some((existing) => worktreePathsEqual(existing, root)) ||
    extras.some((existing) => worktreePathsEqual(existing, root));
  const add = (root: string | null) => {
    if (root && !seen(root)) extras.push(root);
  };
  add(selectedProject);
  for (const root of knownRoots) add(root);
  return extras;
}
