import { Component, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { QRCodeSVG } from "@rc-component/qrcode";
import { call } from "@/lib/api-client";
import { useI18n } from "@/i18n";
import type { LanAddress, RemoteControlConfig, RemoteControlStatus, RelayServiceStatus } from "@contract/desktop";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { StatusDot } from "@/components/ui/StatusDot";
import { DEFAULT_RELAY_URL, OfficialAccountPanel } from "./OfficialAccountPanel";

const DEFAULT_PORT = 8788;

type DraftMode = "official" | "lan" | "custom";

type Draft = {
  enabled: boolean;
  mode: DraftMode;
  relayUrl: string;
  lanPort: number;
  name: string;
};

type PairedPhoneDevice = {
  deviceId: string;
  label?: string;
  pairedAt: number;
  online: boolean;
};

function toDraft(config: RemoteControlConfig | null): Draft {
  return {
    enabled: config?.enabled ?? false,
    mode: config?.mode ?? "lan",
    relayUrl: config?.relayUrl ?? DEFAULT_RELAY_URL,
    lanPort: config?.lanPort ?? DEFAULT_PORT,
    name: config?.name ?? "",
  };
}

class OptionalQr extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/**
 * QR rendered via @rc-component/qrcode SVG (no canvas/pngjs) so it works
 * inside the sandboxed renderer and stays crisp at any size.
 */
function QrCode({ value, size = 132 }: { value: string; size?: number }) {
  return (
    <OptionalQr>
      <QRCodeSVG value={value} size={size} level="M" bgColor="#fff" fgColor="#111" />
    </OptionalQr>
  );
}

/**
 * Shared Relay configuration, connection status, and phone pairing state for
 * Settings → Devices so switching between Phone and Computers keeps live state.
 */
export function useRemoteControlState() {
  const { t } = useI18n();
  const [config, setConfig] = useState<RemoteControlConfig | null>(null);
  const [draft, setDraft] = useState<Draft>(() => toDraft(null));
  const [remoteStatus, setRemoteStatus] = useState<RemoteControlStatus | null>(null);
  const [relayStatus, setRelayStatus] = useState<RelayServiceStatus | null>(null);
  const [lanAddresses, setLanAddresses] = useState<LanAddress[]>([]);
  const [selectedUrl, setSelectedUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [pairing, setPairing] = useState<{ token: string; expiresAt: number } | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState("");
  const [devices, setDevices] = useState<PairedPhoneDevice[]>([]);
  const [reconnecting, setReconnecting] = useState(false);

  const loadLanAddresses = useCallback(async () => {
    try {
      setLanAddresses(await window.piBridge.listLanAddresses());
    } catch {
      setLanAddresses([]);
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    void window.piBridge.getUiState().then((state) => {
      if (disposed) return;
      const rc = state.remoteControl ?? null;
      setConfig(rc);
      setDraft(toDraft(rc));
    });
    void window.piBridge.getRemoteStatus().then((status) => {
      if (!disposed) setRemoteStatus(status);
    });
    void window.piBridge.getRelayServiceStatus().then((status) => {
      if (!disposed) setRelayStatus(status);
    });
    void loadLanAddresses();
    const unsubRemote = window.piBridge.onRemoteStatus((status) => {
      if (disposed) return;
      setRemoteStatus(status);
      // 托盘/其他入口可能改总开关；state=disabled 即关闭，镜像到本地草稿。
      const enabled = status.state !== "disabled";
      setDraft((d) => (d.enabled === enabled ? d : { ...d, enabled }));
    });
    const unsubRelay = window.piBridge.onRelayServiceStatus((status) => {
      if (!disposed) setRelayStatus(status);
    });
    return () => {
      disposed = true;
      unsubRemote();
      unsubRelay();
    };
  }, [loadLanAddresses]);

  const save = useCallback(
    async (next: Draft) => {
      setSaving(true);
      setError("");
      try {
        const isLan = next.mode === "lan";
        const payload: RemoteControlConfig = {
          enabled: next.enabled,
          mode: next.mode,
          relayUrl: isLan ? `ws://127.0.0.1:${next.lanPort}/ws` : next.relayUrl.trim(),
          lanPort: next.lanPort,
          name: next.name.trim() || undefined,
          hostId: config?.hostId,
        };
        await window.piBridge.setUiState({ remoteControl: payload });
        setConfig(payload);
        setDraft({ ...next, relayUrl: payload.relayUrl });
        // Port may have changed → LAN URLs change with it.
        void loadLanAddresses();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [config?.hostId, loadLanAddresses],
  );

  const copy = useCallback((text: string, key: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(key);
      window.setTimeout(() => setCopied(null), 1500);
    });
  }, []);

  // 手动重连：main 会拉起内置 relay（lan 模式）并让 gateway 立即重拨。
  // 状态翻转经 onRemoteStatus 推送回来；这里短暂保持 busy 让点击有反馈。
  const reconnect = useCallback(() => {
    if (reconnecting || !draft.enabled) return;
    setReconnecting(true);
    void window.piBridge.reconnectRemote().finally(() => {
      window.setTimeout(() => setReconnecting(false), 1500);
    });
  }, [reconnecting, draft.enabled]);

  const loadDevices = useCallback(async (opts?: { quiet?: boolean }) => {
    try {
      const result = await call("remote.pair.devices");
      setDevices(result.devices ?? []);
    } catch (err) {
      // Poll-triggered refreshes stay silent (transient drops); user-facing
      // loads surface the error so "empty list" is never mistaken for a bug.
      if (!opts?.quiet) setPairingError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Paired/online counts live on the relay: reload when the gateway link is
  // ready and poll lightly so the online flags stay fresh.
  const remoteReady = remoteStatus?.state === "ready";
  useEffect(() => {
    if (!draft.enabled || !remoteReady) return;
    void loadDevices();
    const timer = window.setInterval(() => void loadDevices({ quiet: true }), 10_000);
    return () => window.clearInterval(timer);
  }, [draft.enabled, remoteReady, loadDevices]);

  const createPairingQr = useCallback(async () => {
    setPairingBusy(true);
    setPairingError("");
    try {
      const created = await call("remote.pair.create");
      setPairing(created);
      void loadDevices();
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : String(err));
    } finally {
      setPairingBusy(false);
    }
  }, [loadDevices]);

  const clearPairingQr = useCallback(() => {
    setPairing(null);
  }, []);

  const revokeDevice = useCallback(
    async (deviceId: string) => {
      setPairingError("");
      try {
        await call("remote.pair.revoke", { deviceId });
        await loadDevices();
      } catch (err) {
        setPairingError(err instanceof Error ? err.message : String(err));
      }
    },
    [loadDevices],
  );

  const preferred = lanAddresses.find((entry) => entry.preferred) ?? lanAddresses[0] ?? null;
  const active = lanAddresses.find((entry) => entry.url === selectedUrl) ?? preferred;
  const isLan = draft.mode === "lan";
  // Same source as the list below (relay pair.devices) — the count can never
  // disagree with the paired-device rows again.
  const onlineCount = devices.filter((device) => device.online).length;

  // 手机扫码载荷：relay 地址 + 目标 hostId + 一次性配对 token。
  const pairingQrValue = useMemo(() => {
    if (!pairing) return "";
    const relayUrl = isLan ? (active?.url ?? draft.relayUrl) : draft.relayUrl.trim();
    return JSON.stringify({
      v: 1,
      relayUrl,
      hostId: config?.hostId ?? "",
      token: pairing.token,
      ...(config?.e2eePublicKey ? { e2eePub: config.e2eePublicKey } : {}),
    });
  }, [pairing, isLan, active?.url, draft.relayUrl, config?.hostId, config?.e2eePublicKey]);

  const relayStateLabel = !draft.enabled
    ? t("remoteStateDisabled", "Disabled")
    : isLan
      ? (relayStatus?.state === "running" && t("relayStateRunning", "Running")) ||
        (relayStatus?.state === "starting" && t("relayStateStarting", "Starting…")) ||
        (relayStatus?.state === "port-conflict" && t("relayStatePortConflict", "Port in use")) ||
        (relayStatus?.state === "crashed" && t("relayStateCrashed", "Stopped unexpectedly")) ||
        t("relayStateIdle", "Stopped")
      : (remoteStatus?.state === "ready" && t("remoteStateReady", "Connected")) ||
        (remoteStatus?.state === "connecting" && t("remoteStateConnecting", "Connecting…")) ||
        (remoteStatus?.state === "stopped" && t("remoteStateStopped", "Offline (auto-reconnecting)")) ||
        t("remoteStateConnecting", "Connecting…");

  return {
    config,
    draft,
    setDraft,
    remoteStatus,
    relayStatus,
    lanAddresses,
    active,
    setSelectedUrl,
    saving,
    error,
    copied,
    copy,
    reconnecting,
    save,
    reconnect,
    loadLanAddresses,
    isLan,
    relayStateLabel,
    pairing,
    pairingBusy,
    pairingError,
    devices,
    onlineCount,
    pairingQrValue,
    loadDevices,
    createPairingQr,
    clearPairingQr,
    revokeDevice,
  };
}

export type RemoteControlState = ReturnType<typeof useRemoteControlState>;

/** Collapsible shared Relay server configuration above Phone/Computer tabs. */
export function RemoteRelayCard({
  state,
  onOpenAccountTab,
}: {
  state: RemoteControlState;
  /** Optional jump to Settings → Account, offered from the custom/lan summary. */
  onOpenAccountTab?: () => void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const {
    config,
    draft,
    setDraft,
    relayStatus,
    lanAddresses,
    active,
    setSelectedUrl,
    saving,
    error,
    copied,
    copy,
    save,
    loadLanAddresses,
    isLan,
  } = state;

  const hasRelayIssue = isLan && (relayStatus?.state === "port-conflict" || relayStatus?.state === "crashed");
  const isOfficial = draft.mode === "official";
  const isCustom = draft.mode === "custom";
  const accountSummary =
    config?.accountEmail?.trim() ||
    config?.accountApiUrl?.trim() ||
    t("remoteModeOfficial", "Official account (auto-link same account)");
  const summaryUrl = isLan
    ? (active?.url ?? `ws://127.0.0.1:${draft.lanPort}/ws`)
    : isOfficial
      ? accountSummary
      : draft.relayUrl.trim();
  const showCompactSummary = draft.enabled && !editing && !hasRelayIssue && !error;

  if (showCompactSummary) {
    return (
      <div
        style={{
          marginBottom: 16,
          padding: "11px 14px",
          borderRadius: 9,
          border: "1px solid var(--border)",
          background: "var(--bg-subtle)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div style={{ minWidth: 0, flex: 1, display: "grid", gap: 3 }}>
          <div
            title={summaryUrl}
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: "var(--text)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {isLan
              ? t("remoteModeLan", "LAN (built-in relay)")
              : isOfficial
                ? t("remoteModeOfficial", "Official account (auto-link same account)")
                : t("remoteModeCustom", "Custom relay (VPS etc.)")}{" "}
            · <span style={{ fontFamily: "var(--font-mono, monospace)", fontWeight: 500 }}>{summaryUrl}</span>
          </div>
          <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
            {t("remotePcNameShort", "This PC")}: {draft.name.trim() || t("peerUnnamedComputer", "Unnamed computer")}
          </div>
          {!isOfficial && onOpenAccountTab ? (
            <div style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                {t(
                  "remoteAccountTabHint",
                  "Sign in under Settings → Account to auto-link your devices without pairing codes.",
                )}
              </span>
              <Button type="button" size="sm" variant="link" style={{ padding: 0 }} onClick={onOpenAccountTab}>
                {t("remoteOpenAccountTab", "Open Account settings")}
              </Button>
            </div>
          ) : null}
          {isOfficial && onOpenAccountTab ? (
            <div>
              <Button type="button" size="sm" variant="link" style={{ padding: 0 }} onClick={onOpenAccountTab}>
                {t("remoteOpenAccountTab", "Open Account settings")}
              </Button>
            </div>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: 6, flex: "none", flexWrap: "wrap" }}>
          <Button type="button" size="sm" onClick={() => copy(summaryUrl, "url")}>
            {copied === "url" ? t("remoteCopied", "Copied") : t("remoteCopyAddress", "Copy address")}
          </Button>
          <Button type="button" size="sm" onClick={() => setEditing(true)}>
            {t("remoteEditRelay", "Edit")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <section style={{ marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
        <div
          style={{
            fontSize: 11,
            color: "var(--text-dim)",
            textTransform: "uppercase",
            letterSpacing: ".08em",
          }}
        >
          {t("remoteControlSection", "Self-hosted · Remote access & relay")}
        </div>
        {draft.enabled && !hasRelayIssue ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
            {t("remoteRelayCollapse", "Collapse")}
          </Button>
        ) : null}
      </div>
      <div style={{ border: "1px solid var(--border)", borderRadius: 9, padding: 14, display: "grid", gap: 10 }}>
        <div style={{ display: "flex", gap: 16, alignItems: "center", fontSize: 12, flexWrap: "wrap" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
            <input
              type="radio"
              name="remote-mode"
              checked={isOfficial}
              disabled={saving}
              onChange={() => void save({ ...draft, mode: "official" })}
            />
            {t("remoteModeOfficial", "Official account (auto-link same account)")}
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
            <input
              type="radio"
              name="remote-mode"
              checked={isLan}
              disabled={saving}
              onChange={() => void save({ ...draft, mode: "lan" })}
            />
            {t("remoteModeLan", "LAN (built-in relay)")}
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
            <input
              type="radio"
              name="remote-mode"
              checked={isCustom}
              disabled={saving}
              onChange={() => void save({ ...draft, mode: "custom" })}
            />
            {t("remoteModeCustom", "Custom relay (VPS etc.)")}
          </label>
        </div>

        {isLan ? (
          <>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("relayPort", "Port")}</span>
              <Input
                type="number"
                min={1}
                max={65535}
                value={draft.lanPort}
                disabled={saving}
                onChange={(e) => setDraft({ ...draft, lanPort: Number(e.target.value) || DEFAULT_PORT })}
                style={{ width: 96 }}
              />
              <Button
                type="button"
                size="lg"
                disabled={saving || draft.lanPort === (config?.lanPort ?? DEFAULT_PORT)}
                onClick={() => void save(draft)}
              >
                {t("remoteApplyPort", "Apply")}
              </Button>
              <Button type="button" size="lg" onClick={() => void loadLanAddresses()}>
                {t("relayRefreshAddresses", "Refresh addresses")}
              </Button>
              {relayStatus?.state === "port-conflict" && (
                <span style={{ fontSize: 11, color: "var(--danger)" }}>
                  {t("relayPortConflictHint", "Port already in use — pick another one.")}
                </span>
              )}
            </div>

            {active ? (
              <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
                <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                  {t("relayLanAddressHint", "Phone relay address (same Wi-Fi / LAN):")}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {lanAddresses.map((entry) => (
                    <Button
                      key={entry.url}
                      type="button"
                      size="sm"
                      pressed={entry.url === active.url}
                      title={entry.url}
                      onClick={() => setSelectedUrl(entry.url)}
                    >
                      {entry.iface}
                    </Button>
                  ))}
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <code
                    title={active.url}
                    style={{
                      flex: 1,
                      padding: "7px 10px",
                      borderRadius: 6,
                      background: "color-mix(in srgb, var(--border) 45%, transparent)",
                      color: "var(--text)",
                      fontSize: 11.5,
                      fontFamily: "var(--font-mono, monospace)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {active.url}
                  </code>
                  <Button type="button" size="md" onClick={() => copy(active.url, "url")}>
                    {copied === "url" ? t("remoteCopied", "Copied") : t("remoteCopy", "Copy")}
                  </Button>
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                {t("relayNoLanAddress", "No LAN IPv4 address found — connect this PC to Wi-Fi or Ethernet.")}
              </div>
            )}

            <div style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.7 }}>
              {relayStatus?.detail && relayStatus.state !== "running" ? (
                <div style={{ color: "var(--danger)" }}>{relayStatus.detail}</div>
              ) : null}
              {t(
                "relayLanWarning",
                "The built-in relay listens on this port for the whole LAN and runs plaintext for now (no E2EE). Enable it only on a trusted network.",
              )}
            </div>
          </>
        ) : isOfficial ? (
          <OfficialAccountPanel />
        ) : (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <Input
              type="text"
              value={draft.relayUrl}
              disabled={saving}
              spellCheck={false}
              onChange={(e) => setDraft({ ...draft, relayUrl: e.target.value })}
              placeholder="wss://relay.example.com/ws"
              mono
              style={{ flex: 1, minWidth: 220 }}
            />
            <Button
              type="button"
              size="lg"
              disabled={saving || draft.relayUrl.trim() === (config?.relayUrl ?? "")}
              onClick={() => void save(draft)}
            >
              {t("remoteApplyUrl", "Apply URL")}
            </Button>
            <Button type="button" size="lg" onClick={() => copy(draft.relayUrl.trim(), "custom-url")}>
              {copied === "custom-url" ? t("remoteCopied", "Copied") : t("remoteCopy", "Copy")}
            </Button>
          </div>
        )}

        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ fontSize: 11, color: "var(--text-dim)", flex: "none" }}>
            {t("remotePcName", "PC name (shown on device selectors)")}
          </span>
          <Input
            type="text"
            value={draft.name}
            disabled={saving}
            maxLength={64}
            spellCheck={false}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            placeholder="My-PC"
            style={{ flex: 1, minWidth: 160 }}
          />
          <Button
            type="button"
            size="lg"
            disabled={saving || draft.name.trim() === (config?.name ?? "")}
            onClick={() => void save(draft)}
          >
            {t("remoteApplyName", "Apply")}
          </Button>
        </div>

        {error && <div style={{ fontSize: 12, color: "var(--danger)" }}>{error}</div>}

        {!isOfficial && onOpenAccountTab ? (
          <div style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
              {t(
                "remoteAccountTabHint",
                "Sign in under Settings → Account to auto-link your devices without pairing codes.",
              )}
            </span>
            <Button type="button" size="sm" variant="link" style={{ padding: 0 }} onClick={onOpenAccountTab}>
              {t("remoteOpenAccountTab", "Open Account settings")}
            </Button>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** Phone app QR pairing and paired mobile device list. */
export function PhonePairingPanel({ state }: { state: RemoteControlState }) {
  const { t } = useI18n();
  const {
    draft,
    copied,
    copy,
    pairing,
    pairingBusy,
    pairingError,
    devices,
    onlineCount,
    pairingQrValue,
    loadDevices,
    createPairingQr,
    clearPairingQr,
    revokeDevice,
  } = state;

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
            {!draft.enabled
              ? t("remotePairingEnableFirst", "Enable remote control first")
              : `${t("remotePairedDevices", "Paired devices")}: ${devices.length}${
                  devices.length > 0 ? ` · ${t("remoteOnlineDevices", "online")}: ${onlineCount}` : ""
                }`}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Button
            type="button"
            size="sm"
            disabled={pairingBusy || !draft.enabled}
            onClick={() => void createPairingQr()}
          >
            {pairingBusy ? t("remotePairingCreating", "Generating…") : t("remotePairingAdd", "Add device")}
          </Button>
          <Button type="button" size="sm" disabled={!draft.enabled} onClick={() => void loadDevices()}>
            {t("remotePairingRefresh", "Refresh devices")}
          </Button>
        </div>
      </div>

      {pairing && pairingQrValue ? (
        <div
          style={{
            border: "1px solid var(--border)",
            borderRadius: 9,
            padding: 14,
            background: "var(--bg-subtle)",
            display: "grid",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text)" }}>
              {t("remotePairingTitle", "Device pairing (scan with phone)")}
            </span>
            <Button type="button" size="sm" variant="ghost" onClick={clearPairingQr}>
              {t("peerPairCancel", "Cancel")}
            </Button>
          </div>
          <div style={{ display: "flex", gap: 14, alignItems: "flex-start", flexWrap: "wrap" }}>
            <div style={{ background: "#fff", padding: 8, borderRadius: 8, border: "1px solid var(--border)" }}>
              <QrCode value={pairingQrValue} size={136} />
            </div>
            <div style={{ display: "grid", gap: 6, fontSize: 11, color: "var(--text-dim)", flex: 1, minWidth: 200 }}>
              <span>
                {t(
                  "remotePairingHint",
                  "In the phone app, open the connect page and scan this QR code. The token is one-time and valid for 10 minutes.",
                )}
              </span>
              <span>
                {t("remotePairingExpires", "Expires at")}: {new Date(pairing.expiresAt).toLocaleTimeString()}
              </span>
              <Button
                type="button"
                size="sm"
                style={{ justifySelf: "start" }}
                onClick={() => copy(pairingQrValue, "pairing-qr")}
              >
                {copied === "pairing-qr" ? t("copied", "Copied") : t("remotePairingCopy", "Copy pairing payload")}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {devices.length > 0 ? (
        <div style={{ display: "grid", gap: 6 }}>
          {devices.map((device) => {
            // Phones now report `<model> · Android <release>`; keep the
            // label on one line and let the date win the space it needs.
            const name = device.label?.trim() ? device.label : device.deviceId;
            return (
              <div
                key={device.deviceId}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "10px 12px",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  background: "var(--bg-panel)",
                  fontSize: 12,
                }}
              >
                <StatusDot
                  color={device.online ? "success" : "muted"}
                  size="sm"
                  title={device.online ? t("remoteDeviceOnline", "online") : t("remoteDeviceOffline", "offline")}
                />
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    display: "flex",
                    alignItems: "baseline",
                    gap: 8,
                    color: "var(--text)",
                  }}
                >
                  <span
                    title={name}
                    style={{
                      fontWeight: 600,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {name}
                  </span>
                  <span style={{ color: "var(--text-dim)", fontSize: 11, flex: "none" }}>
                    {device.online ? t("remoteDeviceOnline", "online") : t("remoteDeviceOffline", "offline")} ·{" "}
                    {new Date(device.pairedAt).toLocaleDateString()}
                  </span>
                </span>
                <Button type="button" size="sm" variant="danger" onClick={() => void revokeDevice(device.deviceId)}>
                  {t("remotePairingRevoke", "Revoke")}
                </Button>
              </div>
            );
          })}
        </div>
      ) : (
        <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("remotePairingEmpty", "No paired devices yet")}</div>
      )}
      {pairingError && <div style={{ fontSize: 11.5, color: "var(--danger)" }}>{pairingError}</div>}
    </div>
  );
}
