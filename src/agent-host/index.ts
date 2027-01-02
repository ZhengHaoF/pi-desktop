/**
 * Agent Host — utilityProcess entry.
 * Runs pi-coding-agent in-process; serves Api/Streams over MessagePort.
 */
import "./host-environment";
import { createRpcServer } from "../contract/rpc";
import { registerHandlers } from "./handlers";
import { startSessionWatcher } from "./session-watcher";
import { RemoteControlController } from "./remote/controller.ts";
import { ExternalAgentController } from "./external-agent/controller.ts";
import { createExternalAgentRpcPort, type ExternalAgentRpcPort } from "./external-agent/rpc-port.ts";
import { ExternalAgentApprovals } from "./external-agent/approvals.ts";
import { createCoreExternalAgentTools } from "./external-agent/tools/index.ts";
import { ExternalTaskRegistry } from "./external-agent/tasks.ts";
import type { ExternalAgentModelTarget } from "../contract/external-agent.ts";
import { assertProviderReady } from "./runtime-safety.ts";
import type { RemoteControlConfig } from "../contract/desktop.ts";
import { toolchainRuntime } from "./toolchain-runtime";
import { sanitizeToolEnvironment } from "./tool-environment";
import type { ToolchainSnapshot } from "../shared/toolchains/types";
import { installToolchainGitRunner } from "./toolchain-git";
import type { BrowserCapabilitySnapshot } from "../contract/browser";
import { browserCapabilityRuntime } from "./browser-capability-runtime";
import type { ComputerUseCapabilitySnapshot } from "../contract/computer-use";
import { desktopCapabilityRuntime } from "./desktop-capability-runtime";
import {
  getRpcSession,
  getRunningRpcSessionIds,
  subscribeRunningSessions,
  syncDesktopToolsForAllSessions,
} from "./rpc-manager";
import { readPiRuntimeVersion } from "./runtime-version";
import { applyManagedProcessOwnerIdentity } from "./managed-process/owner-identity";
import type { HerdrRuntimeDescriptor } from "../contract/herdr";
import { herdrRuntimeController } from "./herdr/runtime-controller";
import { initializeWebSearchRuntime } from "./web-search/runtime";
import { recoverInterruptedDirectoryForks } from "./session-fork-workspace";
import { classifyUncaughtError } from "./crash-policy";
import { setPeerToolRouter } from "./peer/peer-router.ts";
import { createProjectSync } from "./peer/project-sync.ts";
import { createSettingsSync } from "./peer/settings-sync.ts";
import { createActivitySync } from "./peer/activity-sync.ts";
import { createSessionHistoryService } from "./peer/session-history.ts";
import { createSessionSync } from "./peer/session-sync.ts";
import { createSessionWriter } from "./peer/session-writer.ts";
import { FileTransferService, setFileTransferService } from "./transfer/transfer-service.ts";
import { assertPathAllowed } from "./path-authorization.ts";
import { projectIsShared } from "../contract/project-types";
import { buildSessionContext, resolveSessionPath } from "./session-reader";
import { readSessionSnapshot } from "./session-readonly";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readMeshIndex } from "./mesh-session-store.ts";
import {
  cleanupRemoteWorkspaceDirectory,
  getProjectRegistry,
  listBoundSessions,
  resolveAnySessionPath,
} from "./projects.ts";
import { invalidateSessionContent } from "./session-content-cache";
import { emitIndexedSessionChange } from "./session-change";
import { sessionIndex } from "./session-index";

const piRuntimeVersion = readPiRuntimeVersion();

// Web search settings and credential state must exist before any session registers its tools.
initializeWebSearchRuntime();

const server = createRpcServer({
  // A renderer that (re)subscribes after a dialog was emitted would otherwise
  // wait out its timeout with no UI; replay the unresolved requests to it.
  onSubscribe: (topic, key, send) => {
    if (topic !== "agent.events") return;
    for (const event of getRpcSession(key)?.pendingUiEvents() ?? []) send(event);
  },
});
const restoreGitRunner = installToolchainGitRunner(toolchainRuntime, () => {
  // Emitted after the Host accepts the revision and invalidates its Git cache.
  // Chat histories are unchanged; only project metadata needs reconciliation.
  server.emit("sessions.changed", "*", { cwd: null, projectInfoChanged: true });
});

