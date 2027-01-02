import { useEffect, useState } from "react";
import { useI18n } from "@/i18n";
import type { AccountState, RemoteControlConfig } from "@contract/desktop";
import { Button } from "@/components/ui/Button";
import { StatusDot } from "@/components/ui/StatusDot";
import { Switch } from "@/components/ui/Switch";
import { UserRound } from "lucide-react";
import { RemoteRelayCard, useRemoteControlState, type RemoteControlState } from "./RemoteControlCard";
import { PeerDevicesSettings, type PeerDevicesPane } from "./PeerDevicesSettings";
import {
  AccountAuthForm,
  AccountDangerZone,
  AccountMessages,
  AccountSignOutButton,
  DEFAULT_OFFICIAL_ACCOUNT_API_URL,
  OfficialModeBanner,
  useOfficialAccountSession,
  useOfficialModeActivation,
  type OfficialAccountSession,
} from "./OfficialAccountPanel";
import "./account-devices.css";

type Translate = (key: string, fallback: string) => string;

/** Device panes of the merged page: phone pairing and computer linking. */
export type AccountDevicesPane = PeerDevicesPane;

export interface AccountDevicesSettingsProps {
  /**
   * Pane to open. The legacy `devices` deep link (Permissions → "Open Devices
   * settings") opens the computer pane, which is where peer pairing lives.
   */
  initialPane?: AccountDevicesPane;
}

/**
 * Settings → 账号和设备: one page for the relay connection and every device
 * list. The shared header owns the account identity, the relay state and the
 * connection facts exactly once, plus the sign-in form while signed out and
 * the official-mode switch banner while signed in on another relay. The two
 * device lists are flat tabs underneath, and the delete-account danger zone
 * closes the page. Account devices are not listed separately anymore: the
 * phone and computer panes already show the same devices by type.
 */
export function AccountDevicesSettings({ initialPane = "phone" }: AccountDevicesSettingsProps = {}) {
  const { t } = useI18n();
  const remote = useRemoteControlState();
  const activation = useOfficialModeActivation(remote.reloadConfig);
  const session = useOfficialAccountSession({
    remoteMode: remote.config?.mode ?? null,
    onActivateOfficialMode: activation.activateOfficialMode,
  });
  const [pane, setPane] = useState<AccountDevicesPane>(initialPane);
  const [authOpen, setAuthOpen] = useState(false);

  // A new deep link (phone ⇄ computer) wins over the pane the user picked, so
  // "Open Devices settings" always lands on the computer pairing pane.
  useEffect(() => {
    setPane(initialPane);
  }, [initialPane]);

  const signedIn = session.account.status === "logged_in";
  const verifying = session.account.status === "needs_verification";

  // A pending email verification is reachable from the identity row alone:
  // expand its form as soon as the account enters that state.
  useEffect(() => {
    if (verifying) setAuthOpen(true);
  }, [verifying]);

  const panes: { id: AccountDevicesPane; label: string }[] = [
    { id: "phone", label: t("devicesPhoneTab", "Phone") },
    { id: "computer", label: t("devicesComputerTab", "Computers") },
  ];

  return (
    <div className="pi-account-devices-page">
      <div className="pi-account-devices-inner">
        <ConnectionHeader
          remote={remote}
          account={session.account}
          session={session}
          switchingMode={activation.switchingMode}
          onActivateOfficialMode={activation.activateOfficialMode}
          modeNotice={activation.modeNotice}
          modeError={activation.modeError}
          authOpen={authOpen}
          onToggleAuth={() => setAuthOpen((open) => !open)}
        />

        <div
          role="tablist"
          aria-label={t("accountDevicesTab", "Account & Devices")}
          className="pi-account-devices-tabs"
        >
          {panes.map((entry) => (
            <Button
              key={entry.id}
              id={`settings-account-devices-tab-${entry.id}`}
              type="button"
              variant="ghost"
              role="tab"
              className="pi-underline-tab"
              aria-selected={pane === entry.id}
              aria-controls="settings-account-devices-panel"
              style={{ padding: "8px 2px", minHeight: 34, marginBottom: -1 }}
              onClick={() => setPane(entry.id)}
            >
              {entry.label}
            </Button>
          ))}
        </div>

        <div
          id="settings-account-devices-panel"
          role="tabpanel"
          aria-labelledby={`settings-account-devices-tab-${pane}`}
          className="pi-account-devices-panel"
        >
          <PeerDevicesSettings pane={pane} remote={remote} />
        </div>

        {signedIn ? <AccountDangerZone session={session} page showMessages /> : null}
      </div>
    </div>
  );
}

