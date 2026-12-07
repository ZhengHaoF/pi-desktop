import {
  accessSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  CreateProjectRequest,
  DesktopProject,
  ProjectRoot,
  ProjectRootRole,
  ProjectRootValidation,
  SessionProjectBinding,
} from "../contract/project-types";
import { projectIsShared } from "../contract/project-types";
import { canonicalPathForComparison, validateExistingDirectory } from "./directory-validation.ts";
import { desktopDataRoot } from "./desktop-data-root.ts";

/**
 * Host-owned registry of named desktop projects ("one project, several folders")
 * plus per-session project bindings. Persisted as a versioned JSON document in
 * the desktop data root; writes are serialized through a single promise chain
 * and published via same-directory atomic rename.
 *
 * Canonical paths are used only for duplicate detection and comparisons; project
 * identity is the generated id, never a path.
 */

const SCHEMA_VERSION = 3;

const PROJECT_ROLES = new Set<ProjectRootRole>(["frontend", "backend", "shared", "other"]);

interface StoredRoot {
  id: string;
  path: string;
  hostId?: string;
  label?: string;
  role?: ProjectRootRole;
}

interface StoredProject {
  id: string;
  name: string;
  roots: StoredRoot[];
  primaryRootId: string;
  /** Remote member host -> that host's local primary root. */
  primaryRootByHost?: Record<string, string>;
  /** Share this definition with bound devices; absent keeps the pre-M4 rule. */
  shared?: boolean;
  /** Absent = owned by this machine. Present = read-only replica of another host. */
  ownerHostId?: string;
  /** Definition revision; a replica only accepts a strictly newer one. */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

interface StoredBinding {
  projectId: string;
  context: { cwd: string; roots: StoredRoot[]; primaryRootId: string };
}

interface RegistryDocument {
  version: 3;
  projects: StoredProject[];
  bindings: Record<string, StoredBinding>;
  /** Client create-request id -> independently generated project id. */
  createRequests: Record<string, string>;
  /** Canonical/lexical legacy paths and group aliases -> stable project ids. */
  legacyProjectMap?: Record<string, string>;
  /** Host session discovery checkpoint; never gates delayed renderer imports. */
  legacySessionMigrationVersion?: 1;
}

const EMPTY_DOCUMENT: RegistryDocument = { version: 3, projects: [], bindings: {}, createRequests: {} };

class ProjectRegistryError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validIdentifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && !!value && !value.includes("\0") && path.isAbsolute(value);
}

function validRootLabel(value: unknown): value is string | undefined {
  if (value === undefined) return true;
  return typeof value === "string" && value.trim().length <= 60 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function validRootRole(value: unknown): value is ProjectRootRole | undefined {
  return value === undefined || PROJECT_ROLES.has(value as ProjectRootRole);
}

/** Validate the per-host primary map; values must reference an existing root id. */
function validPrimaryRootByHost(value: unknown, roots: ProjectRoot[]): value is Record<string, string> {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  const ids = new Set(roots.map((root) => root.id));
  return Object.entries(value).every(([hostId, rootId]) => validIdentifier(hostId) && typeof rootId === "string" && ids.has(rootId));
}

/** The first root on each remote host becomes that host's local primary. */
function derivePrimaryRootByHost(roots: ProjectRoot[]): Record<string, string> | undefined {
  const byHost: Record<string, string> = {};
  for (const root of roots) {
    if (root.hostId !== undefined && !byHost[root.hostId]) byHost[root.hostId] = root.id;
  }
  return Object.keys(byHost).length ? byHost : undefined;
}

function assertValidRoots(
  roots: ProjectRoot[],
  primaryRootId: string,
  options: { allowRemotePrimary?: boolean } = {},
): void {
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new ProjectRegistryError("A project snapshot requires at least one root folder");
  }
  const paths = new Set<string>();
  const ids = new Set<string>();
  for (const root of roots) {
    if (!isRecord(root) || !validIdentifier(root.id) || !validPath(root.path)) {
      throw new ProjectRegistryError("Each project root needs an id and an absolute path");
    }
    const hostId = (root as ProjectRoot).hostId;
    if (hostId !== undefined && !validIdentifier(hostId)) {
      throw new ProjectRegistryError("Each remote project root needs a valid hostId");
    }
    if (!validRootLabel((root as ProjectRoot).label)) {
      throw new ProjectRegistryError("Project root labels must be at most 60 characters without control characters");
    }
    if (!validRootRole((root as ProjectRoot).role)) {
      throw new ProjectRegistryError("Project root role is invalid");
    }
    // A local folder is canonicalized; a remote one belongs to another disk,
    // so only its lexical path can be checked here.
    const key = `${hostId ?? ""}|${hostId ? path.normalize(root.path) : canonicalPathForComparison(root.path)}`;
    if (paths.has(key) || ids.has(root.id)) throw new ProjectRegistryError(`Duplicate project root: ${root.path}`);
    paths.add(key);
    ids.add(root.id);
    // A local project must run on a local primary folder. A replica's primary
    // root lives on the owner, which is remote from this machine's perspective.
    if (root.id === primaryRootId && hostId !== undefined && !options.allowRemotePrimary) {
      throw new ProjectRegistryError("The primary project root must be a local folder");
    }
  }
  if (!validIdentifier(primaryRootId) || !ids.has(primaryRootId)) {
    throw new ProjectRegistryError("primaryRootId must reference exactly one project root");
  }
}

