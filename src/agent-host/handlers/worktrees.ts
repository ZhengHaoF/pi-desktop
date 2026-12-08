import { existsSync } from "node:fs";
import path from "node:path";
import type { ApiHandler } from "../../contract/rpc";
import { RpcError } from "../../contract/types";
import {
  addWorktree,
  getGitFileDiff,
  getGitStatus,
  isDirtyWorktreeError,
  listWorktrees,
  removeWorktree,
  resolveProject,
  type GitFileDiffResult,
} from "../../shared/worktree";
import type { GitStatusResult } from "../../shared/api-types";
import type { PeerRoutedResponse } from "../peer/peer-router";
import { allowFileRoot, getAllowedFileRoots, isFilePathAllowed } from "../file-access";
import { assertPathAllowed } from "../path-authorization";
import type { ManagedProcessService } from "../managed-process/service";

type WorktreeHandlers = {
  list: NonNullable<ApiHandler["worktrees.list"]>;
  create: NonNullable<ApiHandler["worktrees.create"]>;
  remove: NonNullable<ApiHandler["worktrees.remove"]>;
  status: NonNullable<ApiHandler["git.status"]>;
  diff: NonNullable<ApiHandler["git.diff"]>;
};

interface PeerGitPort {
  selfHostId?: () => string;
  request?: (
    hostId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<PeerRoutedResponse>;
}

export function createWorktreeHandlers(
  managedProcesses: Pick<ManagedProcessService, "activeWithinCwd">,
  peer?: PeerGitPort,
) {
  const resolveRemoteHost = (hostId: unknown): string | null => {
    if (typeof hostId !== "string" || !hostId.trim()) return null;
    const trimmed = hostId.trim();
    if (trimmed === peer?.selfHostId?.()) return null;
    if (!peer?.request) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Peer connection is not available" });
    }
    return trimmed;
  };
  const callPeerGit = async (
    hostId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const response = await peer!.request!(hostId, method, params, 15_000);
    if (!response.ok) {
      const code = response.error?.code;
      throw new RpcError({
        code: code === "PEER_NOT_FOUND" ? "NOT_FOUND" : code === "PEER_OUTSIDE_ROOT" ? "FORBIDDEN" : "BAD_REQUEST",
        message: response.error?.message ?? `Remote ${method} failed`,
      });
    }
    return (response.result ?? {}) as Record<string, unknown>;
  };
  return {
    list: async (params) => {
      const { projectRoot } = params as { projectRoot: string };
      const allowed = await getAllowedFileRoots();
      if (!isFilePathAllowed(projectRoot, allowed)) {
        throw new RpcError({ code: "FORBIDDEN", message: "Access denied" });
      }
      const project = await resolveProject(projectRoot);
      let worktrees: Awaited<ReturnType<typeof listWorktrees>> = [];
      let isGit = true;
      try {
        worktrees = await listWorktrees(existsSync(projectRoot) ? projectRoot : project.projectRoot);
      } catch {
        isGit = false;
      }
      for (const w of worktrees) allowFileRoot(w.path);
      return {
        worktrees,
        projectRoot: project.projectRoot,
        isGit,
        isTopLevel: project.isTopLevel,
      };
    },

    create: async (params) => {
      const body = params as { projectRoot: string; branch: string; cwd?: string };
      const cwd = body.cwd ?? body.projectRoot;
      const allowed = await getAllowedFileRoots();
      if (!isFilePathAllowed(cwd, allowed)) {
        throw new RpcError({ code: "FORBIDDEN", message: "Access denied" });
      }
      const result = await addWorktree(cwd, body.branch);
      allowFileRoot(result.path);
      return { worktree: result };
    },

    remove: async (params) => {
      const body = params as { path: string; cwd?: string; force?: boolean };
      const cwd = body.cwd ?? body.path;
      const allowed = await getAllowedFileRoots();
      if (!isFilePathAllowed(cwd, allowed)) {
        throw new RpcError({ code: "FORBIDDEN", message: "Access denied" });
      }
      const activeProcesses = managedProcesses.activeWithinCwd(body.path);
      if (activeProcesses.length > 0) {
        throw new RpcError({
          code: "CONFLICT",
          message: "Worktree still contains active managed processes. Stop them before removing it.",
          detail: { managedProcessCount: activeProcesses.length },
        });
      }
      try {
        await removeWorktree(cwd, body.path, body.force === true);
      } catch (error) {
        if (!body.force && isDirtyWorktreeError(error)) {
          throw new RpcError({
            code: "CONFLICT",
            message: error instanceof Error ? error.message : String(error),
            detail: { dirty: true },
          });
        }
        throw error;
      }
      return { ok: true as const };
    },

    status: async (params) => {
      const { path: cwd, hostId } = params as { path: string; hostId?: string };
      const remote = resolveRemoteHost(hostId);
      if (remote) {
        return (await callPeerGit(remote, "peer.git.status", { path: cwd })) as unknown as GitStatusResult;
      }
      await assertPathAllowed(cwd);
      return getGitStatus(cwd);
    },

    diff: async (params) => {
      const { path: filePath, hostId } = params as { path: string; hostId?: string };
      const remote = resolveRemoteHost(hostId);
      if (remote) {
        return (await callPeerGit(remote, "peer.git.diff", { path: filePath })) as unknown as GitFileDiffResult;
      }
      await assertPathAllowed(filePath);
      return getGitFileDiff(path.dirname(filePath), filePath);
    },
  } satisfies WorktreeHandlers;
}
