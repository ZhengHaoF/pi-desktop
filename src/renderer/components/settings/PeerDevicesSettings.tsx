import { useCallback, useEffect, useMemo, useState } from "react";
import { call } from "@/lib/api-client";
import { useI18n } from "@/i18n";
import type { PeerDeviceSummary, PeerPlaneSecurity, RemoteControlStatus } from "@contract/desktop";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Checkbox } from "@/components/ui/Checkbox";
import { StatusDot } from "@/components/ui/StatusDot";
import { useConfirm } from "@/components/ui/ConfirmDialog";

type PeerSnapshot = { devices: PeerDeviceSummary[]; security: PeerPlaneSecurity };
type PairingCode = { token: string; expiresAt: number; knownHostIds: string[] };

const emptySecurity: PeerPlaneSecurity = { allowWrite: true, allowShell: true, requireShellApproval: true };

function formatPairingCode(token: string): string {
  return token.replace(/(.{6})/g, "$1 ").trim();
}

function statusLabel(status: RemoteControlStatus | null, t: (key: string, fallback: string) => string): string {
  switch (status?.state) {
    case "ready":
      return t("remoteStateReady", "Connected");
    case "connecting":
      return t("remoteStateConnecting", "Connecting…");
    case "stopped":
      return t("remoteStateStopped", "Offline (auto-reconnecting)");
    case "disabled":
      return t("remoteStateDisabled", "Disabled");
    default:
      return t("remoteStateConnecting", "Connecting…");
  }
}

/**
 * Settings → Devices: computer-to-computer pairing. A generates a long one-time
 * relay code, B enters it, and both sides pin the other host's E2EE key into
 * peer-plane.json. Pairing itself exposes no directories; shared projects decide
 * what each computer can reach.
 */
