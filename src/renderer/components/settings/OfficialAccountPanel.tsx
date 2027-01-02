import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useI18n } from "@/i18n";
import type { AccountActionResult, AccountState, PiBridge, RemoteControlConfig } from "@contract/desktop";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { SecretTextInput } from "@/components/ui/SecretTextInput";
import { StatusDot } from "@/components/ui/StatusDot";
import { ChevronDown, KeyRound, Mail } from "lucide-react";
import "./official-account.css";

/** Exact account surface from docs/official-account-contract.md. */
type AccountMethod =
  | "accountRegister"
  | "accountVerifyEmail"
  | "accountResendVerification"
  | "accountLogin"
  | "accountLogout"
  | "accountForgotPassword"
  | "accountResetPassword"
  | "accountRefreshDevices"
  | "accountRemoveDevice"
  | "accountDelete";

export type AccountBridge = Pick<PiBridge, AccountMethod | "getAccountState" | "onAccountStateChanged">;

/** Renderer mirror of the main-process defaults, shown before anything is configured. */
export const DEFAULT_RELAY_URL = "ws://127.0.0.1:8788/ws";
export const DEFAULT_OFFICIAL_ACCOUNT_API_URL = "https://relay.infocloud.top";

export type AccountRemoteMode = RemoteControlConfig["mode"];

/**
 * Flip `remoteControl` to official mode while keeping the existing lan/custom
 * fallback (relay URL, LAN port, display name, host identity) intact, so the
 * user can always switch back without re-entering the server address.
 * Main normalizes the official relay URL from `accountApiUrl`.
 */
export async function activateOfficialAccountMode(apiUrl?: string): Promise<void> {
  const bridge = window.piBridge;
  const current = (await bridge.getUiState()).remoteControl ?? null;
  const trimmedUrl = apiUrl?.trim();
  const accountApiUrl = trimmedUrl || current?.accountApiUrl?.trim();
  const next: RemoteControlConfig = {
    enabled: true,
    mode: "official",
    relayUrl: current?.relayUrl?.trim() || DEFAULT_RELAY_URL,
    ...(current?.lanPort !== undefined ? { lanPort: current.lanPort } : {}),
    ...(current?.name ? { name: current.name } : {}),
    ...(current?.hostId ? { hostId: current.hostId } : {}),
    ...(accountApiUrl ? { accountApiUrl } : {}),
  };
  await bridge.setUiState({ remoteControl: next });
}

/** Defensive accessor: preload may not expose the account API in older builds. */
export function accountBridge(): Partial<AccountBridge> {
  if (typeof window === "undefined") return {};
  return (window.piBridge ?? {}) as unknown as Partial<AccountBridge>;
}

export function emptyAccountState(): AccountState {
  return { status: "logged_out", apiUrl: "", devices: [] };
}

export function normalizeAccountState(state: AccountState | null | undefined): AccountState {
  if (!state) return emptyAccountState();
  return {
    status: state.status ?? "logged_out",
    apiUrl: state.apiUrl ?? "",
    ...(state.user ? { user: state.user } : {}),
    ...(state.pendingEmail ? { pendingEmail: state.pendingEmail } : {}),
    devices: Array.isArray(state.devices) ? state.devices : [],
    ...(state.lastError ? { lastError: state.lastError } : {}),
  };
}

async function invokeAccount(method: AccountMethod, arg?: unknown): Promise<AccountActionResult | null> {
  const bridge = accountBridge();
  const fn = bridge[method];
  if (typeof fn !== "function") return null;
  return (fn as (value?: unknown) => Promise<AccountActionResult>)(arg);
}

type Translate = (key: string, fallback: string) => string;

function actionErrorText(code: string | undefined, t: Translate): string {
  switch (code) {
    case "invalid_credentials":
      return t("accountErrorInvalidCredentials", "Incorrect email or password.");
    case "email_not_verified":
      return t("accountErrorEmailNotVerified", "Verify your email address before signing in.");
    case "email_exists":
      return t("accountErrorEmailExists", "An account with this email already exists.");
    case "device_limit_reached":
      return t(
        "accountErrorDeviceLimitReached",
        "This account already has the maximum number of devices. Remove one first.",
      );
    case "invalid_token":
      return t("accountErrorInvalidToken", "That token is invalid or expired.");
    case "rate_limited":
      return t("accountErrorRateLimited", "Too many attempts. Wait a moment and try again.");
    case "invalid_input":
      return t("accountErrorInvalidInput", "Check the email and password format.");
    case "mailer_unavailable":
      return t("accountErrorMailerUnavailable", "The server could not send email right now. Try again later.");
    case "device_id_conflict":
      return t("accountErrorDeviceIdConflict", "This device ID is already linked to another account.");
    case "invalid_refresh_token":
      return t("accountErrorInvalidRefreshToken", "Your session expired. Sign in again.");
    case "device_not_found":
      return t("accountErrorDeviceNotFound", "That device is no longer on the account.");
    case "network":
      return t("accountErrorNetwork", "Cannot reach the account server. Check the server URL and network.");
    default:
      return t("accountActionFailed", "The account action failed. Try again.");
  }
}

