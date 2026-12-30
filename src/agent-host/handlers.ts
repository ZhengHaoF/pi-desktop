import { readNoticeSettings, writeNoticeSetting } from "./transcript-settings";
import { modelSettingsHandlers } from "./handlers/model-settings";
/**
 * Register all Api handlers on the RPC server.
 * Implements the desktop RPC contract in the Agent Host process.
 */
import { modelCatalogHandlers } from "./handlers/model-catalog";
import { modelConfigHandlers } from "./handlers/models-config";
import { createAuthHandlers } from "./handlers/auth";
import { createFileHandlers } from "./handlers/files";
import { createWorktreeHandlers } from "./handlers/worktrees";
import { systemHandlers } from "./handlers/system";
import { createProjectHandlers } from "./handlers/projects";
import { ensureLegacySessionProjects, getProjectRegistry, listBoundSessions } from "./projects";
import { allowFileRoot } from "./file-access";
import { resolveProject } from "../shared/worktree";
import { probePiRuntimeModules } from "./pi-runtime-probe";
import { createSessionHandlers } from "./handlers/sessions";
import { createTitleHandlers } from "./handlers/agent-title";
import { createAgentHandlers } from "./handlers/agent";
import { resourceHandlers } from "./handlers/resources";
import { createChannelHandlers, initializeChannels } from "./handlers/channels";
import { createScheduledTaskHandlers, initializeScheduledTasks } from "./handlers/scheduled-tasks";
import { ScheduledTaskManager } from "./scheduled/scheduled-task-manager";
import { createHerdrHandlers } from "./handlers/herdr";
import { createProcessHandlers } from "./handlers/processes";
import { createStaticHostingHandlers } from "./handlers/static-hosting";
import { createMcpHandlers } from "./handlers/mcp";
import { createExternalAgentHandlers, type ExternalAgentPort } from "./handlers/external-agent";
import { initializeMcpService } from "./mcp/runtime";
export { generateSessionTitleWithFallback, applySessionNameIfEmpty } from "./handlers/agent-title";
export { createAgentNewLockKey } from "./handlers/agent";
export { initializeChannels } from "./handlers/channels";
export { initializeScheduledTasks } from "./handlers/scheduled-tasks";
export { assertHerdrParamKeys } from "./handlers/herdr";

import { assertPathAllowed } from "./path-authorization";

export { projectModelsList, projectModelPreferences, includeDefaultModelInEnabled } from "./handlers/model-catalog";
export { credentialMutationFailure } from "./handlers/auth";

import type { RpcServer, RpcRequestContext } from "../contract/rpc";
import { createSessionEventBindings } from "./session-event-bindings";
import { createHostShutdown } from "./host-shutdown";
import { RpcError } from "../contract/types";

import {
  disposeAllRpcSessions,
  getRpcSession,
  refreshSessionNoticeSettings,
  subscribeRunningSessions,
  syncDesktopToolsForAllSessions,
} from "./rpc-manager";

import { createFileWatchService, stopAllFileWatches } from "./file-watch";
import { createAuthLoginService } from "./auth-login";
import { modelCatalogRefreshCoordinator } from "./model-runtime";
import { disposeSharedModelRuntime } from "./model-runtime";
import { settleRetiredRuntimes } from "./runtime-safety";
import { beginModelCredentialShutdown, settleModelCredentials } from "./model-credentials";

import { ChannelManager } from "./channels/channel-manager";

import { initializeManagedProcessService } from "./managed-process/runtime";
import { ManagedProcessError } from "./managed-process/service";
import { initializeStaticHostingService } from "./static-hosting/runtime";
import { StaticHostingError } from "./static-hosting/service";
import { peekWebSearchRuntime } from "./web-search/runtime";

import { HerdrBridgeError } from "./herdr/errors";
import { clearHerdrBridge, initializeHerdrBridge } from "./herdr/runtime";

