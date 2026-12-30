import { readBashOutputPage } from "../bash-output-preview";
import { searchSessionMessages } from "../session-body-search";
import { historyNoticePreferences } from "../transcript-settings";
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ApiHandler, RpcServer } from "../../contract/rpc";
import { SessionExecutionHistory } from "../session-execution-history";
import { ExecutionLogStore } from "../execution-log-store";
import { validateExecutionQuery } from "../../contract/executions";
import {
  RpcError,
  type HistoryWindow,
  type MirrorSessionInfo,
  type RemoteSessionMessage,
  type RemoteSessionSummary,
  type SessionDetail,
  type SessionInfo,
  type SessionRuntimeState,
  type WriterAcquireResult,
  type WriterStateResult,
} from "../../contract/types";
import type { SessionTreeNode } from "../../shared/types";
import { getRpcSession, getRunningRpcSessionIds, getWaitingRpcSessionIds } from "../rpc-manager";
import { readSessionSnapshot, assertSessionWritable } from "../session-readonly";
import { getDesktopSessionToolNames } from "../session-tool-store";
import { canonicalPathForComparison, validateExistingDirectory } from "../directory-validation";
import {
  buildSessionContext,
  buildSessionInfoFromManager,
  getSessionIndexMetrics,
  invalidateSessionPathCache,
  listAllSessions,
} from "../session-reader";
import { projectSessionTreeForResponse } from "../project-tree";
import {
  logSessionPerformance,
  resolveSessionTraceId,
  roundSessionMilliseconds,
  sessionPerformanceBytesEnabled,
} from "../session-performance";
import {
  buildHistoryRevision,
  buildSessionHistoryPage,
  decodeHistoryCursor,
  readSessionEntryContent,
  readSessionEntryDetails,
  StaleHistoryCursorError,
} from "../session-history";
import { getSessionContentSnapshot, invalidateSessionContent } from "../session-content-cache";
import { pageSessionMessages, simplifyMessages } from "../peer/session-history";
import { meshReplicaPath, readMeshIndex } from "../mesh-session-store";
import { buildSessionStats } from "../session-stats";
import { estimateSessionContextUsage } from "../session-context-usage";
import { getSharedModelRuntime } from "../model-runtime";
import { readSessionMultiAgentConfig } from "../multi-agent-state";
import { readSessionTodoPlan } from "../todo-plan";
import { sessionIndex } from "../session-index";
import { emitIndexedSessionChange } from "../session-change";
import { forkSessionToDirectory } from "../session-directory-fork";
import { forkNeedsOwnToolSelection } from "../session-shell";
import {
  ensureLegacySessionProjects,
  listBoundSessions,
  projectSessionProjection,
  resolveAnySessionPath,
  resolveProjectWorkspaceForSession,
} from "../projects";
import { callMain } from "../parent-rpc";
import { defaultWorkerRunner } from "../worker-session-runner";
import type { ManagedProcessService } from "../managed-process/service";

type SessionHandlers = {
  executions: NonNullable<ApiHandler["sessions.executions"]>;
  executionContent: NonNullable<ApiHandler["sessions.executionContent"]>;
  list: NonNullable<ApiHandler["sessions.list"]>;
  get: NonNullable<ApiHandler["sessions.get"]>;
  context: NonNullable<ApiHandler["sessions.context"]>;
  contextPage: NonNullable<ApiHandler["sessions.contextPage"]>;
  bashOutput: NonNullable<ApiHandler["sessions.bashOutput"]>;
  searchMessages: NonNullable<ApiHandler["sessions.searchMessages"]>;
  entryContent: NonNullable<ApiHandler["sessions.entryContent"]>;
  entryDetails: NonNullable<ApiHandler["sessions.entryDetails"]>;
  forkToDirectory: NonNullable<ApiHandler["sessions.forkToDirectory"]>;
  export: NonNullable<ApiHandler["sessions.export"]>;
  delete: NonNullable<ApiHandler["sessions.delete"]>;
  rename: NonNullable<ApiHandler["sessions.rename"]>;
  remoteList: NonNullable<ApiHandler["sessions.remoteList"]>;
  remoteContext: NonNullable<ApiHandler["sessions.remoteContext"]>;
  remoteSummary: NonNullable<ApiHandler["sessions.remoteSummary"]>;
  mirrorList: NonNullable<ApiHandler["sessions.mirrorList"]>;
  mirrorContext: NonNullable<ApiHandler["sessions.mirrorContext"]>;
  writerState: NonNullable<ApiHandler["sessions.writerState"]>;
  writerAcquire: NonNullable<ApiHandler["sessions.writerAcquire"]>;
  writerRelease: NonNullable<ApiHandler["sessions.writerRelease"]>;
};

