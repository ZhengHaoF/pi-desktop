/** Shared desktop project types: a named project containing one or more folders. */

export interface ProjectRoot {
  id: string;
  /**
   * Paired host that owns this folder. Absent means this machine. A remote root
   * is validated on its own host (peer plane), never against the local disk.
   */
  hostId?: string;
  /** Host-canonicalized absolute path of the folder. */
  path: string;
}

export interface DesktopProject {
  id: string;
  name: string;
  /** Ordered, non-empty; order is display order. */
  roots: ProjectRoot[];
  /** Must reference exactly one entry of `roots`. */
  primaryRootId: string;
  /**
   * Whether bound devices may see this project. New projects are private by
   * default; absent on pre-M4 documents means "shared if it already has a
   * remote folder", which keeps cross-host projects created before the flag
   * existed working instead of silently unpublishing them.
   */
  shared?: boolean;
  /**
   * Host that owns the definition. Absent means this machine (a local project);
   * when set to another host this entry is a read-only replica kept in sync by
   * the owner, and local create/edit/delete is refused.
   */
  ownerHostId?: string;
  /** Monotonic definition revision; replicas only accept a strictly newer one. */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** Resolve the effective sharing flag, including the pre-M4 grandfather rule. */
export function projectIsShared(project: Pick<DesktopProject, "shared" | "roots">): boolean {
  return project.shared ?? project.roots.some((root) => root.hostId !== undefined);
}

/** Idempotent create request from the renderer; `requestId` deduplicates retries. */
export interface CreateProjectRequest {
  requestId: string;
  name: string;
  roots: ProjectRoot[];
  primaryRootId: string;
  /** Omitted/private by default; the dialog sends true only when checked. */
  shared?: boolean;
}

export interface ProjectRootValidation {
  /** The path as requested. */
  path: string;
  /** Host-canonicalized path when the directory exists and is readable. */
  canonicalPath?: string;
  error?: string;
}

/** Per-session project membership plus the directory snapshot captured at creation. */
export interface SessionProjectBinding {
  projectId: string;
  context: {
    cwd: string;
    roots: ProjectRoot[];
    primaryRootId: string;
  };
}
