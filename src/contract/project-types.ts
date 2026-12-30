/** Shared desktop project types: a named project containing one or more folders. */

/** Stable role vocabulary used to orient the agent in a multi-machine project. */
export type ProjectRootRole = "frontend" | "backend" | "shared" | "other";

export interface ProjectRoot {
  id: string;
  /**
   * Paired host that owns this folder. Absent means this machine. A remote root
   * is validated on its own host (peer plane), never against the local disk.
   */
  hostId?: string;
  /** Host-canonicalized absolute path of the folder. */
  path: string;
  /** Optional human label (defaults to the folder basename in the UI). */
  label?: string;
  /** Optional architectural role injected into the session project brief. */
  role?: ProjectRootRole;
}

export interface DesktopProject {
  id: string;
  name: string;
  /** Ordered, non-empty; order is display order. */
  roots: ProjectRoot[];
  /** Must reference exactly one entry of `roots`. This is the owner's primary. */
  primaryRootId: string;
  /**
   * Per-member-host primary root. A replica uses the entry for its own host so
   * sessions started there run in that machine's local folder. The owner's own
   * entry is optional and falls back to `primaryRootId`.
   */
  primaryRootByHost?: Record<string, string>;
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
  /**
   * Runtime-only local anchor directory assigned to a pure-remote replica so
   * sessions and model loading can run on this machine while tools route to the
   * remote host. Never persisted or synced.
   */
  sessionCwd?: string;
  /** Monotonic definition revision; replicas only accept a strictly newer one. */
  revision: number;
  /** Independent version for shared metadata (`name` / `shared`). */
  metaRevision?: number;
  /** Timestamp of the latest metadata edit for deterministic tie-breaking. */
  metaUpdatedAt?: string;
  /** Host that made the latest metadata edit. */
  metaUpdatedByHostId?: string;
  /** Per-host root slice revisions so hosts never clobber each other's local folders. */
  rootsRevisionByHost?: Record<string, number>;
  createdAt: string;
  updatedAt: string;
}

/** Resolve the effective sharing flag, including the pre-M4 grandfather rule. */
export function projectIsShared(project: Pick<DesktopProject, "shared" | "roots">): boolean {
  return project.shared ?? project.roots.some((root) => root.hostId !== undefined);
}

/** True when every folder in the project lives on a paired remote host. */
export function projectIsRemoteOnly(project: Pick<DesktopProject, "roots">): boolean {
  return project.roots.length > 0 && project.roots.every((root) => root.hostId !== undefined);
}

/** Idempotent create request from the renderer; `requestId` deduplicates retries. */
export interface CreateProjectRequest {
  requestId: string;
  name: string;
  roots: ProjectRoot[];
  primaryRootId: string;
  /** Omitted/private by default; the dialog sends true only when checked. */
  shared?: boolean;
  /**
   * Create any missing local root directories (`mkdir recursive`) before
   * validation. Local roots only: a remote root (`hostId` set) is never
   * created on this machine. Existing directories are left untouched.
   */
  createDirectory?: boolean;
}

/** Peer-equal project update: any host may rename or edit its own local folders. */
export interface UpdateProjectRequest {
  projectId: string;
  name?: string;
  /** Complete list of this machine's local folders (`hostId` absent). Omit to leave local folders unchanged. */
  localRoots?: ProjectRoot[];
  /** Primary local folder id on this machine when local folders exist. */
  localPrimaryRootId?: string;
  /** Optional remote folders newly added when turning a local project into a multi-machine project. */
  addedRemoteRoots?: ProjectRoot[];
  /** Allowed only when the project has no remote folders. */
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