/** Remote pairing surface (fulfilled by RemoteControlController in the app). */
export interface RemotePairingPort {
  createPairingToken(): Promise<{ token: string; expiresAt: number }>;
  revokeDevice(deviceId: string): Promise<boolean>;
  listDevices(): Promise<Array<{ deviceId: string; label?: string; pairedAt: number; online: boolean }>>;
  /** Computer-to-computer pairing (same relay, long one-time code). */
  createPeerPairingCode?(): Promise<{ token: string; expiresAt: number }>;
  submitPeerPairingCode?(token: string): Promise<{ ok: boolean; peerHostId?: string; reason?: string }>;
  listPeerDevices?(): Promise<{
    devices: import("../contract/desktop").PeerDeviceSummary[];
    security: import("../contract/desktop").PeerPlaneSecurity;
    projectPolicies?: Record<string, import("../contract/desktop").PeerPolicyOverride>;
    sharedProjects?: import("../contract/desktop").PeerSharedProjectSummary[];
  }>;
  revokePeerHost?(hostId: string): Promise<boolean>;
  /** Manual settings sync over the peer plane (host-local grants and previews). */
  authorizeSettingsExport?(hostId: string, ttlMs?: number): { expiresAt: number };
  pullSettings?(
    hostId: string,
    categories: unknown,
    includeSecrets: unknown,
  ): Promise<{
    preview: import("../contract/desktop").SettingsSyncPreview;
  }>;
  applySettings?(previewId: unknown): Promise<import("../contract/desktop").SettingsSyncApplyResult>;
  /** Paired hosts a project folder may live on; absent when the plane is off. */
  peerHosts?():
    | Array<{
        hostId: string;
        label?: string;
        online?: boolean;
        state?: import("../contract/desktop").PeerPresenceState;
      }>
    | Promise<
        Array<{
          hostId: string;
          label?: string;
          online?: boolean;
          state?: import("../contract/desktop").PeerPresenceState;
        }>
      >;
  /** Folders a paired host already authorized for peer access. */
  listPeerProjectRoots?(hostId: string): Promise<Array<{ path: string; label?: string }>>;
  /** Send an allowlisted peer RPC request to a paired host. */
  peerRequest?(
    hostId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<import("./peer/peer-router").PeerRoutedResponse>;
}

/** Project definition sync surface (fulfilled by createProjectSync in the app). */
export interface ProjectSyncPort {
  publish(project: import("../contract/project-types").DesktopProject): Promise<void>;
  publishUpdate?(project: import("../contract/project-types").DesktopProject): Promise<void>;
  unshare?(project: import("../contract/project-types").DesktopProject): Promise<void>;
  remove?(project: import("../contract/project-types").DesktopProject): Promise<void>;
}

export function registerHandlers(
  server: RpcServer,
  deps: {
    remoteControl?: RemotePairingPort;
    projectSync?: ProjectSyncPort;
    selfHostId?: () => string;
    registerSessionDeleter?: (deleter: (sessionId: string) => Promise<void>) => void;
    /** Running-set changed: nudge the peer activity push (debounced there). */
    onRunningChanged?: () => void;
    /** Fresh received activity snapshot for the `peers.activity` RPC. */
    peerActivitySnapshot?: () => Array<{ hostId: string; projects: Array<{ projectId: string; running: number }> }>;
    /** Local mirror replica snapshot for the `sessions.mirrorList` RPC. */
    mirrorSnapshot?: () => import("../contract/types").MirrorSessionInfo[];
    /** Notify session sync after local metadata/file changes (rename). */
    onMirrorChanged?: (sessionId: string, meta?: { projectId?: string; name?: string }) => void;
    /** Propagate deletion of shared/mirrored sessions across paired peers. */
    onMirrorDeleted?: (sessionId: string, meta?: { projectId?: string; isMirror?: boolean }) => void | Promise<void>;
    /** Writer-lease port for the `sessions.writer*` RPCs. */
    sessionWriter?: {
      getState: (sessionId: string) => Promise<import("../contract/types").WriterStateResult & { held: boolean }>;
      acquire: (
        sessionId: string,
        opts: { force?: boolean },
      ) => Promise<import("../contract/types").WriterAcquireResult>;
      release: (sessionId: string) => Promise<void>;
    };
    fileTransfer?: import("./transfer/transfer-service").FileTransferService;
    /** External-agent MCP controller surface (loopback server lifecycle). */
    externalAgent?: ExternalAgentPort;
  } = {},
): () => Promise<void> {
  const bindings = createSessionEventBindings(server);
  let closing = false;
  const pendingCalls = new Set<Promise<unknown>>();
  const fileWatch = createFileWatchService(server);
  const fileHandlers = createFileHandlers(fileWatch, {
    selfHostId: deps.selfHostId,
    request: deps.remoteControl?.peerRequest
      ? (hostId, method, params, timeoutMs) => deps.remoteControl!.peerRequest!(hostId, method, params, timeoutMs)
      : undefined,
  });
  const authLogin = createAuthLoginService(server);
  const authHandlers = createAuthHandlers(authLogin);
  const channelManager = new ChannelManager(server, (session, sessionId) => bindings.ensure(session, sessionId));
  initializeChannels(channelManager);
  const scheduledTaskManager = new ScheduledTaskManager(server);
  initializeScheduledTasks(scheduledTaskManager);
  const managedProcesses = initializeManagedProcessService(server);
  const staticHosting = initializeStaticHostingService(server);
  const mcp = initializeMcpService(server),
    mcpHandlers = createMcpHandlers(mcp);
  const worktreeHandlers = createWorktreeHandlers(managedProcesses, {
    selfHostId: deps.selfHostId,
    request: deps.remoteControl?.peerRequest
      ? (hostId, method, params, timeoutMs) => deps.remoteControl!.peerRequest!(hostId, method, params, timeoutMs)
      : undefined,
  });
  const suppressPeerDelete = new Set<string>();
  const sessionHandlers = createSessionHandlers({
    server,
    managedProcesses,
    staticHosting,
    clearSessionEventBinding: bindings.clear,
    peer: {
      selfHostId: deps.selfHostId,
      request: deps.remoteControl?.peerRequest
        ? (hostId, method, params, timeoutMs) => deps.remoteControl!.peerRequest!(hostId, method, params, timeoutMs)
        : undefined,
    },
    mirror: {
      snapshot: deps.mirrorSnapshot,
      onChanged: deps.onMirrorChanged,
      onDeleted: async (sessionId, meta) => {
        if (suppressPeerDelete.has(sessionId)) return;
        await deps.onMirrorDeleted?.(sessionId, meta);
      },
    },
    writer: deps.sessionWriter,
  });
  const deleteSessionRecord = async (sessionId: string) => {
    suppressPeerDelete.add(sessionId);
    try {
      await sessionHandlers.delete({ id: sessionId, force: true });
    } catch (error) {
      if (error instanceof RpcError && error.code === "NOT_FOUND") return;
      console.warn(`[agent-host] failed to delete session ${sessionId} during project/peer removal:`, error);
    } finally {
      suppressPeerDelete.delete(sessionId);
    }
  };
  deps.registerSessionDeleter?.(deleteSessionRecord);
  const projectHandlers = createProjectHandlers({
    registry: getProjectRegistry(),
    listSessions: listBoundSessions,
    migrateSessions: ensureLegacySessionProjects,
    resolveProjectRoot: async (directory) => (await resolveProject(directory)).projectRoot,
    allowRoot: allowFileRoot,
    selfHostId: deps.selfHostId,
    deleteSession: deleteSessionRecord,
    hosts: () => deps.remoteControl?.peerHosts?.() ?? [],
    hostRoots: async (hostId) => {
      const list = deps.remoteControl?.listPeerProjectRoots;
      return list ? list.call(deps.remoteControl, hostId) : [];
    },
    // Push is best-effort and happens after the RPC returns: a slow or offline
    // peer must never block creating a project locally.
    onProjectCreated: (project) => {
      void deps.projectSync?.publish(project).catch((error) => {
        console.warn("[agent-host] project publish failed:", error);
      });
      server.emit("projects.changed", "*", { projectIds: [project.id] });
    },
    onProjectUpdated: (project) => {
      void deps.projectSync?.publishUpdate?.(project).catch((error) => {
        console.warn("[agent-host] project update sync failed:", error);
      });
      server.emit("projects.changed", "*", { projectIds: [project.id] });
    },
    onProjectUnshared: (project) => {
      void deps.projectSync?.unshare?.(project).catch((error) => {
        console.warn("[agent-host] project unshare sync failed:", error);
      });
      server.emit("projects.changed", "*", { projectIds: [project.id] });
    },
    onProjectDeleted: (project) => {
      void deps.projectSync?.remove?.(project).catch((error) => {
        console.warn("[agent-host] project delete sync failed:", error);
      });
      server.emit("projects.changed", "*", { projectIds: [project.id] });
    },
  });
  const herdr = initializeHerdrBridge(server, { assertAllowedPath: (target) => assertPathAllowed(target) });
  const stopHerdrToolSync = herdr.subscribeRuntime(() => syncDesktopToolsForAllSessions());

  const managedCall = async <T>(operation: () => T | Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ManagedProcessError) {
        throw new RpcError({ code: error.code, message: error.message, detail: error.details });
      }
      if (error instanceof StaticHostingError) {
        throw new RpcError({ code: error.code, message: error.message });
      }
      throw error;
    }
  };
  const herdrCall = async <T>(operation: () => T | Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof HerdrBridgeError) {
        throw new RpcError({ code: error.code, message: error.message, detail: error.toPublic() });
      }
      throw error;
    }
  };

  // Running sessions stream + tray badge signal to main via parentPort
  const stopRunning = subscribeRunningSessions((ids, waiting) => {
    if (closing) return;
    // Both fields remain in the current stream contract for renderer compatibility.
    server.emit("agent.running", "*", {
      type: "running",
      sessionIds: ids,
      runningSessionIds: ids,
      waitingSessionIds: waiting,
    } as never);
    try {
      process.parentPort?.postMessage({ type: "running-sessions", sessionIds: ids });
    } catch {
      /* ignore */
    }
    deps.onRunningChanged?.();
  });

  const agentHandlers = createAgentHandlers({
    server,
    bindEvents: (session, id) => bindings.ensure(session, id),
  });
  const titleHandlers = createTitleHandlers(server);
  const channelHandlers = createChannelHandlers(channelManager);
  const scheduledTaskHandlers = createScheduledTaskHandlers(scheduledTaskManager);
  const processHandlers = createProcessHandlers(managedProcesses, managedCall);
  const staticHostingHandlers = createStaticHostingHandlers(staticHosting, managedCall);
  const herdrHandlers = createHerdrHandlers(herdr, herdrCall);
  const externalAgentHandlers = createExternalAgentHandlers(deps.externalAgent);

  const guard =
    <P, R>(handler: (params: P, context: RpcRequestContext) => R) =>
    (params: P, context: RpcRequestContext): R => {
      if (closing) throw new RpcError({ code: "CLOSED", message: "Agent Host is shutting down" });
      const result = handler(params, context);
      if (result && typeof result === "object" && "then" in result && typeof result.then === "function") {
        const pending = Promise.resolve(result);
        pendingCalls.add(pending);
        void pending.then(
          () => pendingCalls.delete(pending),
          () => pendingCalls.delete(pending),
        );
      }
      return result;
    };

  const noticeScope = (params?: { cwd?: string; sessionId?: string } | void) => {
    const live = params?.sessionId ? getRpcSession(params.sessionId) : undefined;
    return {
      reportErrors: true,
      sessionTrusted: live && live.cwd === params?.cwd ? live.inner.settingsManager.isProjectTrusted() : undefined,
    };
  };

  server.handle({
    "mcp.config.get": guard(mcpHandlers["mcp.config.get"]),
    "mcp.config.upsert": guard(mcpHandlers["mcp.config.upsert"]),
    "mcp.config.remove": guard(mcpHandlers["mcp.config.remove"]),
    "mcp.import.preview": guard(mcpHandlers["mcp.import.preview"]),
    "mcp.import.apply": guard(mcpHandlers["mcp.import.apply"]),
    "mcp.snapshot": guard(mcpHandlers["mcp.snapshot"]),
    "mcp.probe": guard(mcpHandlers["mcp.probe"]),
    "mcp.probe.cancel": guard(mcpHandlers["mcp.probe.cancel"]),
    "mcp.reconnect": guard(mcpHandlers["mcp.reconnect"]),
    "mcp.grants": guard(mcpHandlers["mcp.grants"]),
    "mcp.declarations": guard(mcpHandlers["mcp.declarations"]),
    "mcp.extension.update": guard(mcpHandlers["mcp.extension.update"]),
    "mcp.resources": guard(mcpHandlers["mcp.resources"]),
    "mcp.resource.read": guard(mcpHandlers["mcp.resource.read"]),
    "mcp.resource.content": guard(mcpHandlers["mcp.resource.content"]),
    "mcp.oauth.start": guard(mcpHandlers["mcp.oauth.start"]),
    "mcp.oauth.get": guard(mcpHandlers["mcp.oauth.get"]),
    "mcp.oauth.submit": guard(mcpHandlers["mcp.oauth.submit"]),
    "mcp.oauth.cancel": guard(mcpHandlers["mcp.oauth.cancel"]),
    "mcp.oauth.logout": guard(mcpHandlers["mcp.oauth.logout"]),
    "host.ping": guard(() => ({ ok: true as const, ts: Date.now() })),
    "host.runtimeProbe": guard(() => probePiRuntimeModules(true)),

    "herdr.runtime.get": guard(herdrHandlers.runtimeGet),

    "herdr.runtime.configure": guard(herdrHandlers.runtimeConfigure),

    "herdr.runtime.probe": guard(herdrHandlers.runtimeProbe),

    "herdr.runtime.restart": guard(herdrHandlers.runtimeRestart),

    "herdr.runtime.connect": guard(herdrHandlers.runtimeConnect),

    "herdr.runtime.disconnect": guard(herdrHandlers.runtimeDisconnect),

    "herdr.diagnostics": guard(herdrHandlers.diagnostics),

    "herdr.snapshot": guard(herdrHandlers.snapshot),

    "herdr.workspace.create": guard(herdrHandlers.workspaceCreate),

    "herdr.pane.split": guard(herdrHandlers.paneSplit),

    "herdr.pane.read": guard(herdrHandlers.paneRead),

    "herdr.agent.start": guard(herdrHandlers.agentStart),

    "herdr.agent.prompt": guard(herdrHandlers.agentPrompt),

    "herdr.agent.sendKeys": guard(herdrHandlers.agentSendKeys),

    "herdr.agent.wait": guard(herdrHandlers.agentWait),

    "herdr.agent.waitCancel": guard(herdrHandlers.agentWaitCancel),

    "herdr.terminal.open": guard(herdrHandlers.terminalOpen),

    "herdr.terminal.input": guard(herdrHandlers.terminalInput),

    "herdr.terminal.resize": guard(herdrHandlers.terminalResize),

    "herdr.terminal.ack": guard(herdrHandlers.terminalAck),

    "herdr.terminal.close": guard(herdrHandlers.terminalClose),

    "host.toolchain": guard(resourceHandlers.toolchain),

    "processes.list": guard(processHandlers.list),

    "processes.get": guard(processHandlers.get),

    "processes.read": guard(processHandlers.read),

    "processes.wait": guard(processHandlers.wait),

    "processes.write": guard(processHandlers.write),

    "processes.stop": guard(processHandlers.stop),

    "processes.stopAll": guard(processHandlers.stopAll),

    "processes.restart": guard(processHandlers.restart),

    "processes.dismiss": guard(processHandlers.dismiss),

    "processes.export": guard(processHandlers.export),

    "staticHosting.list": guard(staticHostingHandlers.list),

    "staticHosting.refresh": guard(staticHostingHandlers.refresh),

    "staticHosting.restart": guard(staticHostingHandlers.restart),

    "staticHosting.stop": guard(staticHostingHandlers.stop),

    "staticHosting.stopAll": guard(staticHostingHandlers.stopAll),

    "projects.list": guard(projectHandlers.list),
    "projects.get": guard(projectHandlers.get),
    "projects.validateRoots": guard(projectHandlers.validateRoots),
    "projects.create": guard(projectHandlers.create),
    "projects.update": guard(projectHandlers.update),
    "projects.delete": guard(projectHandlers.delete),
    "projects.hosts": guard(projectHandlers.hosts),
    "projects.hostRoots": guard(projectHandlers.hostRoots),
    "peers.activity": guard(() => ({ hosts: deps.peerActivitySnapshot?.() ?? [] })),
    "projects.importLegacy": guard(projectHandlers.importLegacy),

    "sessions.list": guard(sessionHandlers.list),

    "sessions.get": guard(sessionHandlers.get),

    "sessions.context": guard(sessionHandlers.context),

    "sessions.contextPage": guard(sessionHandlers.contextPage),

    "sessions.searchMessages": guard(sessionHandlers.searchMessages),
    "sessions.bashOutput": guard(sessionHandlers.bashOutput),
    "sessions.entryContent": guard(sessionHandlers.entryContent),
    "sessions.entryDetails": guard(sessionHandlers.entryDetails),
    "sessions.forkToDirectory": guard(sessionHandlers.forkToDirectory),
    "sessions.executions": guard(sessionHandlers.executions),
    "sessions.executionContent": guard(sessionHandlers.executionContent),

    "sessions.export": guard(sessionHandlers.export),

    "sessions.delete": guard(sessionHandlers.delete),

    "sessions.rename": guard(sessionHandlers.rename),

    "sessions.remoteList": guard(sessionHandlers.remoteList),
    "sessions.remoteContext": guard(sessionHandlers.remoteContext),
    "sessions.remoteSummary": guard(sessionHandlers.remoteSummary),
    "sessions.mirrorList": guard(sessionHandlers.mirrorList),
    "sessions.mirrorContext": guard(sessionHandlers.mirrorContext),
    "sessions.writerState": guard(sessionHandlers.writerState),
    "sessions.writerAcquire": guard(sessionHandlers.writerAcquire),
    "sessions.writerRelease": guard(sessionHandlers.writerRelease),

    "worktrees.list": guard(worktreeHandlers.list),

    "worktrees.create": guard(worktreeHandlers.create),

    "worktrees.remove": guard(worktreeHandlers.remove),

    "git.status": guard(worktreeHandlers.status),
    "git.diff": guard(worktreeHandlers.diff),

    "agent.new": guard(agentHandlers.new),

    "agent.command": guard(agentHandlers.command),
    "agent.editorDraft": guard(agentHandlers.editorDraft),

    "agent.state": guard(agentHandlers.state),

    "agent.generateTitle": guard(titleHandlers.generate),

    "channels.list": guard(channelHandlers.list),

    "channels.accountUpsert": guard(channelHandlers.accountUpsert),

    "channels.accountConnect": guard(channelHandlers.accountConnect),

    "channels.accountDelete": guard(channelHandlers.accountDelete),

    "channels.start": guard(channelHandlers.start),

    "channels.stop": guard(channelHandlers.stop),

    "channels.restart": guard(channelHandlers.restart),

    "channels.probe": guard(channelHandlers.probe),

    "channels.loginStart": guard(channelHandlers.loginStart),

    "channels.loginWait": guard(channelHandlers.loginWait),

    "channels.loginSubmitCode": guard(channelHandlers.loginSubmitCode),

    "channels.loginCancel": guard(channelHandlers.loginCancel),

    "channels.pairingApprove": guard(channelHandlers.pairingApprove),

    "channels.pairingReject": guard(channelHandlers.pairingReject),

    "channels.bindingUpsert": guard(channelHandlers.bindingUpsert),

    "channels.bindingDelete": guard(channelHandlers.bindingDelete),

    "channels.testSend": guard(channelHandlers.testSend),

    "scheduledTasks.list": guard(scheduledTaskHandlers.list),

    "scheduledTasks.upsert": guard(scheduledTaskHandlers.upsert),

    "scheduledTasks.delete": guard(scheduledTaskHandlers.remove),

    "scheduledTasks.setEnabled": guard(scheduledTaskHandlers.setEnabled),

    "scheduledTasks.runNow": guard(scheduledTaskHandlers.runNow),

    "files.list": guard(fileHandlers.list),

    "files.read": guard(fileHandlers.read),

    "files.download": guard(fileHandlers.download),

    "files.meta": guard(fileHandlers.meta),

    "files.preview": guard(fileHandlers.preview),

    "files.index": guard(fileHandlers.index),

    "settings.notices.get": guard(async (params) => readNoticeSettings(params?.cwd, noticeScope(params))),
    "settings.notices.set": guard(async (params) => {
      if (!params) throw new RpcError({ code: "BAD_REQUEST", message: "Transcript notice setting required" });
      const status = await writeNoticeSetting(params.key, params.shown, params.cwd, noticeScope(params));
      refreshSessionNoticeSettings();
      server.emit("sessions.changed", "*", { cwd: null, fullRefresh: true });
      return status;
    }),
    "settings.getAgentShell": guard(resourceHandlers.getAgentShell),
    "settings.setAgentShell": guard(resourceHandlers.setAgentShell),
    "settings.getDefaultToolPreset": guard(resourceHandlers.getDefaultToolPreset),
    "settings.setDefaultToolPreset": guard(resourceHandlers.setDefaultToolPreset),
    "settings.getToolPermissions": guard(resourceHandlers.getToolPermissions),
    "settings.setToolPermissions": guard(async (params) => {
      const snapshot = await resourceHandlers.setToolPermissions(params);
      // Live policies re-read the deny list per call, but declarations are only
      // reconciled on a sync push - refresh open sessions so disabled tools are
      // hidden from (and re-enabled tools restored to) the model's tool list now.
      syncDesktopToolsForAllSessions();
      return snapshot;
    }),
    "settings.getWebSearch": guard(resourceHandlers.getWebSearch),

    "settings.setWebSearch": guard(async (params) => {
      const snapshot = await resourceHandlers.setWebSearch(params);
      // Republish availability, then reconcile active sessions so full-access picks the tools up.
      await peekWebSearchRuntime()?.refresh();
      syncDesktopToolsForAllSessions();
      return snapshot;
    }),

    "settings.testWebSearch": guard(resourceHandlers.testWebSearch),

    "settings.getAiFeedback": guard(resourceHandlers.getAiFeedback),
    "settings.setAiFeedback": guard(async (params) => {
      const snapshot = await resourceHandlers.setAiFeedback(params);
      syncDesktopToolsForAllSessions();
      return snapshot;
    }),
    "settings.deleteAiFeedback": guard(resourceHandlers.deleteAiFeedback),
    "settings.replyAiFeedback": guard(resourceHandlers.replyAiFeedback),

    "settings.getCacheWarming": guard(resourceHandlers.getCacheWarming),

    "settings.setCacheWarming": guard(resourceHandlers.setCacheWarming),

    "models.list": guard(modelCatalogHandlers.list),

    "models.refresh": guard(modelCatalogHandlers.refresh),

    "models.refreshCancel": guard(modelCatalogHandlers.cancelRefresh),

    "models.preferences.get": guard(modelCatalogHandlers.getPreferences),

    "models.preferences.set": guard(modelCatalogHandlers.setPreferences),

    "models.default.set": guard(modelCatalogHandlers.setDefaultModel),

    "models.thinkingLevel.set": guard(modelCatalogHandlers.setThinkingLevelDefault),

    "models.routing.get": guard(modelSettingsHandlers.routingGet),
    "models.routing.set": guard(modelSettingsHandlers.routingSet),
    "models.multiAgent.get": guard(modelSettingsHandlers.multiAgentGet),
    "models.multiAgent.set": guard(modelSettingsHandlers.multiAgentSet),
    "settings.advanced.get": guard(modelSettingsHandlers.advancedGet),
    "settings.advanced.set": guard(modelSettingsHandlers.advancedSet),
    "models.catalog": guard(modelSettingsHandlers.catalog),
    "models.test": guard(modelSettingsHandlers.test),
    "modelsConfig.get": guard(modelConfigHandlers.get),
    "modelsConfig.set": guard(modelConfigHandlers.set),
    "modelsConfig.test": guard(modelConfigHandlers.test),
    "modelsConfig.discover": guard(modelConfigHandlers.discover),
    "modelsConfig.fillModelInfo": guard(modelConfigHandlers.fillModelInfo),

    "auth.providers": guard(authHandlers.providers),

    "auth.allProviders": guard(authHandlers.allProviders),

    "auth.setApiKey": guard(authHandlers.setApiKey),

    "auth.deleteApiKey": guard(authHandlers.deleteApiKey),

    "auth.logout": guard(authHandlers.logout),

    "auth.loginSubmit": guard(authHandlers.submitLogin),

    "auth.loginStart": guard(authHandlers.startLogin),

    "auth.loginCancel": guard(authHandlers.cancelLogin),

    "skills.list": guard(resourceHandlers.listSkills),

    "skills.search": guard(resourceHandlers.searchSkills),

    "skills.install": guard(resourceHandlers.installSkill),

    "skills.set": guard(resourceHandlers.setSkill),

    "skills.getContent": guard(resourceHandlers.getSkillContent),

    "plugins.list": guard(resourceHandlers.listPlugins),

    "plugins.set": guard(resourceHandlers.setPlugin),

    "files.watchStart": guard(fileHandlers.startWatch),

    "files.watchStop": guard(fileHandlers.stopWatch),

    "system.home": guard(systemHandlers.home),

    "system.validateCwd": guard(systemHandlers.validateCwd),

    "system.defaultCwd": guard(systemHandlers.defaultCwd),

    "system.allowRoot": guard(systemHandlers.allowRoot),

    "system.runningCount": guard(systemHandlers.runningCount),

    // Remote pairing: relay control frames (desktop settings card devices).
    "remote.pair.create": guard(() => {
      if (!deps.remoteControl) throw new RpcError({ code: "UNAVAILABLE", message: "Remote control is disabled" });
      return deps.remoteControl.createPairingToken();
    }),
    "remote.pair.revoke": guard((params: unknown) => {
      if (!deps.remoteControl) throw new RpcError({ code: "UNAVAILABLE", message: "Remote control is disabled" });
      const deviceId = (params as { deviceId?: unknown } | undefined)?.deviceId;
      if (typeof deviceId !== "string" || deviceId.length === 0) {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "deviceId is required" });
      }
      return deps.remoteControl.revokeDevice(deviceId).then((revoked) => ({ revoked }));
    }),
    "remote.pair.devices": guard(() => {
      if (!deps.remoteControl) throw new RpcError({ code: "UNAVAILABLE", message: "Remote control is disabled" });
      return deps.remoteControl.listDevices().then((devices) => ({ devices }));
    }),
    "remote.peer.pair.create": guard(() => {
      if (!deps.remoteControl?.createPeerPairingCode) {
        throw new RpcError({ code: "UNAVAILABLE", message: "Peer pairing is unavailable" });
      }
      return deps.remoteControl.createPeerPairingCode();
    }),
    "remote.peer.pair.submit": guard((params: unknown) => {
      if (!deps.remoteControl?.submitPeerPairingCode) {
        throw new RpcError({ code: "UNAVAILABLE", message: "Peer pairing is unavailable" });
      }
      const token = (params as { token?: unknown } | undefined)?.token;
      if (typeof token !== "string" || token.length === 0) {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "token is required" });
      }
      return deps.remoteControl.submitPeerPairingCode(token);
    }),
    "remote.peer.pair.list": guard(() => {
      if (!deps.remoteControl?.listPeerDevices) {
        throw new RpcError({ code: "UNAVAILABLE", message: "Peer pairing is unavailable" });
      }
      return deps.remoteControl.listPeerDevices();
    }),
    "remote.peer.pair.revoke": guard((params: unknown) => {
      if (!deps.remoteControl?.revokePeerHost) {
        throw new RpcError({ code: "UNAVAILABLE", message: "Peer pairing is unavailable" });
      }
      const hostId = (params as { hostId?: unknown } | undefined)?.hostId;
      if (typeof hostId !== "string" || hostId.length === 0) {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "hostId is required" });
      }
      return deps.remoteControl.revokePeerHost(hostId).then((revoked) => ({ revoked }));
    }),
    "remote.settings.authorize": guard((params: unknown) => {
      if (!deps.remoteControl?.authorizeSettingsExport) {
        throw new RpcError({ code: "UNAVAILABLE", message: "Settings sync is unavailable" });
      }
      const body = params as { hostId?: unknown; ttlMs?: unknown } | undefined;
      if (typeof body?.hostId !== "string" || body.hostId.length === 0) {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "hostId is required" });
      }
      if (body.ttlMs !== undefined && typeof body.ttlMs !== "number") {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "ttlMs must be a number" });
      }
      return deps.remoteControl.authorizeSettingsExport(body.hostId, body.ttlMs);
    }),
    "remote.settings.pull": guard((params: unknown) => {
      if (!deps.remoteControl?.pullSettings) {
        throw new RpcError({ code: "UNAVAILABLE", message: "Settings sync is unavailable" });
      }
      const body = params as { hostId?: unknown; categories?: unknown; includeSecrets?: unknown } | undefined;
      if (typeof body?.hostId !== "string" || body.hostId.length === 0) {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "hostId is required" });
      }
      return deps.remoteControl.pullSettings(body.hostId, body.categories, body.includeSecrets);
    }),
    "remote.settings.apply": guard((params: unknown) => {
      if (!deps.remoteControl?.applySettings) {
        throw new RpcError({ code: "UNAVAILABLE", message: "Settings sync is unavailable" });
      }
      const previewId = (params as { previewId?: unknown } | undefined)?.previewId;
      if (typeof previewId !== "string" || previewId.length === 0) {
        throw new RpcError({ code: "INVALID_ARGUMENT", message: "previewId is required" });
      }
      return deps.remoteControl.applySettings(previewId);
    }),
    "transfer.targets": guard(() => {
      if (!deps.fileTransfer) throw new RpcError({ code: "UNAVAILABLE", message: "File transfer is unavailable" });
      return deps.fileTransfer.targets();
    }),
    "transfer.list": guard(() => {
      if (!deps.fileTransfer) return { transfers: [], pendingOffers: [] };
      return deps.fileTransfer.list();
    }),
    "transfer.send": guard((params: unknown) => {
      if (!deps.fileTransfer) throw new RpcError({ code: "UNAVAILABLE", message: "File transfer is unavailable" });
      return deps.fileTransfer.send(params as Parameters<typeof deps.fileTransfer.send>[0]);
    }),
    "transfer.accept": guard((params: unknown) => {
      if (!deps.fileTransfer) throw new RpcError({ code: "UNAVAILABLE", message: "File transfer is unavailable" });
      const { transferId } = params as { transferId: string };
      return deps.fileTransfer.accept(transferId);
    }),
    "transfer.reject": guard((params: unknown) => {
      if (!deps.fileTransfer) throw new RpcError({ code: "UNAVAILABLE", message: "File transfer is unavailable" });
      const { transferId } = params as { transferId: string };
      return deps.fileTransfer.reject(transferId);
    }),
    "transfer.cancel": guard((params: unknown) => {
      if (!deps.fileTransfer) throw new RpcError({ code: "UNAVAILABLE", message: "File transfer is unavailable" });
      const { transferId } = params as { transferId: string };
      return deps.fileTransfer.cancel(transferId);
    }),
    "transfer.offer": guard((params: unknown) => {
      if (!deps.fileTransfer) throw new RpcError({ code: "UNAVAILABLE", message: "File transfer is unavailable" });
      return deps.fileTransfer.receiveOffer(params as import("../shared/file-transfer").TransferOfferPayload);
    }),
    "transfer.ack": guard((params: unknown) => {
      if (!deps.fileTransfer) throw new RpcError({ code: "UNAVAILABLE", message: "File transfer is unavailable" });
      return deps.fileTransfer.handleAck(
        params as {
          transferId: string;
          status: "completed" | "rejected" | "cancelled" | "failed";
          error?: string;
        },
      );
    }),
    "transfer.requestFile": guard((params: unknown) => {
      if (!deps.fileTransfer) throw new RpcError({ code: "UNAVAILABLE", message: "File transfer is unavailable" });
      const body = params as { path: string; sourceSessionId?: string };
      return deps.fileTransfer.requestFileForPhone(body);
    }),
    "externalAgent.snapshot": guard(externalAgentHandlers.snapshot),
    "externalAgent.setConfig": guard(externalAgentHandlers.setConfig),
    "externalAgent.rotateToken": guard(externalAgentHandlers.rotateToken),
    "externalAgent.audit": guard(externalAgentHandlers.audit),
  });

  const shutdown = createHostShutdown([
    { name: "running subscription", stop: stopRunning },
    { name: "session event bindings", stop: bindings.close },
    { name: "credential lock waits", stop: beginModelCredentialShutdown },
    { name: "authentication flows", stop: () => authLogin.dispose() },
    { name: "model refreshes", stop: () => modelCatalogRefreshCoordinator.cancelAll() },
    { name: "Herdr tool sync", stop: stopHerdrToolSync },
    { name: "Herdr", stop: () => herdr.shutdown() },
    { name: "Herdr registration", stop: () => clearHerdrBridge(herdr) },
    { name: "managed processes", stop: () => managedProcesses.stopAll("host") },
    { name: "static hosting", stop: () => staticHosting.stopAll() },
    { name: "channels", stop: () => channelManager.shutdown() },
    { name: "scheduled tasks", stop: () => scheduledTaskManager.shutdown() },
    { name: "file watches", stop: stopAllFileWatches },
    { name: "Agent sessions", stop: disposeAllRpcSessions },
    { name: "MCP", stop: () => mcp.shutdown() },
    {
      name: "pending requests",
      stop: async () => {
        while (pendingCalls.size) await Promise.allSettled([...pendingCalls]);
      },
    },
    { name: "model refresh completion", stop: () => modelCatalogRefreshCoordinator.settled() },
    { name: "shared model runtime", stop: disposeSharedModelRuntime },
    { name: "retired model runtimes", stop: settleRetiredRuntimes },
    { name: "credential persistence", stop: settleModelCredentials },
  ]);
  return () => {
    closing = true;
    return shutdown();
  };
}
