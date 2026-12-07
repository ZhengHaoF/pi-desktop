/**
 * RemoteControlController — owns the in-app RemoteGateway lifecycle for the
 * desktop agent-host process. Config arrives from main via parentPort
 * ("remote:init"/"remote:changed", mirroring the herdr snapshot pattern);
 * status flows back as "remote-status" messages.
 *
 * The gateway never listens: it dials the user-configured relay outbound.
 * Reconnects loop every 3s while enabled (relay restarts, network blips).
 */
import type { RpcServer } from "../../contract/rpc.ts";
import { RemoteGateway, type GatewayState } from "./gateway.ts";
import type {
  PeerDeviceSummary,
  PeerPlaneSecurity,
  RemoteControlConfig,
  RemoteControlStatus,
} from "../../contract/desktop.ts";
import { createRequire } from "node:module";
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { createPeerRequestHandler, type PeerAuditEntry, type PeerRequestHandler } from "../peer/peer-service.ts";
import type { SettingsSyncService } from "../peer/settings-sync.ts";
import { desktopDataRoot } from "../desktop-data-root.ts";

const RECONNECT_INTERVAL_MS = 3_000;
const STATUS_POLL_MS = 2_000;

/**
 * Stable fingerprint of the peer plane. Peer entries, roots and the capability
 * floor are compared order-independently; anything that changes what the
 * gateway may reach forces a rebuild (a live gateway cannot be widened safely
 * in place).
 */
function peerSignature(config: RemoteControlConfig | null | undefined): string {
  const peer = config?.peer;
  if (!peer) return "";
  return JSON.stringify({
    label: peer.label ?? "",
    peers: peer.peers.map((entry) => [entry.hostId, entry.e2eePublicKey, entry.label ?? ""]).sort(),
    roots: [...(peer.roots ?? [])].sort(),
    allow: [peer.allow?.write ?? true, peer.allow?.shell ?? true],
    requireApproval: [peer.requireApproval?.write ?? false, peer.requireApproval?.shell ?? true],
  });
}

/** Human-comparable SHA-256 fingerprint of a raw X25519 public key. */
export function peerKeyFingerprint(publicKey: string): string {
  try {
    const raw = Buffer.from(publicKey, "base64url");
    if (raw.length !== 32) return "";
    return createHash("sha256")
      .update(raw)
      .digest("hex")
      .slice(0, 32)
      .toUpperCase()
      .replace(/(.{4})/g, "$1 ")
      .trim();
  } catch {
    return "";
  }
}

function peerSecurity(config: RemoteControlConfig | null | undefined): PeerPlaneSecurity {
  return {
    allowWrite: config?.peer?.allow?.write !== false,
    allowShell: config?.peer?.allow?.shell !== false,
    requireShellApproval: config?.peer?.requireApproval?.shell !== false,
  };
}

/** Append-only peer audit sink: one JSON object per line under the app data dir. */
export function createPeerAuditSink(file: string = path.join(desktopDataRoot(), "peer-audit.jsonl")) {
  return (entry: PeerAuditEntry): void => {
    try {
      appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      /* audit must never break a tool call */
    }
  };
}

export interface RemoteControlControllerOptions {
  server: Pick<RpcServer, "attachPort" | "detachPort">;
  /** Report a status snapshot upward (parentPort.postMessage in the app). */
  postStatus: (status: RemoteControlStatus) => void;
  /** Diagnostics channel (host forwards to main log). */
  log?: (message: string) => void;
  /** Test hook: inject a WebSocket constructor (defaults to the "ws" module). */
  connectWebSocket?: (url: string) => Promise<import("./gateway.ts").GatewaySocket>;
  /** App-level peer methods (`peer.project.*`), supplied by the agent host. */
  peerExtras?: () => Record<string, (fromHostId: string, params: Record<string, unknown>) => Promise<unknown>>;
  /** Local folders granted by shared projects; merged with the configured roots. */
  peerSharedRoots?: () => readonly string[];
  /** Fires when the peer plane becomes usable (first ready after a (re)build). */
  onPeerPlaneReady?: () => void;
}

type Timer = ReturnType<typeof setInterval>;