function modeText(mode: RemoteControlConfig["mode"] | null, t: Translate): string {
  switch (mode) {
    case "official":
      return t("remoteModeOfficial", "Official account (auto-link same account)");
    case "lan":
      return t("remoteModeLan", "LAN (built-in relay)");
    case "custom":
      return t("remoteModeCustom", "Custom relay (VPS etc.)");
    default:
      return t("accountModeNotConfigured", "Not configured yet");
  }
}

/** Relay label mirrors the peer page's old status line, including LAN port conflicts. */
function connectionLabel(remote: RemoteControlState, t: Translate): string {
  if (!remote.draft.enabled) return t("remoteStateDisabled", "Disabled");
  if (remote.isLan && remote.relayStatus?.state === "port-conflict") return remote.relayStateLabel;
  switch (remote.remoteStatus?.state) {
    case "ready":
      return t("remoteStateReady", "Connected");
    case "stopped":
      return t("remoteStateStopped", "Offline (auto-reconnecting)");
    case "disabled":
      return t("remoteStateDisabled", "Disabled");
    default:
      return t("remoteStateConnecting", "Connecting…");
  }
}

function connectionTone(remote: RemoteControlState): "muted" | "success" | "warning" | "danger" {
  if (!remote.draft.enabled) return "muted";
  switch (remote.remoteStatus?.state) {
    case "ready":
      return "success";
    case "connecting":
      return "warning";
    default:
      return "danger";
  }
}

/** The relay address a device would dial for the current mode. */
function serverAddress(remote: RemoteControlState, account: AccountState): string {
  switch (remote.draft.mode) {
    case "lan":
      return remote.active?.url ?? `ws://127.0.0.1:${remote.draft.lanPort}/ws`;
    case "official":
      return remote.config?.accountApiUrl?.trim() || account.apiUrl.trim() || DEFAULT_OFFICIAL_ACCOUNT_API_URL;
    default:
      return remote.draft.relayUrl.trim();
  }
}

/**
 * Shared connection header: account identity with its session action (sign
 * out while signed in, the sign-in toggle while signed out), the relay state
 * with reconnect, the remote-control master switch and the connection facts
 * (mode / server / this PC), plus — while signed in on a lan/custom relay —
 * the official-mode switch banner, and the expanded auth form below the
 * connection rows while signed out.
 */