function assertValidProjectInput(
  name: string,
  roots: ProjectRoot[],
  primaryRootId: string,
  options: { allowRemotePrimary?: boolean } = {},
): void {
  const trimmedName = typeof name === "string" ? name.trim() : "";
  if (!trimmedName || Array.from(trimmedName).length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(trimmedName)) {
    throw new ProjectRegistryError("Project name must be 1-80 Unicode characters without control characters");
  }
  assertValidRoots(roots, primaryRootId, options);
}

function copyRoot(root: ProjectRoot): StoredRoot {
  return {
    id: root.id,
    path: root.path,
    ...(typeof root.hostId === "string" ? { hostId: root.hostId } : {}),
    ...(typeof root.label === "string" ? { label: root.label } : {}),
    ...(root.role !== undefined ? { role: root.role } : {}),
  };
}

/** Deep copy handed to callers so a cached document is never mutated. */
function cloneProject(project: StoredProject): DesktopProject {
  return {
    ...project,
    roots: project.roots.map((root) => ({ ...root })),
    ...(project.primaryRootByHost ? { primaryRootByHost: { ...project.primaryRootByHost } } : {}),
  };
}

function copyContext(raw: unknown): StoredBinding["context"] {
  if (!isRecord(raw) || !validPath(raw.cwd)) throw new ProjectRegistryError("Invalid session context cwd");
  // A session may be bound to a replica, whose primary folder lives on its
  // owner; the snapshot is a copy of that definition, so remote primaries are
  // legitimate here.
  assertValidRoots(raw.roots as ProjectRoot[], raw.primaryRootId as string, { allowRemotePrimary: true });
  return {
    cwd: raw.cwd,
    roots: (raw.roots as ProjectRoot[]).map(copyRoot),
    primaryRootId: raw.primaryRootId as string,
  };
}