// Remote control plane: outbound-only gateway to the user-configured relay.
// Off by default; main pushes "remote:init"/"remote:changed" when the user
// toggles 自建托管 in settings. Created before registerHandlers because the
// remote.pair.* RPC methods delegate to it. Project sync is built below and
// handed to it through closures, so the controller always sees the live one.
let projectSync: ReturnType<typeof createProjectSync> | null = null;
let settingsSync: ReturnType<typeof createSettingsSync> | null = null;
let activitySync: ReturnType<typeof createActivitySync> | null = null;
let sessionHistory: ReturnType<typeof createSessionHistoryService> | null = null;
let sessionSync: ReturnType<typeof createSessionSync> | null = null;
let sessionWriter: ReturnType<typeof createSessionWriter> | null = null;
let fileTransfer: FileTransferService | null = null;
const remoteControl = new RemoteControlController({
  server,
  postStatus: (status) => {
    try {
      process.parentPort?.postMessage({ type: "remote-status", status });
    } catch {
      /* best-effort */
    }
  },
  log: (message) => log(`remote: ${message}`),
  // Project definitions travel as ordinary peer frames; the registry lives in
  // the agent host, so it supplies the handlers.
  peerExtras: () => ({
    ...(projectSync?.extras ?? {}),
    ...(settingsSync?.extras ?? {}),
    ...(activitySync?.extras ?? {}),
    ...(sessionHistory?.extras ?? {}),
    ...(sessionSync?.extras ?? {}),
    ...(sessionWriter?.extras ?? {}),
    ...(fileTransfer?.extras ?? {}),
  }),
  // Shared projects widen the peer allowlist: their local folders become
  // reachable to bound devices without editing peer-plane.json by hand.
  peerSharedRoots: () => getProjectRegistry().sharedLocalRoots(),
  peerSharedProjects: () => getProjectRegistry().sharedLocalProjects(),
  peerResolveShell: async (shellName, command, cwd) => {
    try {
      const context = await toolchainRuntime.createExecutionContext({ cwd, intent: "agent-shell" });
      const capability = shellName === "powershell" ? "shell.powershell" : "shell.bash";
      const descriptor = context.commands[capability];
      if (!descriptor) return undefined;
      const tail =
        shellName === "powershell"
          ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]
          : ["-lc", command];
      return {
        file: descriptor.executable,
        args: [...descriptor.argvPrefix, ...tail],
        env: sanitizeToolEnvironment(shellName === "powershell" ? context.nativeEnv : context.shellEnv),
      };
    } catch {
      return undefined;
    }
  },
  peerAvailableShells: () => {
    const shells: Array<"bash" | "powershell"> = [];
    try {
      const snapshot = toolchainRuntime.getSnapshot();
      if (snapshot.defaults["shell.bash"]) shells.push("bash");
      if (snapshot.defaults["shell.powershell"] || process.platform === "win32") shells.push("powershell");
    } catch {
      if (process.platform === "win32") shells.push("powershell");
      else shells.push("bash");
    }
    return shells;
  },
  // First "ready" after a (re)build: push local definitions, pull each peer's
  // list and reconcile replicas (the post-restart recovery path). The relay can
  // report ready before peer keys are exchanged, so failed hosts get a few
  // delayed retries instead of staying stale until the next reconnect.
  onPeerPlaneReady: () => {
    const attempt = (remaining: number) => {
      if (!projectSync) return;
      remoteControl.setPeerSyncActive(true);
      void projectSync
        .reconcile()
        .then((result) => {
          if (result.failed.length && remaining > 1) setTimeout(() => attempt(remaining - 1), 15_000);
          else remoteControl.setPeerSyncActive(false);
        })
        .catch((error) => {
          log(`project sync failed: ${String(error)}`);
          remoteControl.setPeerSyncActive(false);
        });
    };
    attempt(3);
    void activitySync?.pullAll();
    activitySync?.schedulePush();
    void sessionSync?.reconcile().catch((error) => log(`session sync reconcile failed: ${String(error)}`));
    sessionSync?.schedulePush();
  },
  onPresenceChanged: (hosts) => server.emit("peers.changed", "*", { hosts }),
  // Account-plane events belong to main (OfficialAccountService): it owns the
  // token, the device list and peer-plane.json.
  postAccountDevicesChanged: (devices) => {
    try {
      process.parentPort?.postMessage({ type: "account-devices-changed", devices });
    } catch {
      /* parentPort delivery is best-effort */
    }
  },
  onAccountAuthRevoked: (reason) => {
    try {
      process.parentPort?.postMessage({ type: "account-auth-revoked", reason });
    } catch {
      /* parentPort delivery is best-effort */
    }
  },
});

