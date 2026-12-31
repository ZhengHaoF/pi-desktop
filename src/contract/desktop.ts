import type { BrowserDeviceModeInput } from "./browser-device";
import type {
  ComputerUseAuthorizationDecision,
  ComputerUseEvent,
  ComputerUseRendererState,
  ComputerUseSettings,
} from "./computer-use";
import type { ExternalAgentConfig } from "./external-agent";
import type { AppLanguage } from "../shared/app-language.ts";
import type { ChannelId } from "../shared/channel-types";
import type { ManagedProcessCapability } from "./processes";
import type { ChatAppearancePreferences } from "../shared/chat-appearance";
import type { HerdrNotificationLevel, HerdrSettings } from "./herdr";
import type { SessionListMode } from "../shared/session-list-mode";
import type { PublicToolchainState, ToolchainActionRequest } from "../shared/toolchains/types";
import type {
  BrowserBoundsInput,
  BrowserConfirmationKind,
  BrowserConfirmationProof,
  BrowserCreateProfileInput,
  BrowserCreateTabInput,
  BrowserDataType,
  BrowserEvent,
  BrowserHeaderRule,
  BrowserHeaderRuleDirection,
  BrowserPermissionDecision,
  BrowserPageSnippetSummary,
  BrowserPresentationMode,
  BrowserProfileInfo,
  BrowserProxyCredentialsInput,
  BrowserRendererState,
  BrowserSettingsPatch,
  BrowserSettingsPublic,
  BrowserAgentAuthorizationDecision,
  BrowserTabInfo,
} from "./browser";

export type * from "./browser";

export type {
  ManagedComponentId,
  PublicToolchainState,
  ToolCapabilityId,
  ToolPreference,
  ToolchainActionRequest,
  ToolchainCacheId,
  ToolchainProfileId,
} from "../shared/toolchains/types";

export type HostStatus = "starting" | "ready" | "crashed" | "stopped";

export type DesktopMenuEvent =
  "new-session" | "settings" | "check-for-updates" | "show-update" | "switch-session" | "export-diagnostics";

export type UpdatePhase =
  "disabled" | "idle" | "checking" | "up-to-date" | "available" | "downloading" | "downloaded" | "installing" | "error";

export type UpdateErrorCode =
  | "UPDATE_OFFLINE"
  | "UPDATE_NOT_PUBLISHED"
  | "UPDATE_METADATA_INVALID"
  | "UPDATE_SIGNATURE_INVALID"
  | "UPDATE_DOWNLOAD_FAILED"
  | "UPDATE_BUSY"
  | "UPDATE_INVALID_STATE"
  | "UPDATE_UNSUPPORTED"
  | "UPDATE_UNKNOWN";

export interface DesktopUpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  availableVersion?: string;
  releaseName?: string;
  releaseDate?: string;
  releaseNotes?: string;
  percent?: number;
  bytesPerSecond?: number;
  transferred?: number;
  total?: number;
  checkedAt?: string;
  automaticChecksEnabled: boolean;
  installBlockedByActiveSessions: boolean;
  canRetry: boolean;
  error?: { code: UpdateErrorCode; message: string };
}

export interface ChannelCredentialWrite {
  channel: ChannelId;
  accountId: string;
  credential: {
    token: string;
    providerAccountId: string;
    providerUsername?: string;
    baseUrl: string;
  };
}

export interface SaveTextFileOptions {
  content: string;
  defaultPath?: string;
  filters?: { name: string; extensions: string[] }[];
}

export interface SaveBinaryFileOptions {
  base64: string;
  defaultPath?: string;
}

export type FileContextMenuSource = "local-file-reference" | "rendered-agent-text";
export type FileContextMenuErrorCode = "INVALID_REQUEST" | "NOT_FOUND" | "NOT_A_FILE_OR_DIRECTORY" | "UNAVAILABLE";

export interface ShowFileContextMenuRequest {
  href: string;
  cwd?: string;
  source: FileContextMenuSource;
  language?: "en-US" | "zh-CN" | "zh-TW";
}

