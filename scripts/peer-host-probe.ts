/**
 * Peer-plane probe: exactly one host per process.
 *
 * Used by `src/agent-host/peer/peer-link-e2e.test.mjs` to put two real hosts on
 * a real relay, and usable by hand for two-machine verification:
 *
 *   # each machine, with its own config file
 *   set PEER_PROBE_CONFIG=<json>            (PowerShell: $env:PEER_PROBE_CONFIG=...)
 *   node --experimental-strip-types scripts/peer-host-probe.ts
 *
 * stdin: one command per line. stdout: one JSON event per line.
 *   state | pair-create | pair-submit <token> | peers
 *   read <peerHostId> <absolute path> [timeoutMs] | ping <peerHostId>
 *   write <peerHostId> <absolute path> <base64 content>
 *   shell <peerHostId> <bash|powershell> <cwd|-> <command...>
 *   abort <peerHostId> <requestId> | audit <peerHostId> [limit]
 *   mirror-list <peerHostId> | mirror-pull <peerHostId> <sessionId> <offset> <maxBytes>
 *   mirror-changed <peerHostId> <sessionId> <projectId> <size>
 *   mirror-reconcile | mirror-snapshot | mirror-cat <sessionId>
 *   mirror-append <sessionId> <base64> | mirror-announce <peerHostId> <sessionId>
 *   writer-acquire <sessionId> [force] | writer-release <sessionId> | writer-state <sessionId>
 *   origin-cat <sessionId>
 *   quit
 */
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRpcServer } from "../src/contract/rpc.ts";
import { createPeerRequestHandler } from "../src/agent-host/peer/peer-service.ts";
import { createSessionHistoryService } from "../src/agent-host/peer/session-history.ts";
import { createSessionSync } from "../src/agent-host/peer/session-sync.ts";
import { createSessionWriter } from "../src/agent-host/peer/session-writer.ts";
import { meshReplicaPath, readMeshIndex, writerAuditPath } from "../src/agent-host/mesh-session-store.ts";
import type { PeerRoutedResponse } from "../src/agent-host/peer/peer-router.ts";
import { RemoteGateway } from "../src/agent-host/remote/gateway.ts";
import { PEER_SHELL_REQUEST_TIMEOUT_MS } from "../src/agent-host/peer/policy.ts";
import type { PeerPlaneConfig } from "../src/contract/desktop.ts";

/** Probe-only fake session history so the e2e can exercise peer.session.* over
 *  a real relay without a full pi session store. Content parsing is unit-tested. */
interface ProbeSessionHistory {
  projects: Array<{ id: string; shared?: boolean }>;
  sessions: Array<{
    id: string;
    projectId: string;
    name?: string;
    created: string;
    modified: string;
    messageCount: number;
    firstMessage: string;
    parentSessionId?: string;
    messages: Array<{ role: string; content: unknown }>;
  }>;
}

interface ProbeConfig {
  relayUrl: string;
  hostId: string;
  name?: string;
  e2eePublicKey?: string;
  e2eePrivateKey?: string;
  peer?: PeerPlaneConfig & { sessionHistory?: ProbeSessionHistory };
}