export function PeerDevicesSettings() {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const [devices, setDevices] = useState<PeerDeviceSummary[]>([]);
  const [security, setSecurity] = useState<PeerPlaneSecurity>(emptySecurity);
  const [remoteStatus, setRemoteStatus] = useState<RemoteControlStatus | null>(null);
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [showInput, setShowInput] = useState(false);
  const [codeInput, setCodeInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async (quiet = false) => {
    try {
      const snapshot = (await call("remote.peer.pair.list")) as PeerSnapshot;
      setDevices(snapshot.devices ?? []);
      setSecurity(snapshot.security ?? emptySecurity);
    } catch (cause) {
      if (!quiet) setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    void window.piBridge.getRemoteStatus().then((status) => {
      if (!disposed) setRemoteStatus(status);
    });
    void load(true);
    const off = window.piBridge.onRemoteStatus((status) => {
      if (disposed) return;
      setRemoteStatus(status);
      if (status.state === "ready") void load(true);
    });
    const timer = window.setInterval(() => void load(true), 10_000);
    return () => {
      disposed = true;
      off();
      window.clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    if (!pairing) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [pairing]);

  const linked = useMemo(() => devices.filter((device) => device.linked), [devices]);

  const saveDevice = useCallback(async (device: PeerDeviceSummary) => {
    await window.piBridge.savePeerDevice({
      hostId: device.hostId,
      e2eePublicKey: device.e2eePublicKey,
      ...(device.label ? { label: device.label } : {}),
    });
  }, []);

  // While a generated code is open, poll the relay for a newly bound host and
  // pin it automatically. The code itself is consent; the code is 192-bit so a
  // third party cannot race it.
  useEffect(() => {
    if (!pairing) return;
    let disposed = false;
    let finished = false;
    const tick = async () => {
      if (disposed || finished) return;
      if (Date.now() > pairing.expiresAt) {
        finished = true;
        setPairing(null);
        setError(t("peerPairExpired", "This pairing code expired. Generate a new one."));
        return;
      }
      try {
        const snapshot = (await call("remote.peer.pair.list")) as PeerSnapshot;
        if (disposed) return;
        setDevices(snapshot.devices ?? []);
        setSecurity(snapshot.security ?? emptySecurity);
        const candidate = (snapshot.devices ?? []).find(
          (device) => !device.linked && !pairing.knownHostIds.includes(device.hostId),
        );
        if (!candidate) return;
        finished = true;
        await saveDevice(candidate);
        if (disposed) return;
        setPairing(null);
        setNotice(`${t("peerPairSuccess", "Linked with")} ${candidate.label?.trim() || candidate.hostId}`);
        void load(true);
      } catch (cause) {
        if (disposed) return;
        finished = true;
        setPairing(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    const timer = window.setInterval(() => void tick(), 2_000);
    void tick();
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [load, pairing, saveDevice, t]);

  const generateCode = useCallback(async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const before = (await call("remote.peer.pair.list")) as PeerSnapshot;
      const created = await call("remote.peer.pair.create");
      setPairing({
        token: created.token,
        expiresAt: created.expiresAt,
        knownHostIds: (before.devices ?? []).map((device) => device.hostId),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, []);

  const submitCode = useCallback(async () => {
    const token = codeInput.replace(/\s+/g, "");
    if (!token) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await call("remote.peer.pair.submit", { token });
      if (!result.ok || !result.peerHostId) {
        setError(t("peerPairInvalidCode", "That pairing code is invalid, expired, or already used."));
        return;
      }
      const snapshot = (await call("remote.peer.pair.list")) as PeerSnapshot;
      setDevices(snapshot.devices ?? []);
      setSecurity(snapshot.security ?? emptySecurity);
      const peer = (snapshot.devices ?? []).find((device) => device.hostId === result.peerHostId);
      if (!peer?.e2eePublicKey) {
        throw new Error(t("peerPairPeerMissing", "The relay did not report the other computer's key."));
      }
      await saveDevice(peer);
      setCodeInput("");
      setShowInput(false);
      setNotice(`${t("peerPairSuccess", "Linked with")} ${peer.label?.trim() || peer.hostId}`);
      void load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [codeInput, load, saveDevice, t]);

  const removeDevice = useCallback(
    async (device: PeerDeviceSummary) => {
      const name = device.label?.trim() || device.hostId;
      const ok = await confirm({
        title: t("peerRemoveTitle", "Remove this linked computer?"),
        message: `${name}\n${t(
          "peerRemoveMessage",
          "It will lose access to this computer, including shared project folders. You can pair it again later.",
        )}`,
        danger: true,
        confirmLabel: t("peerRemoveConfirm", "Remove"),
      });
      if (!ok) return;
      setBusy(true);
      setError("");
      setNotice("");
      try {
        // The relay binding goes first, but a local-only removal must still work
        // when the relay is offline or remote control is disabled.
        await call("remote.peer.pair.revoke", { hostId: device.hostId }).catch(() => undefined);
        await window.piBridge.removePeerDevice(device.hostId);
        setNotice(`${t("peerRemoved", "Removed")} ${name}`);
        void load(true);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [confirm, load, t],
  );

  const updateSecurity = useCallback(
    async (patch: Partial<PeerPlaneSecurity>) => {
      const previous = security;
      const next = { ...security, ...patch };
      setSecurity(next);
      setError("");
      try {
        await window.piBridge.setPeerPlaneSecurity(next);
      } catch (cause) {
        setSecurity(previous);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [security],
  );

  const remoteReady = remoteStatus?.state === "ready";
  const pairDisabled = !remoteReady || busy;
  const secondsLeft = pairing ? Math.max(0, Math.ceil((pairing.expiresAt - now) / 1_000)) : 0;

  return (
    <div
      style={{
        width: "100%",
        overflowY: "auto",
        padding: "26px clamp(18px, 4vw, 44px)",
        display: "flex",
        justifyContent: "center",
      }}
    >
      <div style={{ width: "100%", maxWidth: 720 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 6 }}>
          <h2 style={{ margin: 0, fontSize: 16, color: "var(--text)" }}>{t("devicesTab", "Devices")}</h2>
          <span
            style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-dim)" }}
          >
            <StatusDot
              color={
                remoteStatus?.state === "ready"
                  ? "success"
                  : remoteStatus?.state === "connecting"
                    ? "warning"
                    : remoteStatus?.state === "disabled"
                      ? "muted"
                      : "danger"
              }
              size="sm"
            />
            {statusLabel(remoteStatus, t)}
          </span>
        </div>
        <p style={{ margin: "0 0 16px", fontSize: 12, lineHeight: 1.7, color: "var(--text-dim)" }}>
          {t(
            "peerDevicesDescription",
            "Link computers that connect to the same relay. Pairing grants no file access by itself; shared projects decide which folders each computer can use.",
          )}
        </p>

        <section style={{ border: "1px solid var(--border)", borderRadius: 9, padding: 14, display: "grid", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text)" }}>
              {t("peerPairingSection", "Pair a computer")}
            </span>
            <Button
              type="button"
              size="sm"
              disabled={pairDisabled || Boolean(pairing)}
              onClick={() => void generateCode()}
            >
              {t("peerPairGenerate", "Generate pairing code")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={pairDisabled || Boolean(pairing)}
              onClick={() => {
                setShowInput((value) => !value);
                setError("");
              }}
            >
              {t("peerPairEnter", "Enter pairing code")}
            </Button>
            {!remoteReady && (
              <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                {t("peerPairEnableFirst", "Enable remote control in Channels and wait for the relay connection.")}
              </span>
            )}
          </div>

          {pairing ? (
            <div
              style={{
                display: "grid",
                gap: 8,
                padding: 12,
                borderRadius: 8,
                background: "color-mix(in srgb, var(--border) 35%, transparent)",
              }}
            >
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <code
                  style={{
                    flex: 1,
                    minWidth: 240,
                    padding: "9px 10px",
                    borderRadius: 6,
                    background: "var(--bg-panel)",
                    border: "1px solid var(--border)",
                    color: "var(--text)",
                    fontFamily: "var(--font-mono, monospace)",
                    fontSize: 12,
                    letterSpacing: ".04em",
                    overflowWrap: "anywhere",
                  }}
                >
                  {formatPairingCode(pairing.token)}
                </code>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(pairing.token);
                    setNotice(t("peerPairCopied", "Pairing code copied"));
                  }}
                >
                  {t("remoteCopy", "Copy")}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setPairing(null)}>
                  {t("peerPairCancel", "Cancel")}
                </Button>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "var(--text-dim)" }}>
                <StatusDot color="warning" size="sm" pulse />
                {t("peerPairWaiting", "Waiting for the other computer to enter this code…")}
                <span style={{ marginLeft: "auto" }}>{secondsLeft}s</span>
              </div>
            </div>
          ) : null}

          {showInput && !pairing ? (
            <div style={{ display: "grid", gap: 6 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <Input
                  mono
                  value={codeInput}
                  disabled={busy}
                  placeholder={t("peerPairCodePlaceholder", "Paste the pairing code shown on the other computer")}
                  onChange={(event) => setCodeInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void submitCode();
                  }}
                  style={{ flex: 1 }}
                />
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  disabled={busy || !codeInput.trim()}
                  onClick={() => void submitCode()}
                >
                  {t("peerPairSubmit", "Link")}
                </Button>
                <Button type="button" size="lg" disabled={busy} onClick={() => setShowInput(false)}>
                  {t("peerPairCancel", "Cancel")}
                </Button>
              </div>
              <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                {t("peerPairSubmitHint", "Both computers must be connected to the same relay.")}
              </span>
            </div>
          ) : null}

          {notice && <div style={{ fontSize: 12, color: "var(--success)" }}>{notice}</div>}
          {error && (
            <div role="alert" style={{ fontSize: 12, color: "var(--danger)" }}>
              {error}
            </div>
          )}
        </section>

        <section style={{ marginTop: 18 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", marginBottom: 8 }}>
            {t("peerLinkedDevices", "Linked computers")}
            {linked.length > 0 ? ` (${linked.length})` : ""}
          </div>
          {linked.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
              {t("peerLinkedEmpty", "No computers linked yet.")}
            </div>
          ) : (
            <div style={{ display: "grid", gap: 6 }}>
              {linked.map((device) => {
                const name = device.label?.trim() || t("peerUnnamedComputer", "Unnamed computer");
                return (
                  <div
                    key={device.hostId}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      padding: "10px 12px",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      background: "var(--bg-panel)",
                    }}
                  >
                    <StatusDot
                      color={device.online ? "success" : "muted"}
                      size="sm"
                      title={device.online ? t("remoteDeviceOnline", "online") : t("remoteDeviceOffline", "offline")}
                    />
                    <div style={{ flex: 1, minWidth: 0, display: "grid", gap: 2 }}>
                      <div style={{ display: "flex", alignItems: "baseline", gap: 8, minWidth: 0 }}>
                        <span
                          title={name}
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            color: "var(--text)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {name}
                        </span>
                        <span style={{ fontSize: 10.5, color: "var(--text-dim)", flex: "none" }}>
                          {device.online ? t("remoteDeviceOnline", "online") : t("remoteDeviceOffline", "offline")}
                        </span>
                      </div>
                      <div style={{ fontSize: 10.5, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
                        {t("peerDeviceHostId", "Host ID")}:{" "}
                        <span style={{ fontFamily: "var(--font-mono, monospace)" }}>{device.hostId}</span>
                      </div>
                      <div style={{ fontSize: 10.5, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
                        {t("peerDeviceFingerprint", "Key fingerprint")}:{" "}
                        <span style={{ fontFamily: "var(--font-mono, monospace)" }}>{device.fingerprint}</span>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="danger"
                      size="sm"
                      disabled={busy}
                      onClick={() => void removeDevice(device)}
                    >
                      {t("peerRemove", "Remove")}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {linked.length > 0 && (
          <section style={{ marginTop: 18 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", marginBottom: 4 }}>
              {t("peerCapabilitiesTitle", "Permissions for linked computers")}
            </div>
            <div style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.7, marginBottom: 8 }}>
              {t(
                "peerCapabilitiesHint",
                "These switches apply to every linked computer on this machine. Project sharing stays the per-project gate.",
              )}
            </div>
            <div style={{ display: "grid", gap: 6 }}>
              <Checkbox
                checked={security.allowWrite}
                disabled={busy}
                onChange={(checked) => void updateSecurity({ allowWrite: checked })}
                label={t("peerAllowWrite", "Allow linked computers to write files")}
              />
              <Checkbox
                checked={security.allowShell}
                disabled={busy}
                onChange={(checked) => void updateSecurity({ allowShell: checked })}
                label={t("peerAllowShell", "Allow linked computers to run commands")}
              />
              <Checkbox
                checked={security.requireShellApproval}
                disabled={busy || !security.allowShell}
                onChange={(checked) => void updateSecurity({ requireShellApproval: checked })}
                label={t("peerRequireShellApproval", "Ask for confirmation before running a remote command")}
              />
            </div>
          </section>
        )}

        {dialog}
      </div>
    </div>
  );
}