async function requireSessionPath(id: string): Promise<string> {
  const resolved = await resolveAnySessionPath(id);
  if (!resolved) throw new RpcError({ code: "NOT_FOUND", message: "Session not found" });
  return resolved.filePath;
}

export function createSessionHandlers({
  server,
  managedProcesses,
  staticHosting,
  clearSessionEventBinding,
  peer,
  mirror,
  writer,
  workerRunner = defaultWorkerRunner,
}: {
  server: Pick<RpcServer, "emit">;
  managedProcesses: Pick<ManagedProcessService, "activeForSession" | "stop">;
  staticHosting?: { stopForSession: (sessionId: string) => Promise<number> };
  clearSessionEventBinding: (sessionId: string) => void;
  peer?: {
    selfHostId?: () => string;
    request?: (
      hostId: string,
      method: string,
      params: Record<string, unknown>,
      timeoutMs?: number,
    ) => Promise<import("../peer/peer-router").PeerRoutedResponse>;
  };
  mirror?: {
    snapshot?: () => MirrorSessionInfo[];
    onChanged?: (sessionId: string, meta?: { projectId?: string; name?: string }) => void;
    onDeleted?: (sessionId: string, meta?: { projectId?: string; isMirror?: boolean }) => void | Promise<void>;
  };
  writer?: {
    getState?: (sessionId: string) => Promise<WriterStateResult & { held: boolean }>;
    acquire?: (sessionId: string, opts: { force?: boolean }) => Promise<WriterAcquireResult>;
    release?: (sessionId: string) => Promise<void>;
  };
  /** Persisted Worker cleanup on parent deletion; defaults to the shared runner. */
  workerRunner?: Pick<typeof defaultWorkerRunner, "removeParentData">;
}) {
  const remoteSessionListCache = new Map<string, { sessions: RemoteSessionSummary[]; cachedAt: number }>();
  const REMOTE_LIST_TTL_MS = 45_000;
  const toRemoteSummary = (session: SessionInfo): RemoteSessionSummary => ({
    id: session.id,
    ...(session.name ? { name: session.name } : {}),
    created: session.created,
    modified: session.modified,
    messageCount: session.messageCount,
    firstMessage: session.firstMessage.slice(0, 200),
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
  });
  return {
    remoteList: async (params) => {
      const { projectId, hostId } = params;
      if (typeof projectId !== "string" || !projectId || typeof hostId !== "string" || !hostId) {
        throw new RpcError({ code: "BAD_REQUEST", message: "projectId and hostId are required" });
      }
      if (hostId === peer?.selfHostId?.()) {
        const sessions = (await listBoundSessions())
          .filter((session) => session.projectId === projectId)
          .sort((a, b) => b.modified.localeCompare(a.modified))
          .slice(0, 200)
          .map(toRemoteSummary);
        return { hostId, sessions };
      }
      if (!peer?.request) {
        throw new RpcError({ code: "BAD_REQUEST", message: "Peer connection is not available" });
      }
      const cacheKey = `${hostId}\0${projectId}`;
      const cached = remoteSessionListCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < REMOTE_LIST_TTL_MS) {
        return { hostId, sessions: cached.sessions };
      }
      try {
        const response = await peer.request(hostId, "peer.session.list", { projectId, limit: 200 }, 15_000);
        if (!response.ok) throw new Error(response.error?.message ?? "Remote session list failed");
        const result = response.result as { sessions?: RemoteSessionSummary[] } | null;
        const sessions = result && Array.isArray(result.sessions) ? result.sessions : [];
        remoteSessionListCache.set(cacheKey, { sessions, cachedAt: Date.now() });
        return { hostId, sessions };
      } catch (error) {
        if (cached) return { hostId, sessions: cached.sessions, stale: true, cachedAt: cached.cachedAt };
        throw new RpcError({
          code: "BAD_REQUEST",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
    remoteContext: async (params) => {
      const { hostId, sessionId, cursor, maxTurns, maxBytes } = params;
      if (typeof hostId !== "string" || !hostId || typeof sessionId !== "string" || !sessionId) {
        throw new RpcError({ code: "BAD_REQUEST", message: "hostId and sessionId are required" });
      }
      if (!peer?.request || hostId === peer?.selfHostId?.()) {
        throw new RpcError({ code: "BAD_REQUEST", message: "A paired remote host is required" });
      }
      const response = await peer.request(
        hostId,
        "peer.session.context",
        {
          sessionId,
          ...(cursor ? { cursor } : {}),
          ...(maxTurns !== undefined ? { maxTurns } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        },
        30_000,
      );
      if (!response.ok) {
        throw new RpcError({
          code: "BAD_REQUEST",
          message: response.error?.message ?? "Remote session history failed",
        });
      }
      return response.result as {
        messages: RemoteSessionMessage[];
        nextCursor: string | null;
        totalMessages: number;
      };
    },
    remoteSummary: async (params) => {
      const { hostId, sessionId } = params;
      if (typeof hostId !== "string" || !hostId || typeof sessionId !== "string" || !sessionId) {
        throw new RpcError({ code: "BAD_REQUEST", message: "hostId and sessionId are required" });
      }
      if (!peer?.request || hostId === peer?.selfHostId?.()) {
        throw new RpcError({ code: "BAD_REQUEST", message: "A paired remote host is required" });
      }
      const response = await peer.request(hostId, "peer.session.summary", { sessionId }, 30_000);
      if (!response.ok) {
        throw new RpcError({
          code: "BAD_REQUEST",
          message: response.error?.message ?? "Remote session summary failed",
        });
      }
      return response.result as { summary: string; name?: string; messageCount: number; projectId: string };
    },
    mirrorList: async () => ({ sessions: mirror?.snapshot?.() ?? [] }),
    mirrorContext: async (params) => {
      const { sessionId, cursor, maxTurns, maxBytes } = params;
      if (typeof sessionId !== "string" || !sessionId) {
        throw new RpcError({ code: "BAD_REQUEST", message: "sessionId is required" });
      }
      // The index lookup doubles as the path-traversal guard: only replicated
      // sessions are readable, never arbitrary local transcripts.
      const entry = readMeshIndex().find((candidate) => candidate.sessionId === sessionId);
      if (!entry) throw new RpcError({ code: "NOT_FOUND", message: "Mirrored session not found" });
      const filePath = meshReplicaPath(sessionId);
      if (!existsSync(filePath)) throw new RpcError({ code: "NOT_FOUND", message: "Mirrored session not found" });
      const messages = simplifyMessages(
        buildSessionContext(readSessionSnapshot(filePath).getEntries() as never).messages as Array<{
          role: string;
          content: unknown;
        }>,
      );
      return pageSessionMessages(messages, { cursor, maxTurns, maxBytes });
    },
    writerState: async ({ sessionId }) => {
      if (typeof sessionId !== "string" || !sessionId) {
        throw new RpcError({ code: "BAD_REQUEST", message: "sessionId is required" });
      }
      if (!writer?.getState) {
        return { writer: undefined, size: 0, updatedAt: new Date().toISOString(), held: false };
      }
      return writer.getState(sessionId);
    },
    writerAcquire: async ({ sessionId, force }) => {
      if (typeof sessionId !== "string" || !sessionId) {
        throw new RpcError({ code: "BAD_REQUEST", message: "sessionId is required" });
      }
      if (!writer?.acquire) {
        throw new RpcError({ code: "BAD_REQUEST", message: "Writer lease is not available" });
      }
      return writer.acquire(sessionId, { force });
    },
    writerRelease: async ({ sessionId }) => {
      if (typeof sessionId !== "string" || !sessionId) {
        throw new RpcError({ code: "BAD_REQUEST", message: "sessionId is required" });
      }
      await writer?.release?.(sessionId);
      return { ok: true };
    },
    executions: async ({ id, leafId, ...query }) => {
      if (leafId !== undefined && (typeof leafId !== "string" || !leafId.length || leafId.length > 512))
        throw new RpcError({ code: "BAD_REQUEST", message: "Invalid execution history branch" });
      try {
        validateExecutionQuery(query);
      } catch (error) {
        throw new RpcError({ code: "BAD_REQUEST", message: (error as Error).message });
      }
      const filePath = await requireSessionPath(id);
      const { manager } = getSessionContentSnapshot(filePath);
      return new SessionExecutionHistory(manager).query(query, undefined, false, leafId);
    },
    executionContent: async ({ id, hash, offset, maxBytes = 2 * 1024 * 1024 }) => {
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 0 ||
        maxBytes > 2 * 1024 * 1024 ||
        !/^[a-f0-9]{64}$/u.test(hash)
      )
        throw new RpcError({ code: "BAD_REQUEST", message: "Invalid execution content reference or budget" });
      await requireSessionPath(id);
      if (offset !== undefined) {
        if (!Number.isSafeInteger(offset) || offset < 0 || maxBytes < 4)
          throw new RpcError({ code: "BAD_REQUEST", message: "Invalid execution content offset" });
        return { chunk: await new ExecutionLogStore(id).readContentChunk(hash, offset, maxBytes) };
      }
      return { value: await new ExecutionLogStore(id).readContent(hash, Math.min(2 * 1024 * 1024, maxBytes)) };
    },
    list: async (params) => {
      const traceId = resolveSessionTraceId();
      const startedAt = performance.now();
      try {
        const requestedCwd = (params as { cwd?: unknown } | undefined)?.cwd;
        if (requestedCwd !== undefined && (typeof requestedCwd !== "string" || !path.isAbsolute(requestedCwd))) {
          throw new RpcError({ code: "BAD_REQUEST", message: "absolute cwd required" });
        }
        const canonicalCwd = typeof requestedCwd === "string" ? canonicalPathForComparison(requestedCwd) : undefined;
        const allSessions = await listAllSessions();
        const sessions = canonicalCwd
          ? allSessions.filter((session) => canonicalPathForComparison(session.cwd) === canonicalCwd)
          : allSessions;
        // Project membership projection: explicit bindings only — cwd is never
        // used to guess a project here, so two projects sharing one directory
        // stay separate. Migration must see every session, including those
        // filtered out by the cwd query below.
        await ensureLegacySessionProjects(allSessions);
        const projected = await Promise.all(
          sessions.map(async (session) => ({ ...session, ...(await projectSessionProjection(session.id)) })),
        );
        const indexMetrics = getSessionIndexMetrics();
        logSessionPerformance("sessions.list", {
          traceId,
          ok: true,
          totalMs: roundSessionMilliseconds(performance.now() - startedAt),
          sessionsReturned: sessions.length,
          filesDiscovered: indexMetrics.filesDiscovered,
          filesParsed: indexMetrics.filesParsed,
          filesReused: indexMetrics.filesReused,
          invalidFiles: indexMetrics.invalidFiles,
          indexRefreshMs: indexMetrics.totalMs,
        });
        return {
          sessions: projected,
          runningSessionIds: getRunningRpcSessionIds(),
          waitingSessionIds: getWaitingRpcSessionIds(),
        };
      } catch (error) {
        logSessionPerformance("sessions.list", {
          traceId,
          ok: false,
          totalMs: roundSessionMilliseconds(performance.now() - startedAt),
          error: error instanceof Error ? error.name : "UnknownError",
        });
        throw error;
      }
    },

    get: async (params) => {
      const {
        id,
        includeState,
        traceId: requestedTraceId,
        historyWindow,
      } = params as {
        id: string;
        includeState?: boolean;
        traceId?: string;
        historyWindow?: HistoryWindow;
      };
      const traceId = resolveSessionTraceId(requestedTraceId);
      const startedAt = performance.now();
      let stateMs = 0;
      try {
        const agentStatePromise: Promise<SessionDetail["agentState"]> = (async () => {
          if (!includeState) return undefined;
          const stateStartedAt = performance.now();
          const existing = getRpcSession(id);
          const result = existing?.isAlive()
            ? { running: true, state: (await existing.send({ type: "get_state" })) as SessionRuntimeState }
            : { running: false };
          stateMs = performance.now() - stateStartedAt;
          return result;
        })();

        const resolveStartedAt = performance.now();
        const resolved = await resolveAnySessionPath(id);
        const resolvePathMs = performance.now() - resolveStartedAt;
        if (!resolved) throw new RpcError({ code: "NOT_FOUND", message: "Session not found" });
        const filePath = resolved.filePath;

        const openStartedAt = performance.now();
        const { manager: sm, entries } = getSessionContentSnapshot(filePath);
        const openMs = performance.now() - openStartedAt;

        const header = sm.getHeader();
        const workspace = await resolveProjectWorkspaceForSession(id, header?.cwd);
        const cwd = workspace.cwd ?? header?.cwd;

        const contextStartedAt = performance.now();
        const live = getRpcSession(id);
        // Prefer the live session's leaf so a running turn's newest entry wins over the file.
        const liveLeafId = live?.isAlive() ? live.inner.sessionManager?.getLeafId() : undefined;
        const leafId = liveLeafId === null || (liveLeafId && sm.getEntry(liveLeafId)) ? liveLeafId : sm.getLeafId();
        const tree = projectSessionTreeForResponse(sm.getTree() as never) as SessionTreeNode[];
        const historyRevision = buildHistoryRevision(filePath, id);
        const context = buildSessionHistoryPage({
          entries,
          leafId,
          historyWindow,
          historyRevision,
          noticeSettings: historyNoticePreferences(cwd, getRpcSession(id)?.inner?.settingsManager),
        });
        const contextMs = performance.now() - contextStartedAt;

        const infoStartedAt = performance.now();
        const [baseInfo, agentState, projectProjection] = await Promise.all([
          buildSessionInfoFromManager(filePath, sm, entries),
          agentStatePromise,
          projectSessionProjection(id),
        ]);
        const resolvedProjectId = resolved.projectId ?? workspace.projectId ?? projectProjection.projectId;
        const meshEntry = resolved.isMirror ? readMeshIndex().find((entry) => entry.sessionId === id) : undefined;
        const info: SessionInfo | null = baseInfo
          ? {
              ...baseInfo,
              ...projectProjection,
              ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
              ...(workspace.context ? { projectContext: workspace.context } : {}),
              ...(cwd ? { cwd } : {}),
              ...(resolved.isMirror
                ? {
                    isMirror: true,
                    ...(meshEntry ? { originHostId: meshEntry.originHostId, mirrorState: meshEntry.state } : {}),
                  }
                : {}),
            }
          : null;
        const infoMs = performance.now() - infoStartedAt;

        const toolNames = getDesktopSessionToolNames(id) ?? (forkNeedsOwnToolSelection(header) ? [] : undefined);
        const stats = buildSessionStats(entries, {
          sessionId: id,
          sessionFile: filePath,
          sessionName: sm.getSessionName(),
        });
        // Live sessions can temporarily have no runtime reading while their model state is restored.
        // Keep the historical value as a fallback instead of leaving the header unknown.
        try {
          const projection = sm.buildSessionProjection();
          const selectedModel = projection.model;
          if (selectedModel) {
            const modelRuntime = await getSharedModelRuntime();
            const model = modelRuntime.getModel(selectedModel.provider, selectedModel.modelId);
            const contextUsage = model
              ? estimateSessionContextUsage(projection, sm.getBranch(), model.contextWindow)
              : undefined;
            if (contextUsage) stats.contextUsage = contextUsage;
          }
        } catch {
          // Historical context usage is an optional fallback when runtime usage is unavailable.
        }
        const detail: SessionDetail = {
          sessionId: id,
          ...(toolNames === undefined ? {} : { toolNames }),
          filePath,
          info,
          ...(cwd && !validateExistingDirectory(cwd).ok ? { unavailableWorkingDirectory: cwd } : {}),
          leafId,
          tree,
          context,
          stats,
          ...(agentState !== undefined ? { agentState } : {}),
          ...(includeState
            ? {
                multiAgentState: agentState?.state?.multiAgentState ?? readSessionMultiAgentConfig(sm),
                todoPlan: agentState?.state?.todoPlan ?? readSessionTodoPlan(sm),
              }
            : {}),
        };
        const responseBytes = sessionPerformanceBytesEnabled()
          ? Buffer.byteLength(JSON.stringify(detail), "utf8")
          : undefined;
        logSessionPerformance("sessions.get", {
          traceId,
          ok: true,
          totalMs: roundSessionMilliseconds(performance.now() - startedAt),
          resolvePathMs: roundSessionMilliseconds(resolvePathMs),
          openMs: roundSessionMilliseconds(openMs),
          contextMs: roundSessionMilliseconds(contextMs),
          infoMs: roundSessionMilliseconds(infoMs),
          stateMs: roundSessionMilliseconds(stateMs),
          entryCount: entries.length,
          messageCount: context.messages.length,
          fileBytes: statSync(filePath).size,
          ...(responseBytes === undefined ? {} : { responseBytes }),
        });
        return detail;
      } catch (error) {
        logSessionPerformance("sessions.get", {
          traceId,
          ok: false,
          totalMs: roundSessionMilliseconds(performance.now() - startedAt),
          error: error instanceof Error ? error.name : "UnknownError",
        });
        throw error;
      }
    },

    context: async (params) => {
      const { id, leafId, historyWindow } = params as {
        id: string;
        leafId?: string | null;
        historyWindow?: HistoryWindow;
      };
      const filePath = await requireSessionPath(id);
      const { manager, entries } = getSessionContentSnapshot(filePath);
      const workspace = await resolveProjectWorkspaceForSession(id, manager.getHeader()?.cwd);
      const context = buildSessionHistoryPage({
        noticeSettings: historyNoticePreferences(
          workspace.cwd ?? manager.getHeader()?.cwd,
          getRpcSession(id)?.inner?.settingsManager,
        ),
        entries,
        leafId,
        historyWindow,
        historyRevision: buildHistoryRevision(filePath, id),
      });
      return { context };
    },

    contextPage: async (params) => {
      const { id, cursor, maxTurns, maxBytes } = params as {
        id: string;
        cursor: string;
        maxTurns?: number;
        maxBytes?: number;
      };
      const filePath = await requireSessionPath(id);
      const { manager, entries } = getSessionContentSnapshot(filePath);
      const workspace = await resolveProjectWorkspaceForSession(id, manager.getHeader()?.cwd);
      try {
        const context = buildSessionHistoryPage({
          noticeSettings: historyNoticePreferences(
            workspace.cwd ?? manager.getHeader()?.cwd,
            getRpcSession(id)?.inner?.settingsManager,
          ),
          entries,
          historyWindow: { maxTurns, maxBytes },
          historyRevision: buildHistoryRevision(filePath, id),
          cursor: decodeHistoryCursor(cursor),
        });
        return { context };
      } catch (error) {
        if (error instanceof StaleHistoryCursorError) {
          throw new RpcError({ code: "STALE_CURSOR", message: error.message });
        }
        if (error instanceof Error && error.message === "Invalid session history cursor") {
          throw new RpcError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }
    },

    searchMessages: searchSessionMessages,
    bashOutput: async ({ id, entryId, offset }) => {
      const filename = (await resolveAnySessionPath(id))?.filePath;
      if (!filename) return { status: "missing" };
      const entry = getSessionContentSnapshot(filename).entries.find((item) => item.id === entryId);
      if (
        entry?.type !== "message" ||
        entry.message.role !== "bashExecution" ||
        !entry.message.truncated ||
        typeof entry.message.fullOutputPath !== "string"
      )
        return { status: "unavailable" };
      return readBashOutputPage(entry.message.fullOutputPath, offset);
    },
    entryContent: async (params) => {
      const { id, entryId, blockIndex = 0 } = params as { id: string; entryId: string; blockIndex?: number };
      const filePath = await requireSessionPath(id);
      const { entries } = getSessionContentSnapshot(filePath);
      const content = readSessionEntryContent(entries, entryId, blockIndex);
      if (content === null) {
        throw new RpcError({ code: "NOT_FOUND", message: "Session entry content not found" });
      }
      return {
        content,
        deferredContent: {
          entryId,
          blockIndex,
          originalBytes: Buffer.byteLength(JSON.stringify(content), "utf8"),
          contentType: content.type,
        },
      };
    },

    entryDetails: async (params) => {
      const { id, entryId } = params as { id: string; entryId: string };
      const filePath = await requireSessionPath(id);
      const { entries } = getSessionContentSnapshot(filePath);
      const result = readSessionEntryDetails(entries, entryId);
      if (result === null) {
        throw new RpcError({ code: "NOT_FOUND", message: "Session entry details not found" });
      }
      return {
        details: result.details,
        deferredContent: {
          entryId,
          originalBytes: Buffer.byteLength(JSON.stringify(result.details), "utf8"),
          contentType: "details",
        },
      };
    },

    export: async (params) => {
      const { id, format = "md" } = params as { id: string; format?: "md" | "json" | "bundle" };
      const filePath = await requireSessionPath(id);
      const raw = readFileSync(filePath, "utf8");
      if (format === "bundle") {
        const executionHistory = await new ExecutionLogStore(id).exportBundle();
        return {
          content: JSON.stringify({ format: "pi-desktop-session", version: 1, sessionJsonl: raw, executionHistory }),
          suggestedName: `session-${id}-bundle.json`,
        };
      }
      if (format === "json") {
        return { content: raw, suggestedName: `session-${id}.json` };
      }
      // Simple markdown export of session file content
      const sm = readSessionSnapshot(filePath);
      const context = buildSessionContext(sm.getEntries() as never);
      const lines: string[] = [`# Session ${id}`, ""];
      for (const msg of context.messages as Array<{ role: string; content: unknown }>) {
        lines.push(`## ${msg.role}`, "");
        if (typeof msg.content === "string") lines.push(msg.content);
        else if (Array.isArray(msg.content)) {
          for (const block of msg.content as Array<{ type?: string; text?: string }>) {
            if (block.type === "text" && block.text) lines.push(block.text);
          }
        }
        lines.push("");
      }
      return { content: lines.join("\n"), suggestedName: `session-${id}.md` };
    },

    forkToDirectory: async (params) => {
      const session = await forkSessionToDirectory(params);
      await emitIndexedSessionChange(server, session.id, session.cwd).catch((error: unknown) => {
        console.warn("[agent-host] could not notify clients of the published session fork:", error);
      });
      return session;
    },

    delete: async (params) => {
      const { id, force } = params as { id: string; force?: boolean };
      const resolved = await resolveAnySessionPath(id);
      if (!resolved) throw new RpcError({ code: "NOT_FOUND", message: "Session not found" });
      const filePath = resolved.filePath;
      const existing = getRpcSession(id);
      const activeProcesses = managedProcesses.activeForSession(id);
      if (activeProcesses.length > 0 && !force) {
        throw new RpcError({
          code: "CONFLICT",
          message: "Session still owns managed processes. Stop them before deleting.",
          detail: { managedProcessCount: activeProcesses.length },
        });
      }
      if (activeProcesses.length > 0) {
        await Promise.all(
          activeProcesses.map((process) => managedProcesses.stop(process.processId, process.runId, "graceful", "user")),
        );
      }
      await staticHosting?.stopForSession(id);
      if (existing?.isAlive()) {
        if (existing.isRunning() && !force) {
          throw new RpcError({
            code: "CONFLICT",
            message: "Session is still running. Stop it before deleting.",
          });
        }
        // ISSUE-001: fully stop agent before unlinking session file
        await existing.abortAndDispose();
        clearSessionEventBinding(existing.sessionId || id);
      }
      const projectProjection = await projectSessionProjection(id);
      const projectId = resolved.projectId ?? projectProjection.projectId;
      if (!resolved.isMirror) {
        try {
          unlinkSync(filePath);
        } catch (e) {
          throw new RpcError({
            code: "INTERNAL",
            message: e instanceof Error ? e.message : String(e),
          });
        }
      } else {
        try {
          if (existsSync(filePath)) unlinkSync(filePath);
        } catch {
          /* mirror store cleanup removes index & file below */
        }
      }
      invalidateSessionContent(filePath);
      await new ExecutionLogStore(id).remove();
      const deletedSession = resolved.isMirror ? null : sessionIndex.removePath(filePath);
      invalidateSessionPathCache(id);
      await writer?.release?.(id).catch(() => {});
      await mirror?.onDeleted?.(id, { projectId, isMirror: resolved.isMirror });
      void callMain("browser.sessionEnded", { sessionId: id }).catch(() => undefined);
      server.emit("sessions.changed", id, {
        cwd: deletedSession?.cwd ?? null,
        sessionId: id,
        deleted: true,
      });
      // Best-effort: persisted Worker sessions for this parent must not outlive it,
      // but a cleanup failure must never fail (or resurrect) the deleted session.
      try {
        void workerRunner?.removeParentData(id)?.catch(() => undefined);
      } catch {
        // Ignore cleanup failures.
      }
      return { ok: true as const };
    },

    rename: async (params) => {
      const { id, name } = params as { id: string; name: string };
      if (!name?.trim()) {
        throw new RpcError({ code: "BAD_REQUEST", message: "name is required" });
      }
      const trimmed = name.trim();
      const existing = getRpcSession(id);
      let projectId: string | undefined;
      if (existing?.isAlive()) {
        await existing.send({ type: "set_session_name", name: trimmed });
        projectId = (await projectSessionProjection(id)).projectId;
      } else {
        const resolved = await resolveAnySessionPath(id);
        if (!resolved) throw new RpcError({ code: "NOT_FOUND", message: "Session not found" });
        const filePath = resolved.filePath;
        projectId = resolved.projectId ?? (await projectSessionProjection(id)).projectId;
        assertSessionWritable(filePath);
        const sm = SessionManager.open(filePath);
        // ISSUE-014: SDK uses appendSessionInfo, not setSessionName
        sm.appendSessionInfo(trimmed);
        invalidateSessionContent(filePath);
      }
      mirror?.onChanged?.(id, { ...(projectId ? { projectId } : {}), name: trimmed });
      await emitIndexedSessionChange(server, id, null);
      return { ok: true as const };
    },
  } satisfies SessionHandlers;
}