/** Label row + control: 13px medium label, 6px gap, standard 36px input. */
function AccountField({
  id,
  label,
  trailing,
  children,
}: {
  id: string;
  label: string;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="pi-account-field">
      <div className="pi-account-label-row">
        <label htmlFor={id} className="pi-account-label">
          {label}
        </label>
        {trailing}
      </div>
      {children}
    </div>
  );
}

/** Focused state header (verification / forgot / reset): icon badge + title. */
function AccountStateHead({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="pi-account-state">
      <span className="pi-account-state-icon" aria-hidden="true">
        {icon}
      </span>
      <h3 className="pi-account-state-title">{title}</h3>
      {children}
    </div>
  );
}

/** Full-width two-segment switch replacing the old right-floating mini buttons. */
function AuthModeTabs({
  mode,
  onMode,
  disabled,
}: {
  mode: AuthMode;
  onMode: (mode: AuthMode) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="pi-account-segmented" role="group" aria-label={t("accountSection", "Official account")}>
      <Button type="button" size="sm" pressed={mode === "signin"} disabled={disabled} onClick={() => onMode("signin")}>
        {t("accountSignIn", "Sign in")}
      </Button>
      <Button
        type="button"
        size="sm"
        pressed={mode === "register"}
        disabled={disabled}
        onClick={() => onMode("register")}
      >
        {t("accountRegister", "Register")}
      </Button>
    </div>
  );
}

type AuthMode = "signin" | "register" | "verify" | "forgot" | "reset";

export interface OfficialAccountPanelProps {
  /** `card` is the inline panel inside the relay card; `page` is the standalone page composition. */
  layout?: "card" | "page";
  /** Current remote-control mode, so the panel can offer the official-mode switch. */
  remoteMode?: AccountRemoteMode | null;
  /** True while the owner switches `remoteControl` to official mode. */
  switchingMode?: boolean;
  /** Page-only: flip `remoteControl` to official mode (also runs after sign-in). */
  onActivateOfficialMode?: () => void | Promise<void>;
}

/**
 * Account session state for the official email+password flow: the account
 * subscription, form fields, busy/error/notice and every account action.
 * Passwords and tokens stay in local state only and are never written to
 * uiState. The presentational pieces below (auth form, sign-out button,
 * danger zone, official-mode banner) consume this one hook so their host can
 * place each piece where it belongs without duplicating the flow logic.
 */