export class RemoteControlController {
  private config: RemoteControlConfig | null = null;
  private gateway: RemoteGateway | null = null;
  private lastStatus: RemoteControlStatus | null = null;
  private reconnectTimer: Timer | null = null;
  private statusTimer: Timer | null = null;
  private disposed = false;
  private readonly require: NodeRequire;
  private readonly reconnectMs: number;
  private readonly statusPollMs: number;
  /** Host-side audit for peer calls it serves (JSONL, one line per call). */
  private readonly auditSink: (entry: PeerAuditEntry) => void = createPeerAuditSink();
  /** Current peer request handler; disposed on rebuild to kill running commands. */
  private peerHandler: PeerRequestHandler | null = null;
  /** Manual settings sync over the peer plane (grants + target previews). */
  private settingsSync: SettingsSyncService | null = null;
  /** Whether `onPeerPlaneReady` already fired for the current gateway. */
  private peerReadyNotified = false;

  constructor(
    private readonly options: RemoteControlControllerOptions,
    deps: { require?: NodeRequire; reconnectMs?: number; statusPollMs?: number } = {},
  ) {
    // Resolve relative to this module so the bundled file finds the app's
    // node_modules (standard upward resolution); a bare require would break
    // inside the CJS bundle.
    this.require = deps.require ?? createRequire(import.meta.url);
    this.reconnectMs = deps.reconnectMs ?? RECONNECT_INTERVAL_MS;
    this.statusPollMs = deps.statusPollMs ?? STATUS_POLL_MS;
  }

  /** Apply the latest config from main; starts/stops/recreates as needed. */
  applyConfig(config: RemoteControlConfig): void {
    if (this.disposed) return;
    const relayUrlChanged = this.config?.relayUrl !== config.relayUrl;
    const identityChanged =
      this.config?.hostId !== config.hostId ||
      this.config?.name !== config.name ||
      this.config?.e2eePublicKey !== config.e2eePublicKey ||
      // Peers or exposed roots changed: the running gateway holds stale
      // options, so it must be rebuilt rather than mutated in place.
      peerSignature(this.config) !== peerSignature(config);
    const wasEnabled = this.config?.enabled ?? false;
    this.config = {
      enabled: config.enabled,
      relayUrl: config.relayUrl,
      hostId: config.hostId,
      name: config.name,
      mode: config.mode ?? "lan",
      lanPort: config.lanPort,
      e2eePublicKey: config.e2eePublicKey,
      e2eePrivateKey: config.e2eePrivateKey,
      ...(config.peer ? { peer: config.peer } : {}),
    };
    if (!config.enabled) {
      this.stopReconnect();
      this.peerHandler?.dispose?.();
      this.peerHandler = null;
      this.peerReadyNotified = false;
      this.gateway?.dispose();
      this.gateway = null;
      this.emitStatus("disabled");
      return;
    }
    if (!this.gateway || relayUrlChanged || identityChanged) {
      this.gateway?.dispose();
      this.gateway = this.createGateway(config.relayUrl);
      if (!wasEnabled || relayUrlChanged || identityChanged) this.emitStatus("connecting");
      void this.startGateway();
    } else if (this.gateway.getState() === "stopped") {
      this.emitStatus("connecting");
      void this.startGateway();
    }
    this.ensureStatusPolling();
  }

  get hostId(): string {
    return this.config?.hostId ?? "";
  }

  /** Paired hosts, or null when the peer plane is not configured. */
  peerRouting(): { selfHostId: string; hosts: string[] } | null {
    const peer = this.config?.peer;
    if (!peer || !this.config?.hostId) return null;
    return { selfHostId: this.config.hostId, hosts: peer.peers.map((entry) => entry.hostId) };
  }

  /**
   * Paired hosts with their display labels and live online state. The
   * configured peer list is authoritative for *who* is listed (routing is
   * gated by it); the relay only contributes the online flag. Offline, unpaired
   * and unsupported-relay cases all fall back to `online: false`.
   */
  async peerHosts(): Promise<Array<{ hostId: string; label?: string; online: boolean }>> {
    const peer = this.config?.peer;
    if (!peer) return [];
    const configured = peer.peers.map((entry) => ({
      hostId: entry.hostId,
      ...(entry.label ? { label: entry.label } : {}),
      online: false,
    }));
    const gateway = this.gateway;
    if (!gateway || gateway.getState() !== "ready") return configured;
    try {
      const live = new Map((await gateway.peerDirectory()).map((entry) => [entry.hostId, entry.online] as const));
      return configured.map((entry) => ({ ...entry, online: live.get(entry.hostId) === true }));
    } catch {
      return configured;
    }
  }

  /** Local folders explicitly exposed to peers (not project-derived). */
  peerLocalRoots(): string[] {
    return [...(this.config?.peer?.roots ?? [])];
  }

  /** Configured display labels for paired hosts. */
  peerHostLabels(): Record<string, string> {
    const labels: Record<string, string> = {};
    for (const entry of this.config?.peer?.peers ?? []) {
      if (entry.label) labels[entry.hostId] = entry.label;
    }
    return labels;
  }