export type ShowFileContextMenuResult = { shown: true } | { shown: false; code: FileContextMenuErrorCode };

export interface InspectLocalFilesRequest {
  paths: string[];
  cwd?: string;
}

export interface LocalFileInspection {
  path: string;
  exists: boolean;
  isFile: boolean;
  insideCwd: boolean;
}

export interface RemoteControlConfig {
  enabled: boolean;
  /** Outbound relay endpoint, e.g. ws://127.0.0.1:8788/ws */
  relayUrl: string;
  /**
   * official: the hosted account service relays same-account devices.
   * lan: the desktop app hosts the bundled relay locally (zero setup on a
   * trusted LAN). custom: the user points at an external relay (VPS etc).
   */
  mode: "official" | "lan" | "custom";
  /** TCP port for the hosted relay in lan mode (default 8788). */
  lanPort?: number;
  /** Display name shown on device selectors (defaults to hostname). */
  name?: string;
  /** Stable host identity so devices remember this PC across restarts. */
  hostId?: string;
  /** Host's static X25519 public key (base64url) — E2EE + QR pairing anchor. */
  e2eePublicKey?: string;
  /**
   * Host's X25519 private key (PKCS8 DER base64). Trusted-process-only:
   * injected into the gateway-bound copy of the config that main forwards to
   * the agent-host child, never persisted to uiState and never sent to the
   * renderer.
   */
  e2eePrivateKey?: string;
  /**
   * Peer plane (host ↔ host). Main-injected from the local peer file and
   * forwarded only to the agent-host child; never persisted to uiState and
   * never sent to the renderer. Omitted = this PC serves phones only.
   */
  peer?: PeerPlaneConfig;
  /** Official account API base URL (defaults to DEFAULT_OFFICIAL_ACCOUNT_URL). */
  accountApiUrl?: string;
  /** Signed-in account user id (main-owned; safe to persist). */
  accountUserId?: string;
  /** Signed-in account email (main-owned; safe to persist). */
  accountEmail?: string;
  /**
   * Long-lived account device token used in the relay `hello` auth block.
   * Trusted-process-only: injected into the host-bound copy of the config that
   * main forwards to the agent-host child, never persisted to uiState and
   * never sent to the renderer.
   */
  accountDeviceToken?: string;
}

/** Shared account DTOs. Mirrors docs/official-account-contract.md exactly. */
export interface AccountUser {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: number;
}

export interface AccountDevice {
  deviceId: string;
  role: "host" | "device";
  label?: string;
  e2eePublicKey?: string;
  online: boolean;
  lastSeenAt?: number;
  createdAt: number;
  isCurrentDevice?: boolean;
}

export interface AccountState {
  status: "logged_out" | "logged_in" | "needs_verification" | "error";
  apiUrl: string;
  user?: AccountUser;
  pendingEmail?: string;
  devices: AccountDevice[];
  lastError?: string;
}

export interface AccountActionResult {
  ok: boolean;
  code?: string;
  message?: string;
  state: AccountState;
}

export interface AccountRegisterInput {
  email: string;
  password: string;
  apiUrl?: string;
}

export interface AccountVerifyEmailInput {
  token: string;
  apiUrl?: string;
}

export interface AccountEmailInput {
  email: string;
  apiUrl?: string;
}

export interface AccountLoginInput {
  email: string;
  password: string;
  apiUrl?: string;
}

export interface AccountResetPasswordInput {
  token: string;
  newPassword: string;
  apiUrl?: string;
}

/** One paired host. The static key is pinned: a different key is refused. */
/** Optional per-device or per-project override over the global peer capability floor. */
export interface PeerPolicyOverride {
  allow?: { write?: boolean; shell?: boolean };
  requireApproval?: { write?: boolean; shell?: boolean };
}

export interface PeerSharedProjectSummary {
  projectId: string;
  name: string;
  roots: string[];
  policy?: PeerPolicyOverride;
}

