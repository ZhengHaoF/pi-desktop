/**
 * Project definition sync across paired hosts.
 *
 * A project definition lives on exactly one host — its **owner**. Other hosts
 * keep a read-only replica in `projects.json` (`ownerHostId` points at the
 * owner, roots point at folders on whichever host actually holds them). There
 * is no merge: the owner's latest revision wins, and a replica only accepts a
 * strictly newer revision. That keeps the model simple enough to reason about
 * offline and after a crash, at the cost of not supporting concurrent edits of
 * the same project on two machines — which the UI does not offer.
 *
 * Frames are ordinary peer requests (same allowlist, same transport), so this
 * module only supplies the three handlers and the push/pull policy:
 *
 * - `peer.project.list` — owner answers with the definitions it owns;
 * - `peer.project.upsert` — a replica applies a definition pushed by its owner;
 * - `peer.project.delete` — a replica drops one the owner no longer lists.
 *
 * Replicas are also pruned during `reconcile`, which is the recovery path after
 * a restart: push local definitions outward (best effort), then pull each
 * peer's list and reconcile replicas against it.
 */
import path from "node:path";
import type { DesktopProject, ProjectRoot } from "../../contract/project-types.ts";
import { projectIsShared } from "../../contract/project-types.ts";
import type { DesktopProjectRegistry } from "../project-registry.ts";