  /**
   * Folders a paired host offers for a multi-machine project. The remote host
   * answers from its already-authorized roots only; there is no disk scan here.
   */
  async listPeerProjectRoots(hostId: string): Promise<Array<{ path: string; label?: string }>> {
    const peer = this.config?.peer;
    if (!peer?.peers.some((entry) => entry.hostId === hostId)) {
      throw new Error("That computer is not linked");
    }
    const response = await this.peerRequest(hostId, "peer.project.roots", {}, 15000);
    if (!response.ok) throw new Error(response.error?.message ?? "Could not list folders on that computer");
    const result = response.result as { roots?: unknown } | undefined;
    if (!Array.isArray(result?.roots)) return [];
    return result.roots.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const { path: rootPath, label } = entry as { path?: unknown; label?: unknown };
      if (typeof rootPath !== "string" || !rootPath) return [];
      return [{ path: rootPath, ...(typeof label === "string" && label ? { label } : {}) }];
    });
  }

  /** Session tools route `host` calls through this one gateway connection. */
  peerRequest(hostId: string, method: string, params: Record<string, unknown>, timeoutMs?: number) {
    const gateway = this.gateway;
    if (!gateway) return Promise.reject(new Error("remote control relay is not connected"));
    return gateway.peerRequest(hostId, method, params, timeoutMs);
  }

  /** Manual reconnect (settings card): discard the current gateway and dial fresh now. */
  reconnectNow(): void {
    if (this.disposed || !this.config?.enabled) return;
    this.gateway?.dispose();
    this.gateway = this.createGateway(this.config.relayUrl);
    this.emitStatus("connecting");
    void this.startGateway();
    this.ensureStatusPolling();
  }

  /** Issue a one-time pairing token (desktop QR) via the relay. */
  async createPairingToken(): Promise<{ token: string; expiresAt: number }> {
    const gateway = this.gateway;
    if (!gateway) throw new Error("remote control is disabled");
    const result = await gateway.sendControl("pair.create");
    const token = typeof result.token === "string" ? result.token : "";
    const expiresAt = typeof result.expiresAt === "number" ? result.expiresAt : 0;
    if (!token) throw new Error("relay did not return a pairing token");
    return { token, expiresAt };
  }

  /** Revoke a paired device (immediate: the relay drops its live connection). */
  async revokeDevice(deviceId: string): Promise<boolean> {
    const gateway = this.gateway;
    if (!gateway) throw new Error("remote control is disabled");
    const result = await gateway.sendControl("pair.revoke", { deviceId });
    return result.revoked === true;
  }

  /** Paired devices bound to this host (secrets excluded; online flag per device). */
  async listDevices(): Promise<Array<{ deviceId: string; label?: string; pairedAt: number; online: boolean }>> {
    const gateway = this.gateway;
    if (!gateway) throw new Error("remote control is disabled");
    const result = await gateway.sendControl("pair.devices");
    return Array.isArray(result.devices)
      ? (result.devices as Array<{ deviceId: string; label?: string; pairedAt: number; online: boolean }>)
      : [];
  }

  /** Issue a one-time code another computer can enter to join this peer group. */
  async createPeerPairingCode(): Promise<{ token: string; expiresAt: number }> {
    const gateway = this.gateway;
    if (!gateway) throw new Error("remote control is disabled");
    const result = await gateway.sendControl("peer.pair.create");
    const token = typeof result.token === "string" ? result.token : "";
    const expiresAt = typeof result.expiresAt === "number" ? result.expiresAt : 0;
    if (!token) throw new Error("relay did not return a pairing code");
    return { token, expiresAt };
  }

  /** Redeem a peer pairing code; success binds both hosts on the relay. */
  async submitPeerPairingCode(token: string): Promise<{ ok: boolean; peerHostId?: string; reason?: string }> {
    const gateway = this.gateway;
    if (!gateway) throw new Error("remote control is disabled");
    const result = await gateway.sendControl("peer.pair.submit", {}, { kind: "peer.pair.submit", token });
    return {
      ok: result.ok === true,
      ...(typeof result.peerHostId === "string" && result.peerHostId ? { peerHostId: result.peerHostId } : {}),
      ...(typeof result.reason === "string" && result.reason ? { reason: result.reason } : {}),
    };
  }

  /**
   * Pinned peers plus relay-side candidates that another computer just joined.
   * Configured peers are authoritative for `linked`; the relay only adds online
   * state and freshly bound candidates (which the UI may then pin locally).
   */
  async listPeerDevices(): Promise<{ devices: PeerDeviceSummary[]; security: PeerPlaneSecurity }> {
    const configured = this.config?.peer?.peers ?? [];
    let directory: Array<{
      hostId: string;
      label?: string;
      online: boolean;
      pairedAt?: number;
      e2eePublicKey?: string;
    }> = [];
    const gateway = this.gateway;
    if (gateway && gateway.getState() === "ready") {
      try {
        directory = await gateway.peerDirectory();
      } catch {
        // Pairing UI still lists pinned peers when the relay is offline.
      }
    }
    const live = new Map(directory.map((entry) => [entry.hostId, entry] as const));
    const devices: PeerDeviceSummary[] = configured.map((peer) => {
      const entry = live.get(peer.hostId);
      const label = peer.label ?? entry?.label;
      return {
        hostId: peer.hostId,
        ...(label ? { label } : {}),
        online: entry?.online === true,
        ...(entry?.pairedAt !== undefined ? { pairedAt: entry.pairedAt } : {}),
        fingerprint: peerKeyFingerprint(peer.e2eePublicKey),
        e2eePublicKey: peer.e2eePublicKey,
        linked: true,
      };
    });
    const linkedIds = new Set(configured.map((peer) => peer.hostId));
    for (const entry of directory) {
      if (linkedIds.has(entry.hostId) || !entry.e2eePublicKey) continue;
      devices.push({
        hostId: entry.hostId,
        ...(entry.label ? { label: entry.label } : {}),
        online: entry.online,
        ...(entry.pairedAt !== undefined ? { pairedAt: entry.pairedAt } : {}),
        fingerprint: peerKeyFingerprint(entry.e2eePublicKey),
        e2eePublicKey: entry.e2eePublicKey,
        linked: false,
      });
    }
    return { devices, security: peerSecurity(this.config) };
  }

  /** Drop the relay binding; local pinned keys are removed by main separately. */
  async revokePeerHost(hostId: string): Promise<boolean> {
    const gateway = this.gateway;
    if (!gateway) throw new Error("remote control is disabled");
    const result = await gateway.sendControl("peer.pair.revoke", {}, { kind: "peer.pair.revoke", peerHostId: hostId });
    return result.revoked === true;
  }

  /**
   * Settings sync is optional: the app wires it in after construction so it can
   * use this controller's live peer request function.
   */
  attachSettingsSync(service: SettingsSyncService): void {
    this.settingsSync = service;
  }

  /** Source side: open a five-minute read window for one linked host. */
  authorizeSettingsExport(hostId: string, ttlMs?: number): { expiresAt: number } {
    if (!this.settingsSync) throw new Error("settings sync is unavailable");
    return this.settingsSync.authorize(hostId, ttlMs);
  }

  /** Target side: pull and keep a sanitized preview in host memory. */
  pullSettings(hostId: string, categories: unknown, includeSecrets: unknown) {
    if (!this.settingsSync) return Promise.reject(new Error("settings sync is unavailable"));
    return this.settingsSync.pull(hostId, categories, includeSecrets);
  }

  /** Target side: apply one preview. Secrets never cross the renderer boundary. */
  applySettings(previewId: unknown) {
    if (!this.settingsSync) return Promise.reject(new Error("settings sync is unavailable"));
    return this.settingsSync.apply(previewId);
  }

  isPeer(hostId: string): boolean {
    return this.config?.peer?.peers.some((entry) => entry.hostId === hostId) === true;
  }

  dispose(): void {
    this.disposed = true;
    this.stopReconnect();
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
    this.peerHandler?.dispose?.();
    this.peerHandler = null;
    this.settingsSync?.dispose();
    this.settingsSync = null;
    this.gateway?.dispose();
    this.gateway = null;
  }

  private notifyPeerReady(): void {
    if (this.peerReadyNotified || !this.peerHandler) return;
    this.peerReadyNotified = true;
    try {
      this.options.onPeerPlaneReady?.();
    } catch (error) {
      this.options.log?.(`peer-ready hook failed: ${String(error)}`);
    }
  }

  /** Force the host role on the configured endpoint (users paste a bare URL). */
  private hostRelayUrl(relayUrl: string): string {
    try {
      const url = new URL(relayUrl);
      url.searchParams.set("role", "host");
      return url.toString();
    } catch {
      return relayUrl;
    }
  }

  private createGateway(relayUrl: string): RemoteGateway {
    const WebSocket = this.require("ws") as new (url: string) => import("./gateway.ts").GatewaySocket;
    const e2ee =
      this.config?.e2eePublicKey && this.config?.e2eePrivateKey
        ? { publicKey: this.config.e2eePublicKey, privateKey: this.config.e2eePrivateKey }
        : undefined;
    this.options.log?.(
      `creating gateway hostId=${this.config?.hostId ?? "(none)"} label=${this.config?.name ?? "(none)"} e2ee=${e2ee ? "on" : "off"}`,
    );
    const peerConfig = this.config?.peer;
    const peerLabel = peerConfig?.label ?? this.config?.name;
    // Peer handlers hold live child processes: every rebuild/dispose must kill
    // them, otherwise "unpair" would leave a remote command running.
    this.peerHandler?.dispose?.();
    this.peerHandler = null;
    this.peerReadyNotified = false;
    const extras = this.options.peerExtras?.();
    const peerHandler =
      peerConfig && this.config?.hostId
        ? createPeerRequestHandler({
            hostId: this.config.hostId,
            ...(peerLabel ? { label: peerLabel } : {}),
            roots: peerConfig.roots ?? [],
            ...(this.options.peerSharedRoots ? { sharedRoots: this.options.peerSharedRoots } : {}),
            ...(extras && Object.keys(extras).length ? { extras } : {}),
            ...(peerConfig.allow ? { allow: peerConfig.allow } : {}),
            ...(peerConfig.requireApproval ? { requireApproval: peerConfig.requireApproval } : {}),
            audit: this.auditSink,
          })
        : null;
    this.peerHandler = peerHandler;
    const peer =
      peerConfig && this.config?.hostId && peerHandler
        ? {
            selfHostId: this.config.hostId,
            isPeer: (hostId: string) => peerConfig.peers.some((entry) => entry.hostId === hostId),
            peerKeys: Object.fromEntries(peerConfig.peers.map((entry) => [entry.hostId, entry.e2eePublicKey])),
            onRequest: peerHandler,
          }
        : undefined;
    this.options.log?.(`peer plane ${peer ? `on peers=${peerConfig?.peers.length ?? 0}` : "off"}`);
    return new RemoteGateway(this.options.server, {
      relayUrl: this.hostRelayUrl(relayUrl),
      hostId: this.config?.hostId,
      hostLabel: this.config?.name,
      ...(e2ee ? { e2ee } : {}),
      ...(peer ? { peer } : {}),
      connectWebSocket: (url) => Promise.resolve(new WebSocket(url)),
    });
  }

  private async startGateway(): Promise<void> {
    const gateway = this.gateway;
    if (!gateway || this.disposed) return;
    try {
      await gateway.start();
    } catch (err) {
      this.emitStatus("stopped", err instanceof Error ? err.message : String(err));
    }
  }

  private ensureStatusPolling(): void {
    if (this.statusTimer || this.disposed) return;
    this.statusTimer = setInterval(() => {
      if (this.disposed) return;
      const gateway = this.gateway;
      const state: GatewayState | "disabled" = this.config?.enabled ? (gateway?.getState() ?? "stopped") : "disabled";
      if (this.config?.enabled && gateway && state === "stopped") {
        this.scheduleReconnect();
      }
      // Peer traffic is only possible once the relay reports ready; a reconnect
      // re-arms the hook so project sync can re-run after a network blip.
      if (state === "ready") this.notifyPeerReady();
      else this.peerReadyNotified = false;
      this.emitStatus(state === "disabled" ? "disabled" : state);
    }, this.statusPollMs);
    if (typeof this.statusTimer.unref === "function") this.statusTimer.unref();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.disposed || !this.config?.enabled) return;
    this.reconnectTimer = setInterval(() => {
      if (this.disposed || !this.config?.enabled) {
        this.stopReconnect();
        return;
      }
      const state = this.gateway?.getState() ?? "stopped";
      if (state === "stopped") void this.startGateway();
    }, this.reconnectMs);
    if (typeof this.reconnectTimer.unref === "function") this.reconnectTimer.unref();
  }

  private stopReconnect(): void {
    if (this.reconnectTimer) clearInterval(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private emitStatus(state: RemoteControlStatus["state"], lastError?: string): void {
    const status: RemoteControlStatus = {
      state,
      relayUrl: this.config?.relayUrl ?? "",
      ...(lastError ? { lastError } : {}),
    };
    // Only push on change to keep the parentPort quiet.
    const prev = this.lastStatus;
    if (
      prev &&
      prev.state === status.state &&
      prev.relayUrl === status.relayUrl &&
      prev.lastError === status.lastError
    ) {
      return;
    }
    this.lastStatus = status;
    try {
      this.options.postStatus(status);
    } catch {
      /* parentPort delivery is best-effort */
    }
  }
}
