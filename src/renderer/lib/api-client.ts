/**
 * Transport facade — all renderer → Host communication goes through here.
 * Components call these helpers; they never touch MessagePort directly.
 */
import { createRpcClient, type PiRpc } from "@contract/rpc";
import type { ApiMethod, ApiParams, ApiResult, StreamTopic, Streams } from "@contract/api";
import type { AgentCommand } from "@contract/types";
import type { ScheduledTaskDraft } from "@contract/scheduled-tasks";
import type { WebSearchSettings } from "@shared/web-search";

let rpc: PiRpc | null = null;
let connectPromise: Promise<PiRpc> | null = null;

/** Drop RPC client so the next ensureRpc() re-connects (Host crash recovery). */
export function resetRpc(): void {
  try {
    rpc?.close();
  } catch {
    /* ignore */
  }
  rpc = null;
  connectPromise = null;
}

const HOST_READY_TIMEOUT_MS = 30_000;
const PORT_TIMEOUT_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} (timeout ${ms}ms)`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Receive Host MessagePort transferred from preload via window.postMessage. */
function requestHostPort(): Promise<MessagePort> {
  return new Promise((resolve, reject) => {
    if (!window.piBridge) {
      reject(new Error("piBridge not available — not running inside Electron?"));
      return;
    }

    const timer = setTimeout(() => {
      window.removeEventListener("message", onMessage);
      reject(new Error("Timed out waiting for host MessagePort"));
    }, PORT_TIMEOUT_MS);

    const onMessage = (event: MessageEvent) => {
      // Only accept messages from our own window (preload → page)
      if (event.source !== window) return;
      const data = event.data as { channel?: string } | string | null;
      const isPortMsg =
        data === "pi-desktop-host-port" || (typeof data === "object" && data?.channel === "pi-desktop-host-port");
      if (!isPortMsg) return;
      const port = event.ports[0];
      if (!port) return;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(port);
    };

    window.addEventListener("message", onMessage);
    window.piBridge.requestHostPort();
  });
}

async function waitForHostReady(): Promise<void> {
  if (!window.piBridge) {
    throw new Error("piBridge not available — not running inside Electron?");
  }
  let status = await window.piBridge.getHostStatus();
  if (status === "ready") return;
  if (status === "crashed") {
    throw new Error("Agent Host crashed before UI connected");
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`Agent Host not ready (status=${status})`));
    }, HOST_READY_TIMEOUT_MS);

    const off = window.piBridge!.onHostStatus((s) => {
      status = s.status;
      if (s.status === "ready") {
        clearTimeout(timer);
        off();
        resolve();
      } else if (s.status === "crashed") {
        clearTimeout(timer);
        off();
        reject(new Error(s.detail || "Agent Host crashed"));
      }
    });

    // Race: status may flip ready between getHostStatus and subscribe
    void window.piBridge!.getHostStatus().then((s) => {
      if (s === "ready") {
        clearTimeout(timer);
        off();
        resolve();
      } else if (s === "crashed") {
        clearTimeout(timer);
        off();
        reject(new Error("Agent Host crashed"));
      }
    });
  });
}

export async function ensureRpc(): Promise<PiRpc> {
  if (rpc) return rpc;
  if (connectPromise) return connectPromise;

  connectPromise = (async () => {
    if (!window.piBridge) {
      throw new Error("piBridge not available — not running inside Electron?");
    }
    await waitForHostReady();
    const port = await requestHostPort();
    const client = createRpcClient(port);
    await withTimeout(client.call("host.ping"), PING_TIMEOUT_MS, "host.ping failed");
    rpc = client;
    return client;
  })();

  try {
    return await connectPromise;
  } catch (e) {
    connectPromise = null;
    rpc = null;
    throw e;
  }
}

export async function call<M extends ApiMethod>(
  method: M,
  ...args: ApiParams<M> extends void ? [] | [void] : [ApiParams<M>]
): Promise<ApiResult<M>> {
  const client = await ensureRpc();
  return client.call(method, ...(args as never));
}

export async function subscribe<T extends StreamTopic>(
  topic: T,
  key: string,
  on: (ev: Streams[T]) => void,
): Promise<() => void> {
  const client = await ensureRpc();
  return client.subscribe(topic, key, on);
}

// ---------------------------------------------------------------------------
// Domain helpers used by Renderer consumers
// ---------------------------------------------------------------------------

export async function listSessions() {
  return call("sessions.list");
}

export async function getSession(
  id: string,
  includeState?: boolean,
  traceId?: string,
  historyWindow?: ApiParams<"sessions.get">["historyWindow"],
) {
  return call("sessions.get", { id, includeState, traceId, historyWindow });
}

export async function getSessionContext(
  id: string,
  leafId?: string | null,
  historyWindow?: ApiParams<"sessions.context">["historyWindow"],
) {
  return call("sessions.context", { id, leafId, historyWindow });
}

export async function getSessionContextPage(id: string, cursor: string, maxTurns?: number, maxBytes?: number) {
  return call("sessions.contextPage", { id, cursor, maxTurns, maxBytes });
}

export async function getSessionEntryContent(id: string, entryId: string, blockIndex?: number) {
  return call("sessions.entryContent", { id, entryId, blockIndex });
}

export async function getSessionEntryDetails(id: string, entryId: string) {
  return call("sessions.entryDetails", { id, entryId });
}

export async function newAgent(params: ApiParams<"agent.new">) {
  return call("agent.new", params);
}

/** Open transport entry: Host validates the envelope and dispatches the payload. */
export async function agentCommand(sessionId: string, command: AgentCommand) {
  return call("agent.command", { sessionId, command });
}

export async function agentState(sessionId: string) {
  return call("agent.state", { sessionId });
}

export function syncEditorDraft(update: ApiParams<"agent.editorDraft">) {
  return call("agent.editorDraft", update);
}

export async function getCacheWarmingStatus() {
  return call("settings.getCacheWarming");
}

export async function setCacheWarmingMode(mode: "off" | "streaming" | "idle") {
  return call("settings.setCacheWarming", { mode });
}

export async function getWebSearchSettings() {
  return call("settings.getWebSearch");
}

export async function setWebSearchSettings(patch: Partial<WebSearchSettings>) {
  return call("settings.setWebSearch", patch);
}

export async function getAiFeedbackSnapshot() {
  return call("settings.getAiFeedback");
}

export async function setAiFeedbackEnabled(enabled: boolean) {
  return call("settings.setAiFeedback", { enabled });
}

export async function deleteAiFeedback(id: string) {
  return call("settings.deleteAiFeedback", { id });
}

export async function replyAiFeedback(id: string, input: import("@shared/ai-feedback").AiFeedbackReplyInput) {
  return call("settings.replyAiFeedback", { id, ...input });
}

/** Validates the saved configuration, or an unsaved draft key for a given provider, with one real search call. */
export async function testWebSearchSettings(draft?: { apiKeyOverride?: string; providerId?: string }) {
  return call("settings.testWebSearch", draft);
}

export async function listModels(cwd?: string) {
  return call("models.list", cwd ? { cwd } : undefined);
}

export async function listScheduledTasks(projectId: string, cwd: string) {
  return call("scheduledTasks.list", { projectId, cwd });
}

export async function upsertScheduledTask(task: ScheduledTaskDraft) {
  return call("scheduledTasks.upsert", { task });
}

export async function deleteScheduledTask(projectId: string, cwd: string, taskId: string) {
  return call("scheduledTasks.delete", { projectId, cwd, taskId });
}

export async function setScheduledTaskEnabled(projectId: string, cwd: string, taskId: string, enabled: boolean) {
  return call("scheduledTasks.setEnabled", { projectId, cwd, taskId, enabled });
}

export async function runScheduledTaskNow(projectId: string, cwd: string, taskId: string) {
  return call("scheduledTasks.runNow", { projectId, cwd, taskId });
}

export async function subscribeScheduledTasksChanged(on: (ev: Streams["scheduledTasks.changed"]) => void) {
  return subscribe("scheduledTasks.changed", "*", on);
}

export async function refreshModels(cwd: string | undefined, requestId: string) {
  return call("models.refresh", { ...(cwd ? { cwd } : {}), requestId });
}

export async function cancelModelsRefresh(requestId: string) {
  return call("models.refreshCancel", { requestId });
}

export async function getModelPreferences(cwd?: string) {
  return call("models.preferences.get", cwd ? { cwd } : undefined);
}

export async function setDefaultModel(cwd: string | undefined, provider: string, modelId: string) {
  return call("models.default.set", { ...(cwd ? { cwd } : {}), provider, modelId });
}

export async function setThinkingLevelDefault(
  cwd: string | undefined,
  level: string | null,
  target?: { provider: string; modelId: string },
) {
  return call("models.thinkingLevel.set", {
    ...(cwd ? { cwd } : {}),
    ...(target ? { provider: target.provider, modelId: target.modelId } : {}),
    level,
  });
}

export async function fileIndex(root: string, query?: string, hostId?: string) {
  return call("files.index", hostId ? { root, query, hostId } : { root, query });
}

export async function subscribeAgentEvents(sessionId: string, on: (ev: Streams["agent.events"]) => void) {
  return subscribe("agent.events", sessionId, on);
}

export async function subscribeRunning(on: (ev: Streams["agent.running"]) => void) {
  return subscribe("agent.running", "*", on);
}

export async function subscribeSessionsChanged(on: (ev: Streams["sessions.changed"]) => void) {
  return subscribe("sessions.changed", "*", on);
}

/** Fires when a project definition is created locally or synced from a peer. */
export async function subscribeProjectsChanged(on: (ev: Streams["projects.changed"]) => void) {
  return subscribe("projects.changed", "*", on);
}

export async function subscribeAuthLogin(provider: string, on: (ev: Streams["auth.login"]) => void) {
  return subscribe("auth.login", provider, on);
}