function normalizeProject(raw: unknown): StoredProject {
  if (
    !isRecord(raw) ||
    !validIdentifier(raw.id) ||
    typeof raw.createdAt !== "string" ||
    !Number.isFinite(Date.parse(raw.createdAt)) ||
    typeof raw.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(raw.updatedAt))
  ) {
    throw new ProjectRegistryError("Invalid stored project");
  }
  const ownerHostId = raw.ownerHostId;
  if (ownerHostId !== undefined && !validIdentifier(ownerHostId)) {
    throw new ProjectRegistryError("Invalid project owner");
  }
  if (raw.shared !== undefined && typeof raw.shared !== "boolean") {
    throw new ProjectRegistryError("Invalid project sharing flag");
  }
  const revision = raw.revision === undefined ? 1 : raw.revision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    throw new ProjectRegistryError("Invalid project revision");
  }
  assertValidProjectInput(raw.name as string, raw.roots as ProjectRoot[], raw.primaryRootId as string, {
    allowRemotePrimary: ownerHostId !== undefined,
  });
  if (!validPrimaryRootByHost(raw.primaryRootByHost, raw.roots as ProjectRoot[])) {
    throw new ProjectRegistryError("Invalid per-host primary project root map");
  }
  return {
    id: raw.id,
    name: raw.name as string,
    roots: (raw.roots as ProjectRoot[]).map(copyRoot),
    primaryRootId: raw.primaryRootId as string,
    ...(raw.primaryRootByHost !== undefined
      ? { primaryRootByHost: { ...(raw.primaryRootByHost as Record<string, string>) } }
      : {}),
    ...(raw.shared !== undefined ? { shared: raw.shared } : {}),
    ...(ownerHostId !== undefined ? { ownerHostId: ownerHostId as string } : {}),
    revision,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function parseDocument(text: string): RegistryDocument {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new ProjectRegistryError("Unsupported project registry document");
  // Older documents are migrated on read: `normalizeProject` defaults owner,
  // revision and the new multi-machine fields. The file is rewritten at the
  // current version on the first mutation.
  if (value.version !== SCHEMA_VERSION && value.version !== 1 && value.version !== 2) {
    throw new ProjectRegistryError("Unsupported project registry document");
  }
  if (!Array.isArray(value.projects) || !isRecord(value.bindings)) {
    throw new ProjectRegistryError("Unsupported project registry document");
  }
  const projects = value.projects.map(normalizeProject);
  const ids = new Set(projects.map((project) => project.id));
  if (ids.size !== projects.length) throw new ProjectRegistryError("Duplicate stored project id");
  const bindings: Record<string, StoredBinding> = Object.create(null);
  for (const [sessionId, binding] of Object.entries(value.bindings)) {
    if (
      !validIdentifier(sessionId) ||
      !isRecord(binding) ||
      typeof binding.projectId !== "string" ||
      !ids.has(binding.projectId)
    ) {
      throw new ProjectRegistryError("Invalid stored session binding");
    }
    bindings[sessionId] = { projectId: binding.projectId, context: copyContext(binding.context) };
  }
  const legacyProjectMap: Record<string, string> = Object.create(null);
  if (value.legacyProjectMap !== undefined) {
    if (!isRecord(value.legacyProjectMap)) throw new ProjectRegistryError("Invalid legacy project map");
    for (const [key, id] of Object.entries(value.legacyProjectMap)) {
      if (!validIdentifier(key) || typeof id !== "string" || !ids.has(id))
        throw new ProjectRegistryError("Invalid legacy project mapping");
      legacyProjectMap[key] = id;
    }
  }
  const createRequests: Record<string, string> = Object.create(null);
  if (value.createRequests === undefined) {
    // Preserve retries from the initial request-derived ID format without renaming projects.
    const migratedIds = new Set(Object.values(legacyProjectMap));
    for (const project of projects) {
      if (project.id.startsWith("proj:") && !migratedIds.has(project.id)) {
        const requestId = project.id.slice("proj:".length);
        if (validIdentifier(requestId)) createRequests[requestId] = project.id;
      }
    }
  } else {
    if (!isRecord(value.createRequests)) throw new ProjectRegistryError("Invalid project create request map");
    for (const [requestId, id] of Object.entries(value.createRequests)) {
      if (!validIdentifier(requestId) || typeof id !== "string" || !ids.has(id)) {
        throw new ProjectRegistryError("Invalid project create request mapping");
      }
      createRequests[requestId] = id;
    }
  }
  if (value.legacySessionMigrationVersion !== undefined && value.legacySessionMigrationVersion !== 1) {
    throw new ProjectRegistryError("Unsupported legacy session migration version");
  }
  return {
    version: SCHEMA_VERSION,
    projects,
    bindings,
    createRequests,
    legacyProjectMap,
    ...(value.legacySessionMigrationVersion === 1 ? { legacySessionMigrationVersion: 1 } : {}),
  };
}

function readDocument(filePath: string): RegistryDocument {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ProjectRegistryError(`Cannot read the project registry at ${filePath}`, { cause: error });
    }
    return structuredClone(EMPTY_DOCUMENT);
  }
  try {
    return parseDocument(text);
  } catch (cause) {
    // A registry file that exists but cannot be parsed is surfaced on every
    // read: silently showing zero projects would risk destructive re-migration
    // or confusing "where did my project go" states.
    throw new ProjectRegistryError("Cannot parse the project registry", { cause });
  }
}

function writeDocument(filePath: string, document: RegistryDocument): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const staging = path.join(path.dirname(filePath), `.projects-${randomUUID()}.tmp`);
  try {
    writeFileSync(staging, JSON.stringify(document, null, 2), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    renameSync(staging, filePath);
  } finally {
    // The random staging path belongs to this write; a failed replace must not leak it.
    try {
      rmSync(staging, { force: true });
    } catch {
      /* ignore */
    }
  }
}