/** Subset of `PeerRoutedResponse` this module needs. */
export interface ProjectSyncResponse {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export type ProjectSyncRequest = (
  hostId: string,
  method: string,
  params: Record<string, unknown>,
) => Promise<ProjectSyncResponse>;

export interface ProjectSyncOptions {
  registry: DesktopProjectRegistry;
  /** This machine's stable host id; empty when the peer plane is off. */
  selfHostId: () => string;
  /** Paired host ids this machine may address. */
  hosts: () => readonly string[];
  /** Additional local folders explicitly authorized for peer access. */
  localRoots?: () => readonly string[];
  request: ProjectSyncRequest;
  /** Called with changed project ids so the UI can refresh its list. */
  onChange?: (projectIds: string[]) => void;
  /** Called after a peer deletes shared project(s) so bound session records can be cleaned up. */
  onRemoteDeleted?: (entries: Array<{ projectId: string; sessionIds: string[] }>) => Promise<void> | void;
  log?: (message: string) => void;
}

export interface ProjectSyncReconcileResult {
  pushed: number;
  applied: number;
  pruned: number;
  failed: Array<{ hostId: string; message: string }>;
}

export interface ProjectSync {
  /** Handlers for `PeerServiceOptions.extras`. */
  extras: Record<string, (fromHostId: string, params: Record<string, unknown>) => Promise<unknown>>;
  /** Push one freshly created local project to every paired host. */
  publish(project: DesktopProject): Promise<void>;
  /** Push a local peer-equal edit (including edits to a replica) to every paired host. */
  publishUpdate(project: DesktopProject): Promise<void>;
  /** Broadcast deletion of a shared or replica project to every paired host. */
  remove(project: Pick<DesktopProject, "id" | "shared" | "roots" | "ownerHostId">): Promise<void>;
  /** Notify peers when a local project switches from shared back to private (no tombstone). */
  unshare(project: Pick<DesktopProject, "id" | "ownerHostId">): Promise<void>;
  /** Pull deletions/definitions and push surviving local definitions. */
  reconcile(): Promise<ProjectSyncReconcileResult>;
}

/**
 * Wire form of a definition. Local roots (`hostId` absent) are rewritten to this
 * host's id, because from a peer's point of view that folder is remote — and
 * the receiving registry refuses a replica whose roots are not on a peer.
 */
export function serializeProject(project: DesktopProject, selfHostId: string): DesktopProject {
  const roots: ProjectRoot[] = project.roots.map((root) => ({
    id: root.id,
    path: root.path,
    hostId: root.hostId ?? selfHostId,
    ...(root.label !== undefined ? { label: root.label } : {}),
    ...(root.role !== undefined ? { role: root.role } : {}),
  }));
  const rootsRevisionByHost: Record<string, number> = { ...(project.rootsRevisionByHost ?? {}) };
  if (rootsRevisionByHost.__local__ !== undefined) {
    rootsRevisionByHost[selfHostId] = Math.max(rootsRevisionByHost[selfHostId] ?? 0, rootsRevisionByHost.__local__);
    delete rootsRevisionByHost.__local__;
  }
  const hasLocalRoots = project.roots.some((root) => root.hostId === undefined);
  if (hasLocalRoots && rootsRevisionByHost[selfHostId] === undefined) {
    rootsRevisionByHost[selfHostId] = project.revision;
  }
  return {
    id: project.id,
    name: project.name,
    roots,
    primaryRootId: project.primaryRootId,
    ...(project.primaryRootByHost ? { primaryRootByHost: { ...project.primaryRootByHost } } : {}),
    shared: projectIsShared(project),
    ...(project.ownerHostId ? { ownerHostId: project.ownerHostId } : {}),
    revision: project.revision,
    ...(project.metaRevision !== undefined ? { metaRevision: project.metaRevision } : {}),
    ...(project.metaUpdatedAt !== undefined ? { metaUpdatedAt: project.metaUpdatedAt } : {}),
    ...(project.metaUpdatedByHostId !== undefined ? { metaUpdatedByHostId: project.metaUpdatedByHostId } : {}),
    ...(Object.keys(rootsRevisionByHost).length > 0 ? { rootsRevisionByHost } : {}),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

export function createProjectSync(options: ProjectSyncOptions): ProjectSync {
  const { registry } = options;
  const selfId = () => options.selfHostId();
  const notify = (ids: string[]): void => {
    if (ids.length) options.onChange?.(ids);
  };

  async function push(hostId: string, project: DesktopProject, allowReplica = false): Promise<boolean> {
    const self = selfId();
    if (!self) return false;
    if (!allowReplica && project.ownerHostId && project.ownerHostId !== self) return true;
    if (!projectIsShared(project)) return true;
    const response = await options.request(hostId, "peer.project.upsert", {
      project: serializeProject(project, self),
    });
    if (!response.ok) {
      options.log?.(`project push to ${hostId} failed: ${response.error?.message ?? "unknown error"}`);
      return false;
    }
    return true;
  }

  const hasLocalReplicaEdit = (project: DesktopProject, self: string): boolean => {
    if (!project.ownerHostId || project.ownerHostId === self) return false;
    if (project.metaUpdatedByHostId === self) return true;
    const rev = project.rootsRevisionByHost?.[self] ?? project.rootsRevisionByHost?.__local__;
    return rev !== undefined && rev > 0;
  };

  const publishableProjects = async (self: string): Promise<DesktopProject[]> => {
    const owned = (await registry.ownedProjects(self)).filter((project) => projectIsShared(project));
    const all = await registry.list();
    const editedReplicas = all.filter((project) => projectIsShared(project) && hasLocalReplicaEdit(project, self));
    const unique = new Map<string, DesktopProject>();
    for (const project of [...owned, ...editedReplicas]) unique.set(project.id, project);
    return [...unique.values()];
  };

  const extras: ProjectSync["extras"] = {
    "peer.project.list": async () => {
      const self = selfId();
      const exportProjects = await publishableProjects(self);
      return {
        hostId: self,
        projects: exportProjects.map((project) => serializeProject(project, self)),
        deletedIds: await registry.deletedProjectIds(),
      };
    },
    /**
     * Folders this host can offer to a project created elsewhere. Only paths
     * the user already authorized for peers are returned: shared project roots
     * plus the explicit peer allowlist, never a disk scan.
     */
    "peer.project.roots": async () => {
      const seen = new Set<string>();
      const roots: Array<{ path: string; label: string }> = [];
      for (const candidate of [...registry.sharedLocalRoots(), ...(options.localRoots?.() ?? [])]) {
        const normalized = path.normalize(candidate);
        const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
        if (seen.has(key)) continue;
        seen.add(key);
        roots.push({ path: normalized, label: path.basename(normalized) || normalized });
      }
      return { hostId: selfId(), roots };
    },
    "peer.project.upsert": async (fromHostId, params) => {
      const definition = params.project;
      if (!definition || typeof definition !== "object") {
        throw new Error("project definition is required");
      }
      // The receiving host knows which roots are local to itself, so it can
      // turn those into local folders and pick its own primary.
      const outcome = await registry.applyRemoteProject(fromHostId, definition, selfId() || undefined);
      if (outcome.applied) notify([(definition as DesktopProject).id]);
      return { hostId: selfId(), ...outcome };
    },
    "peer.project.delete": async (fromHostId, params) => {
      const projectId = params.projectId;
      if (typeof projectId !== "string" || !projectId) throw new Error("projectId is required");
      if (params.reason === "unshared") {
        const removed = await registry.removeRemoteProject(fromHostId, projectId);
        if (removed) notify([projectId]);
        return { hostId: selfId(), removed };
      }
      const outcome = await registry.deleteFromPeer(fromHostId, projectId);
      if (outcome.removed) {
        await options.onRemoteDeleted?.([{ projectId, sessionIds: outcome.sessionIds }]);
        notify([projectId]);
      }
      return { hostId: selfId(), removed: outcome.removed };
    },
  };

  return {
    extras,
    async publish(project) {
      const self = selfId();
      if (!self) return;
      if (project.ownerHostId && project.ownerHostId !== self) return;
      if (!projectIsShared(project)) return;
      await Promise.all(
        options.hosts().map(async (hostId) => {
          try {
            await push(hostId, project);
          } catch (error) {
            options.log?.(`project push to ${hostId} failed: ${String(error)}`);
          }
        }),
      );
    },
    async publishUpdate(project) {
      const self = selfId();
      if (!self) return;
      if (!projectIsShared(project)) return;
      await Promise.all(
        options.hosts().map(async (hostId) => {
          try {
            await push(hostId, project, true);
          } catch (error) {
            options.log?.(`project update push to ${hostId} failed: ${String(error)}`);
          }
        }),
      );
    },
    async unshare(project) {
      const self = selfId();
      if (!self) return;
      if (project.ownerHostId && project.ownerHostId !== self) return;
      await Promise.all(
        options.hosts().map(async (hostId) => {
          try {
            await options.request(hostId, "peer.project.delete", {
              projectId: project.id,
              reason: "unshared",
            });
          } catch (error) {
            options.log?.(`project unshare to ${hostId} failed: ${String(error)}`);
          }
        }),
      );
    },
    async remove(project) {
      const self = selfId();
      if (!self) return;
      if (project.ownerHostId === undefined && !projectIsShared(project)) return;
      await Promise.all(
        options.hosts().map(async (hostId) => {
          try {
            const response = await options.request(hostId, "peer.project.delete", { projectId: project.id });
            if (!response.ok) {
              options.log?.(`project delete to ${hostId} failed: ${response.error?.message ?? "unknown error"}`);
            }
          } catch (error) {
            options.log?.(`project delete to ${hostId} failed: ${String(error)}`);
          }
        }),
      );
    },
    async reconcile() {
      const result: ProjectSyncReconcileResult = { pushed: 0, applied: 0, pruned: 0, failed: [] };
      const self = selfId();
      if (!self) return result;
      for (const hostId of options.hosts()) {
        try {
          // Pull first so peer tombstones delete local shared projects before we
          // push our surviving definitions outward.
          const response = await options.request(hostId, "peer.project.list", {});
          if (!response.ok) {
            result.failed.push({ hostId, message: response.error?.message ?? "list failed" });
            continue;
          }
          const listed = response.result as { projects?: unknown; deletedIds?: unknown } | undefined;
          const deletedIds =
            listed && Array.isArray(listed.deletedIds)
              ? listed.deletedIds.filter((entry): entry is string => typeof entry === "string")
              : [];
          const tombstoned = await registry.applyTombstones(hostId, deletedIds);
          if (tombstoned.length > 0) {
            result.pruned += tombstoned.length;
            await options.onRemoteDeleted?.(tombstoned);
            notify(tombstoned.map((entry) => entry.projectId));
          }

          const projects = listed && Array.isArray(listed.projects) ? (listed.projects as unknown[]) : [];
          const seen = new Set<string>();
          for (const definition of projects) {
            const id = (definition as DesktopProject | undefined)?.id;
            if (typeof id !== "string") continue;
            seen.add(id);
            const outcome = await registry.applyRemoteProject(hostId, definition, self);
            if (outcome.applied) {
              result.applied += 1;
              notify([id]);
            }
          }
          for (const replica of await registry.replicaProjects(hostId)) {
            if (seen.has(replica.id)) continue;
            if (await registry.removeRemoteProject(hostId, replica.id)) {
              result.pruned += 1;
              notify([replica.id]);
            }
          }
          for (const project of await publishableProjects(self)) {
            if (await push(hostId, project, true)) result.pushed += 1;
          }
        } catch (error) {
          result.failed.push({ hostId, message: error instanceof Error ? error.message : String(error) });
        }
      }
      if (result.applied || result.pruned) {
        options.log?.(`project sync: applied=${result.applied} pruned=${result.pruned} pushed=${result.pushed}`);
      }
      return result;
    },
  };
}