function ConnectionHeader({
  remote,
  account,
  session,
  switchingMode,
  onActivateOfficialMode,
  modeNotice,
  modeError,
  authOpen,
  onToggleAuth,
}: {
  remote: RemoteControlState;
  account: AccountState;
  session: OfficialAccountSession;
  switchingMode: boolean;
  onActivateOfficialMode: () => void | Promise<void>;
  modeNotice: string;
  modeError: string;
  authOpen: boolean;
  onToggleAuth: () => void;
}) {
  const { t } = useI18n();
  const [editingServer, setEditingServer] = useState(false);

  const signedIn = account.status === "logged_in";
  const verifying = account.status === "needs_verification";
  const email = account.user?.email?.trim() || account.pendingEmail?.trim() || "";
  const initial = email ? (email[0] ?? "").toUpperCase() : "";
  const emailVerified = Boolean(account.user?.emailVerified);
  const identityLabel = signedIn
    ? t("accountLoggedIn", "Signed in")
    : verifying
      ? t("accountVerifyTitle", "Verify your email")
      : t("accountDevicesSignedOut", "Not signed in");
  const serverUrl = serverAddress(remote, account);
  const remoteMode = remote.config?.mode ?? null;

  return (
    <header className="pi-connection-header">
      <div className="pi-connection-head">
        <div className="pi-connection-identity">
          <span className="pi-connection-avatar" aria-hidden="true">
            {signedIn && initial ? initial : <UserRound size={17} />}
          </span>
          <div className="pi-connection-identity-text">
            <span className="pi-connection-status">{identityLabel}</span>
            {email ? (
              <span className="pi-connection-email" title={email}>
                {email}
              </span>
            ) : (
              <span className="pi-connection-hint">
                {t("accountDevicesSignInHint", "Sign in to link this computer automatically.")}
              </span>
            )}
          </div>
          {signedIn ? (
            <span className="pi-connection-pill" data-tone={emailVerified ? "success" : "warning"}>
              <StatusDot color={emailVerified ? "success" : "warning"} size="sm" />
              {emailVerified
                ? t("accountVerifiedBadge", "Email verified")
                : t("accountErrorEmailNotVerified", "Verify your email address before signing in.")}
            </span>
          ) : null}
          <span className="pi-connection-identity-action">
            {signedIn ? (
              <AccountSignOutButton session={session} />
            ) : (
              <Button
                type="button"
                size="sm"
                variant="primary"
                aria-expanded={authOpen}
                aria-controls="settings-account-auth-form"
                onClick={onToggleAuth}
              >
                {t("accountSignIn", "Sign in")}
              </Button>
            )}
          </span>
        </div>

        <div className="pi-connection-relay">
          <span className="pi-connection-state">
            <StatusDot color={connectionTone(remote)} size="sm" />
            {connectionLabel(remote, t)}
          </span>
          {remote.draft.enabled ? (
            <Button type="button" size="sm" disabled={remote.reconnecting} onClick={remote.reconnect}>
              {remote.reconnecting ? t("remoteReconnecting", "Reconnecting…") : t("remoteReconnect", "Reconnect")}
            </Button>
          ) : null}
          <span className="pi-connection-switch">
            {t("remoteEnable", "Enable remote control")}
            <Switch
              checked={remote.draft.enabled}
              loading={remote.saving}
              onChange={(enabled) => void remote.save({ ...remote.draft, enabled })}
              aria-label={t("remoteEnable", "Enable remote control")}
            />
          </span>
        </div>
      </div>

      <dl className="pi-connection-rows">
        <div className="pi-connection-row">
          <dt>{t("accountModeLabel", "Connection mode")}</dt>
          <dd>{modeText(remote.draft.mode, t)}</dd>
        </div>
        <div className="pi-connection-row">
          <dt>{t("accountServerLabel", "Server")}</dt>
          <dd>
            <code title={serverUrl}>{serverUrl}</code>
          </dd>
          <div className="pi-connection-actions">
            <Button type="button" size="sm" onClick={() => remote.copy(serverUrl, "url")}>
              {remote.copied === "url" ? t("remoteCopied", "Copied") : t("remoteCopyAddress", "Copy address")}
            </Button>
            <Button
              type="button"
              size="sm"
              aria-expanded={editingServer}
              onClick={() => setEditingServer((value) => !value)}
            >
              {t("remoteEditServer", "Edit server")}
            </Button>
          </div>
        </div>
        <div className="pi-connection-row">
          <dt>{t("remotePcNameShort", "This PC")}</dt>
          <dd>{remote.draft.name.trim() || t("peerUnnamedComputer", "Unnamed computer")}</dd>
        </div>
      </dl>

      <p className="pi-connection-caption">
        {t(
          "peerDevicesDescription",
          "Connect your phone app or link computers through the same relay. Computer pairing grants no file access by itself; shared projects decide which folders each computer can use.",
        )}
      </p>

      {signedIn ? (
        <OfficialModeBanner
          session={session}
          remoteMode={remoteMode}
          switchingMode={switchingMode}
          onActivateOfficialMode={onActivateOfficialMode}
        />
      ) : null}

      {modeNotice ? (
        <div className="pi-account-message" data-tone="success" role="status">
          {modeNotice}
        </div>
      ) : null}
      {modeError ? (
        <div className="pi-account-message" data-tone="error" role="alert">
          {modeError}
        </div>
      ) : null}

      {!signedIn && !authOpen ? <AccountMessages error={session.error} notice={session.notice} /> : null}

      {!signedIn && authOpen ? (
        <AccountAuthForm
          session={session}
          layout="page"
          id="settings-account-auth-form"
          remoteMode={remoteMode}
          onActivateOfficialMode={onActivateOfficialMode}
        />
      ) : null}

      {editingServer ? <RemoteRelayCard state={remote} /> : null}
    </header>
  );
}