export function projectRegistryPath(): string {
  return path.join(desktopDataRoot(), "projects.json");
}

export class DesktopProjectRegistry {
  private readonly filePath: string;
  private queue: Promise<unknown> = Promise.resolve();
  private cached: RegistryDocument | null = null;

  constructor(filePath: string = projectRegistryPath()) {
    this.filePath = filePath;
  }

  /** Serialize mutations so concurrent creates/bindings cannot interleave read-modify-write cycles. */
  private enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.queue.then(operation);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private load(): RegistryDocument {
    if (this.cached) return this.cached;
    const document = readDocument(this.filePath);
    this.cached = document;
    return document;
  }

  private loadForWrite(): RegistryDocument {
    // Never mutate a published cache, and never overwrite a newly corrupted file.
    return readDocument(this.filePath);
  }

  private persist(document: RegistryDocument): void {
    writeDocument(this.filePath, document);
    this.cached = document;
  }

  async list(): Promise<DesktopProject[]> {
    return this.enqueue(() => this.load().projects.map(cloneProject));
  }

  async get(projectId: string): Promise<DesktopProject | null> {
    return this.enqueue(() => {
      const project = this.load().projects.find((candidate) => candidate.id === projectId);
      return project ? cloneProject(project) : null;
    });
  }

  async validateRoots(paths: string[]): Promise<ProjectRootValidation[]> {
    if (!Array.isArray(paths)) throw new ProjectRegistryError("Project roots must be an array of paths");
    const seen = new Set<string>();
    return paths.map((candidate) => {
      if (!validPath(candidate)) return { path: candidate, error: "Project root must be an absolute path" };
      const validation = validateExistingDirectory(candidate);
      if (!validation.ok) return { path: candidate, error: validation.error };
      try {
        accessSync(validation.canonicalPath, constants.R_OK | constants.X_OK);
        readdirSync(validation.canonicalPath);
      } catch {
        return { path: candidate, error: "Project root is not readable or accessible" };
      }
      const key = canonicalPathForComparison(validation.canonicalPath);
      if (seen.has(key))
        return { path: candidate, canonicalPath: validation.canonicalPath, error: "Duplicate project root" };
      seen.add(key);
      // A nested folder is kept (the user chose it), but flagged so the
      // dialog can say its files are already covered by the ancestor root.
      const nestedIn = [...seen].find((other) => other !== key && key.startsWith(other + path.sep));
      if (nestedIn)
        return {
          path: candidate,
          canonicalPath: validation.canonicalPath,
          error: "Contained in another project folder",
        };
      return { path: candidate, canonicalPath: validation.canonicalPath };
    });
  }