export interface PeerPlanePeer {
  hostId: string;
  label?: string;
  /** base64url raw 32-byte X25519 public key, as seen in that host's hello. */
  e2eePublicKey: string;
  /** Optional per-peer capability/approval overrides (never sent to remote peers). */
  policy?: PeerPolicyOverride;
  /**
   * Who owns this entry: same-account hosts are replaced on every account
   * sync, manual pairings are never touched by it. Absent means "manual" for
   * files written before the official account feature.
   */
  source?: "account" | "manual";
}

/** Effective capability floor shown by Settings → Devices (global for all peers). */
export interface PeerPlaneSecurity {
  allowWrite: boolean;
  allowShell: boolean;
  requireShellApproval: boolean;
  allowSessionHistory?: boolean;
  allowSessionWrite?: boolean;
}

/** Live reachability of a paired host, aggregated for sidebar / file-tree badges. */
export type PeerPresenceState = "online" | "offline" | "syncing";

/** One paired host's presence snapshot (pushed over `peers.changed`). */
export interface PeerPresence {
  hostId: string;
  label?: string;
  /** Relay-reported online flag (last known when the directory query fails). */
  online: boolean;
  state: PeerPresenceState;
}

/** One paired host as shown in Settings; never carries roots or other local policy. */
export interface PeerDeviceSummary {
  hostId: string;
  label?: string;
  online: boolean;
  /** Relay binding time when the relay still knows the pair. */
  pairedAt?: number;
  /** SHA-256 of the pinned X25519 key, grouped for visual comparison. */
  fingerprint: string;
  e2eePublicKey: string;
  /** True when the host is pinned in this machine's peer-plane.json. */
  linked: boolean;
  /** Optional per-device permission overrides stored only on this machine. */
  policy?: PeerPolicyOverride;
}

/** Input accepted by main when the user confirms a pairing. */
export interface PeerDeviceInput {
  hostId: string;
  label?: string;
  e2eePublicKey: string;
}

/** Categories a user can pull from a paired computer. */
export type SettingsSyncCategory = "models" | "modelPrefs" | "appearance" | "agentPrefs" | "webSearch";

/** Portable appearance preferences. Machine-local UI state is deliberately excluded. */
export interface PortableAppearanceSettings {
  language?: AppLanguage;
  theme?: "light" | "dark" | "system";
  chatAppearance?: ChatAppearancePreferences;
  sessionListMode?: SessionListMode;
}

export interface SettingsSyncChange {
  field: string;
  before?: string;
  after?: string;
}

export interface SettingsSyncPreview {
  previewId: string;
  hostId: string;
  expiresAt: number;
  categories: SettingsSyncCategory[];
  includeSecrets: boolean;
  secretCount: number;
  models?: {
    added: string[];
    modified: string[];
    removed: string[];
    unchanged: number;
  };
  modelPrefs?: { changes: SettingsSyncChange[] };
  appearance?: { changes: SettingsSyncChange[] };
  agentPrefs?: { changes: SettingsSyncChange[] };
  webSearch?: { changes: SettingsSyncChange[]; secretCount: number };
  requiresRestart: boolean;
}

export interface SettingsSyncApplyResult {
  applied: boolean;
  requiresRestart: boolean;
  modelsVersion?: string;
  settingsChanged: boolean;
  appearanceChanged: boolean;
}

export interface PeerPlaneConfig {
  /** Paired hosts this PC may call and may be called by. */
  peers: PeerPlanePeer[];
  /** Absolute directories exposed to those peers. Nothing else is reachable. */
  roots?: string[];
  /** Display name for this host on the peer's UI (defaults to remoteControl.name). */
  label?: string;
  /**
   * Hard floor for this machine: what a paired host may do at all. Omitted
   * fields default to on (same-privilege pairing); turning one off refuses the
   * method outright rather than trusting the caller's session preset.
   */
  allow?: { write?: boolean; shell?: boolean; sessionHistory?: boolean; sessionWrite?: boolean };
  /**
   * Mutating calls that need the caller's confirmation. Omitted fields default
   * to shell: true, write: false — a remote command is the explosive one.
   */
  requireApproval?: { write?: boolean; shell?: boolean };
  /**
   * Local-only per-project overrides keyed by projectId. Never synced to peers.
   */
  projectPolicies?: Record<string, PeerPolicyOverride>;
}

