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
 *   quit
 */
import { createInterface } from "node:readline";
import { createRpcServer } from "../src/contract/rpc.ts";
import { createPeerRequestHandler } from "../src/agent-host/peer/peer-service.ts";
import { RemoteGateway } from "../src/agent-host/remote/gateway.ts";
import { PEER_SHELL_REQUEST_TIMEOUT_MS } from "../src/agent-host/peer/policy.ts";
import type { PeerPlaneConfig } from "../src/contract/desktop.ts";

interface ProbeConfig {
  relayUrl: string;
  hostId: string;
  name?: string;
  e2eePublicKey?: string;
  e2eePrivateKey?: string;
  peer?: PeerPlaneConfig;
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
          }),
        },
      }
    : {}),
  log: (line) => emit({ event: "log", line }),
});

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
    emit({ event: "command-error", command, message: `unknown command: ${trimmed}` });
    return true;
  } catch (err) {
    emit({ event: "command-error", command, message: err instanceof Error ? err.message : String(err) });
    return true;
  }
}

await gateway.start();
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