let deleteSessionRecord: ((sessionId: string) => Promise<void>) | undefined;
projectSync = createProjectSync({
  registry: getProjectRegistry(),
  selfHostId: () => remoteControl.peerRouting()?.selfHostId ?? "",
  hosts: () => remoteControl.peerRouting()?.hosts ?? [],
  localRoots: () => remoteControl.peerLocalRoots(),
  request: (hostId, method, params) => remoteControl.peerRequest(hostId, method, params),
  onChange: (projectIds) => server.emit("projects.changed", "*", { projectIds }),
  onRemoteDeleted: async (entries) => {
    for (const entry of entries) {
      for (const sessionId of entry.sessionIds) {
        await deleteSessionRecord?.(sessionId);
      }
      cleanupRemoteWorkspaceDirectory(entry.projectId);
    }
  },
  log: (message) => log(`peer: ${message}`),
});

settingsSync = createSettingsSync({
  selfHostId: () => remoteControl.peerRouting()?.selfHostId ?? "",
  isPeer: (hostId) => remoteControl.isPeer(hostId),
  // Official mode: authenticated same-account hosts are trusted by the account
  // service, so no manual five-minute grant window is needed on this machine.
  allowAutoGrant: (hostId) => remoteControl.isOfficialMode() && remoteControl.isPeer(hostId),
  request: (hostId, method, params, timeoutMs) => remoteControl.peerRequest(hostId, method, params, timeoutMs),
  onDesktopToolsChanged: () => syncDesktopToolsForAllSessions(),
  log: (message) => log(`settings sync: ${message}`),
});
remoteControl.attachSettingsSync(settingsSync);

// Running-session counts for shared projects travel as light peer frames; the
// receiver keeps them in memory with a TTL (a courtesy signal, never a lock).
activitySync = createActivitySync({
  hosts: () => remoteControl.peerRouting()?.hosts ?? [],
  request: (hostId, method, params) => remoteControl.peerRequest(hostId, method, params),
  localCounts: async () => {
    const runningIds = new Set(getRunningRpcSessionIds());
    if (!runningIds.size) return [];
    const counts = new Map<string, number>();
    for (const session of await listBoundSessions()) {
      if (session.projectId && runningIds.has(session.id)) {
        counts.set(session.projectId, (counts.get(session.projectId) ?? 0) + 1);
      }
    }
    if (!counts.size) return [];
    const shared = new Set((await getProjectRegistry().list()).filter(projectIsShared).map((project) => project.id));
    return [...counts.entries()]
      .filter(([projectId]) => shared.has(projectId))
      .map(([projectId, running]) => ({ projectId, running }));
  },
  isSharedProject: async (projectId) => {
    const project = await getProjectRegistry().get(projectId);
    return Boolean(project && projectIsShared(project));
  },
  onChange: (hosts) => server.emit("peers.activity", "*", { hosts }),
  log: (message) => log(`activity: ${message}`),
});

// Read-only cross-machine session history: a paired host may list/read the
// transcripts of sessions bound to a SHARED project here. Text crosses in full,
// tool calls collapse to name/state, and `allow.sessionHistory` is the floor.
sessionHistory = createSessionHistoryService({
  allowSessionHistory: () => remoteControl.peerAllowSessionHistory(),
  getProject: async (projectId) => (await getProjectRegistry().get(projectId)) ?? null,
  listSessions: listBoundSessions,
  resolveSessionPath,
  readContextMessages: (filePath) =>
    buildSessionContext(readSessionSnapshot(filePath).getEntries() as never).messages as Array<{
      role: string;
      content: unknown;
    }>,
});