export function useOfficialAccountSession({
  remoteMode = null,
  onActivateOfficialMode,
}: {
  remoteMode?: AccountRemoteMode | null;
  onActivateOfficialMode?: () => void | Promise<void>;
} = {}) {
  const { t } = useI18n();
  const [account, setAccount] = useState<AccountState>(emptyAccountState);
  const [mode, setMode] = useState<AuthMode>("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [verificationToken, setVerificationToken] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newPasswordConfirm, setNewPasswordConfirm] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let disposed = false;
    const bridge = accountBridge();
    const apply = (next: AccountState | null | undefined) => {
      if (disposed) return;
      const normalized = normalizeAccountState(next);
      setAccount(normalized);
      if (normalized.status === "needs_verification") setMode("verify");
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

  const apiUrl = serverUrl.trim() || undefined;

  const applyResult = useCallback(
    (result: AccountActionResult | null): boolean => {
      if (!result) {
        setError(t("accountActionFailed", "The account action failed. Try again."));
        return false;
      }
      if (result.state) setAccount(normalizeAccountState(result.state));
      if (!result.ok) {
        setError(actionErrorText(result.code, t));
        if (result.code === "email_not_verified") setMode("verify");
        return false;
      }
      setError("");
      return true;
    },
    [t],
  );

  const networkError = useCallback(() => {
    setError(t("accountErrorNetwork", "Cannot reach the account server. Check the server URL and network."));
  }, [t]);

  const signIn = useCallback(async () => {
    if (busy) return;
    if (!email.trim()) {
      setError(t("accountEmailRequired", "Enter your email address."));
      return;
    }
    if (!password) {
      setError(t("accountPasswordRequired", "Enter your password."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await invokeAccount("accountLogin", { email: email.trim(), password, apiUrl });
      if (applyResult(result)) {
        setPassword("");
        setMode("signin");
        setNotice("");
        // Signing in is the user's request to use the account path: flip the
        // relay mode too instead of leaving it on a stale lan/custom target.
        if (onActivateOfficialMode && remoteMode !== null && remoteMode !== "official") {
          void onActivateOfficialMode();
        }
      }
    } catch {
      networkError();
    } finally {
      setBusy(false);
    }
  }, [applyResult, busy, apiUrl, email, networkError, onActivateOfficialMode, password, remoteMode, t]);

  const register = useCallback(async () => {
    if (busy) return;
    if (!email.trim()) {
      setError(t("accountEmailRequired", "Enter your email address."));
      return;
    }
    if (password.length < 8) {
      setError(t("accountPasswordTooShort", "Use at least 8 characters."));
      return;
    }
    if (password !== confirmPassword) {
      setError(t("accountPasswordMismatch", "The passwords do not match."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await invokeAccount("accountRegister", {
        email: email.trim(),
        password,
        apiUrl,
      });
      if (applyResult(result)) {
        setPassword("");
        setConfirmPassword("");
        setMode("verify");
      }
    } catch {
      networkError();
    } finally {
      setBusy(false);
    }
  }, [applyResult, busy, apiUrl, confirmPassword, email, networkError, password, t]);

  const pendingEmail = account.pendingEmail?.trim() || account.user?.email?.trim() || email.trim();

  const resendVerification = useCallback(async () => {
    if (busy) return;
    if (!pendingEmail) {
      setError(t("accountEmailRequired", "Enter your email address."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await invokeAccount("accountResendVerification", { email: pendingEmail, apiUrl });
      if (applyResult(result)) {
        setNotice(t("accountResendSent", "Verification email sent."));
      }
    } catch {
      networkError();
    } finally {
      setBusy(false);
    }
  }, [applyResult, apiUrl, busy, networkError, pendingEmail, t]);

  const verifyEmail = useCallback(async () => {
    if (busy) return;
    const token = verificationToken.trim();
    if (!token) {
      setError(t("accountTokenRequired", "Enter the token from the email."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await invokeAccount("accountVerifyEmail", { token, apiUrl });
      if (applyResult(result)) {
        setVerificationToken("");
        setMode("signin");
        setNotice(t("accountVerified", "Email verified. You can sign in now."));
      }
    } catch {
      networkError();
    } finally {
      setBusy(false);
    }
  }, [applyResult, apiUrl, busy, networkError, t, verificationToken]);

  const forgotPassword = useCallback(async () => {
    if (busy) return;
    if (!email.trim()) {
      setError(t("accountEmailRequired", "Enter your email address."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await invokeAccount("accountForgotPassword", { email: email.trim(), apiUrl });
      if (applyResult(result)) {
        setMode("reset");
        setNotice(t("accountResetSent", "If that email is registered, a reset link is on its way."));
      }
    } catch {
      networkError();
    } finally {
      setBusy(false);
    }
  }, [applyResult, apiUrl, busy, email, networkError, t]);

  const resetPassword = useCallback(async () => {
    if (busy) return;
    const token = resetToken.trim();
    if (!token) {
      setError(t("accountTokenRequired", "Enter the token from the email."));
      return;
    }
    if (newPassword.length < 8) {
      setError(t("accountPasswordTooShort", "Use at least 8 characters."));
      return;
    }
    if (newPassword !== newPasswordConfirm) {
      setError(t("accountPasswordMismatch", "The passwords do not match."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await invokeAccount("accountResetPassword", { token, newPassword, apiUrl });
      if (applyResult(result)) {
        setResetToken("");
        setNewPassword("");
        setNewPasswordConfirm("");
        setMode("signin");
        setNotice(t("accountResetDone", "Password reset. Sign in with your new password."));
      }
    } catch {
      networkError();
    } finally {
      setBusy(false);
    }
  }, [applyResult, apiUrl, busy, networkError, newPassword, newPasswordConfirm, resetToken, t]);

  const refreshDevices = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await invokeAccount("accountRefreshDevices");
      if (result) applyResult(result);
    } catch {
      networkError();
    } finally {
      setBusy(false);
    }
  }, [applyResult, busy, networkError]);

  const signOut = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await invokeAccount("accountLogout");
      if (applyResult(result)) {
        setMode("signin");
        setDeleteOpen(false);
        setDeletePassword("");
        setNotice(t("accountSignedOut", "Signed out."));
      }
    } catch {
      networkError();
    } finally {
      setBusy(false);
    }
  }, [applyResult, busy, networkError, t]);

  const deleteAccount = useCallback(async () => {
    if (busy) return;
    if (!deletePassword) {
      setError(t("accountPasswordRequired", "Enter your password."));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await invokeAccount("accountDelete", deletePassword);
      if (applyResult(result)) {
        setDeleteOpen(false);
        setDeletePassword("");
        setMode("signin");
        setNotice(t("accountDeleteDone", "Account deleted."));
      }
    } catch {
      networkError();
    } finally {
      setBusy(false);
    }
  }, [applyResult, busy, deletePassword, networkError, t]);

  const backToSignIn = useCallback(() => {
    setMode("signin");
    setError("");
    setNotice("");
    setVerificationToken("");
    setResetToken("");
    setNewPassword("");
    setNewPasswordConfirm("");
  }, []);

  return {
    account,
    mode,
    setMode,
    email,
    setEmail,
    password,
    setPassword,
    confirmPassword,
    setConfirmPassword,
    serverUrl,
    setServerUrl,
    showAdvanced,
    setShowAdvanced,
    verificationToken,
    setVerificationToken,
    resetToken,
    setResetToken,
    newPassword,
    setNewPassword,
    newPasswordConfirm,
    setNewPasswordConfirm,
    deleteOpen,
    setDeleteOpen,
    deletePassword,
    setDeletePassword,
    busy,
    error,
    setError,
    notice,
    setNotice,
    pendingEmail,
    signIn,
    register,
    resendVerification,
    verifyEmail,
    forgotPassword,
    resetPassword,
    refreshDevices,
    signOut,
    deleteAccount,
    backToSignIn,
  };
}

export type OfficialAccountSession = ReturnType<typeof useOfficialAccountSession>;

/** Shared error/notice lines for every account surface. */
export function AccountMessages({ error, notice }: { error: string; notice: string }) {
  return (
    <>
      {error ? (
        <div className="pi-account-message" data-tone="error" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="pi-account-message" data-tone="success" role="status">
          {notice}
        </div>
      ) : null}
    </>
  );
}

/**
 * Card shell for the auth forms and the inline signed-in summary. The page
 * layout keeps the 620px left-aligned card; the inline card adds the section
 * title because the relay card keeps its own heading above it.
 */
function AccountCardShell({ layout, id, children }: { layout: "card" | "page"; id?: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section
      className="pi-account-card"
      data-layout={layout}
      id={id}
      aria-label={t("accountSection", "Official account")}
    >
      {layout !== "page" ? <h3 className="pi-account-card-title">{t("accountSection", "Official account")}</h3> : null}
      {children}
    </section>
  );
}

/** Relay-mode label used by the banner and the signed-in summary rows. */
function accountModeText(mode: AccountRemoteMode | null, t: Translate): string {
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

/**
 * "Switch to official account mode" banner for a signed-in computer still on
 * a lan/custom relay. Hosts that wire the switch (the merged page header,
 * the standalone page) render it; the inline relay card keeps its own mode
 * radios and never shows it.
 */
export function OfficialModeBanner({
  session,
  remoteMode,
  switchingMode = false,
  onActivateOfficialMode,
}: {
  session: OfficialAccountSession;
  remoteMode: AccountRemoteMode | null;
  switchingMode?: boolean;
  onActivateOfficialMode?: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const canSwitchMode = Boolean(onActivateOfficialMode) && remoteMode !== null && remoteMode !== "official";
  if (!canSwitchMode) return null;
  const modeText = accountModeText(remoteMode, t);
  return (
    <div className="pi-account-notice" role="note">
      <p className="pi-account-caption">
        {t(
          "accountModeSwitchHint",
          "This computer is still on {mode}. Switch it to official account mode to auto-link every device on this account.",
        ).replace("{mode}", modeText)}
      </p>
      <Button
        type="button"
        size="sm"
        variant="primary"
        block
        disabled={session.busy || switchingMode}
        onClick={() => void onActivateOfficialMode?.()}
      >
        {switchingMode
          ? t("accountSwitchingMode", "Switching…")
          : t("accountSwitchToOfficial", "Switch to official account mode and connect")}
      </Button>
    </div>
  );
}

/** Small action that ends the account session (merged page identity row). */
export function AccountSignOutButton({ session }: { session: OfficialAccountSession }) {
  const { t } = useI18n();
  return (
    <Button type="button" size="sm" disabled={session.busy} onClick={() => void session.signOut()}>
      {t("accountSignOut", "Sign out")}
    </Button>
  );
}

/**
 * Danger zone: delete-account disclosure with the password confirmation
 * flow. `page` is the full-width variant at the foot of the merged page;
 * standalone placements pass `showMessages` so delete errors/notice render
 * inside the block instead of in a host-owned message row.
 */
export function AccountDangerZone({
  session,
  page = false,
  showMessages = false,
}: {
  session: OfficialAccountSession;
  page?: boolean;
  showMessages?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className={page ? "pi-account-danger pi-account-danger-page" : "pi-account-danger"}>
      {showMessages ? <AccountMessages error={session.error} notice={session.notice} /> : null}
      <div className="pi-account-danger-head">
        <span className="pi-account-danger-label">{t("accountDangerZone", "Danger zone")}</span>
        <Button
          type="button"
          size="sm"
          variant="danger"
          disabled={session.busy}
          aria-expanded={session.deleteOpen}
          onClick={() => {
            session.setDeleteOpen((open) => !open);
            session.setError("");
          }}
        >
          {t("accountDelete", "Delete account")}
        </Button>
      </div>
      {session.deleteOpen ? (
        <>
          <p className="pi-account-caption">
            {t(
              "accountDeleteHint",
              "Deleting the account disconnects every device and removes the account permanently. Enter your password to confirm.",
            )}
          </p>
          <AccountField id="official-account-delete-password" label={t("accountDeletePassword", "Password")}>
            <SecretTextInput
              id="official-account-delete-password"
              value={session.deletePassword}
              onChange={session.setDeletePassword}
              disabled={session.busy}
              onKeyDown={(event) => {
                if (event.key === "Enter") void session.deleteAccount();
              }}
            />
          </AccountField>
          <div className="pi-account-pair">
            <Button
              type="button"
              size="sm"
              variant="danger"
              disabled={session.busy}
              onClick={() => void session.deleteAccount()}
            >
              {t("accountDeleteConfirm", "Delete account permanently")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={session.busy}
              onClick={() => {
                session.setDeleteOpen(false);
                session.setDeletePassword("");
                session.setError("");
              }}
            >
              {t("accountDeleteCancel", "Cancel")}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}

/**
 * Official email+password account panel: sign in / register / email
 * verification / password reset, plus the signed-in device summary. Passwords
 * and tokens stay in local state only and are never written to uiState.
 */
export function OfficialAccountPanel({
  layout = "card",
  remoteMode = null,
  switchingMode = false,
  onActivateOfficialMode,
}: OfficialAccountPanelProps = {}) {
  const { t } = useI18n();
  const isPage = layout === "page";
  const session = useOfficialAccountSession({ remoteMode, onActivateOfficialMode });
  const { account, busy, refreshDevices } = session;
  const messages = <AccountMessages error={session.error} notice={session.notice} />;
  const modeText = accountModeText(remoteMode, t);

  if (account.status === "logged_in") {
    if (!isPage) {
      const verifiedEmail = account.user?.email ?? "";
      const deviceList = account.devices;
      const onlineDevices = deviceList.filter((device) => device.online).length;
      const initial = (verifiedEmail.trim()[0] ?? "?").toUpperCase();
      const devicesCountText = t("accountDevicesCount", "{online} of {total} devices online")
        .replace("{online}", String(onlineDevices))
        .replace("{total}", String(deviceList.length));
      return (
        <AccountCardShell layout={layout}>
          <div className="pi-account-identity">
            <span className="pi-account-avatar" aria-hidden="true">
              {initial}
            </span>
            <div className="pi-account-identity-text">
              <span className="pi-account-identity-name">{t("accountLoggedIn", "Signed in")}</span>
              <span className="pi-account-identity-email" title={verifiedEmail || undefined}>
                {verifiedEmail}
              </span>
            </div>
          </div>
          <span className="pi-account-pill" data-tone={account.user?.emailVerified ? "success" : "warning"}>
            <StatusDot color={account.user?.emailVerified ? "success" : "warning"} size="sm" />
            {account.user?.emailVerified
              ? t("accountVerifiedBadge", "Email verified")
              : t("accountErrorEmailNotVerified", "Verify your email address before signing in.")}
          </span>
          <dl className="pi-account-rows">
            <div className="pi-account-row">
              <dt>{t("accountModeLabel", "Connection mode")}</dt>
              <dd>{modeText}</dd>
            </div>
            <div className="pi-account-row">
              <dt>{t("accountServerLabel", "Server")}</dt>
              <dd>
                <code title={account.apiUrl || undefined}>{account.apiUrl || "—"}</code>
              </dd>
            </div>
            <div className="pi-account-row">
              <dt>{t("peerAccountDevices", "Account devices")}</dt>
              <dd>{devicesCountText}</dd>
            </div>
          </dl>
          <OfficialModeBanner
            session={session}
            remoteMode={remoteMode}
            switchingMode={switchingMode}
            onActivateOfficialMode={onActivateOfficialMode}
          />
          {messages}
          <div className="pi-account-pair">
            <Button type="button" size="sm" disabled={busy} onClick={() => void refreshDevices()}>
              {t("accountRefreshDevices", "Refresh devices")}
            </Button>
            <AccountSignOutButton session={session} />
          </div>
          <AccountDangerZone session={session} />
        </AccountCardShell>
      );
    }

    // Standalone page composition: identity lives in the merged page header,
    // so only the mode banner, session actions and the danger zone remain.
    // The merged page places each piece itself and never renders this branch.
    return (
      <div className="pi-account-page-inner">
        <OfficialModeBanner
          session={session}
          remoteMode={remoteMode}
          switchingMode={switchingMode}
          onActivateOfficialMode={onActivateOfficialMode}
        />
        {messages}
        <div className="pi-account-secondary">
          <AccountSignOutButton session={session} />
        </div>
        <AccountDangerZone session={session} page />
      </div>
    );
  }

  return (
    <AccountAuthForm
      session={session}
      layout={layout}
      remoteMode={remoteMode}
      onActivateOfficialMode={onActivateOfficialMode}
    />
  );
}

/**
 * Sign-in / register / verify / forgot / reset forms for a signed-out
 * session. The `page` layout is the 620px left-aligned card the merged page
 * expands inside its header; `card` is the inline relay-card variant.
 */
export function AccountAuthForm({
  session,
  layout = "page",
  id,
  remoteMode = null,
  onActivateOfficialMode,
}: {
  session: OfficialAccountSession;
  layout?: "card" | "page";
  id?: string;
  remoteMode?: AccountRemoteMode | null;
  onActivateOfficialMode?: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const {
    mode,
    setMode,
    email,
    setEmail,
    password,
    setPassword,
    confirmPassword,
    setConfirmPassword,
    serverUrl,
    setServerUrl,
    showAdvanced,
    setShowAdvanced,
    verificationToken,
    setVerificationToken,
    resetToken,
    setResetToken,
    newPassword,
    setNewPassword,
    newPasswordConfirm,
    setNewPasswordConfirm,
    busy,
    error,
    notice,
    pendingEmail,
    setError,
    setNotice,
    signIn,
    register,
    resendVerification,
    verifyEmail,
    forgotPassword,
    resetPassword,
    backToSignIn,
  } = session;
  const messages = <AccountMessages error={error} notice={notice} />;
  const shell = (children: ReactNode) => (
    <AccountCardShell layout={layout} id={id}>
      {children}
    </AccountCardShell>
  );
  const canSwitchMode = Boolean(onActivateOfficialMode) && remoteMode !== null && remoteMode !== "official";

  if (mode === "verify") {
    return shell(
      <>
        <AccountStateHead icon={<Mail size={16} />} title={t("accountVerifyTitle", "Verify your email")}>
          {pendingEmail ? <span className="pi-account-chip">{pendingEmail}</span> : null}
          <p className="pi-account-caption">
            {t(
              "accountVerifyPending",
              "We sent a verification link to your email address. Open it, then come back here to sign in.",
            )}
          </p>
        </AccountStateHead>
        <AccountField id="official-account-verify-token" label={t("accountVerificationToken", "Verification token")}>
          <Input
            id="official-account-verify-token"
            mono
            value={verificationToken}
            disabled={busy}
            placeholder={t("accountVerificationTokenPlaceholder", "Paste the token from the email")}
            onChange={(event) => setVerificationToken(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void verifyEmail();
            }}
          />
        </AccountField>
        <Button
          type="button"
          size="lg"
          variant="primary"
          className="pi-account-cta"
          disabled={busy}
          onClick={() => void verifyEmail()}
        >
          {t("accountVerifyAction", "Verify")}
        </Button>
        {messages}
        <div className="pi-account-pair">
          <Button type="button" size="sm" disabled={busy} onClick={() => void resendVerification()}>
            {t("accountResendVerification", "Resend verification email")}
          </Button>
          <Button type="button" size="sm" disabled={busy} onClick={backToSignIn}>
            {t("accountBackToSignIn", "Back to sign in")}
          </Button>
        </div>
      </>,
    );
  }

  if (mode === "forgot") {
    return shell(
      <>
        <AccountStateHead icon={<KeyRound size={16} />} title={t("accountForgotTitle", "Reset your password")}>
          <p className="pi-account-caption">
            {t("accountForgotHint", "Enter your account email and we will send a password reset link.")}
          </p>
        </AccountStateHead>
        <AccountField id="official-account-forgot-email" label={t("accountEmail", "Email")}>
          <Input
            id="official-account-forgot-email"
            type="email"
            value={email}
            disabled={busy}
            placeholder={t("accountEmailPlaceholder", "you@example.com")}
            onChange={(event) => setEmail(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void forgotPassword();
            }}
          />
        </AccountField>
        {messages}
        <Button
          type="button"
          size="lg"
          variant="primary"
          className="pi-account-cta"
          disabled={busy}
          onClick={() => void forgotPassword()}
        >
          {t("accountSendReset", "Send reset link")}
        </Button>
        <div className="pi-account-secondary pi-account-stepback">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="pi-account-quiet-link"
            disabled={busy}
            onClick={backToSignIn}
          >
            {t("accountBackToSignIn", "Back to sign in")}
          </Button>
        </div>
      </>,
    );
  }

  if (mode === "reset") {
    return shell(
      <>
        <AccountStateHead icon={<KeyRound size={16} />} title={t("accountResetTitle", "Choose a new password")}>
          <p className="pi-account-caption">
            {t("accountResetSent", "If that email is registered, a reset link is on its way.")}
          </p>
        </AccountStateHead>
        <AccountField id="official-account-reset-token" label={t("accountResetToken", "Reset token")}>
          <Input
            id="official-account-reset-token"
            mono
            value={resetToken}
            disabled={busy}
            placeholder={t("accountResetTokenPlaceholder", "Paste the token from the reset email")}
            onChange={(event) => setResetToken(event.target.value)}
          />
        </AccountField>
        <AccountField id="official-account-new-password" label={t("accountNewPassword", "New password")}>
          <SecretTextInput
            id="official-account-new-password"
            value={newPassword}
            onChange={setNewPassword}
            disabled={busy}
            placeholder={t("accountPasswordPlaceholder", "At least 8 characters")}
            onKeyDown={(event) => {
              if (event.key === "Enter") void resetPassword();
            }}
          />
        </AccountField>
        <AccountField
          id="official-account-confirm-new-password"
          label={t("accountConfirmPassword", "Confirm password")}
        >
          <SecretTextInput
            id="official-account-confirm-new-password"
            value={newPasswordConfirm}
            onChange={setNewPasswordConfirm}
            disabled={busy}
            onKeyDown={(event) => {
              if (event.key === "Enter") void resetPassword();
            }}
          />
        </AccountField>
        {messages}
        <Button
          type="button"
          size="lg"
          variant="primary"
          className="pi-account-cta"
          disabled={busy}
          onClick={() => void resetPassword()}
        >
          {t("accountResetAction", "Reset password")}
        </Button>
        <div className="pi-account-secondary pi-account-stepback">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="pi-account-quiet-link"
            disabled={busy}
            onClick={backToSignIn}
          >
            {t("accountBackToSignIn", "Back to sign in")}
          </Button>
        </div>
      </>,
    );
  }

  const isRegister = mode === "register";
  return shell(
    <>
      <AuthModeTabs mode={mode} onMode={setMode} disabled={busy} />
      <AccountField id="official-account-email" label={t("accountEmail", "Email")}>
        <Input
          id="official-account-email"
          type="email"
          value={email}
          disabled={busy}
          placeholder={t("accountEmailPlaceholder", "you@example.com")}
          autoComplete="email"
          onChange={(event) => setEmail(event.target.value)}
        />
      </AccountField>
      <AccountField
        id="official-account-password"
        label={t("accountPassword", "Password")}
        trailing={
          isRegister ? undefined : (
            <Button
              type="button"
              size="sm"
              variant="link"
              className="pi-account-quiet-link"
              disabled={busy}
              onClick={() => {
                setMode("forgot");
                setError("");
                setNotice("");
              }}
            >
              {t("accountForgotPassword", "Forgot password?")}
            </Button>
          )
        }
      >
        <SecretTextInput
          id="official-account-password"
          value={password}
          onChange={setPassword}
          disabled={busy}
          autoComplete={isRegister ? "new-password" : "current-password"}
          placeholder={t("accountPasswordPlaceholder", "At least 8 characters")}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              if (isRegister) void register();
              else void signIn();
            }
          }}
        />
      </AccountField>
      {isRegister ? (
        <AccountField id="official-account-confirm-password" label={t("accountConfirmPassword", "Confirm password")}>
          <SecretTextInput
            id="official-account-confirm-password"
            value={confirmPassword}
            onChange={setConfirmPassword}
            disabled={busy}
            autoComplete="new-password"
            onKeyDown={(event) => {
              if (event.key === "Enter") void register();
            }}
          />
        </AccountField>
      ) : null}
      {messages}
      <Button
        type="button"
        size="lg"
        variant="primary"
        className="pi-account-cta"
        disabled={busy}
        onClick={() => {
          if (isRegister) void register();
          else void signIn();
        }}
      >
        {isRegister ? t("accountRegisterAction", "Create account") : t("accountSignInAction", "Sign in")}
      </Button>
      {canSwitchMode ? (
        <p className="pi-account-caption">
          {t("accountSignInModeHint", "Signing in switches this computer to official account mode automatically.")}
        </p>
      ) : null}
      <div className="pi-account-advanced">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="pi-account-quiet-link pi-account-disclosure"
          aria-expanded={showAdvanced}
          disabled={busy}
          onClick={() => setShowAdvanced((open) => !open)}
        >
          <ChevronDown size={13} />
          {t("accountAdvanced", "Advanced: Server URL")}
        </Button>
        {showAdvanced ? (
          <AccountField id="official-account-server-url" label={t("accountServerUrl", "Server URL")}>
            <Input
              id="official-account-server-url"
              mono
              value={serverUrl}
              disabled={busy}
              spellCheck={false}
              placeholder={t("accountServerUrlPlaceholder", "Leave empty to use the official server")}
              onChange={(event) => setServerUrl(event.target.value)}
            />
          </AccountField>
        ) : null}
      </div>
    </>,
  );
}

/**
 * Explicit switch to official account mode (whatever `remoteControl.mode`
 * currently is), keeping the lan/custom fallback intact. Owns the loaded
 * remote config, the switching flag and the outcome notice/error so hosts
 * can wire it into their own layout (merged page header, standalone page).
 */
export function useOfficialModeActivation(onRemoteControlChanged?: () => void | Promise<void>) {
  const { t } = useI18n();
  const [loadedRemote, setLoadedRemote] = useState<RemoteControlConfig | null>(null);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [modeNotice, setModeNotice] = useState("");
  const [modeError, setModeError] = useState("");

  const loadRemote = useCallback(async () => {
    try {
      setLoadedRemote((await window.piBridge.getUiState()).remoteControl ?? null);
    } catch {
      // Preload-less builds keep the "not configured" badge.
    }
  }, []);

  useEffect(() => {
    void loadRemote();
  }, [loadRemote]);

  const activateOfficialMode = useCallback(async () => {
    setSwitchingMode(true);
    setModeError("");
    setModeNotice("");
    try {
      await activateOfficialAccountMode();
      await loadRemote();
      void onRemoteControlChanged?.();
      setModeNotice(
        t(
          "accountModeSwitched",
          "Official account mode is on. This computer now auto-links with every device on the account.",
        ),
      );
    } catch {
      setModeError(
        t(
          "accountModeSwitchFailed",
          "The connection mode could not be changed. Check the relay settings and try again.",
        ),
      );
    } finally {
      setSwitchingMode(false);
    }
  }, [loadRemote, onRemoteControlChanged, t]);

  return { loadedRemote, switchingMode, modeNotice, modeError, activateOfficialMode };
}

/**
 * Standalone official-account page composition: the auth form while signed
 * out, the mode banner + sign-out + danger zone while signed in. The merged
 * 账号和设备 page is not a tab anymore; it places the same pieces in its
 * shared header and at the foot of the device panes instead.
 */
export function AccountSettingsPage({
  onRemoteControlChanged,
  remoteMode,
}: {
  onRemoteControlChanged?: () => void;
  /** Live mode from the merged page header; falls back to reading uiState when absent. */
  remoteMode?: AccountRemoteMode | null;
} = {}) {
  const activation = useOfficialModeActivation(onRemoteControlChanged);
  const mode = remoteMode !== undefined ? remoteMode : (activation.loadedRemote?.mode ?? null);
  const session = useOfficialAccountSession({
    remoteMode: mode,
    onActivateOfficialMode: activation.activateOfficialMode,
  });
  const signedIn = session.account.status === "logged_in";

  return (
    <div className="pi-account-page-inner">
      {signedIn ? (
        <>
          <OfficialModeBanner
            session={session}
            remoteMode={mode}
            switchingMode={activation.switchingMode}
            onActivateOfficialMode={activation.activateOfficialMode}
          />
          <AccountMessages error={session.error} notice={session.notice} />
          <div className="pi-account-secondary">
            <AccountSignOutButton session={session} />
          </div>
          <AccountDangerZone session={session} page />
        </>
      ) : (
        <AccountAuthForm
          session={session}
          layout="page"
          remoteMode={mode}
          onActivateOfficialMode={activation.activateOfficialMode}
        />
      )}

      {activation.modeNotice ? (
        <div className="pi-account-message" data-tone="success" role="status">
          {activation.modeNotice}
        </div>
      ) : null}
      {activation.modeError ? (
        <div className="pi-account-message" data-tone="error" role="alert">
          {activation.modeError}
        </div>
      ) : null}
    </div>
  );
}
