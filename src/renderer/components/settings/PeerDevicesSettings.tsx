import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { call } from "@/lib/api-client";
import { useI18n } from "@/i18n";
import type {
  AccountDevice,
  AccountState,
  PeerDeviceSummary,
  PeerPlaneSecurity,
  PeerPolicyOverride,
  PeerSharedProjectSummary,
  RemoteControlStatus,
  SettingsSyncCategory,
  SettingsSyncPreview,
} from "@contract/desktop";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Checkbox } from "@/components/ui/Checkbox";
import { Select } from "@/components/ui/Select";
import { StatusDot } from "@/components/ui/StatusDot";
import { Switch } from "@/components/ui/Switch";
import { Dialog } from "@/components/ui/Dialog";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { PhonePairingPanel, RemoteRelayCard, useRemoteControlState } from "./RemoteControlCard";
import { accountBridge, normalizeAccountState } from "./OfficialAccountPanel";

type PeerSnapshot = {
  devices: PeerDeviceSummary[];
  security: PeerPlaneSecurity;
  projectPolicies?: Record<string, PeerPolicyOverride>;
  sharedProjects?: PeerSharedProjectSummary[];
};
type PolicyChoice = "inherit" | "deny" | "confirm" | "allow";

function readPolicyChoice(allowValue: boolean | undefined, requireApprovalValue: boolean | undefined): PolicyChoice {
  if (allowValue === false) return "deny";
  if (allowValue === true && requireApprovalValue === true) return "confirm";
  if (allowValue === true && requireApprovalValue === false) return "allow";
  return "inherit";
}

function normalizeOverride(next: PeerPolicyOverride): PeerPolicyOverride | null {
  const allow: { write?: boolean; shell?: boolean } = {};
  if (typeof next.allow?.write === "boolean") allow.write = next.allow.write;
  if (typeof next.allow?.shell === "boolean") allow.shell = next.allow.shell;
  const requireApproval: { write?: boolean; shell?: boolean } = {};
  if (typeof next.requireApproval?.write === "boolean") requireApproval.write = next.requireApproval.write;
  if (typeof next.requireApproval?.shell === "boolean") requireApproval.shell = next.requireApproval.shell;
  const out: PeerPolicyOverride = {};
  if (Object.keys(allow).length > 0) out.allow = allow;
  if (Object.keys(requireApproval).length > 0) out.requireApproval = requireApproval;
  return Object.keys(out).length > 0 ? out : null;
}

function applyPolicyChoice(
  current: PeerPolicyOverride | undefined,
  kind: "write" | "shell",
  choice: string,
): PeerPolicyOverride | null {
  const allow = { ...(current?.allow ?? {}) };
  const requireApproval = { ...(current?.requireApproval ?? {}) };
  if (choice === "deny") {
    allow[kind] = false;
    delete requireApproval[kind];
  } else if (choice === "confirm") {
    allow[kind] = true;
    requireApproval[kind] = true;
  } else if (choice === "allow") {
    allow[kind] = true;
    requireApproval[kind] = false;
  } else {
    delete allow[kind];
    delete requireApproval[kind];
  }
  return normalizeOverride({ allow, requireApproval });
}
type PairingCode = { token: string; expiresAt: number; knownHostIds: string[] };
type SyncTarget = PeerDeviceSummary;
type SyncSelection = {
  models: boolean;
  modelPrefs: boolean;
  appearance: boolean;
  agentPrefs: boolean;
  webSearch: boolean;
  includeSecrets: boolean;
  fingerprintConfirmed: boolean;
};

const DEFAULT_SYNC_SELECTION: SyncSelection = {
  models: true,
  modelPrefs: true,
  appearance: true,
  agentPrefs: true,
  webSearch: true,
  includeSecrets: true,
  fingerprintConfirmed: false,
};

const emptySecurity: PeerPlaneSecurity = {
  allowWrite: true,
  allowShell: true,
  requireShellApproval: true,
  allowSessionHistory: true,
  allowSessionWrite: true,
};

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

function fieldLabel(field: string, t: (key: string, fallback: string) => string): string {
  switch (field) {
    case "defaultProvider":
      return t("peerSyncFieldDefaultProvider", "Default provider");
    case "defaultModel":
      return t("peerSyncFieldDefaultModel", "Default model");
    case "defaultThinkingLevel":
      return t("peerSyncFieldThinking", "Default thinking level");
    case "enabledModels":
      return t("peerSyncFieldEnabledModels", "Enabled models");
    case "language":
      return t("peerSyncFieldLanguage", "Language");
    case "theme":
      return t("peerSyncFieldTheme", "Theme");
    case "chatAppearance":
      return t("peerSyncFieldChatAppearance", "Chat appearance");
    case "sessionListMode":
      return t("peerSyncFieldSessionList", "Session list mode");
    case "defaultToolPreset":
      return t("peerSyncFieldDefaultToolPreset", "Default tool preset");
    case "cacheWarming":
      return t("peerSyncFieldCacheWarming", "Cache warming");
    case "aiFeedbackEnabled":
      return t("peerSyncFieldAiFeedback", "AI feedback");
    case "enabled":
      return t("peerSyncFieldWebSearchEnabled", "Web search");
    case "providerId":
      return t("peerSyncFieldWebSearchProvider", "Search provider");
    case "maxResults":
      return t("peerSyncFieldWebSearchMaxResults", "Max results");
    case "timeoutMs":
      return t("peerSyncFieldWebSearchTimeout", "Timeout (ms)");
    case "apiKeys":
      return t("peerSyncFieldWebSearchApiKeys", "Web search API keys");
    default:
      return field;
  }
}