// Mirrored session replicas (P3-1): shared-project transcripts replicate as
// append-only JSONL into the private mesh store; pulls are incremental and the
// relay never stores any of it. Read-only until the writer lease lands.
sessionSync = createSessionSync({
  hosts: () => remoteControl.peerRouting()?.hosts ?? [],
  request: (hostId, method, params, timeoutMs) => remoteControl.peerRequest(hostId, method, params, timeoutMs),
  listSessions: listBoundSessions,
  resolveSessionPath,
  isSharedProject: async (projectId) => {
    const project = await getProjectRegistry().get(projectId);
    return Boolean(project && projectIsShared(project));
  },
  allowSessionHistory: () => remoteControl.peerAllowSessionHistory(),
  isSessionBusy: (sessionId) => getRpcSession(sessionId)?.isRunning() ?? false,
  onOriginUpdated: async (sessionId) => {
    const resolved = await resolveAnySessionPath(sessionId);
    if (resolved) {
      invalidateSessionContent(resolved.filePath);
      if (!resolved.isMirror) await sessionIndex.refreshPath(resolved.filePath).catch(() => {});
    }
    await emitIndexedSessionChange(server, sessionId, null).catch(() => {});
  },
  onPeerDeleted: (sessionId) => deleteSessionRecord?.(sessionId),
  onChange: (sessions) => server.emit("sessions.mirrorChanged", "*", { sessions }),
  log: (message) => log(`session sync: ${message}`),
});

// Single-writer lease (P3-2): only one host appends to a shared session at a
// time. The holder heartbeats to renew the TTL and releases at the turn
// boundary so the other side can continue promptly; diverged tails are forked.
const sessionCopyPath = async (sessionId: string): Promise<string | null> =>
  (await resolveAnySessionPath(sessionId))?.filePath ?? null;
sessionWriter = createSessionWriter({
  selfHostId: () => remoteControl.peerRouting()?.selfHostId ?? "",
  hosts: () => remoteControl.peerRouting()?.hosts ?? [],
  request: (hostId, method, params, timeoutMs) => remoteControl.peerRequest(hostId, method, params, timeoutMs),
  sessionSize: async (sessionId) => {
    const file = await sessionCopyPath(sessionId);
    if (!file) return null;
    try {
      return statSync(file).size;
    } catch {
      return null;
    }
  },
  sessionPath: sessionCopyPath,
  sessionProjectId: async (sessionId) => {
    const local = (await listBoundSessions()).find((session) => session.id === sessionId);
    if (local?.projectId) return local.projectId;
    return readMeshIndex().find((entry) => entry.sessionId === sessionId)?.projectId ?? null;
  },
  isSharedProject: async (projectId) => {
    const project = await getProjectRegistry().get(projectId);
    return Boolean(project && projectIsShared(project));
  },
  allowSessionWrite: () => remoteControl.peerAllowSessionWrite(),
  catchUp: (sessionId, hostId) => sessionSync?.pullTo(hostId, sessionId) ?? Promise.resolve(),
  announce: (sessionId, hostId, size) => sessionSync?.announceTo(hostId, sessionId, size) ?? Promise.resolve(),
  onChange: (sessionId, writer) => server.emit("sessions.writerChanged", "*", { sessionId, writer }),
  log: (message) => log(`session writer: ${message}`),
});
// Release the writer lease when a held session's turn ends (running → idle),
// and nudge mirror sync so newly written turns push immediately.
let prevRunning = new Set<string>();
subscribeRunningSessions((ids) => {
  const running = new Set(ids);
  for (const sessionId of prevRunning) {
    if (!running.has(sessionId)) {
      sessionSync?.schedulePush();
      if (sessionWriter?.heldSessions().includes(sessionId)) {
        void sessionWriter.releaseLocal(sessionId).catch((error) => log(`writer release failed: ${String(error)}`));
      }
    }
  }
  prevRunning = running;
});

fileTransfer = new FileTransferService({
  relayUrl: () => remoteControl.relayUrl(),
  selfHostId: () => remoteControl.hostId,
  selfHostLabel: () => remoteControl.hostLabel(),
  listPairedDevices: () => remoteControl.listDevices(),
  listPairedPeers: () => remoteControl.peerHosts(),
  peerRequest: (hostId, method, params) => remoteControl.peerRequest(hostId, method, params),
  createRelaySlot: (size) => remoteControl.createTransferSlot(size),
  authorizeTransferRead: (fromHostId, candidatePath) => remoteControl.authorizeTransferRead(fromHostId, candidatePath),
  authorizeTransferWrite: (fromHostId, input) => remoteControl.authorizeTransferWrite(fromHostId, input),
  assertReadablePath: (filePath, sourceSessionId) => assertPathAllowed(filePath, sourceSessionId),
  emitChanged: (payload) => server.emit("transfer.changed", "*", payload),
});
setFileTransferService(fileTransfer);