function emit(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function loadConfig(): ProbeConfig {
  const raw = process.env.PEER_PROBE_CONFIG;
  if (!raw) throw new Error("PEER_PROBE_CONFIG is required");
  return JSON.parse(raw) as ProbeConfig;
}

const config = loadConfig();
const rpc = createRpcServer();
rpc.handle({ "system.runningCount": () => ({ count: 0, sessionIds: [] }) });

const peerConfig = config.peer;
const sessionHistoryConfig = peerConfig?.sessionHistory;
const peerExtras: Record<string, (fromHostId: string, params: Record<string, unknown>) => Promise<unknown>> = {};
if (sessionHistoryConfig) {
  const history = createSessionHistoryService({
    allowSessionHistory: () => peerConfig?.allow?.sessionHistory !== false,
    getProject: async (id) => (sessionHistoryConfig.projects.find((project) => project.id === id) ?? null) as never,
    listSessions: async () =>
      sessionHistoryConfig.sessions.map((session) => ({
        path: `probe:${session.id}`,
        cwd: "/",
        id: session.id,
        projectId: session.projectId,
        ...(session.name ? { name: session.name } : {}),
        created: session.created,
        modified: session.modified,
        messageCount: session.messageCount,
        firstMessage: session.firstMessage,
        ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      })) as never,
    resolveSessionPath: async (id) =>
      sessionHistoryConfig.sessions.some((session) => session.id === id) ? `probe:${id}` : null,
    readContextMessages: (filePath) =>
      (sessionHistoryConfig.sessions.find((session) => `probe:${session.id}` === filePath)?.messages ?? []) as Array<{
        role: string;
        content: unknown;
      }>,
  });
  Object.assign(peerExtras, history.extras);
}
// Mirror read path: materialize the fake sessions as real JSONL so
// peer.session.mirrorPull serves actual bytes; replicas land in the probe's
// own PI_DESKTOP_USER_DATA (set by the e2e harness).
let peerRequestFn: (
  hostId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<PeerRoutedResponse> = async () => ({
  ok: false,
  error: { code: "PROBE", message: "gateway not ready" },
});
const sessionFiles = new Map<string, string>();
let sessionSync: ReturnType<typeof createSessionSync> | null = null;
let sessionWriter: ReturnType<typeof createSessionWriter> | null = null;
if (peerConfig) {
  const sessionsDir = mkdtempSync(path.join(tmpdir(), "peer-probe-sessions-"));
  for (const session of sessionHistoryConfig?.sessions ?? []) {
    const file = path.join(sessionsDir, `${session.id}.jsonl`);
    const lines = [
      JSON.stringify({ type: "session", id: session.id, cwd: "/", version: 3 }),
      ...session.messages.map((message) => JSON.stringify(message)),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
    sessionFiles.set(session.id, file);
  }
  sessionSync = createSessionSync({
    hosts: () => peerConfig.peers.map((entry) => entry.hostId),
    request: (hostId, method, params, timeoutMs) => peerRequestFn(hostId, method, params, timeoutMs),
    listSessions: async () =>
      (sessionHistoryConfig?.sessions ?? []).map((session) => ({
        path: sessionFiles.get(session.id) ?? "",
        cwd: "/",
        id: session.id,
        projectId: session.projectId,
        ...(session.name ? { name: session.name } : {}),
        created: session.created,
        modified: session.modified,
        messageCount: session.messageCount,
        firstMessage: session.firstMessage,
      })) as never,
    resolveSessionPath: async (id) => sessionFiles.get(id) ?? null,
    isSharedProject: async (id) =>
      (sessionHistoryConfig?.projects ?? []).some((project) => project.id === id && project.shared === true),
    allowSessionHistory: () => peerConfig.allow?.sessionHistory !== false,
    onChange: () => {},
    pollIntervalMs: 60_000,
  });
  Object.assign(peerExtras, sessionSync.extras);
  const copyPath = (id: string): string | null => {
    const origin = sessionFiles.get(id);
    if (origin) return origin;
    const replica = meshReplicaPath(id);
    return existsSync(replica) ? replica : null;
  };
  sessionWriter = createSessionWriter({
    selfHostId: () => config.hostId,
    hosts: () => peerConfig.peers.map((entry) => entry.hostId),
    request: (hostId, method, params, timeoutMs) => peerRequestFn(hostId, method, params, timeoutMs),
    sessionSize: async (id) => {
      const file = copyPath(id);
      if (!file) return null;
      try {
        return statSync(file).size;
      } catch {
        return null;
      }
    },
    sessionPath: async (id) => copyPath(id),
    sessionProjectId: async (id) =>
      (sessionHistoryConfig?.sessions ?? []).find((session) => session.id === id)?.projectId ??
      readMeshIndex().find((entry) => entry.sessionId === id)?.projectId ??
      null,
    isSharedProject: async (id) =>
      (sessionHistoryConfig?.projects ?? []).some((project) => project.id === id && project.shared === true),
    allowSessionWrite: () => peerConfig.allow?.sessionWrite !== false,
    catchUp: (id, hostId) => sessionSync?.pullTo(hostId, id) ?? Promise.resolve(),
    announce: (id, hostId, size) => sessionSync?.announceTo(hostId, id, size) ?? Promise.resolve(),
    onChange: () => {},
    heartbeatMs: 60_000,
  });
  Object.assign(peerExtras, sessionWriter.extras);
}
const gateway = new RemoteGateway(rpc, {
  relayUrl: `${config.relayUrl}${config.relayUrl.includes("?") ? "&" : "?"}role=host`,
  hostId: config.hostId,
  ...(config.name ? { hostLabel: config.name } : {}),
  ...(config.e2eePublicKey && config.e2eePrivateKey
    ? { e2ee: { publicKey: config.e2eePublicKey, privateKey: config.e2eePrivateKey } }
    : {}),
  ...(peerConfig
    ? {
        peer: {
          selfHostId: config.hostId,
          isPeer: (hostId: string) => peerConfig.peers.some((entry) => entry.hostId === hostId),
          peerKeys: Object.fromEntries(peerConfig.peers.map((entry) => [entry.hostId, entry.e2eePublicKey])),
          onRequest: createPeerRequestHandler({
            hostId: config.hostId,
            ...(config.name ? { label: config.name } : {}),
            roots: peerConfig.roots,
            ...(peerConfig.allow ? { allow: peerConfig.allow } : {}),
            ...(peerConfig.requireApproval ? { requireApproval: peerConfig.requireApproval } : {}),
            extras: peerExtras,
          }),
        },
      }
    : {}),
  log: (line) => emit({ event: "log", line }),
});
peerRequestFn = (hostId, method, params, timeoutMs) => gateway.peerRequest(hostId, method, params, timeoutMs);

/** Monotonic id per probe shell run; `abort <peer> probe-N` addresses it. */
let shellSeq = 0;
/** Remembered approval ticket (`approve <ticket>`) for the next mutating call. */
let approvalTicket: string | undefined;

async function handle(line: string): Promise<boolean> {
  const trimmed = line.trim();
  if (!trimmed) return true;
  const [command] = trimmed.split(" ");
  try {
    if (command === "quit") return false;
    if (command === "state") {
      emit({ event: "state", state: gateway.getState() });
      return true;
    }
    if (command === "peers") {
      emit({ event: "peers", hosts: gateway.peerHosts() });
      return true;
    }
    if (command === "pair-create") {
      emit({ event: "pair-create", result: await gateway.sendControl("peer.pair.create") });
      return true;
    }
    if (command === "pair-submit") {
      const token = trimmed.slice("pair-submit".length).trim();
      const result = await gateway.sendControl("peer.pair.submit", {}, { kind: "peer.pair.submit", token });
      emit({ event: "pair-submit", result });
      return true;
    }
    const writeMatch = /^write\s+(\S+)\s+(.+?)\s+(\S+)$/.exec(trimmed);
    if (writeMatch) {
      const content = Buffer.from(writeMatch[3] as string, "base64").toString("utf8");
      const response = await gateway.peerRequest(writeMatch[1] as string, "peer.fs.write", {
        path: writeMatch[2] as string,
        content,
        ...(approvalTicket ? { approval: { ticket: approvalTicket } } : {}),
      });
      emit({ event: "write", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const shellMatch = /^shell\s+(\S+)\s+(bash|powershell)\s+(\S+)\s+(.+)$/.exec(trimmed);
    if (shellMatch) {
      shellSeq += 1;
      const requestId = `probe-${shellSeq}`;
      const cwd = (shellMatch[3] as string) === "-" ? undefined : (shellMatch[3] as string);
      const response = await gateway.peerRequest(
        shellMatch[1] as string,
        "peer.shell.exec",
        {
          command: shellMatch[4] as string,
          shell: shellMatch[2],
          ...(cwd ? { cwd } : {}),
          requestId,
          ...(approvalTicket ? { approval: { ticket: approvalTicket } } : {}),
        },
        PEER_SHELL_REQUEST_TIMEOUT_MS,
      );
      emit({ event: "shell", ok: response.ok === true, result: response.result, error: response.error, requestId });
      return true;
    }
    const abortMatch = /^abort\s+(\S+)\s+(\S+)$/.exec(trimmed);
    if (abortMatch) {
      const response = await gateway.peerRequest(abortMatch[1] as string, "peer.shell.abort", {
        requestId: abortMatch[2] as string,
      });
      emit({ event: "abort", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const auditMatch = /^audit\s+(\S+)(?:\s+(\d+))?$/.exec(trimmed);
    if (auditMatch) {
      const response = await gateway.peerRequest(auditMatch[1] as string, "peer.audit.list", {
        ...(auditMatch[2] ? { limit: Number(auditMatch[2]) } : {}),
      });
      emit({ event: "audit", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    // `approve <ticket>` remembers a ticket for the next write/shell probe command.
    const approveMatch = /^approve\s+(\S+)$/.exec(trimmed);
    if (approveMatch) {
      approvalTicket = approveMatch[1] as string;
      emit({ event: "approve", ticket: approvalTicket });
      return true;
    }
    const match = /^(\S+)\s+(\S+)\s+(.*)$/.exec(trimmed);
    if (match && match[1] === "read") {
      const peerHostId = match[2] as string;
      const rest = (match[3] as string).trim();
      const withTimeout = /^(.+?)\s+(\d+)$/.exec(rest);
      const target = (withTimeout ? withTimeout[1] : rest)?.trim();
      const timeoutMs = withTimeout ? Number(withTimeout[2]) : undefined;
      const response = await gateway.peerRequest(peerHostId, "peer.fs.read", { path: target }, timeoutMs);
      emit({ event: "read", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const triple = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)$/.exec(trimmed);
    if (triple && triple[1] === "grep") {
      const response = await gateway.peerRequest(triple[2] as string, "peer.fs.grep", {
        path: triple[3],
        pattern: triple[4],
      });
      emit({ event: "grep", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    if (triple && triple[1] === "find") {
      const response = await gateway.peerRequest(triple[2] as string, "peer.fs.find", {
        path: triple[3],
        pattern: triple[4],
      });
      emit({ event: "find", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const pair = /^(\S+)\s+(\S+)\s+(\S+)$/.exec(trimmed);
    if (pair && pair[1] === "ls") {
      const response = await gateway.peerRequest(pair[2] as string, "peer.fs.list", { path: pair[3] });
      emit({ event: "ls", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    if (match && match[1] === "ping") {
      const response = await gateway.peerRequest(match[2] as string, "peer.ping", {});
      emit({ event: "ping", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const gitStatus = /^git-status\s+(\S+)\s+(.+)$/.exec(trimmed);
    if (gitStatus) {
      const response = await gateway.peerRequest(gitStatus[1] as string, "peer.git.status", { path: gitStatus[2] });
      emit({ event: "git-status", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const gitDiff = /^git-diff\s+(\S+)\s+(.+)$/.exec(trimmed);
    if (gitDiff) {
      const response = await gateway.peerRequest(gitDiff[1] as string, "peer.git.diff", { path: gitDiff[2] });
      emit({ event: "git-diff", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const readBinary = /^read-binary\s+(\S+)\s+(.+?)\s+(\d+)\s+(\d+)$/.exec(trimmed);
    if (readBinary) {
      const response = await gateway.peerRequest(readBinary[1] as string, "peer.fs.readBinary", {
        path: readBinary[2],
        offset: Number(readBinary[3]),
        length: Number(readBinary[4]),
      });
      emit({ event: "read-binary", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const sessionList = /^session-list\s+(\S+)\s+(\S+)$/.exec(trimmed);
    if (sessionList) {
      const response = await gateway.peerRequest(sessionList[1] as string, "peer.session.list", {
        projectId: sessionList[2],
      });
      emit({ event: "session-list", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const sessionContext = /^session-context\s+(\S+)\s+(\S+)(?:\s+(\S+))?$/.exec(trimmed);
    if (sessionContext) {
      const response = await gateway.peerRequest(sessionContext[1] as string, "peer.session.context", {
        sessionId: sessionContext[2],
        ...(sessionContext[3] ? { cursor: sessionContext[3] } : {}),
      });
      emit({ event: "session-context", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const sessionSummary = /^session-summary\s+(\S+)\s+(\S+)$/.exec(trimmed);
    if (sessionSummary) {
      const response = await gateway.peerRequest(sessionSummary[1] as string, "peer.session.summary", {
        sessionId: sessionSummary[2],
      });
      emit({ event: "session-summary", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const mirrorList = /^mirror-list\s+(\S+)$/.exec(trimmed);
    if (mirrorList) {
      const response = await gateway.peerRequest(mirrorList[1] as string, "peer.session.mirrorList", {});
      emit({ event: "mirror-list", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const mirrorPull = /^mirror-pull\s+(\S+)\s+(\S+)\s+(\d+)\s+(\d+)$/.exec(trimmed);
    if (mirrorPull) {
      const response = await gateway.peerRequest(mirrorPull[1] as string, "peer.session.mirrorPull", {
        sessionId: mirrorPull[2],
        offset: Number(mirrorPull[3]),
        maxBytes: Number(mirrorPull[4]),
      });
      emit({ event: "mirror-pull", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    const mirrorChanged = /^mirror-changed\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)$/.exec(trimmed);
    if (mirrorChanged) {
      const response = await gateway.peerRequest(mirrorChanged[1] as string, "peer.session.mirrorChanged", {
        sessionId: mirrorChanged[2],
        projectId: mirrorChanged[3],
        size: Number(mirrorChanged[4]),
      });
      emit({ event: "mirror-changed", ok: response.ok === true, result: response.result, error: response.error });
      return true;
    }
    if (command === "mirror-reconcile") {
      await sessionSync?.reconcile();
      emit({ event: "mirror-reconcile", sessions: sessionSync?.snapshot() ?? [] });
      return true;
    }
    if (command === "mirror-snapshot") {
      emit({ event: "mirror-snapshot", sessions: sessionSync?.snapshot() ?? [] });
      return true;
    }
    const mirrorCat = /^mirror-cat\s+(\S+)$/.exec(trimmed);
    if (mirrorCat) {
      try {
        emit({ event: "mirror-cat", ok: true, content: readFileSync(meshReplicaPath(mirrorCat[1] as string), "utf8") });
      } catch (err) {
        emit({ event: "mirror-cat", ok: false, message: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    const mirrorAppend = /^mirror-append\s+(\S+)\s+(\S+)$/.exec(trimmed);
    if (mirrorAppend) {
      const file = sessionFiles.get(mirrorAppend[1] as string);
      if (!file) {
        emit({ event: "mirror-append", ok: false, message: "unknown session" });
      } else {
        appendFileSync(file, Buffer.from(mirrorAppend[2] as string, "base64"));
        emit({ event: "mirror-append", ok: true, size: statSync(file).size });
      }
      return true;
    }
    const mirrorAnnounce = /^mirror-announce\s+(\S+)\s+(\S+)$/.exec(trimmed);
    if (mirrorAnnounce) {
      const sessionId = mirrorAnnounce[2] as string;
      const file = sessionFiles.get(sessionId);
      const meta = (sessionHistoryConfig?.sessions ?? []).find((session) => session.id === sessionId);
      if (!file || !meta) {
        emit({ event: "mirror-announce", ok: false, message: "unknown session" });
      } else {
        const response = await gateway.peerRequest(mirrorAnnounce[1] as string, "peer.session.mirrorChanged", {
          sessionId,
          projectId: meta.projectId,
          size: statSync(file).size,
          modified: meta.modified,
        });
        emit({ event: "mirror-announce", ok: response.ok === true, result: response.result, error: response.error });
      }
      return true;
    }
    const writerAcquire = /^writer-acquire\s+(\S+)(?:\s+(force))?$/.exec(trimmed);
    if (writerAcquire) {
      try {
        const result = await sessionWriter?.acquireLocal(writerAcquire[1] as string, {
          force: writerAcquire[2] === "force",
        });
        emit({ event: "writer-acquire", result: result ?? { granted: false, reason: "offline" } });
      } catch (err) {
        emit({
          event: "writer-acquire",
          result: { granted: false, reason: "error" },
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return true;
    }
    const writerRelease = /^writer-release\s+(\S+)$/.exec(trimmed);
    if (writerRelease) {
      await sessionWriter?.releaseLocal(writerRelease[1] as string);
      emit({ event: "writer-release", result: { ok: true } });
      return true;
    }
    const writerState = /^writer-state\s+(\S+)$/.exec(trimmed);
    if (writerState) {
      emit({ event: "writer-state", result: await sessionWriter?.getState(writerState[1] as string) });
      return true;
    }
    const originCat = /^origin-cat\s+(\S+)$/.exec(trimmed);
    if (originCat) {
      const file = sessionFiles.get(originCat[1] as string);
      if (!file) emit({ event: "origin-cat", ok: false, message: "unknown session" });
      else emit({ event: "origin-cat", ok: true, content: readFileSync(file, "utf8") });
      return true;
    }
    if (command === "audit-cat") {
      const file = writerAuditPath();
      if (!existsSync(file)) emit({ event: "audit-cat", ok: false, message: "missing audit file" });
      else emit({ event: "audit-cat", ok: true, content: readFileSync(file, "utf8") });
      return true;
    }
    emit({ event: "command-error", command, message: `unknown command: ${trimmed}` });
    return true;
  } catch (err) {
    emit({ event: "command-error", command, message: err instanceof Error ? err.message : String(err) });
    return true;
  }
}

await gateway.start();
const deadline = Date.now() + 5_000;
while (gateway.getState() === "connecting" && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 15));
}
if (gateway.getState() !== "ready") {
  throw new Error(`gateway did not reach ready state (${gateway.getState()})`);
}
emit({ event: "ready", hostId: config.hostId, peerPlane: Boolean(peerConfig), peers: gateway.peerHosts() });

const input = createInterface({ input: process.stdin });
let chain: Promise<void> = Promise.resolve();
input.on("line", (line) => {
  chain = chain.then(async () => {
    const keepGoing = await handle(line);
    if (!keepGoing) {
      gateway.stop();
      input.close();
      process.exit(0);
    }
  });
});
input.on("close", () => {
  gateway.stop();
});