export interface RelayServiceStatus {
  /** stopped: not requested; running: healthz OK; crashed/port-conflict need UI hints. */
  state: "stopped" | "starting" | "running" | "port-conflict" | "crashed";
  port: number;
  pid?: number;
  detail?: string;
}

export interface LanAddress {
  /** Interface name for disambiguation (e.g. "WLAN", "以太网"). */
  iface: string;
  /** Full relay endpoint reachable from LAN devices: ws://<ip>:<port>/ws */
  url: string;
  /** True for the best-guess physical interface (sorted first in the UI). */
  preferred: boolean;
}

export interface RemoteControlStatus {
  /** disabled: switch off; connecting/ready/stopped: gateway link states. */
  state: "disabled" | "connecting" | "ready" | "stopped";
  relayUrl: string;
  lastError?: string;
}

export interface DesktopUiState {
  language?: AppLanguage;
  backgroundMode?: boolean;
  managedProcessesEnabled?: boolean;
  computerUse?: ComputerUseSettings;
  chatAppearance?: ChatAppearancePreferences;
  herdrSettings?: HerdrSettings;
  herdrNotifications?: HerdrNotificationLevel;
  sessionListMode?: SessionListMode;
  remoteControl?: RemoteControlConfig;
  /** External-agent MCP enablement ({enabled, port} only — token never lands here). */
  externalAgent?: ExternalAgentConfig;
}

export type DesktopUiStatePatch = Partial<DesktopUiState>;