/**
 * Settings → Devices: computer-to-computer pairing. A generates a long one-time
 * relay code, B enters it, and both sides pin the other host's E2EE key into
 * peer-plane.json. Pairing itself exposes no directories; shared projects decide
 * what each computer can reach.
 */
export function PeerDevicesSettings({ onOpenAccountTab }: { onOpenAccountTab?: () => void } = {}) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const shellPolicyId = useId();
  const remote = useRemoteControlState();
  const [deviceTab, setDeviceTab] = useState<"phone" | "computer">("phone");
  const [devices, setDevices] = useState<PeerDeviceSummary[]>([]);
  const [security, setSecurity] = useState<PeerPlaneSecurity>(emptySecurity);
  const [sharedProjects, setSharedProjects] = useState<PeerSharedProjectSummary[]>([]);
  const remoteStatus = remote.remoteStatus;
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [showInput, setShowInput] = useState(false);
  const [codeInput, setCodeInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [syncTarget, setSyncTarget] = useState<SyncTarget | null>(null);
  const [syncSelection, setSyncSelection] = useState<SyncSelection>(DEFAULT_SYNC_SELECTION);
  const [syncPreview, setSyncPreview] = useState<SettingsSyncPreview | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [accountState, setAccountState] = useState<AccountState | null>(null);
  const [accountBusy, setAccountBusy] = useState(false);

  const load = useCallback(async (quiet = false) => {
    try {
      const snapshot = (await call("remote.peer.pair.list")) as PeerSnapshot;
      setDevices(snapshot.devices ?? []);
      setSecurity(snapshot.security ?? emptySecurity);
      setSharedProjects(snapshot.sharedProjects ?? []);
    } catch (cause) {
      if (!quiet) setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    void load(true);
    const timer = window.setInterval(() => void load(true), 10_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    if (remoteStatus?.state === "ready") void load(true);
  }, [remoteStatus?.state, load]);

  useEffect(() => {
    if (!pairing) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [pairing]);

  const linked = useMemo(() => devices.filter((device) => device.linked), [devices]);
  const linkedByHost = useMemo(() => new Map(linked.map((device) => [device.hostId, device])), [linked]);
  const officialActive = remote.draft.mode === "official" || accountState?.status === "logged_in";
  const officialDevices = useMemo(() => accountState?.devices ?? [], [accountState]);

  const refreshAccount = useCallback(async () => {
    const bridge = accountBridge();
    if (typeof bridge.getAccountState !== "function") return;
    try {
      setAccountState(normalizeAccountState(await bridge.getAccountState()));
    } catch {
      // Older/preload-less builds simply show the signed-out hint.
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    const bridge = accountBridge();
    const apply = (next: AccountState | null | undefined) => {
      if (!disposed) setAccountState(normalizeAccountState(next));
    };
    if (typeof bridge.getAccountState === "function") {
      void bridge
        .getAccountState()
        .then(apply)
        .catch(() => undefined);
    }
    let unsubscribe: (() => void) | undefined;
    if (typeof bridge.onAccountStateChanged === "function") {
      try {
        unsubscribe = bridge.onAccountStateChanged(apply);
      } catch {
        unsubscribe = undefined;
      }
    }
    return () => {
      disposed = true;
      if (typeof unsubscribe === "function") unsubscribe();
    };
  }, []);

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
      setSharedProjects(snapshot.sharedProjects ?? []);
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

  const refreshAccountDevices = useCallback(async () => {
    setAccountBusy(true);
    setError("");
    try {
      const bridge = accountBridge();
      if (typeof bridge.accountRefreshDevices === "function") {
        const result = await bridge.accountRefreshDevices();
        if (result?.state) setAccountState(normalizeAccountState(result.state));
        else await refreshAccount();
      } else {
        await refreshAccount();
      }
    } catch {
      setError(t("peerAccountRefreshFailed", "The account device list could not be refreshed."));
    } finally {
      setAccountBusy(false);
    }
  }, [refreshAccount, t]);

  const removeAccountDevice = useCallback(
    async (device: AccountDevice) => {
      const name = device.label?.trim() || device.deviceId;
      const ok = await confirm({
        title: t("peerAccountRemoveTitle", "Remove this device from your account?"),
        message: `${name}\n${t(
          "peerAccountRemoveMessage",
          "It will be signed out immediately and lose access to your account-linked computers.",
        )}`,
        danger: true,
        confirmLabel: t("peerAccountRemoveConfirm", "Remove"),
      });
      if (!ok) return;
      setAccountBusy(true);
      setError("");
      setNotice("");
      try {
        const bridge = accountBridge();
        if (typeof bridge.accountRemoveDevice === "function") {
          const result = await bridge.accountRemoveDevice(device.deviceId);
          if (!result?.ok) {
            setError(t("peerAccountRemoveFailed", "The device could not be removed from the account."));
            return;
          }
          if (result.state) setAccountState(normalizeAccountState(result.state));
          else await refreshAccount();
        } else {
          await window.piBridge.removePeerDevice(device.deviceId);
          await refreshAccount();
        }
        setNotice(t("peerAccountRemoved", "Removed from the account: {name}").replace("{name}", name));
      } catch {
        setError(t("peerAccountRemoveFailed", "The device could not be removed from the account."));
      } finally {
        setAccountBusy(false);
      }
    },
    [confirm, refreshAccount, t],
  );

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

  const updateDevicePolicy = useCallback(
    async (hostId: string, policy: PeerPolicyOverride | null) => {
      const previous = devices;
      setDevices((current) =>
        current.map((device) => {
          if (device.hostId !== hostId) return device;
          const { policy: _ignored, ...rest } = device;
          return policy ? { ...rest, policy } : rest;
        }),
      );
      setError("");
      try {
        await window.piBridge.setPeerDevicePolicy(hostId, policy);
      } catch (cause) {
        setDevices(previous);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [devices],
  );

  const updateProjectPolicy = useCallback(
    async (projectId: string, policy: PeerPolicyOverride | null) => {
      const previous = sharedProjects;
      setSharedProjects((current) =>
        current.map((project) => {
          if (project.projectId !== projectId) return project;
          const { policy: _ignored, ...rest } = project;
          return policy ? { ...rest, policy } : rest;
        }),
      );
      setError("");
      try {
        await window.piBridge.setPeerProjectPolicy(projectId, policy);
      } catch (cause) {
        setSharedProjects(previous);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [sharedProjects],
  );

  const authorizeSync = useCallback(
    async (device: PeerDeviceSummary) => {
      const name = device.label?.trim() || device.hostId;
      const ok = await confirm({
        title: t("peerSyncGrantTitle", "Allow this computer to read your settings?"),
        message: `${name}\n${t(
          "peerSyncGrantMessage",
          "It can pull model providers, model preferences, portable appearance, agent behavior preferences, and web search settings (including static API keys) for 5 minutes. The grant is consumed by one export.",
        )}`,
        confirmLabel: t("peerSyncGrantConfirm", "Allow for 5 minutes"),
      });
      if (!ok) return;
      setBusy(true);
      setError("");
      setNotice("");
      try {
        await call("remote.settings.authorize", { hostId: device.hostId });
        setNotice(`${t("peerSyncGranted", "Authorized for 5 minutes:")} ${name}`);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [confirm, t],
  );

  const openSync = useCallback((device: PeerDeviceSummary) => {
    setSyncTarget(device);
    setSyncPreview(null);
    setSyncError("");
    setSyncSelection(DEFAULT_SYNC_SELECTION);
  }, []);

  const closeSync = useCallback(() => {
    if (syncBusy) return;
    setSyncTarget(null);
    setSyncPreview(null);
    setSyncError("");
  }, [syncBusy]);

  const pullSettings = useCallback(async () => {
    if (!syncTarget) return;
    const categories: SettingsSyncCategory[] = [];
    if (syncSelection.models) categories.push("models");
    if (syncSelection.modelPrefs) categories.push("modelPrefs");
    if (syncSelection.appearance) categories.push("appearance");
    if (syncSelection.agentPrefs) categories.push("agentPrefs");
    if (syncSelection.webSearch) categories.push("webSearch");
    if (categories.length === 0) {
      setSyncError(t("peerSyncPickCategory", "Select at least one category."));
      return;
    }
    const hasSecretCategory = syncSelection.models || syncSelection.webSearch;
    const includeSecrets = hasSecretCategory && syncSelection.includeSecrets;
    if (includeSecrets && !syncSelection.fingerprintConfirmed) {
      setSyncError(t("peerSyncConfirmFingerprint", "Confirm the source key fingerprint before including API keys."));
      return;
    }
    setSyncBusy(true);
    setSyncError("");
    try {
      const result = await call("remote.settings.pull", {
        hostId: syncTarget.hostId,
        categories,
        includeSecrets,
      });
      setSyncPreview(result.preview);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setSyncError(
        /authoriz|授权|not authorized/i.test(message)
          ? t(
              "peerSyncNotAuthorized",
              "The other computer has not authorized this pull. Open its Devices page and allow this computer for 5 minutes.",
            )
          : message,
      );
    } finally {
      setSyncBusy(false);
    }
  }, [syncSelection, syncTarget, t]);

  const applySettings = useCallback(async () => {
    if (!syncPreview) return;
    setSyncBusy(true);
    setSyncError("");
    try {
      const applied = await call("remote.settings.apply", { previewId: syncPreview.previewId });
      const name = syncTarget?.label?.trim() || syncTarget?.hostId || "";
      setNotice(
        applied.requiresRestart
          ? `${t("peerSyncAppliedRestart", "Settings applied; restart the app to finish applying appearance changes.")} (${name})`
          : `${t("peerSyncApplied", "Settings applied.")} (${name})`,
      );
      setSyncTarget(null);
      setSyncPreview(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setSyncError(
        /expired|过期/i.test(message) ? t("peerSyncExpired", "This preview expired; pull it again.") : message,
      );
    } finally {
      setSyncBusy(false);
    }
  }, [syncPreview, syncTarget, t]);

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
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            marginBottom: 6,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <h2 style={{ margin: 0, fontSize: 16, color: "var(--text)" }}>{t("devicesTab", "Devices")}</h2>
            <span
              style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--text-dim)" }}
            >
              <StatusDot
                color={
                  !remote.draft.enabled
                    ? "muted"
                    : remoteStatus?.state === "ready"
                      ? "success"
                      : remoteStatus?.state === "connecting"
                        ? "warning"
                        : "danger"
                }
                size="sm"
              />
              {remote.isLan && remote.relayStatus?.state === "port-conflict"
                ? remote.relayStateLabel
                : statusLabel(remoteStatus, t)}
            </span>
            {remote.draft.enabled ? (
              <Button type="button" size="sm" disabled={remote.reconnecting} onClick={remote.reconnect}>
                {remote.reconnecting ? t("remoteReconnecting", "Reconnecting…") : t("remoteReconnect", "Reconnect")}
              </Button>
            ) : null}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {t("remoteEnable", "Enable remote control")}
            </span>
            <Switch
              checked={remote.draft.enabled}
              loading={remote.saving}
              onChange={(enabled) => void remote.save({ ...remote.draft, enabled })}
              aria-label={t("remoteEnable", "Enable remote control")}
            />
          </div>
        </div>
        <p style={{ margin: "0 0 14px", fontSize: 12, lineHeight: 1.7, color: "var(--text-dim)" }}>
          {t(
            "peerDevicesDescription",
            "Connect your phone app or link computers through the same relay. Computer pairing grants no file access by itself; shared projects decide which folders each computer can use.",
          )}
        </p>

        <RemoteRelayCard state={remote} onOpenAccountTab={onOpenAccountTab} />

        <div
          role="tablist"
          aria-label={t("devicesTab", "Devices")}
          style={{
            display: "flex",
            gap: 16,
            borderBottom: "1px solid var(--border)",
            marginBottom: 14,
            flexWrap: "wrap",
          }}
        >
          <Button
            type="button"
            variant="ghost"
            className="pi-underline-tab"
            role="tab"
            aria-selected={deviceTab === "phone"}
            style={{ padding: "8px 2px", minHeight: 34, marginBottom: -1 }}
            onClick={() => setDeviceTab("phone")}
          >
            <span>{t("devicesPhoneTab", "Phone")}</span>
            <span
              style={{
                fontSize: 10.5,
                padding: "1px 6px",
                borderRadius: 999,
                border: "1px solid var(--border)",
                background: "var(--bg-subtle)",
                color: "var(--text-muted)",
              }}
            >
              {remote.devices.length}
            </span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="pi-underline-tab"
            role="tab"
            aria-selected={deviceTab === "computer"}
            style={{ padding: "8px 2px", minHeight: 34, marginBottom: -1 }}
            onClick={() => setDeviceTab("computer")}
          >
            <span>{t("devicesComputerTab", "Computers")}</span>
            <span
              style={{
                fontSize: 10.5,
                padding: "1px 6px",
                borderRadius: 999,
                border: "1px solid var(--border)",
                background: "var(--bg-subtle)",
                color: "var(--text-muted)",
              }}
            >
              {linked.length}
            </span>
          </Button>
        </div>

        <div role="tabpanel">
          {deviceTab === "phone" ? (
            <PhonePairingPanel state={remote} />
          ) : (
            <div style={{ display: "grid", gap: 12 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                  {officialActive
                    ? `${t("peerAccountDevices", "Account devices")}: ${officialDevices.length}`
                    : !remoteReady
                      ? t("peerPairEnableFirst", "Enable remote control above and wait for the relay connection.")
                      : `${t("peerLinkedDevices", "Linked computers")}: ${linked.length}`}
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  {officialActive ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={accountBusy || accountState?.status !== "logged_in"}
                      onClick={() => void refreshAccountDevices()}
                    >
                      {t("accountRefreshDevices", "Refresh devices")}
                    </Button>
                  ) : (
                    <>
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
                    </>
                  )}
                </div>
              </div>

              {officialActive ? (
                <div
                  role="note"
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 9,
                    padding: "11px 14px",
                    background: "var(--bg-subtle)",
                    display: "grid",
                    gap: 4,
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)" }}>
                    {t("peerAccountAutoTitle", "Same-account devices")}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)", lineHeight: 1.7 }}>
                    {t(
                      "peerAccountAutoBanner",
                      "Devices signed in to the same official account connect automatically. Settings sync (including API keys) can be pulled directly from a source computer without asking it for a 5-minute manual authorization.",
                    )}
                  </div>
                  {accountState?.user?.email ? (
                    <div style={{ fontSize: 11, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
                      {t("peerAccountEmail", "Account")}: {accountState.user.email}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {!officialActive && pairing ? (
                <div
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 9,
                    padding: 14,
                    background: "var(--bg-subtle)",
                    display: "grid",
                    gap: 8,
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)" }}>
                    {t("peerPairingSection", "Pair a computer")}
                  </div>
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
                  <div
                    style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "var(--text-dim)" }}
                  >
                    <StatusDot color="warning" size="sm" pulse />
                    {t("peerPairWaiting", "Waiting for the other computer to enter this code…")}
                    <span style={{ marginLeft: "auto" }}>{secondsLeft}s</span>
                  </div>
                </div>
              ) : null}

              {!officialActive && showInput && !pairing ? (
                <div
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 9,
                    padding: 14,
                    background: "var(--bg-subtle)",
                    display: "grid",
                    gap: 8,
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)" }}>
                    {t("peerPairingSection", "Pair a computer")}
                  </div>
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

              {officialActive ? (
                <section style={{ display: "grid", gap: 6 }}>
                  {accountState?.status !== "logged_in" ? (
                    <div role="note" style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.7 }}>
                      {accountState
                        ? t(
                            "peerAccountSignedOutHint",
                            "Sign in with your official account under Remote access & relay to see your devices and link them automatically.",
                          )
                        : t("peerAccountLoading", "Loading account devices…")}
                    </div>
                  ) : officialDevices.length === 0 ? (
                    <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                      {t("peerLinkedEmpty", "No computers linked yet.")}
                    </div>
                  ) : (
                    officialDevices.map((device) => {
                      const name = device.label?.trim() || device.deviceId;
                      const peer = linkedByHost.get(device.deviceId);
                      const fingerprint = peer?.fingerprint || device.e2eePublicKey || "";
                      const writeVal = readPolicyChoice(
                        peer?.policy?.allow?.write,
                        peer?.policy?.requireApproval?.write,
                      );
                      const shellVal = readPolicyChoice(
                        peer?.policy?.allow?.shell,
                        peer?.policy?.requireApproval?.shell,
                      );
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
                            flexWrap: "wrap",
                          }}
                        >
                          <StatusDot
                            color={device.online ? "success" : "muted"}
                            size="sm"
                            title={
                              device.online ? t("remoteDeviceOnline", "online") : t("remoteDeviceOffline", "offline")
                            }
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
                                {device.online
                                  ? t("remoteDeviceOnline", "online")
                                  : t("remoteDeviceOffline", "offline")}
                              </span>
                              {device.isCurrentDevice ? (
                                <span
                                  style={{
                                    fontSize: 10,
                                    flex: "none",
                                    padding: "1px 6px",
                                    borderRadius: 999,
                                    border: "1px solid var(--border)",
                                    color: "var(--text-dim)",
                                  }}
                                >
                                  {t("peerAccountCurrentDevice", "This device")}
                                </span>
                              ) : null}
                            </div>
                            <div style={{ fontSize: 10.5, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
                              {t("peerDeviceFingerprint", "Key fingerprint")}:{" "}
                              <span style={{ fontFamily: "var(--font-mono, monospace)" }}>
                                {fingerprint || t("peerAccountNoFingerprint", "Not reported yet")}
                              </span>
                            </div>
                            <div style={{ fontSize: 10.5, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
                              {t("peerDeviceHostId", "Host ID")}:{" "}
                              <span style={{ fontFamily: "var(--font-mono, monospace)" }}>{device.deviceId}</span>
                            </div>
                          </div>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 6,
                              flexWrap: "wrap",
                              justifyContent: "flex-end",
                            }}
                          >
                            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                              {t("peerWritePolicy", "Modify files")}
                            </span>
                            <Select
                              size="sm"
                              disabled={busy || accountBusy}
                              aria-label={`${t("peerWritePolicy", "Modify files")}: ${name}`}
                              value={writeVal}
                              style={{ minWidth: 132 }}
                              onChange={(choice) =>
                                void updateDevicePolicy(
                                  device.deviceId,
                                  applyPolicyChoice(peer?.policy, "write", choice),
                                )
                              }
                              options={[
                                { value: "inherit", label: t("peerPolicyInherit", "Follow default") },
                                { value: "deny", label: t("peerWritePolicyDeny", "Read-only") },
                                { value: "confirm", label: t("peerWritePolicyConfirm", "Ask before writing") },
                                { value: "allow", label: t("peerWritePolicyAllow", "Allow") },
                              ]}
                            />
                            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                              {t("peerShellPolicy", "Run commands")}
                            </span>
                            <Select
                              size="sm"
                              disabled={busy || accountBusy}
                              aria-label={`${t("peerShellPolicy", "Run commands")}: ${name}`}
                              value={shellVal}
                              style={{ minWidth: 168 }}
                              onChange={(choice) =>
                                void updateDevicePolicy(
                                  device.deviceId,
                                  applyPolicyChoice(peer?.policy, "shell", choice),
                                )
                              }
                              options={[
                                { value: "inherit", label: t("peerPolicyInherit", "Follow default") },
                                { value: "deny", label: t("peerShellPolicyDeny", "Do not allow") },
                                {
                                  value: "confirm",
                                  label: t("peerShellPolicyConfirm", "Ask before running (default)"),
                                },
                                { value: "allow", label: t("peerShellPolicyAllow", "Run without asking") },
                              ]}
                            />
                            {peer ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={busy || accountBusy || !peer.online}
                                onClick={() => openSync(peer)}
                              >
                                {t("peerSyncPull", "Sync settings")}
                              </Button>
                            ) : null}
                            <Button
                              type="button"
                              variant="danger"
                              size="sm"
                              disabled={busy || accountBusy}
                              onClick={() => void removeAccountDevice(device)}
                            >
                              {t("peerAccountRevoke", "Revoke")}
                            </Button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </section>
              ) : (
                <section>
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
                              title={
                                device.online ? t("remoteDeviceOnline", "online") : t("remoteDeviceOffline", "offline")
                              }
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
                                  {device.online
                                    ? t("remoteDeviceOnline", "online")
                                    : t("remoteDeviceOffline", "offline")}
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
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 6,
                                flexWrap: "wrap",
                                justifyContent: "flex-end",
                              }}
                            >
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={busy || !device.online}
                                title={t(
                                  "peerSyncGrantHint",
                                  "Let this computer read this machine's settings for 5 minutes",
                                )}
                                onClick={() => void authorizeSync(device)}
                              >
                                {t("peerSyncGrant", "Authorize 5 min")}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={busy || !device.online}
                                onClick={() => openSync(device)}
                              >
                                {t("peerSyncPull", "Sync settings")}
                              </Button>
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
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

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
                  <div style={{ display: "grid", gap: 10 }}>
                    <Checkbox
                      checked={security.allowWrite}
                      disabled={busy}
                      onChange={(checked) => void updateSecurity({ allowWrite: checked })}
                      label={t(
                        "peerAllowWrite",
                        "Allow linked computers to modify shared-project files (read-only if unchecked)",
                      )}
                    />
                    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      <label htmlFor={shellPolicyId} style={{ fontSize: 12, color: "var(--text)" }}>
                        {t("peerShellPolicy", "Run commands")}
                      </label>
                      <Select
                        id={shellPolicyId}
                        size="sm"
                        disabled={busy}
                        value={!security.allowShell ? "deny" : security.requireShellApproval ? "confirm" : "allow"}
                        style={{ minWidth: 220 }}
                        onChange={(next) => {
                          if (next === "deny") void updateSecurity({ allowShell: false, requireShellApproval: true });
                          else if (next === "allow")
                            void updateSecurity({ allowShell: true, requireShellApproval: false });
                          else void updateSecurity({ allowShell: true, requireShellApproval: true });
                        }}
                        options={[
                          { value: "deny", label: t("peerShellPolicyDeny", "Do not allow") },
                          { value: "confirm", label: t("peerShellPolicyConfirm", "Ask before running (default)") },
                          { value: "allow", label: t("peerShellPolicyAllow", "Run without asking") },
                        ]}
                      />
                    </div>
                  </div>
                </section>
              )}

              {!officialActive && linked.length > 0 && (
                <section style={{ marginTop: 18 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", marginBottom: 6 }}>
                    {t("peerPolicyOverrideTitle", "Per-device overrides")}
                  </div>
                  <div style={{ display: "grid", gap: 8 }}>
                    {linked.map((device) => {
                      const writeVal = readPolicyChoice(
                        device.policy?.allow?.write,
                        device.policy?.requireApproval?.write,
                      );
                      const shellVal = readPolicyChoice(
                        device.policy?.allow?.shell,
                        device.policy?.requireApproval?.shell,
                      );
                      return (
                        <div
                          key={`policy-${device.hostId}`}
                          style={{
                            border: "1px solid var(--border)",
                            borderRadius: 8,
                            padding: "8px 10px",
                            background: "var(--bg)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 10,
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ fontSize: 12, color: "var(--text)", fontWeight: 600 }}>
                            {device.label?.trim() || device.hostId}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                              {t("peerWritePolicy", "Modify files")}
                            </span>
                            <Select
                              size="sm"
                              disabled={busy}
                              aria-label={`${t("peerWritePolicy", "Modify files")}: ${device.label?.trim() || device.hostId}`}
                              value={writeVal}
                              style={{ minWidth: 132 }}
                              onChange={(choice) =>
                                void updateDevicePolicy(
                                  device.hostId,
                                  applyPolicyChoice(device.policy, "write", choice),
                                )
                              }
                              options={[
                                { value: "inherit", label: t("peerPolicyInherit", "Follow default") },
                                { value: "deny", label: t("peerWritePolicyDeny", "Read-only") },
                                { value: "confirm", label: t("peerWritePolicyConfirm", "Ask before writing") },
                                { value: "allow", label: t("peerWritePolicyAllow", "Allow") },
                              ]}
                            />
                            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                              {t("peerShellPolicy", "Run commands")}
                            </span>
                            <Select
                              size="sm"
                              disabled={busy}
                              aria-label={`${t("peerShellPolicy", "Run commands")}: ${device.label?.trim() || device.hostId}`}
                              value={shellVal}
                              style={{ minWidth: 168 }}
                              onChange={(choice) =>
                                void updateDevicePolicy(
                                  device.hostId,
                                  applyPolicyChoice(device.policy, "shell", choice),
                                )
                              }
                              options={[
                                { value: "inherit", label: t("peerPolicyInherit", "Follow default") },
                                { value: "deny", label: t("peerShellPolicyDeny", "Do not allow") },
                                {
                                  value: "confirm",
                                  label: t("peerShellPolicyConfirm", "Ask before running (default)"),
                                },
                                { value: "allow", label: t("peerShellPolicyAllow", "Run without asking") },
                              ]}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {linked.length > 0 && sharedProjects.length > 0 && (
                <section style={{ marginTop: 18 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", marginBottom: 4 }}>
                    {t("peerProjectPoliciesTitle", "Per-project overrides")}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.7, marginBottom: 8 }}>
                    {t(
                      "peerProjectPoliciesHint",
                      "Overrides apply on this computer only (never synced). When a folder belongs to multiple shared projects, the strictest rule wins.",
                    )}
                  </div>
                  <div style={{ display: "grid", gap: 8 }}>
                    {sharedProjects.map((project) => {
                      const writeVal = readPolicyChoice(
                        project.policy?.allow?.write,
                        project.policy?.requireApproval?.write,
                      );
                      const shellVal = readPolicyChoice(
                        project.policy?.allow?.shell,
                        project.policy?.requireApproval?.shell,
                      );
                      return (
                        <div
                          key={`project-policy-${project.projectId}`}
                          style={{
                            border: "1px solid var(--border)",
                            borderRadius: 8,
                            padding: "8px 10px",
                            background: "var(--bg)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 10,
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 12, color: "var(--text)", fontWeight: 600 }}>{project.name}</div>
                            <div
                              style={{
                                fontSize: 11,
                                color: "var(--text-dim)",
                                fontFamily: "var(--font-mono)",
                              }}
                            >
                              {project.roots.join(", ")}
                            </div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                              {t("peerWritePolicy", "Modify files")}
                            </span>
                            <Select
                              size="sm"
                              disabled={busy}
                              aria-label={`${t("peerWritePolicy", "Modify files")}: ${project.name}`}
                              value={writeVal}
                              style={{ minWidth: 132 }}
                              onChange={(choice) =>
                                void updateProjectPolicy(
                                  project.projectId,
                                  applyPolicyChoice(project.policy, "write", choice),
                                )
                              }
                              options={[
                                { value: "inherit", label: t("peerPolicyInherit", "Follow default") },
                                { value: "deny", label: t("peerWritePolicyDeny", "Read-only") },
                                { value: "confirm", label: t("peerWritePolicyConfirm", "Ask before writing") },
                                { value: "allow", label: t("peerWritePolicyAllow", "Allow") },
                              ]}
                            />
                            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                              {t("peerShellPolicy", "Run commands")}
                            </span>
                            <Select
                              size="sm"
                              disabled={busy}
                              aria-label={`${t("peerShellPolicy", "Run commands")}: ${project.name}`}
                              value={shellVal}
                              style={{ minWidth: 168 }}
                              onChange={(choice) =>
                                void updateProjectPolicy(
                                  project.projectId,
                                  applyPolicyChoice(project.policy, "shell", choice),
                                )
                              }
                              options={[
                                { value: "inherit", label: t("peerPolicyInherit", "Follow default") },
                                { value: "deny", label: t("peerShellPolicyDeny", "Do not allow") },
                                {
                                  value: "confirm",
                                  label: t("peerShellPolicyConfirm", "Ask before running (default)"),
                                },
                                { value: "allow", label: t("peerShellPolicyAllow", "Run without asking") },
                              ]}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>

        <Dialog
          open={Boolean(syncTarget)}
          onClose={closeSync}
          ariaLabel={t("peerSyncTitle", "Sync settings from another computer")}
          width={580}
        >
          {syncTarget ? (
            <div style={{ padding: 22, display: "grid", gap: 13 }}>
              <div style={{ display: "grid", gap: 4 }}>
                <h2 style={{ margin: 0, fontSize: 15, color: "var(--text)" }}>
                  {t("peerSyncTitle", "Sync settings from another computer")}
                </h2>
                <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                  {syncTarget.label?.trim() || syncTarget.hostId}
                </div>
              </div>
              <p style={{ margin: 0, fontSize: 12, lineHeight: 1.7, color: "var(--text-dim)" }}>
                {t(
                  "peerSyncDescription",
                  "The other computer must authorize this pull first. Nothing is written until you review the preview and confirm.",
                )}
              </p>

              <div style={{ display: "grid", gap: 7 }}>
                <Checkbox
                  checked={syncSelection.models}
                  disabled={syncBusy}
                  onChange={(models) => {
                    setSyncSelection((value) => ({ ...value, models }));
                    setSyncPreview(null);
                  }}
                  label={t("peerSyncModels", "Model providers and API keys")}
                />
                <Checkbox
                  checked={syncSelection.modelPrefs}
                  disabled={syncBusy}
                  onChange={(modelPrefs) => {
                    setSyncSelection((value) => ({ ...value, modelPrefs }));
                    setSyncPreview(null);
                  }}
                  label={t("peerSyncModelPrefs", "Default model, enabled models and thinking level")}
                />
                <Checkbox
                  checked={syncSelection.appearance}
                  disabled={syncBusy}
                  onChange={(appearance) => {
                    setSyncSelection((value) => ({ ...value, appearance }));
                    setSyncPreview(null);
                  }}
                  label={t("peerSyncAppearance", "Language, theme, chat appearance and session list mode")}
                />
                <Checkbox
                  checked={syncSelection.agentPrefs}
                  disabled={syncBusy}
                  onChange={(agentPrefs) => {
                    setSyncSelection((value) => ({ ...value, agentPrefs }));
                    setSyncPreview(null);
                  }}
                  label={t(
                    "peerSyncAgentPrefs",
                    "Agent and session preferences (tool preset, cache warming, AI feedback)",
                  )}
                />
                <Checkbox
                  checked={syncSelection.webSearch}
                  disabled={syncBusy}
                  onChange={(webSearch) => {
                    setSyncSelection((value) => ({ ...value, webSearch }));
                    setSyncPreview(null);
                  }}
                  label={t("peerSyncWebSearch", "Web search settings and API keys")}
                />
              </div>

              {syncSelection.models || syncSelection.webSearch ? (
                <div
                  style={{
                    display: "grid",
                    gap: 8,
                    padding: 10,
                    border: "1px solid var(--border)",
                    borderRadius: 7,
                    background: "color-mix(in srgb, var(--border) 28%, transparent)",
                  }}
                >
                  <Checkbox
                    checked={syncSelection.includeSecrets}
                    disabled={syncBusy}
                    onChange={(includeSecrets) => {
                      setSyncSelection((value) => ({
                        ...value,
                        includeSecrets,
                        fingerprintConfirmed: includeSecrets ? value.fingerprintConfirmed : false,
                      }));
                      setSyncPreview(null);
                    }}
                    label={t(
                      "peerSyncIncludeSecrets",
                      "Include static API keys (models & web search; OAuth logins are never copied)",
                    )}
                  />
                  {syncSelection.includeSecrets ? (
                    <>
                      <div style={{ fontSize: 10.5, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
                        {t("peerSyncFingerprintLabel", "Source key fingerprint")}:{" "}
                        <span style={{ fontFamily: "var(--font-mono, monospace)" }}>{syncTarget.fingerprint}</span>
                      </div>
                      <Checkbox
                        checked={syncSelection.fingerprintConfirmed}
                        disabled={syncBusy}
                        onChange={(fingerprintConfirmed) => {
                          setSyncSelection((value) => ({ ...value, fingerprintConfirmed }));
                          setSyncPreview(null);
                        }}
                        label={t(
                          "peerSyncFingerprintConfirm",
                          "I have compared this fingerprint on the other computer",
                        )}
                      />
                    </>
                  ) : (
                    <div style={{ fontSize: 10.5, color: "var(--warning)", lineHeight: 1.6 }}>
                      {t(
                        "peerSyncNoSecretsWarning",
                        "Models and web search settings will be synced without API keys (existing target web search keys stay untouched). Use this only if this computer gets keys another way.",
                      )}
                    </div>
                  )}
                </div>
              ) : null}

              {syncPreview ? (
                <div
                  style={{
                    display: "grid",
                    gap: 8,
                    padding: 11,
                    border: "1px solid var(--border)",
                    borderRadius: 7,
                    maxHeight: 230,
                    overflowY: "auto",
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text)" }}>
                    {t("peerSyncPreviewTitle", "Preview")}
                  </div>
                  {syncPreview.models ? (
                    <div style={{ display: "grid", gap: 3, fontSize: 11, color: "var(--text-dim)" }}>
                      <div>
                        {t("peerSyncModelSummary", "Models")}:{" "}
                        <span style={{ color: "var(--success)" }}>+{syncPreview.models.added.length}</span> /{" "}
                        <span style={{ color: "var(--warning)" }}>~{syncPreview.models.modified.length}</span> /{" "}
                        <span style={{ color: "var(--danger)" }}>-{syncPreview.models.removed.length}</span> (
                        {t("peerSyncUnchanged", "unchanged")} {syncPreview.models.unchanged})
                      </div>
                      {syncPreview.includeSecrets ? (
                        <div>
                          {t("peerSyncSecretCount", "Saved API keys")}: {syncPreview.secretCount}
                        </div>
                      ) : null}
                      {[
                        ...syncPreview.models.added.map((name) => `+ ${name}`),
                        ...syncPreview.models.modified.map((name) => `~ ${name}`),
                        ...syncPreview.models.removed.map((name) => `- ${name}`),
                      ].map((line) => (
                        <div
                          key={line}
                          style={{
                            fontFamily: "var(--font-mono, monospace)",
                            color: line.startsWith("+")
                              ? "var(--success)"
                              : line.startsWith("~")
                                ? "var(--warning)"
                                : "var(--danger)",
                            overflowWrap: "anywhere",
                          }}
                        >
                          {line}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {(
                    [
                      ["m", syncPreview.modelPrefs?.changes],
                      ["a", syncPreview.appearance?.changes],
                      ["ap", syncPreview.agentPrefs?.changes],
                      ["ws", syncPreview.webSearch?.changes],
                    ] as const
                  ).map(([prefix, changes]) =>
                    changes?.length ? (
                      <div key={prefix} style={{ display: "grid", gap: 3, fontSize: 11, color: "var(--text-dim)" }}>
                        {changes.map((change) => (
                          <div key={`${prefix}-${change.field}`} style={{ overflowWrap: "anywhere" }}>
                            {fieldLabel(change.field, t)}: {change.before || "—"} → {change.after || "—"}
                          </div>
                        ))}
                      </div>
                    ) : null,
                  )}
                  {syncPreview.requiresRestart ? (
                    <div style={{ fontSize: 11, color: "var(--warning)" }}>
                      {t("peerSyncRestartHint", "Appearance changes take full effect after restarting the app.")}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {syncError ? (
                <div role="alert" style={{ fontSize: 11.5, color: "var(--danger)", lineHeight: 1.6 }}>
                  {syncError}
                </div>
              ) : null}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <Button type="button" size="sm" disabled={syncBusy} onClick={closeSync}>
                  {t("peerSyncCancel", "Cancel")}
                </Button>
                {syncPreview ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={syncBusy}
                    onClick={() => void applySettings()}
                  >
                    {t("peerSyncApply", "Overwrite and apply")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={
                      syncBusy ||
                      !(
                        syncSelection.models ||
                        syncSelection.modelPrefs ||
                        syncSelection.appearance ||
                        syncSelection.agentPrefs ||
                        syncSelection.webSearch
                      ) ||
                      ((syncSelection.models || syncSelection.webSearch) &&
                        syncSelection.includeSecrets &&
                        !syncSelection.fingerprintConfirmed)
                    }
                    onClick={() => void pullSettings()}
                  >
                    {syncBusy ? t("peerSyncPulling", "Pulling…") : t("peerSyncPreviewAction", "Preview")}
                  </Button>
                )}
              </div>
            </div>
          ) : null}
        </Dialog>

        {dialog}
      </div>
    </div>
  );
}
