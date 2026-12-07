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

/** Idempotent create request from the renderer; `requestId` deduplicates retries. */
export interface CreateProjectRequest {
  requestId: string;
  name: string;
  roots: ProjectRoot[];
  primaryRootId: string;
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