/** The complete, shared preload surface exposed to the sandboxed renderer. */
export interface PiBridge {
  platform: NodeJS.Platform;
  isDesktop: true;
  getVersion: () => Promise<string>;
  getUpdateState: () => Promise<DesktopUpdateState>;
  checkForUpdates: () => Promise<DesktopUpdateState>;
  downloadUpdate: () => Promise<DesktopUpdateState>;
  installUpdate: () => Promise<void>;
  setAutomaticUpdateChecks: (enabled: boolean) => Promise<DesktopUpdateState>;
  getHostStatus: () => Promise<HostStatus>;
  getToolchainState: (cwd?: string) => Promise<PublicToolchainState>;
  rescanToolchains: (cwd?: string) => Promise<PublicToolchainState>;
  performToolchainAction: (request: ToolchainActionRequest) => Promise<PublicToolchainState>;
  requestHostPort: () => void;
  openExternal: (url: string) => Promise<void>;
  writeClipboardText: (text: string) => Promise<void>;
  showItemInFolder: (fsPath: string) => Promise<void>;
  /** Show the app's rich file context menu after main-process path validation. */
  showFileContextMenu: (request: ShowFileContextMenuRequest) => Promise<ShowFileContextMenuResult>;
  inspectLocalFiles: (request: InspectLocalFilesRequest) => Promise<LocalFileInspection[]>;
  /** Resolve the absolute filesystem path for a dropped/injected File object. */
  getPathForFile?: (file: File) => string | null;
  selectDirectory: () => Promise<string | null>;
  selectDirectories: () => Promise<string[] | null>;
  selectFile: () => Promise<string | null>;
  openLocalPath: (fsPath: string) => Promise<void>;
  setChannelCredential: (payload: ChannelCredentialWrite) => Promise<void>;
  saveFile: (opts: SaveTextFileOptions) => Promise<string | null>;
  saveBinaryFile: (opts: SaveBinaryFileOptions) => Promise<string | null>;
  createHtmlPreview: (content: string, filePath: string, sourceSessionId?: string | null) => Promise<string>;
  releaseHtmlPreview: (previewUrl: string) => Promise<void>;
  notifyAgentEnd: (payload: { sessionId: string; title?: string }) => void;
  setBadgeCount: (n: number) => void;
  getUiState: () => Promise<DesktopUiState>;
  getManagedProcessCapability: () => Promise<ManagedProcessCapability>;
  computerUseGetState: () => Promise<ComputerUseRendererState>;
  computerUseRespondAuthorization: (requestId: string, decision: ComputerUseAuthorizationDecision) => Promise<void>;
  computerUseStopAll: () => Promise<void>;
  setUiState: (patch: DesktopUiStatePatch) => Promise<void>;
  getRemoteStatus: () => Promise<RemoteControlStatus | null>;
  onRemoteStatus: (cb: (status: RemoteControlStatus) => void) => () => void;
  getRelayServiceStatus: () => Promise<RelayServiceStatus>;
  onRelayServiceStatus: (cb: (status: RelayServiceStatus) => void) => () => void;
  listLanAddresses: () => Promise<LanAddress[]>;
  reconnectRemote: () => Promise<void>;
  /** Pin a relay-confirmed host into peer-plane.json and reload the peer plane. */
  savePeerDevice: (peer: PeerDeviceInput) => Promise<void>;
  /** Remove a pinned host; the caller revokes the relay binding separately. */
  removePeerDevice: (hostId: string) => Promise<void>;
  /** Update the machine-wide capability floor for all pinned hosts. */
  setPeerPlaneSecurity: (security: PeerPlaneSecurity) => Promise<void>;
  /** Set or clear per-device capability/approval overrides stored locally. */
  setPeerDevicePolicy: (hostId: string, policy: PeerPolicyOverride | null) => Promise<void>;
  /** Set or clear per-project capability/approval overrides stored locally. */
  setPeerProjectPolicy: (projectId: string, policy: PeerPolicyOverride | null) => Promise<void>;
  /** Current official-account snapshot (never carries tokens). */
  getAccountState: () => Promise<AccountState>;
  accountRegister: (input: AccountRegisterInput) => Promise<AccountActionResult>;
  accountVerifyEmail: (input: AccountVerifyEmailInput) => Promise<AccountActionResult>;
  accountResendVerification: (input: AccountEmailInput) => Promise<AccountActionResult>;
  accountLogin: (input: AccountLoginInput) => Promise<AccountActionResult>;
  accountLogout: () => Promise<AccountActionResult>;
  accountForgotPassword: (input: AccountEmailInput) => Promise<AccountActionResult>;
  accountResetPassword: (input: AccountResetPasswordInput) => Promise<AccountActionResult>;
  accountRefreshDevices: () => Promise<AccountActionResult>;
  accountRemoveDevice: (deviceId: string) => Promise<AccountActionResult>;
  accountDelete: (password: string) => Promise<AccountActionResult>;
  onAccountStateChanged: (cb: (state: AccountState) => void) => () => void;
  getThemeSource: () => Promise<"system" | "light" | "dark">;
  setThemeSource: (source: "system" | "light" | "dark") => Promise<void>;
  openLogs: () => Promise<void>;
  exportDiagnostics: () => Promise<string | null>;
  browserGetState: () => Promise<BrowserRendererState>;
  browserGetSettings: () => Promise<BrowserSettingsPublic>;
  browserRequestConfirmation: (
    kind: BrowserConfirmationKind,
    payload?: BrowserSettingsPatch,
    language?: "en-US" | "zh-CN" | "zh-TW",
  ) => Promise<BrowserConfirmationProof | null>;
  browserUpdateSettings: (
    patch: BrowserSettingsPatch,
    confirmation?: BrowserConfirmationProof,
  ) => Promise<BrowserSettingsPublic>;
  browserListTabs: (sessionId?: string) => Promise<BrowserTabInfo[]>;
  browserCreateUserTab: (input: BrowserCreateTabInput) => Promise<BrowserTabInfo>;
  browserActivateTab: (tabId: string, ownerSessionId?: string | null) => Promise<void>;
  browserNavigateUser: (tabId: string, url: string, ownerSessionId?: string | null) => Promise<void>;
  browserGoBack: (tabId: string, ownerSessionId?: string | null) => Promise<void>;
  browserGoForward: (tabId: string, ownerSessionId?: string | null) => Promise<void>;
  browserReload: (tabId: string, ownerSessionId?: string | null) => Promise<void>;
  browserStop: (tabId: string, ownerSessionId?: string | null) => Promise<void>;
  browserCloseTab: (tabId: string, ownerSessionId?: string | null) => Promise<void>;
  browserCloseAllTabs: () => Promise<void>;
  browserSetDeviceMode: (
    tabId: string,
    device: BrowserDeviceModeInput,
    ownerSessionId?: string | null,
  ) => Promise<BrowserTabInfo>;
  browserSetBounds: (input: BrowserBoundsInput, ownerSessionId?: string | null) => Promise<void>;
  browserSetSurfaceVisible: (
    input: { tabId?: string; visible: boolean; host?: BrowserPresentationMode },
    ownerSessionId?: string | null,
  ) => Promise<void>;
  browserSetPresentation: (
    presentation: BrowserPresentationMode,
    ownerSessionId?: string | null,
  ) => Promise<BrowserPresentationMode>;
  browserFocusDetachedWindow: () => Promise<void>;
  browserRevokeTemporarySessionPermission: (sessionId: string) => Promise<void>;
  browserRespondAgentAuthorization: (requestId: string, decision: BrowserAgentAuthorizationDecision) => Promise<void>;
  browserRespondResume: (requestId: string, allowed: boolean) => Promise<void>;
  browserRespondHandoff: (
    handoffId: string,
    decision: { outcome: "completed" | "cancelled"; accept?: boolean; promptText?: string; note?: string },
  ) => Promise<void>;
  browserListProfiles: () => Promise<BrowserProfileInfo[]>;
  browserCreateProfile: (input: BrowserCreateProfileInput) => Promise<BrowserProfileInfo>;
  browserRenameProfile: (profileId: string, name: string) => Promise<BrowserProfileInfo>;
  browserDeleteProfile: (profileId: string) => Promise<void>;
  browserClearProfileData: (profileId: string, dataType: BrowserDataType) => Promise<void>;
  browserSetProxyCredentials: (credentials: BrowserProxyCredentialsInput | null) => Promise<BrowserSettingsPublic>;
  browserGetHeaderRules: (profileId: string, direction: BrowserHeaderRuleDirection) => Promise<BrowserHeaderRule[]>;
  browserSetHeaderRules: (
    profileId: string,
    direction: BrowserHeaderRuleDirection,
    rules: BrowserHeaderRule[],
  ) => Promise<void>;
  browserStoreHeaderSecret: (value: string, existingRef?: string) => Promise<string>;
  browserRemoveHeaderSecret: (secretRef: string) => Promise<void>;
  browserListPageSnippets: () => Promise<BrowserPageSnippetSummary[]>;
  browserSetPageSnippetEnabled: (snippetId: string, enabled: boolean) => Promise<void>;
  browserDeletePageSnippet: (snippetId: string) => Promise<void>;
  browserClearPageSnippets: () => Promise<void>;
  browserRespondPermission: (requestId: string, decision: BrowserPermissionDecision) => Promise<void>;
  browserChooseUploadFiles: (tabId: string, ownerSessionId?: string | null) => Promise<string[]>;
  browserReset: () => Promise<BrowserRendererState>;
  clearBadge: () => void;
  onHostStatus: (cb: (s: { status: HostStatus; detail?: string }) => void) => () => void;
  onHostRestarted: (cb: (payload: { reason: string }) => void) => () => void;
  onHostCrashed: (cb: (payload: { detail?: string }) => void) => () => void;
  onUpdateState: (cb: (state: DesktopUpdateState) => void) => () => void;
  onToolchainState: (cb: (state: PublicToolchainState) => void) => () => void;
  onDeepLinkSession: (cb: (sessionId: string) => void) => () => void;
  /** The user clicked a notification about this Herdr pane. */
  onOpenHerdrPane: (cb: (paneId: string) => void) => () => void;
  onBrowserEvent: (cb: (event: BrowserEvent) => void) => () => void;
  onComputerUseEvent: (cb: (event: ComputerUseEvent) => void) => () => void;
  onMenu: (event: DesktopMenuEvent, cb: () => void) => () => void;
}