// External-agent MCP plane: loopback Streamable HTTP, default off. Config
// arrives over the externalAgent.* RPCs (Stage 4 adds the settings UI);
// persisted enablement is restored by the controller itself at startup.
// The RPC port / approvals are created after registerHandlers below; the
// tools factory only runs when the server (re)starts, by which point the
// wiring closure variables are assigned.
let externalAgentRpc: ExternalAgentRpcPort | null = null;
let externalAgentApprovals: ExternalAgentApprovals | null = null;
// Stage 3b: one registry for the host lifetime — it backs the delegate
// concurrency queue and tells approvals which sessions are external (and
// therefore eligible for non-ask dialog auto-approval).
const externalAgentTasks = new ExternalTaskRegistry();

/**
 * Internal, Host-only model switch for external-agent fallback. It is wired as
 * a plain callback into the delegate tools and deliberately stays out of the
 * MCP allowlist / agent.command payloads, so external clients can never mutate
 * model configuration. The failed turn has already settled; this only repoints
 * the SAME session before the continuation prompt.
 */
async function switchExternalAgentSessionModel(
  sessionId: string,
  target: ExternalAgentModelTarget,
  options: { hasImages?: boolean } = {},
): Promise<{ ok: true; from: string; to: string } | { ok: false; reason: string }> {
  const session = getRpcSession(sessionId);
  if (!session || !session.isAlive()) return { ok: false, reason: "the session is no longer running" };
  const inner = session.inner;
  const failed = inner.model;
  if (!failed) return { ok: false, reason: "the session has no active model" };
  if (failed.provider === target.provider && failed.id === target.modelId)
    return { ok: false, reason: "the fallback model equals the failed model" };
  if (inner.isStreaming || inner.isCompacting)
    return { ok: false, reason: "the session is still busy; fallback was not attempted" };
  try {
    await inner.modelRuntime.refresh?.({ allowNetwork: false });
    assertProviderReady(inner.modelRuntime, target.provider);
    const model = inner.modelRuntime.getModel(target.provider, target.modelId);
    if (!model) return { ok: false, reason: `model not found: ${target.provider}/${target.modelId}` };
    if (options.hasImages && !model.input?.includes("image"))
      return { ok: false, reason: `model ${target.provider}/${target.modelId} does not accept images` };
    await inner.setModel(model);
    session.modelSelection.selected(model);
    return { ok: true, from: `${failed.provider}/${failed.id}`, to: `${model.provider}/${model.id}` };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Synchronous capability probe for the pre-switch image-compatibility skip. */
function externalAgentModelSupportsImages(sessionId: string, target: ExternalAgentModelTarget): boolean | undefined {
  const session = getRpcSession(sessionId);
  if (!session) return undefined;
  return session.inner.modelRuntime.getModel(target.provider, target.modelId)?.input?.includes("image") === true;
}

const externalAgent = new ExternalAgentController({
  version: readDesktopVersion(),
  log: (message) => log(`external-agent: ${message}`),
  onStatus: (status) => server.emit("externalAgent.status", "*", status),
  tools: (audit) => {
    if (!externalAgentRpc || !externalAgentApprovals) throw new Error("external-agent RPC port is not wired yet");
    return createCoreExternalAgentTools({
      rpc: externalAgentRpc,
      approvals: externalAgentApprovals,
      audit,
      tasks: externalAgentTasks,
      getFallbackConfig: () => externalAgent.getFallbackConfig(),
      switchSessionModel: switchExternalAgentSessionModel,
      modelSupportsImages: externalAgentModelSupportsImages,
      recordAudit: (entry) => externalAgent.recordAuditEntry({ ts: Date.now(), ...entry }),
    });
  },
});

const stopHandlers = registerHandlers(server, {
  externalAgent,
  remoteControl,
  projectSync,
  fileTransfer,
  selfHostId: () => remoteControl.peerRouting()?.selfHostId ?? "",
  registerSessionDeleter: (deleter) => {
    deleteSessionRecord = deleter;
  },
  onRunningChanged: () => activitySync?.schedulePush(),
  peerActivitySnapshot: () => activitySync?.snapshot() ?? [],
  mirrorSnapshot: () => sessionSync?.snapshot() ?? [],
  onMirrorChanged: (sessionId, meta) => sessionSync?.notifyMetadataChanged(sessionId, meta),
  onMirrorDeleted: async (sessionId, meta) => {
    if (!meta?.isMirror) {
      if (!meta?.projectId) return;
      const project = await getProjectRegistry().get(meta.projectId);
      if (!project || !projectIsShared(project)) return;
    }
    await sessionSync?.remove(sessionId);
  },
  sessionWriter: {
    getState: (sessionId) => sessionWriter!.getState(sessionId),
    acquire: (sessionId, opts) => sessionWriter!.acquireLocal(sessionId, opts),
    release: (sessionId) => sessionWriter!.releaseLocal(sessionId),
  },
});
externalAgentRpc = createExternalAgentRpcPort(server, externalAgent.audit);
externalAgentApprovals = new ExternalAgentApprovals(externalAgentRpc, {
  isExternalSession: (sessionId) => externalAgentTasks.isExternalSession(sessionId),
  onAutoApprove: (entry) =>
    log(
      `external-agent: auto-approved ${entry.method} dialog for session ${entry.sessionId}` +
        (entry.title ? ` (${entry.title})` : ""),
    ),
});
externalAgent.registerAuditSource(() =>
  (externalAgentApprovals?.autoApprovals ?? []).map((entry) => ({
    ts: entry.ts,
    kind: "autoApproval" as const,
    method: entry.method,
    allowed: true,
    ok: true,
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    sessionId: entry.sessionId,
  })),
);
externalAgentRpc.onEvents((event) => externalAgentApprovals?.observe(event));
{
  const persisted = externalAgent.getConfig();
  if (persisted.enabled) void externalAgent.applyConfig(persisted);
}
// Session tools read this router per call. It delegates to the live controller,
// so pairing/config changes take effect without rebuilding tool definitions.
setPeerToolRouter({
  selfHostId: () => remoteControl.peerRouting()?.selfHostId ?? "",
  hosts: () => remoteControl.peerRouting()?.hosts ?? [],
  hostLabels: () => remoteControl.peerHostLabels(),
  request: (hostId, method, params, timeoutMs) => remoteControl.peerRequest(hostId, method, params, timeoutMs),
});
const stopWatcher = startSessionWatcher(server);
process.parentPort?.postMessage({ type: "remote-config-request" });
void recoverInterruptedDirectoryForks().catch((error) =>
  console.warn("[agent-host] failed to recover directory forks:", error),
);

/** Desktop package version for MCP `serverInfo.version`; walk up to package.json. */
function readDesktopVersion(): string {
  try {
    let directory = path.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 6; depth += 1) {
      try {
        const parsed = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as {
          name?: string;
          version?: string;
        };
        if (parsed.version && parsed.name !== "@earendil-works/pi-coding-agent") return parsed.version;
      } catch {
        /* keep walking up */
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  } catch {
    /* fall through to the pinned fallback */
  }
  return "0.10.0";
}

function log(message: string): void {
  try {
    process.parentPort?.postMessage({ type: "log", message });
  } catch {
    console.log(`[agent-host] ${message}`);
  }
}

// Electron utilityProcess parent messaging
const parentPort = process.parentPort;
if (parentPort) {
  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;

    stopWatcher();
    try {
      externalAgentRpc?.dispose();
    } catch {
      /* best-effort */
    }
    void externalAgent.dispose().catch(() => {});
    restoreGitRunner();
    activitySync?.dispose();
    void stopHandlers().then(
      () => process.exit(0),
      () => {
        log("Host handler cleanup failed");
        process.exit(1);
      },
    );
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  parentPort.on("message", (event) => {
    const msg = event.data as {
      type?: string;
      snapshot?: ToolchainSnapshot | BrowserCapabilitySnapshot;
      descriptor?: HerdrRuntimeDescriptor;
      config?: RemoteControlConfig;
      version?: unknown;
      mainPid?: unknown;
      mainStartFingerprint?: unknown;
      mainImagePath?: unknown;
      hostInstanceId?: unknown;
    };
    if (msg?.type === "ping") {
      parentPort.postMessage({ type: "pong", ts: Date.now() });
      return;
    }
    if (msg?.type === "attach-port") {
      const port = event.ports?.[0];
      if (port) {
        try {
          server.attachPort(port as never);
          log("renderer port attached");
        } catch (err) {
          log(`attach-port failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        log("attach-port: no port in event");
      }
      return;
    }
    if (msg?.type === "managed-process-owner:init") {
      try {
        const owner = applyManagedProcessOwnerIdentity(msg);
        parentPort.postMessage({
          type: "managed-process-owner:ack",
          version: 1,
          hostInstanceId: owner.hostInstanceId,
        });
      } catch (error) {
        log(`managed process owner identity rejected: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (msg?.type === "remote:init" || msg?.type === "remote:changed") {
      try {
        if (!msg.config) throw new Error("missing config");
        remoteControl.applyConfig(msg.config as RemoteControlConfig);
        log(`remote control ${msg.type === "remote:init" ? "initialized" : "updated"}`);
      } catch (error) {
        log(`remote config rejected: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (msg?.type === "remote:reconnect") {
      remoteControl.reconnectNow();
      log("remote control reconnect requested");
      return;
    }
    if (msg?.type === "toolchain:init" || msg?.type === "toolchain:changed") {
      try {
        if (!msg.snapshot) throw new Error("missing snapshot");
        toolchainRuntime.apply(msg.snapshot as ToolchainSnapshot);
        parentPort.postMessage({ type: "toolchain:ack", revision: msg.snapshot.revision });
        log(`toolchain ${msg.type === "toolchain:init" ? "initialized" : "updated"} revision=${msg.snapshot.revision}`);
      } catch (error) {
        log(`toolchain snapshot rejected: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (msg?.type === "browser:init" || msg?.type === "browser:changed") {
      try {
        if (!msg.snapshot) throw new Error("missing snapshot");
        browserCapabilityRuntime.apply(msg.snapshot as BrowserCapabilitySnapshot);
        syncDesktopToolsForAllSessions();
        parentPort.postMessage({ type: "browser:ack", revision: msg.snapshot.revision });
        log(`browser ${msg.type === "browser:init" ? "initialized" : "updated"} revision=${msg.snapshot.revision}`);
      } catch (error) {
        log(`browser capability snapshot rejected: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (msg?.type === "computer-use:init" || msg?.type === "computer-use:changed") {
      try {
        if (!msg.snapshot) throw new Error("missing snapshot");
        desktopCapabilityRuntime.apply(msg.snapshot as unknown as ComputerUseCapabilitySnapshot);
        syncDesktopToolsForAllSessions();
        parentPort.postMessage({ type: "computer-use:ack", revision: msg.snapshot.revision });
        log(
          `computer-use ${msg.type === "computer-use:init" ? "initialized" : "updated"} revision=${msg.snapshot.revision}`,
        );
      } catch (error) {
        log(`computer-use capability snapshot rejected: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (msg?.type === "herdr:runtime:init" || msg?.type === "herdr:runtime:changed") {
      try {
        if (!msg.descriptor) throw new Error("missing descriptor");
        herdrRuntimeController.apply(msg.descriptor);
        parentPort.postMessage({
          type: "herdr:ack",
          revision: msg.descriptor.revision,
          hostGeneration: msg.descriptor.hostGeneration,
        });
        log(
          `Herdr runtime ${msg.type === "herdr:runtime:init" ? "initialized" : "updated"} revision=${msg.descriptor.revision}`,
        );
      } catch (error) {
        log(`Herdr runtime descriptor rejected: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (msg?.type === "shutdown") shutdown();
  });

  parentPort.postMessage({ type: "ready", ts: Date.now(), piVersion: piRuntimeVersion });
  log("agent-host ready");
} else {
  // Fallback for non-electron (smoke / unit)
  console.log("[agent-host] no parentPort — standalone mode");
}

process.on("uncaughtException", (err) => {
  log(`uncaughtException: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  // Child-process pipe failures can surface as uncaught "read ENOTCONN" from
  // the socket layer (execFile spawn on Windows); the Host itself is healthy.
  // Classify first: transient socket-layer I/O survives, everything else must
  // still exit so a corrupted Host never keeps serving requests.
  if (classifyUncaughtError(err) === "continue") return;
  // Do not keep serving requests from a potentially corrupted Host. The main
  // process supervisor will restart this utility process within its budget.
  setImmediate(() => process.exit(1));
});
process.on("unhandledRejection", (err) => {
  log(`unhandledRejection: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  setImmediate(() => process.exit(1));
});

// Keep alive
setInterval(() => {}, 1 << 30);