  async create(request: CreateProjectRequest, ownerHostId?: string): Promise<DesktopProject> {
    if (!isRecord(request) || !validIdentifier(request.requestId))
      throw new ProjectRegistryError("A create request requestId is required");
    if (ownerHostId !== undefined && !validIdentifier(ownerHostId))
      throw new ProjectRegistryError("Invalid project owner");
    request = structuredClone(request);
    return this.enqueue(async () => {
      const document = this.loadForWrite();
      const existingId = Object.hasOwn(document.createRequests, request.requestId)
        ? document.createRequests[request.requestId]
        : undefined;
      const existing = document.projects.find((project) => project.id === existingId);
      if (existing) return cloneProject(existing);
      assertValidProjectInput(request.name, request.roots, request.primaryRootId);
      // Local roots are validated again at creation even if the renderer
      // already validated its draft. Remote roots belong to another host: the
      // peer plane validates them there when a tool actually touches them.
      const localRoots = request.roots.filter((root) => root.hostId === undefined);
      const validations = await this.validateRoots(localRoots.map((root) => root.path));
      let localIndex = 0;
      const roots: StoredRoot[] = request.roots.map((root) => {
        if (root.hostId !== undefined) return copyRoot(root);
        const validation = validations[localIndex++];
        if (!validation?.canonicalPath || validation.error) {
          throw new ProjectRegistryError(`Project root is unavailable: ${root.path} (${validation?.error})`);
        }
        return {
          id: root.id,
          path: validation.canonicalPath,
          ...(root.label !== undefined ? { label: root.label } : {}),
          ...(root.role !== undefined ? { role: root.role } : {}),
        };
      });
      // A project with any remote root is inherently multi-machine: hiding it
      // from the peer would leave a half-configured project whose other half
      // can never be reached. The dialog reflects (and locks) this too.
      const shared = request.shared === true || request.roots.some((root) => root.hostId !== undefined);
      const primaryRootByHost = derivePrimaryRootByHost(roots);
      const now = new Date().toISOString();
      const project: StoredProject = {
        id: `proj:${randomUUID()}`,
        name: request.name.trim(),
        roots,
        primaryRootId: request.primaryRootId,
        ...(primaryRootByHost ? { primaryRootByHost } : {}),
        shared,
        ...(ownerHostId ? { ownerHostId } : {}),
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      this.persist({
        ...document,
        projects: [...document.projects, project],
        createRequests: { ...document.createRequests, [request.requestId]: project.id },
      });
      return { ...project, roots: roots.map((root) => ({ ...root })) };
    });
  }

  async bindSession(sessionId: string, projectId: string, context: SessionProjectBinding["context"]): Promise<void> {
    if (!validIdentifier(sessionId)) throw new ProjectRegistryError("A session id is required");
    const snapshot = copyContext(context);
    return this.enqueue(() => {
      const document = this.loadForWrite();
      if (!document.projects.some((project) => project.id === projectId)) {
        throw new ProjectRegistryError(`Cannot bind session to unknown project: ${projectId}`);
      }
      this.persist({
        ...document,
        bindings: { ...document.bindings, [sessionId]: { projectId, context: snapshot } },
      });
    });
  }

  async unbindSession(sessionId: string): Promise<void> {
    if (!validIdentifier(sessionId)) throw new ProjectRegistryError("A session id is required");
    return this.enqueue(() => {
      const document = this.loadForWrite();
      if (!Object.hasOwn(document.bindings, sessionId)) return;
      const bindings = { ...document.bindings };
      delete bindings[sessionId];
      this.persist({ ...document, bindings });
    });
  }

  async bindingFor(sessionId: string): Promise<SessionProjectBinding | null> {
    return this.enqueue(() => {
      const document = this.load();
      const binding = Object.hasOwn(document.bindings, sessionId) ? document.bindings[sessionId] : undefined;
      if (!binding) return null;
      if (!document.projects.some((project) => project.id === binding.projectId)) return null;
      return {
        projectId: binding.projectId,
        context: {
          cwd: binding.context.cwd,
          roots: binding.context.roots.map((root) => ({ ...root })),
          primaryRootId: binding.context.primaryRootId,
        },
      };
    });
  }

  /** Projects owned here (absent owner) or explicitly owned by this host. */
  async ownedProjects(localHostId?: string): Promise<DesktopProject[]> {
    return this.enqueue(() =>
      this.load()
        .projects.filter((project) => project.ownerHostId === undefined || project.ownerHostId === localHostId)
        .map(cloneProject),
    );
  }

  /**
   * Local folders that project sharing grants to peers. Synchronous because the
   * peer request path needs a cheap check per call; the registry cache already
   * holds the parsed document.
   */
  sharedLocalRoots(): string[] {
    return this.load()
      .projects.filter((project) => project.ownerHostId === undefined && projectIsShared(project))
      .flatMap((project) => project.roots.filter((root) => root.hostId === undefined).map((root) => root.path));
  }

  /** Read-only copies of another host's definitions. */
  async replicaProjects(ownerHostId: string): Promise<DesktopProject[]> {
    return this.enqueue(() =>
      this.load()
        .projects.filter((project) => project.ownerHostId === ownerHostId)
        .map(cloneProject),
    );
  }

  /**
   * Apply a definition pushed by its owner.
   *
   * Ownership and revision are both authoritative at the owner: a project this
   * machine owns can never be overwritten by a peer, and an equal or older
   * revision is ignored rather than merged. That is the whole conflict policy —
   * no automatic merging, which would need a real three-way merge to be safe.
   */
  async applyRemoteProject(
    fromHostId: string,
    definition: unknown,
    localHostId?: string,
  ): Promise<{ applied: boolean; revision: number; reason?: string }> {
    if (!validIdentifier(fromHostId)) throw new ProjectRegistryError("Invalid definition sender");
    if (localHostId !== undefined && !validIdentifier(localHostId)) {
      throw new ProjectRegistryError("Invalid local host for replica");
    }
    if (!isRecord(definition)) throw new ProjectRegistryError("Invalid remote project definition");
    const incomingRevision = definition.revision;
    if (typeof incomingRevision !== "number" || !Number.isInteger(incomingRevision) || incomingRevision < 1) {
      throw new ProjectRegistryError("Remote project needs a positive integer revision");
    }
    const roots = Array.isArray(definition.roots) ? (definition.roots as ProjectRoot[]) : [];
    if (roots.length === 0 || roots.some((root) => !isRecord(root) || !validIdentifier(root.hostId))) {
      throw new ProjectRegistryError("A replica must reference folders on another host");
    }
    assertValidProjectInput(definition.name as string, roots, definition.primaryRootId as string, {
      allowRemotePrimary: true,
    });
    if (!validPrimaryRootByHost(definition.primaryRootByHost, roots)) {
      throw new ProjectRegistryError("Remote project has an invalid per-host primary map");
    }
    if (definition.shared !== true) {
      throw new ProjectRegistryError("Remote project must be shared by its owner");
    }
    const ownerHostId = definition.ownerHostId;
    if (ownerHostId !== undefined && ownerHostId !== fromHostId) {
      throw new ProjectRegistryError("Remote project claims a different owner");
    }
    return this.enqueue(() => {
      const document = this.loadForWrite();
      const existing = document.projects.find((project) => project.id === definition.id);
      if (existing && existing.ownerHostId !== fromHostId) {
        // Local projects (ownerHostId undefined) and other hosts' replicas are
        // never overwritten by a peer.
        return { applied: false, revision: existing.revision, reason: "owned-elsewhere" };
      }
      if (existing && incomingRevision <= existing.revision) {
        return { applied: false, revision: existing.revision, reason: "stale" };
      }
      const incomingByHost = definition.primaryRootByHost as Record<string, string> | undefined;
      // The replica's own folders are local here: drop `hostId` so the normal
      // local-tool path, cwd and primary-root checks treat them like any other
      // local project folder. Folders on other members stay remote.
      const localRoots: StoredRoot[] = roots.map((root) =>
        localHostId !== undefined && root.hostId === localHostId
          ? {
              id: root.id,
              path: root.path,
              ...(typeof root.label === "string" ? { label: root.label } : {}),
              ...(root.role !== undefined ? { role: root.role } : {}),
            }
          : copyRoot(root),
      );
      const localPrimary = localHostId
        ? (incomingByHost?.[localHostId] ?? derivePrimaryRootByHost(roots)?.[localHostId])
        : undefined;
      const primaryRootId = localRoots.some((root) => root.id === localPrimary && root.hostId === undefined)
        ? (localPrimary as string)
        : (localRoots.find((root) => root.hostId === undefined)?.id ?? (definition.primaryRootId as string));
      const now = new Date().toISOString();
      const project: StoredProject = {
        id: definition.id as string,
        name: definition.name as string,
        roots: localRoots,
        primaryRootId,
        ...(definition.primaryRootByHost !== undefined
          ? { primaryRootByHost: { ...(definition.primaryRootByHost as Record<string, string>) } }
          : {}),
        shared: true,
        ownerHostId: fromHostId,
        revision: incomingRevision,
        createdAt:
          typeof definition.createdAt === "string" && Number.isFinite(Date.parse(definition.createdAt))
            ? definition.createdAt
            : now,
        updatedAt: now,
      };
      this.persist({
        ...document,
        projects: existing
          ? document.projects.map((candidate) => (candidate.id === project.id ? project : candidate))
          : [...document.projects, project],
      });
      return { applied: true, revision: incomingRevision };
    });
  }

  /** Remove a replica once its owner no longer lists it; never touches local projects. */
  async removeRemoteProject(fromHostId: string, projectId: string): Promise<boolean> {
    if (!validIdentifier(fromHostId) || !validIdentifier(projectId)) {
      throw new ProjectRegistryError("Invalid replica removal");
    }
    return this.enqueue(() => {
      const document = this.loadForWrite();
      const existing = document.projects.find((project) => project.id === projectId);
      if (!existing || existing.ownerHostId !== fromHostId) return false;
      const bindings: Record<string, StoredBinding> = {};
      for (const [sessionId, binding] of Object.entries(document.bindings)) {
        if (binding.projectId !== projectId) bindings[sessionId] = binding;
      }
      this.persist({
        ...document,
        projects: document.projects.filter((project) => project.id !== projectId),
        bindings,
        createRequests: Object.fromEntries(
          Object.entries(document.createRequests).filter(([, id]) => id !== projectId),
        ),
        legacyProjectMap: Object.fromEntries(
          Object.entries(document.legacyProjectMap ?? {}).filter(([, id]) => id !== projectId),
        ),
      });
      return true;
    });
  }

  async deleteProject(projectId: string): Promise<void> {
    return this.enqueue(() => {
      const document = this.loadForWrite();
      if (!document.projects.some((project) => project.id === projectId)) return;
      const bindings: Record<string, StoredBinding> = {};
      for (const [sessionId, binding] of Object.entries(document.bindings)) {
        if (binding.projectId !== projectId) bindings[sessionId] = binding;
      }
      this.persist({
        ...document,
        projects: document.projects.filter((project) => project.id !== projectId),
        bindings,
        createRequests: Object.fromEntries(
          Object.entries(document.createRequests).filter(([, id]) => id !== projectId),
        ),
        legacyProjectMap: Object.fromEntries(
          Object.entries(document.legacyProjectMap ?? {}).filter(([, id]) => id !== projectId),
        ),
      });
    });
  }

  /**
   * One-time migration: turn legacy cwd-derived project groups into single-root
   * projects. Idempotent via the persisted legacyProjectMap; reruns reuse ids
   * and never rename existing projects. Legacy groups canonicalize to the same
   * key when they point at the same directory, so reruns with equal groups are
   * no-ops.
   */
  async migrateLegacyGroups(
    groups: Array<{ legacyKey: string; name: string; rootPath: string }>,
  ): Promise<DesktopProject[]> {
    return this.enqueue(() => {
      const document = this.loadForWrite();
      const map = { ...document.legacyProjectMap };
      const created: DesktopProject[] = [];
      // Deduplicate by canonical legacy key so one rerun containing repeated
      // groups (e.g. renamed display name) cannot create a second project.
      const byKey = new Map<string, { legacyKey: string; name: string; rootPath: string }>();
      for (const group of groups) {
        const canonicalKey = canonicalPathForComparison(group.legacyKey);
        if (!byKey.has(canonicalKey)) byKey.set(canonicalKey, group);
      }
      // Different renderer cache keys can point at the same directory (or the
      // same missing root): the canonical root path is the shared identity, so
      // alias keys resolve to whatever project that root already has.
      const rootKeyOwner = new Map<string, string>();
      for (const id of Object.values(document.legacyProjectMap ?? {})) {
        const project = document.projects.find((candidate) => candidate.id === id);
        if (project) rootKeyOwner.set(canonicalPathForComparison(project.roots[0]?.path ?? ""), project.id);
      }
      for (const [key, group] of byKey) {
        const existingId = map[key];
        const rootKey = canonicalPathForComparison(group.rootPath);
        const rootOwnerId = rootKeyOwner.get(rootKey);
        const existing =
          (existingId ? document.projects.find((project) => project.id === existingId) : undefined) ??
          (rootOwnerId ? document.projects.find((project) => project.id === rootOwnerId) : undefined);
        if (existing) {
          map[key] = existing.id;
          created.push({ ...existing, roots: existing.roots.map((root) => ({ ...root })) });
          continue;
        }
        const validation = validateExistingDirectory(group.rootPath);
        const rootPath = validation.ok ? validation.canonicalPath : group.rootPath;
        const id = `proj:${randomUUID()}`;
        const rootId = `root-${randomUUID()}`;
        const now = new Date().toISOString();
        const project: StoredProject = {
          id,
          name: group.name,
          roots: [{ id: rootId, path: rootPath }],
          primaryRootId: rootId,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        };
        rootKeyOwner.set(rootKey, id);
        map[key] = id;
        document.projects.push(project);
        created.push({ ...project, roots: project.roots.map((root) => ({ ...root })) });
      }
      this.persist({ ...document, legacyProjectMap: map });
      return created;
    });
  }

  /**
   * Migration with session binding: like migrateLegacyGroups, but also binds
   * the listed sessions to the migrated project with their original cwd as the
   * snapshot context. Idempotent — reruns reuse the mapped project and only add
   * bindings for sessions that do not have one yet.
   */
  async migrateLegacySessions(
    groups: Array<{
      path: string;
      name?: string;
      sessions: Array<{ id: string; cwd: string }>;
    }>,
  ): Promise<DesktopProject[]> {
    return this.enqueue(() => {
      const document = this.loadForWrite();
      const map = { ...document.legacyProjectMap };
      const created: DesktopProject[] = [];
      // Sessions migration is one-shot per document: the first run turns every
      // discovered historical group into a project and sets the checkpoint.
      // Later runs (host restarts, renderer re-imports) only fill bindings for
      // groups that are already known — creating projects from session data
      // again would resurrect stale directories the user never re-opened.
      const firstMigration = document.legacySessionMigrationVersion !== 1;
      // Two identities cooperate here: canonical group keys (renderer caches)
      // and canonical root paths (host discovery). A root that already belongs
      // to a project adopts it; a group whose root was later imported by the
      // renderer binds its waiting sessions to that project.
      const rootKeyOwner = new Map<string, string>();
      for (const id of new Set(Object.values(document.legacyProjectMap ?? {}))) {
        const project = document.projects.find((candidate) => candidate.id === id);
        if (project) rootKeyOwner.set(canonicalPathForComparison(project.roots[0]?.path ?? ""), project.id);
      }
      // Pass 1: create projects for unmapped groups on the first migration and
      // register every root mapping.
      for (const group of groups) {
        const key = canonicalPathForComparison(group.path);
        const mappedId = map[key];
        const existing = mappedId
          ? document.projects.find((candidate) => candidate.id === mappedId)
          : document.projects.find(
              (candidate) => candidate.id === rootKeyOwner.get(canonicalPathForComparison(group.path)),
            );
        if (existing) {
          map[key] = existing.id;
          rootKeyOwner.set(canonicalPathForComparison(existing.roots[0]?.path ?? ""), existing.id);
          continue;
        }
        if (!firstMigration) continue;
        const rootId = `root-${randomUUID()}`;
        const now = new Date().toISOString();
        const project: StoredProject = {
          id: `proj:${randomUUID()}`,
          name: group.name ?? (path.basename(group.path) || group.path),
          // Unavailable legacy roots still become projects so history stays visible.
          roots: [{ id: rootId, path: group.path }],
          primaryRootId: rootId,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        };
        map[key] = project.id;
        rootKeyOwner.set(canonicalPathForComparison(project.roots[0].path), project.id);
        document.projects.push(project);
        created.push({ ...project, roots: project.roots.map((root) => ({ ...root })) });
      }
      // Pass 2: bind sessions that do not have a binding yet, to the project
      // their group resolved to.
      for (const group of groups) {
        const projectId = map[canonicalPathForComparison(group.path)];
        if (!projectId) continue;
        const project = document.projects.find((candidate) => candidate.id === projectId);
        if (!project) continue;
        const validation = validateExistingDirectory(project.roots[0].path);
        const roots = [
          { id: project.roots[0].id, path: validation.ok ? validation.canonicalPath : project.roots[0].path },
        ];
        for (const session of group.sessions) {
          if (document.bindings[session.id]) continue;
          document.bindings[session.id] = {
            projectId: project.id,
            context: { cwd: session.cwd, roots, primaryRootId: roots[0].id },
          };
        }
      }
      this.persist({
        ...document,
        legacyProjectMap: map,
        ...(firstMigration ? { legacySessionMigrationVersion: 1 as const } : {}),
      });
      return created;
    });
  }

  /**
   * Legacy key → project id for renderer caches. Accepts a stored alias key or
   * any path whose canonical form matches a migrated project's root, so a late
   * renderer cache that only knows the directory still resolves.
   */
  async legacyProjectId(legacyKey: string): Promise<string | undefined> {
    return this.enqueue(() => {
      const document = this.load();
      const key = canonicalPathForComparison(legacyKey);
      const mapped = document.legacyProjectMap?.[key];
      if (mapped) return mapped;
      for (const id of new Set(Object.values(document.legacyProjectMap ?? {}))) {
        const project = document.projects.find((candidate) => candidate.id === id);
        if (project && canonicalPathForComparison(project.roots[0]?.path ?? "") === key) return project.id;
      }
      return undefined;
    });
  }
}
