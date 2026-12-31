import {
  typeBrowserText,
  dragBrowserPoints,
  hoverBrowserPoint,
  pressBrowserKey,
  scrollBrowserPage,
  sendBrowserMouseClick,
  validateBrowserKey,
  validateBrowserText,
  validateInputModifiers,
  isPoint,
  type BrowserCursorObserver,
  type BrowserInputTarget,
} from "./browser-input.ts";
import { cursorOverlayScript, type BrowserCursorCommand } from "./browser-cursor-script.ts";
import {
  executeBrowserJavaScript,
  sendBrowserCdpCommand,
  validateBrowserJavaScriptSource,
  validateBrowserCdpParams,
  type BrowserScriptOptions,
} from "./browser-script-execution.ts";
import {
  collectBrowserSnapshot,
  collectFrameContexts,
  boundInspectionSnapshot,
  tabSummary,
  type SnapshotState,
  type CapturedSnapshot,
} from "./browser-snapshot.ts";
import {
  readBrowserNetworkBody,
  replayBrowserRequest,
  type BrowserNetworkActionServices,
} from "./browser-network-actions.ts";
import { withTimeout, abortableDelay } from "./browser-action-timing.ts";
import { clampInteger } from "./browser-bounds.ts";
import {
  SNAPSHOT_WORLD_ID,
  VIEWPORT_METRICS_SCRIPT,
  createReadScript,
  externalProtocolGuardScript,
  elementPointScript,
  stableElementPointScript,
  stableLocatorPointScript,
  elementHighlightScript,
  parseViewportMetrics,
  selectOptionScript,
} from "./browser-dom-scripts.ts";
import { captureBrowserScreenshot, compareScreenshots } from "./browser-screenshot.ts";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { WebContentsView, type BrowserWindow, type Session, type WebContents, type WebFrameMain } from "electron";
import type {
  BrowserAdvancedRuntimePolicy,
  BrowserBoundsInput,
  BrowserClickNavigationResult,
  BrowserClickResult,
  BrowserConsoleEntry,
  BrowserConsoleLevel,
  BrowserConsolePage,
  BrowserCreateTabInput,
  BrowserErrorCode,
  BrowserEvent,
  BrowserHandoffDialog,
  BrowserHandoffKind,
  BrowserHandoffOutcome,
  BrowserHandoffResolution,
  BrowserIdentityProfile,
  BrowserInputModifier,
  BrowserInspectResult,
  BrowserLoadFailure,
  BrowserNetworkBodyDirection,
  BrowserNetworkBodyResult,
  BrowserNetworkPage,
  BrowserNetworkReplayResult,
  BrowserNetworkRequest,
  BrowserNetworkSummary,
  BrowserPageSnapshot,
  BrowserPresentationMode,
  BrowserProfileInfo,
  BrowserReadMode,
  BrowserReadResult,
  BrowserScreenshotMode,
  BrowserScreenshotOptions,
  BrowserScreenshotResult,
  BrowserSettingsV2,
  BrowserSnapshotNode,
  BrowserTabInfo,
  BrowserViewportMetrics,
  BrowserVisualCompareResult,
  BrowserVisualCompareTarget,
} from "../../contract/browser.ts";
import type { BrowserDeviceMode, BrowserDeviceModeInput } from "../../contract/browser-device.ts";
import {
  applyBrowserDevice,
  applyBrowserDeviceInput,
  applyBrowserDeviceMetrics,
  BROWSER_DEVICE_KEEP,
  browserDevicePresentation,
  hasEmulatedDeviceViewport,
  releaseBrowserDevice,
  resolveBrowserDevice,
} from "./browser-device-mode.ts";
import { BrowserCdpCoordinator } from "./browser-cdp-coordinator.ts";
import { BrowserConsoleBuffer } from "./browser-console-buffer.ts";
import { BrowserDialogController } from "./browser-dialog-controller.ts";
import { externalProtocolOf, isAllowedExternalProtocolUrl } from "./browser-external-protocols.ts";
import { isBrowserDevToolsShortcut } from "./browser-devtools-shortcut.ts";
import { BrowserError } from "./browser-error.ts";
import { BrowserIdentityManager } from "./browser-identity-manager.ts";
import { BrowserInspectionStore } from "./browser-inspection-store.ts";
import { BrowserNetworkRecorder } from "./browser-network-recorder.ts";
import { BrowserNetworkIdleProbe } from "./browser-network-idle.ts";
import { BrowserNetworkPolicy, createSessionNetworkPolicyOptions, isLocalFileUrl } from "./browser-network-policy.ts";
import { redactBrowserUrl } from "./browser-redaction.ts";
import { BrowserProfileManager } from "./browser-profile-manager.ts";
import { canResumeSensitiveAgentControl } from "./browser-sensitive-control.ts";
import { validateUploadPaths } from "./browser-upload-paths.ts";
const MAX_INSPECTION_SCREENSHOT_BYTES = 1_500_000;
const MAX_INSPECTION_NODE_CHARS = 40_000;
const DEFAULT_INSPECTION_MAX_NODES = 100;
const DEFAULT_INSPECTION_MAX_TEXT_CHARS = 8_000;
const DEFAULT_INSPECTION_NODE_CHARS = 16_000;

type TabRecord = {
  view: WebContentsView;
  hostWindow: BrowserWindow | null;
  info: BrowserTabInfo;
  session: Session;
  snapshot?: SnapshotState;
  queue: Promise<void>;
  activeAbort?: AbortController;
  pendingActions: Map<AbortController, { code: BrowserErrorCode; message: string } | null>;
  controlGeneration: number;
  syntheticInput: number;
  bounds?: Electron.Rectangle;
  /** Last non-degenerate surface size, retained while a hidden View is collapsed for layout safety. */
  captureBounds?: Electron.Rectangle;
  deviceScale?: number;
  deviceBoundsQueued?: boolean;
  deviceIdentity?: BrowserIdentityProfile;
  advancedReady: Promise<void>;
  networkRecorder?: BrowserNetworkRecorder;
  consoleBuffer?: BrowserConsoleBuffer;
  identityProfile?: BrowserIdentityProfile;
  nativeUserAgent: string;
  externalProtocolToken: string;
  lastLoadFailure?: BrowserLoadFailure;
  activeClickCapture?: { observation?: ClickNavigationObservation };
  pendingFileUpload?: { snapshotId: string; ref: string; generation: number };
  lastCursor?: { x: number; y: number };
  cursorMounted?: boolean;
  /** True while the user is expected to interact with the page. */
  handoff?: boolean;
};

type ClickNavigationObservation =
  { kind: "same-tab" } | { kind: "new-tab"; result: Promise<BrowserClickNavigationResult> };

const CLICK_NAVIGATION_DETECTION_MS = 250;

export interface BrowserTabManagerOptions {
  getWindow: () => BrowserWindow | null;
  getDetachedWindow?: () => BrowserWindow | null;
  profiles: BrowserProfileManager;
  getSettings: () => BrowserSettingsV2;
  /** System preferred languages; drives the Browser Accept-Language header and CDP locale override. */
  getSystemLanguages?: () => readonly string[];
  getAdvancedRuntimePolicy: () => BrowserAdvancedRuntimePolicy;
  networkBodyRoot: string;
  emit: (event: BrowserEvent) => void;
  confirmSensitiveAction?: (description: string) => Promise<boolean>;
  requestUserHandoff?: (input: {
    tabId: string;
    sessionId: string;
    kind: BrowserHandoffKind;
    origin: string;
    title: string;
    message: string;
    dialog?: BrowserHandoffDialog;
    timeoutMs?: number;
  }) => Promise<BrowserHandoffResolution>;
  cancelUserHandoff?: (tabId: string) => void;
  openExternal?: (url: string) => Promise<void>;
  confirmPrivateNetwork?: (url: string) => Promise<boolean>;
  approvePrivateOrigin?: (profileId: string, origin: string) => void;
  createBackgroundHostWindow?: () => BrowserWindow | null;
  createView?: (
    profile: BrowserProfileInfo,
    session: Session,
    advanced: BrowserAdvancedRuntimePolicy,
  ) => WebContentsView;
  now?: () => number;
  networkBodyCaptureIdleMs?: number;
}

export class BrowserTabManager {
  private readonly options: BrowserTabManagerOptions;
  private readonly tabs = new Map<string, TabRecord>();
  private readonly networkPolicies = new Map<string, BrowserNetworkPolicy>();
  private activeTabId: string | null = null;
  private surfaceVisible = false;
  private surfaceRequestedVisible = false;
  /** Conversation whose panel requested the native surface; null means unconstrained. */
  private surfaceSessionId: string | null = null;
  private windowVisible = true;
  private detachedWindowVisible = true;
  private presentation: BrowserPresentationMode = "sidebar";
  private readonly locallyApprovedPrivateOrigins = new Set<string>();
  private readonly cdp = new BrowserCdpCoordinator();
  private readonly identity: BrowserIdentityManager;
  private readonly dialogs: BrowserDialogController;
  private readonly inspections = new BrowserInspectionStore();
  private readonly networkIdle = new BrowserNetworkIdleProbe(this.cdp);
  private readonly nativeSessionUserAgents = new Map<string, string>();
  private backgroundHostWindow: BrowserWindow | null = null;
  private disposed = false;

  constructor(options: BrowserTabManagerOptions) {
    this.options = options;
    this.identity = new BrowserIdentityManager(this.cdp, options.getSystemLanguages);
    this.dialogs = new BrowserDialogController({
      cdp: this.cdp,
      getContext: (tabId) => {
        const record = this.tabs.get(tabId);
        if (!record?.info.ownerSessionId) return undefined;
        return {
          sessionId: record.info.ownerSessionId,
          origin: tabOrigin(record.info.url),
          title: record.info.title,
        };
      },
      requestHandoff: (input) => this.requestUserHandoff(input),
    });
  }

  /**
   * Tabs visible to a session: its own tabs plus shared (ownerless) tabs the
   * user opened manually. Without a sessionId, returns every tab (Renderer).
   */
  list(sessionId?: string): BrowserTabInfo[] {
    return [...this.tabs.values()]
      .filter(
        ({ info }) => sessionId === undefined || info.ownerSessionId === sessionId || info.ownerSessionId === null,
      )
      .sort((left, right) => left.info.createdAt - right.info.createdAt)
      .map(({ info }) => structuredClone(info));
  }

  getActiveTabId(): string | null {
    return this.activeTabId;
  }

  getOwnedTabUrl(tabId: string, sessionId: string): string {
    return this.requireOwnedTab(tabId, sessionId).info.url;
  }

  /**
   * Pause the Agent and ask the local user to handle something only a human can
   * do (login, captcha, 2FA, consent). The page stays interactive; the Agent
   * resumes with a fresh snapshot after the user finishes.
   */
  async requestUserHelp(
    tabId: string,
    sessionId: string,
    kind: BrowserHandoffKind,
    message: string,
    timeoutMs?: number,
  ): Promise<BrowserHandoffOutcome> {
    if (kind === "dialog" || kind === "file-picker" || kind === "external-protocol") {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "This Browser handoff kind is reserved for internal flows");
    }
    const record = this.requireOwnedTab(tabId, sessionId);
    const resolution = await this.requestUserHandoff({
      tabId,
      sessionId,
      kind,
      origin: tabOrigin(record.info.url),
      title: record.info.title,
      message,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    return resolution.outcome;
  }

  async uploadFiles(
    tabId: string,
    sessionId: string,
    ref: string,
    snapshotId: string,
    generation: number,
    rawPaths: string[],
  ): Promise<{ ok: true; files: Array<{ name: string; size: number }> }> {
    const record = this.requireOwnedTab(tabId, sessionId);
    return this.runAction(record, sessionId, "interact", async () => {
      record.pendingFileUpload = undefined;
      this.assertSnapshotRef(record, ref, snapshotId, generation);
      const node = record.snapshot?.nodes.get(ref);
      if (!node || node.role !== "file-upload") {
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser ref is not a file upload input");
      }
      const paths = validateUploadPaths(rawPaths);
      await this.approveSensitiveAction(
        record,
        `Upload ${paths.length === 1 ? path.basename(paths[0]!) : `${paths.length} files`} to ${tabOrigin(record.info.url)}`,
        "high",
      );
      const releaseDebugger = this.cdp.acquire(record.info.id);
      try {
        const document = await this.cdp.sendCommand<{ root?: { nodeId?: number } }>(record.info.id, "DOM.getDocument", {
          depth: -1,
          pierce: true,
        });
        const found = await this.cdp.sendCommand<{ nodeId?: number }>(record.info.id, "DOM.querySelector", {
          nodeId: document.root?.nodeId,
          selector: `input[type="file"][data-pi-browser-ref="${snapshotId}:${ref}"]`,
        });
        if (!found.nodeId) {
          throw new BrowserError("STALE_ELEMENT_REF", "Browser file input is no longer available", {
            recovery: { reason: "stale-state", remediation: "refresh-inspection", retryable: false },
          });
        }
        await this.cdp.sendCommand(record.info.id, "DOM.setFileInputFiles", {
          files: paths,
          nodeId: found.nodeId,
        });
      } finally {
        releaseDebugger();
      }
      return {
        ok: true as const,
        files: paths.map((file) => ({ name: path.basename(file), size: fs.statSync(file).size })),
      };
    });
  }

  private async requestUserHandoff(input: {
    tabId: string;
    sessionId: string;
    kind: BrowserHandoffKind;
    origin: string;
    title: string;
    message: string;
    dialog?: BrowserHandoffDialog;
    timeoutMs?: number;
  }): Promise<BrowserHandoffResolution> {
    const record = this.tabs.get(input.tabId);
    if (!record || !this.canAgentAccessTab(record, input.sessionId)) {
      return { handoffId: randomUUID(), outcome: "cancelled" };
    }
    this.beginUserHandoff(record);
    try {
      if (!this.options.requestUserHandoff) {
        return { handoffId: randomUUID(), outcome: "cancelled" };
      }
      return await this.options.requestUserHandoff(input);
    } finally {
      this.endUserHandoff(record);
    }
  }

  private beginUserHandoff(record: TabRecord): void {
    record.handoff = true;
    record.controlGeneration += 1;
    record.info.control = "waiting-for-user";
    this.emitUpdate(record);
  }

  private endUserHandoff(record: TabRecord): void {
    record.handoff = false;
    if (!this.tabs.has(record.info.id)) return;
    // The user may have navigated, logged in, or changed page state. Old refs
    // must not survive the handoff.
    record.info.generation += 1;
    record.snapshot = undefined;
    this.inspections.clearTab(record.info.id);
    this.setUserControl(record);
    this.emitUpdate(record);
  }

  /**
   * Renderer-originated commands may drive tabs they own plus shared
   * (ownerless) tabs. Agent commands use the same visibility rule via
   * requireOwnedTab, except that closing a shared tab stays user-only.
   */
  assertUserTabAccess(tabId: string, sessionId?: string | null): void {
    const record = this.tabs.get(tabId);
    if (!record) throw new BrowserError("TAB_NOT_FOUND", "Browser tab was not found");
    if (!this.canUserAccessTab(record, sessionId)) {
      throw new BrowserError("TAB_NOT_OWNED", "Browser tab belongs to another session");
    }
  }

  countCapturedRequests(): number {
    return [...this.tabs.values()].reduce((total, record) => total + (record.networkRecorder?.count() ?? 0), 0);
  }

  isSurfaceVisible(): boolean {
    return this.surfaceVisible;
  }

  getTabForWebContents(webContentsId: number): { tabId: string; visible: boolean; sessionId?: string } | undefined {
    for (const record of this.tabs.values()) {
      const contents = record.view.webContents as WebContents | undefined;
      if (!contents || contents.id !== webContentsId) continue;
      return {
        tabId: record.info.id,
        visible: record.info.visible,
        ...(record.info.ownerSessionId ? { sessionId: record.info.ownerSessionId } : {}),
      };
    }
    return undefined;
  }

  getIdentityForWebContents(webContentsId: number): BrowserIdentityProfile | undefined {
    for (const record of this.tabs.values()) {
      const contents = record.view.webContents as WebContents | undefined;
      if (!contents || contents.id !== webContentsId) continue;
      const identity = record.deviceIdentity ?? record.identityProfile;
      return identity && structuredClone(identity);
    }
    return undefined;
  }

  hasWebContents(webContentsId: number): boolean {
    return [...this.tabs.values()].some(
      (record) => (record.view.webContents as WebContents | undefined)?.id === webContentsId,
    );
  }

  isAdvancedWebContents(webContentsId: number): boolean {
    return [...this.tabs.values()].some(
      (record) =>
        (record.view.webContents as WebContents | undefined)?.id === webContentsId &&
        this.options.profiles.get(record.info.profileId).mode === "unsafe",
    );
  }

  async create(
    input: BrowserCreateTabInput = {},
    navigationOptions?: Electron.LoadURLOptions,
    userInitiated = !input.ownerSessionId,
  ): Promise<BrowserTabInfo> {
    this.assertAvailable();
    const settings = this.options.getSettings();
    if (!settings.enabled) throw new BrowserError("BROWSER_DISABLED", "Built-in Browser is disabled");
    if (this.tabs.size >= settings.navigation.maxTabs) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Maximum Browser tab count reached");
    }
    if (input.ownerSessionId) {
      const sessionTabs = [...this.tabs.values()].filter(
        ({ info }) => info.ownerSessionId === input.ownerSessionId,
      ).length;
      if (sessionTabs >= settings.navigation.maxTabsPerSession) {
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Maximum Browser tabs for this session reached");
      }
    }
    const configuredDefault = settings.panel.defaultProfileId;
    let profile: BrowserProfileInfo;
    try {
      profile = this.options.profiles.get(input.profileId ?? configuredDefault);
    } catch (error) {
      if (input.profileId) throw error;
      profile = this.options.profiles.get("temporary");
    }
    const advancedPolicy = this.options.getAdvancedRuntimePolicy();
    if (profile.mode === "unsafe" && !advancedPolicy.enabled) {
      throw new BrowserError("ADVANCED_BROWSER_MODE_REQUIRED", "Advanced Profiles require Advanced Browser Mode");
    }
    const session = this.options.profiles.getSession(profile.id);
    const nativeUserAgent = this.nativeSessionUserAgents.get(profile.id) ?? session.getUserAgent();
    this.nativeSessionUserAgents.set(profile.id, nativeUserAgent);
    const view = (this.options.createView ?? createSecureView)(profile, session, advancedPolicy);
    const id = randomUUID();
    const now = this.options.now?.() ?? Date.now();
    const record: TabRecord = {
      view,
      hostWindow: null,
      session,
      info: {
        id,
        ownerSessionId: input.ownerSessionId ?? null,
        profileId: profile.id,
        url: "about:blank",
        title: "New tab",
        generation: 0,
        visible: false,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        crashed: false,
        control: "user",
        advanced: false,
        advancedProfile: profile.mode === "unsafe",
        createdAt: now,
        lastActiveAt: now,
      },
      queue: Promise.resolve(),
      pendingActions: new Map(),
      controlGeneration: 0,
      syntheticInput: 0,
      advancedReady: Promise.resolve(),
      nativeUserAgent,
      externalProtocolToken: randomUUID(),
    };
    const win = this.getVisibleHostWindow() ?? this.options.getWindow();
    if (!win || win.isDestroyed()) {
      view.webContents.close();
      throw new BrowserError("BROWSER_DISABLED", "Main window is unavailable");
    }
    const content = win.getContentBounds();
    const hasValidMainContent = content.width > 1 && content.height > 1;
    const bgContent = hasValidMainContent ? undefined : this.ensureBackgroundHostWindow()?.getContentBounds();
    record.captureBounds = {
      x: 0,
      y: 0,
      width: hasValidMainContent
        ? Math.min(800, content.width)
        : bgContent && bgContent.width > 1
          ? bgContent.width
          : 1280,
      height: hasValidMainContent
        ? Math.min(600, content.height)
        : bgContent && bgContent.height > 1
          ? bgContent.height
          : 800,
    };
    this.tabs.set(id, record);
    this.cdp.register(id, view.webContents);
    this.installTabListeners(record);
    this.placeTabView(record, false);
    // A newly constructed WebContents has not necessarily committed its initial
    // document yet. Commit about:blank before attaching CDP domains so the
    // identity/network barrier never races target initialization.
    try {
      if (view.webContents.getURL() !== "about:blank") {
        await view.webContents.loadURL("about:blank");
      }
      record.advancedReady = this.prepareAdvancedRecord(record);
      await record.advancedReady;
      this.options.emit({ type: "tab-created", tab: structuredClone(record.info) });
      const shouldActivate = userInitiated
        ? input.activate !== false
        : input.activate === true || (input.activate !== false && settings.panel.openOnAgentUse);
      if (shouldActivate) {
        this.activate(id);
        if (!userInitiated && input.activate === true) {
          this.options.emit({ type: "tab-activated", tab: structuredClone(record.info) });
        }
      }
      const url = input.url ?? settings.navigation.homepage;
      if (url !== "about:blank") {
        const caller = userInitiated ? undefined : (input.ownerSessionId ?? undefined);
        await this.navigate(id, url, caller, userInitiated, navigationOptions);
      }
      return structuredClone(record.info);
    } catch (error) {
      // A failed initial navigation must not leave an owned about:blank tab or
      // native View behind. Callers can retry after changing policy.
      if (this.tabs.has(id)) this.close(id);
      throw error;
    }
  }

  private ensureBackgroundHostWindow(): BrowserWindow | null {
    if (this.backgroundHostWindow && !this.backgroundHostWindow.isDestroyed()) {
      return this.backgroundHostWindow;
    }
    const created = this.options.createBackgroundHostWindow?.() ?? null;
    if (!created || created.isDestroyed()) {
      this.backgroundHostWindow = null;
      return null;
    }
    this.backgroundHostWindow = created;
    created.once?.("closed", () => {
      if (this.backgroundHostWindow === created) this.backgroundHostWindow = null;
    });
    return created;
  }

  private destroyBackgroundHostWindow(): void {
    const host = this.backgroundHostWindow;
    this.backgroundHostWindow = null;
    if (!host) return;
    try {
      if (!host.isDestroyed()) host.destroy();
    } catch {
      // Ignore host window teardown errors while shutting down.
    }
  }

  private isBackgroundHosted(record: TabRecord): boolean {
    return Boolean(
      this.backgroundHostWindow &&
      !this.backgroundHostWindow.isDestroyed() &&
      record.hostWindow === this.backgroundHostWindow,
    );
  }

  private detachViewFromHost(record: TabRecord, nextHost: BrowserWindow | null): void {
    const currentHost = record.hostWindow;
    if (!currentHost || currentHost === nextHost) return;
    if (!currentHost.isDestroyed()) {
      try {
        currentHost.contentView.removeChildView(record.view);
      } catch {
        // The view may already have been detached when its host window closed.
      }
    }
    record.hostWindow = null;
  }

  getPresentation(): BrowserPresentationMode {
    return this.presentation;
  }

  private getVisibleHostWindow(): BrowserWindow | null {
    return this.presentation === "window" ? (this.options.getDetachedWindow?.() ?? null) : this.options.getWindow();
  }

  private isEffectiveWindowVisible(): boolean {
    return this.presentation === "window" ? this.detachedWindowVisible : this.windowVisible;
  }

  setPresentation(mode: BrowserPresentationMode): void {
    this.presentation = mode;
    if (mode === "window") {
      this.detachedWindowVisible = true;
      this.surfaceSessionId = null;
      this.surfaceRequestedVisible = Boolean(this.activeTabId);
    } else {
      this.surfaceRequestedVisible = false;
      this.surfaceSessionId = null;
    }
    this.applySurfaceVisibility();
  }

  private placeTabView(record: TabRecord, presentInMain: boolean): void {
    if (presentInMain) {
      const hostWin = this.getVisibleHostWindow();
      const hostAlive = Boolean(hostWin && !hostWin.isDestroyed());
      record.info.visible = hostAlive;
      this.detachViewFromHost(record, hostWin);
      if (hostWin && hostAlive && record.hostWindow !== hostWin) {
        hostWin.contentView.addChildView(record.view);
        record.hostWindow = hostWin;
      }
      record.view.setVisible(record.info.visible);
      this.updateNativeBounds(record);
      return;
    }

    record.info.visible = false;
    const bgWin = this.ensureBackgroundHostWindow();
    if (bgWin && !bgWin.isDestroyed()) {
      this.detachViewFromHost(record, bgWin);
      if (record.hostWindow !== bgWin) {
        bgWin.contentView.addChildView(record.view);
        record.hostWindow = bgWin;
      }
      // Keep the child view visible inside the show:false background host so
      // Chromium keeps compositing and routing CDP input without showing UI.
      record.view.setVisible(true);
      this.updateNativeBounds(record);
      return;
    }

    const fallbackWin = this.getVisibleHostWindow() ?? this.options.getWindow();
    if (fallbackWin && !fallbackWin.isDestroyed() && record.hostWindow !== fallbackWin) {
      this.detachViewFromHost(record, fallbackWin);
      fallbackWin.contentView.addChildView(record.view);
      record.hostWindow = fallbackWin;
    }
    record.view.setVisible(false);
    this.updateNativeBounds(record);
  }

  activate(tabId: string): void {
    const record = this.requireTab(tabId);
    this.activeTabId = record.info.id;
    record.info.lastActiveAt = this.options.now?.() ?? Date.now();
    for (const candidate of this.tabs.values()) {
      const visible =
        this.surfaceVisible && candidate === record && this.canUserAccessTab(candidate, this.surfaceSessionId);
      this.placeTabView(candidate, visible);
      this.emitUpdate(candidate);
    }
    this.options.emit({ type: "active-tab-changed", tabId: record.info.id });
  }

  activateOwnedTab(tabId: string, sessionId: string): BrowserTabInfo {
    const record = this.requireOwnedTab(tabId, sessionId);
    this.activate(record.info.id);
    this.options.emit({ type: "tab-activated", tab: structuredClone(record.info) });
    return structuredClone(record.info);
  }

  private async ensureTabReadyForInput(record: TabRecord, signal: AbortSignal): Promise<void> {
    if (record.info.visible) return;
    if (!this.options.getSettings().panel.openOnAgentUse) {
      this.placeTabView(record, false);
      return;
    }
    if (!this.canUserAccessTab(record, this.surfaceSessionId)) return;
    this.activate(record.info.id);
    if (record.info.visible) return;
    this.options.emit({ type: "tab-activated", tab: structuredClone(record.info) });
    const deadline = Date.now() + 250;
    while (!record.info.visible && Date.now() < deadline) {
      if (signal.aborted) throw new BrowserError("USER_TOOK_CONTROL", "User took control of the Browser tab");
      await abortableDelay(25, signal);
    }
  }

  setSurfaceVisible(
    input: { tabId?: string; visible: boolean; host?: BrowserPresentationMode },
    sessionId?: string | null,
  ): void {
    if ((input.host ?? "sidebar") !== this.presentation) return;
    // Renderer effects can race a tab close by one frame. A visibility update
    // for that stale tab must not overwrite the replacement tab's state or
    // surface an expected TAB_NOT_FOUND error to the user.
    if (input.tabId && !this.tabs.has(input.tabId)) return;
    // A panel must never present another conversation's native view. Ignoring
    // the request keeps the current surface untouched instead of flashing a
    // cross-session page.
    const effectiveSessionId = this.presentation === "window" ? null : sessionId;
    if (input.tabId && !this.canUserAccessTab(this.tabs.get(input.tabId)!, effectiveSessionId)) return;
    this.surfaceRequestedVisible = input.visible;
    if (input.tabId) {
      this.surfaceSessionId = effectiveSessionId ?? null;
      this.activeTabId = this.requireTab(input.tabId).info.id;
    } else if (this.presentation === "window") {
      this.surfaceSessionId = null;
    }
    this.applySurfaceVisibility();
  }

  setWindowVisible(visible: boolean): void {
    this.windowVisible = visible;
    if (this.presentation === "sidebar") this.applySurfaceVisibility();
  }

  setDetachedWindowVisible(visible: boolean): void {
    this.detachedWindowVisible = visible;
    if (this.presentation === "window") this.applySurfaceVisibility();
  }

  hideSurfaceForRendererUnavailable(): void {
    this.hideSurfaceForHost("sidebar");
  }

  hideDetachedSurfaceForRendererUnavailable(): void {
    this.hideSurfaceForHost("window");
  }

  private hideSurfaceForHost(host: BrowserPresentationMode): void {
    if (host !== this.presentation) return;
    // Do not emit Browser events while the app Renderer is reloading or gone:
    // webContents.send may have no live main frame, and one failed send must not
    // leave another native View visible. The replacement Renderer obtains this
    // state through browserGetState before it can request visibility again.
    this.surfaceRequestedVisible = false;
    this.surfaceVisible = false;
    this.surfaceSessionId = null;
    for (const record of this.tabs.values()) {
      try {
        this.placeTabView(record, false);
      } catch {
        record.info.visible = false;
        try {
          record.view.setVisible(false);
        } catch {
          // Continue hiding the remaining Views if one is already being torn down.
        }
      }
    }
  }

  private applySurfaceVisibility(): void {
    this.surfaceVisible = this.surfaceRequestedVisible && this.isEffectiveWindowVisible();
    for (const record of this.tabs.values()) {
      const visible =
        this.surfaceVisible &&
        record.info.id === this.activeTabId &&
        this.canUserAccessTab(record, this.surfaceSessionId);
      this.placeTabView(record, visible);
      this.emitUpdate(record);
    }
  }

  async setDeviceMode(tabId: string, input: BrowserDeviceModeInput, sessionId?: string): Promise<BrowserTabInfo> {
    const record = this.requireOwnedTab(tabId, sessionId);
    return this.runAction(record, sessionId, "interact", (signal) => {
      const change = () => {
        const transition = record.advancedReady
          .catch(() => undefined)
          .then(async () => {
            this.requireOwnedTab(tabId, sessionId);
            const previous = record.info.device ?? { mode: "desktop" };
            const next = resolveBrowserDevice(input, previous);
            if (JSON.stringify(previous) === JSON.stringify(next)) return structuredClone(record.info);
            try {
              await this.applyDevice(record, next);
              if (signal.aborted) throw new BrowserError("USER_TOOK_CONTROL", "Browser device change was cancelled");
            } catch (error) {
              if (this.tabs.has(tabId) && !record.info.crashed) {
                await this.applyDevice(record, previous).catch(() => this.close(tabId));
              }
              throw error;
            }
            record.info.device = next;
            record.info.generation += 1;
            record.snapshot = undefined;
            record.pendingFileUpload = undefined;
            this.inspections.clearTab(tabId);
            this.emitUpdate(record);
            return structuredClone(record.info);
          });
        record.advancedReady = transition.then(
          () => undefined,
          () => undefined,
        );
        return transition;
      };
      if (sessionId) return change();
      const pending = record.queue.then(change);
      record.queue = pending.then(
        () => undefined,
        () => undefined,
      );
      return pending;
    });
  }

  private async applyDevice(record: TabRecord, device: BrowserDeviceMode): Promise<void> {
    const tabId = record.info.id;
    const presentation = browserDevicePresentation(device, this.effectiveHostBounds(record));
    const identity =
      device.mode === "mobile"
        ? this.identity.mobileProfile(
            record.nativeUserAgent,
            device.presetId === "iphone-14" ? "iOS" : "Android",
            record.identityProfile?.acceptLanguage,
          )
        : record.identityProfile;
    await applyBrowserDevice(this.cdp, tabId, device, presentation.scale);
    await this.identity.applyTabOverride(tabId, identity);
    record.view.webContents.setUserAgent(identity?.ua ?? record.nativeUserAgent);
    record.deviceIdentity = device.mode === "mobile" ? identity : undefined;
    record.deviceScale = presentation.scale;
    if (presentation.bounds) this.applyViewBounds(record, presentation.bounds);
    if (!hasEmulatedDeviceViewport(device)) releaseBrowserDevice(this.cdp, tabId);
    if (hasEmulatedDeviceViewport(device)) this.queueDeviceLayout(record);
  }

  private queueDeviceLayout(record: TabRecord): void {
    if (record.deviceBoundsQueued) return;
    record.deviceBoundsQueued = true;
    record.queue = record.queue
      .then(async () => {
        record.deviceBoundsQueued = false;
        const device = record.info.device;
        if (!this.tabs.has(record.info.id) || record.info.crashed || !hasEmulatedDeviceViewport(device)) return;
        const { bounds, scale } = browserDevicePresentation(device, this.effectiveHostBounds(record));
        if (scale !== record.deviceScale) {
          await applyBrowserDeviceMetrics(this.cdp, record.info.id, device, scale);
          record.deviceScale = scale;
        }
        if (bounds) this.applyViewBounds(record, bounds);
      })
      .catch((error: unknown) => {
        console.warn("Browser device preview resize failed", error instanceof Error ? error.message : "Unknown error");
      });
  }

  setBounds(input: BrowserBoundsInput, sessionId?: string | null): void {
    if ((input.host ?? "sidebar") !== this.presentation) return;
    // ResizeObserver callbacks have the same close race as visibility effects.
    const record = this.tabs.get(input.tabId);
    if (!record) return;
    // Never let a conversation position another conversation's native view.
    const effectiveSessionId = this.presentation === "window" ? null : sessionId;
    if (!this.canUserAccessTab(record, effectiveSessionId)) return;
    const win = this.getVisibleHostWindow();
    if (!win || win.isDestroyed()) {
      if (this.presentation === "window") return;
      throw new BrowserError("BROWSER_DISABLED", "Main window is unavailable");
    }
    const content = win.getContentBounds();
    const rect = input.rect;
    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser surface bounds are invalid");
    }
    const x = Math.max(0, Math.min(Math.round(rect.x), Math.max(0, content.width - 1)));
    const y = Math.max(0, Math.min(Math.round(rect.y), Math.max(0, content.height - 1)));
    const width = Math.max(1, Math.min(Math.round(rect.width), content.width - x));
    const height = Math.max(1, Math.min(Math.round(rect.height), content.height - y));
    record.bounds = { x, y, width, height };
    if (width > 1 && height > 1) record.captureBounds = record.bounds;
    this.updateNativeBounds(record);
  }

  private layoutBounds(record: TabRecord): Electron.Rectangle | undefined {
    if (record.info.visible || (record.bounds && record.bounds.width > 1 && record.bounds.height > 1)) {
      return record.bounds;
    }
    return record.captureBounds ?? record.bounds;
  }

  private effectiveHostBounds(record: TabRecord): Electron.Rectangle | undefined {
    const base = this.layoutBounds(record);
    if (!this.isBackgroundHosted(record)) return base;
    const bgContent =
      this.backgroundHostWindow && !this.backgroundHostWindow.isDestroyed()
        ? this.backgroundHostWindow.getContentBounds()
        : undefined;
    const usableBase = base && base.width > 1 && base.height > 1 ? base : undefined;
    const rawWidth = usableBase ? usableBase.width : bgContent && bgContent.width > 1 ? bgContent.width : 1280;
    const rawHeight = usableBase ? usableBase.height : bgContent && bgContent.height > 1 ? bgContent.height : 800;
    const device = record.info.device;
    const width = hasEmulatedDeviceViewport(device) ? Math.max(rawWidth, device.width) : rawWidth;
    const height = hasEmulatedDeviceViewport(device) ? Math.max(rawHeight, device.height) : rawHeight;
    return { x: 0, y: 0, width, height };
  }

  private applyViewBounds(record: TabRecord, bounds: Electron.Rectangle): void {
    if (this.isBackgroundHosted(record) && this.backgroundHostWindow && !this.backgroundHostWindow.isDestroyed()) {
      const hostContent = this.backgroundHostWindow.getContentBounds();
      const targetRight = bounds.x + bounds.width;
      const targetBottom = bounds.y + bounds.height;
      if (hostContent.width < targetRight || hostContent.height < targetBottom) {
        this.backgroundHostWindow.setContentSize?.(Math.max(1280, targetRight), Math.max(800, targetBottom));
      }
    }
    record.view.setBounds(bounds);
  }

  private updateNativeBounds(record: TabRecord): void {
    if (hasEmulatedDeviceViewport(record.info.device)) {
      this.queueDeviceLayout(record);
    } else {
      const bounds = this.effectiveHostBounds(record);
      if (bounds) {
        this.applyViewBounds(record, bounds);
        if (!record.info.visible && !this.isBackgroundHosted(record)) record.view.webContents.invalidate();
      }
    }
  }

  async navigate(
    tabId: string,
    rawUrl: string,
    sessionId?: string,
    userInitiated = false,
    navigationOptions?: Electron.LoadURLOptions,
  ): Promise<BrowserTabInfo> {
    const record = this.requireOwnedTab(tabId, sessionId);
    const url = normalizeAddress(rawUrl);
    const policy = this.getNetworkPolicy(record);
    const checked = await policy.check(url, {
      settings: this.options.getSettings().navigation,
      allowAboutBlank: true,
      userApprovedPrivateNetwork: userInitiated,
    });
    if (checked.privateNetwork && !this.options.getSettings().navigation.allowPrivateNetwork) {
      if (!userInitiated) {
        throw new BrowserError(
          "PRIVATE_NETWORK_BLOCKED",
          "Agent navigation to a private or local network target is blocked; ask the user to enable Settings > Browser > Allow private network and localhost",
          { details: { hostname: checked.hostname, setting: "navigation.allowPrivateNetwork" } },
        );
      }
      const origin = new URL(checked.url).origin;
      const approvalKey = `${record.info.profileId}\0${origin}`;
      if (!this.locallyApprovedPrivateOrigins.has(approvalKey)) {
        const approved = await (this.options.confirmPrivateNetwork?.(checked.url) ?? Promise.resolve(false));
        if (!approved) throw new BrowserError("PRIVATE_NETWORK_BLOCKED", "Private network navigation was not approved");
        this.locallyApprovedPrivateOrigins.add(approvalKey);
      }
      this.options.approvePrivateOrigin?.(record.info.profileId, origin);
    }
    await record.advancedReady;
    record.networkRecorder?.armBodyCapture();
    try {
      await this.runAction(record, sessionId, "read", async (signal) => {
        await withTimeout(
          record.view.webContents.loadURL(checked.url, navigationOptions),
          this.options.getSettings().navigation.navigationTimeoutMs,
          "ACTION_TIMEOUT",
          signal,
        );
      });
      if (record.lastLoadFailure) throw navigationFailureError(record.lastLoadFailure);
    } catch (error) {
      if (
        error instanceof BrowserError &&
        error.code !== "ACTION_TIMEOUT" &&
        error.code !== "INVALID_BROWSER_REQUEST"
      ) {
        throw error;
      }
      throw navigationFailureError(error);
    }
    return structuredClone(record.info);
  }

  async goBack(tabId: string, sessionId?: string): Promise<BrowserTabInfo> {
    return this.historyAction(tabId, sessionId, "back");
  }

  async goForward(tabId: string, sessionId?: string): Promise<BrowserTabInfo> {
    return this.historyAction(tabId, sessionId, "forward");
  }

  async reload(tabId: string, sessionId?: string): Promise<BrowserTabInfo> {
    const record = this.requireOwnedTab(tabId, sessionId);
    if (record.info.crashed) record.info.crashed = false;
    record.networkRecorder?.armBodyCapture();
    await this.runAction(record, sessionId, "read", async () => {
      record.view.webContents.reload();
      await this.waitForLoad(record, this.options.getSettings().navigation.navigationTimeoutMs);
    });
    return structuredClone(record.info);
  }

  stop(tabId: string): void {
    const record = this.requireTab(tabId);
    record.view.webContents.stop();
  }

  async snapshot(
    tabId: string,
    sessionId: string,
    options: { maxNodes?: number; maxTextChars?: number } = {},
  ): Promise<BrowserPageSnapshot> {
    const record = this.requireOwnedTab(tabId, sessionId);
    const maxNodes = clampInteger(options.maxNodes ?? 400, 1, 2_000);
    const maxTextChars = clampInteger(options.maxTextChars ?? 40_000, 1_000, 200_000);
    return this.runAction(record, sessionId, "read", async (signal) => {
      const captured = await this.captureSnapshot(record, maxNodes, maxTextChars, signal);
      return captured.snapshot;
    });
  }

  async read(
    tabId: string,
    sessionId: string,
    input: { mode: BrowserReadMode; maxChars?: number; maxRows?: number },
  ): Promise<BrowserReadResult> {
    if (!["article", "tables", "links", "forms"].includes(input.mode)) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser read mode is invalid");
    }
    const record = this.requireOwnedTab(tabId, sessionId);
    const maxChars = clampInteger(input.maxChars ?? 12_000, 500, 60_000);
    const maxRows = clampInteger(input.maxRows ?? 50, 1, 500);
    return this.runAction(record, sessionId, "read", async () => {
      const result = (await record.view.webContents.executeJavaScript(
        createReadScript(input.mode, maxChars, maxRows),
      )) as { content?: unknown; truncated?: unknown };
      return {
        tabId: record.info.id,
        generation: record.info.generation,
        url: redactBrowserUrl(record.info.url),
        title: record.info.title.slice(0, 512),
        mode: input.mode,
        content: typeof result?.content === "string" ? result.content.slice(0, maxChars) : "",
        truncated: result?.truncated === true,
        untrustedWebContent: true,
      };
    });
  }

  async inspect(
    sessionId: string,
    input: {
      tabId?: string;
      sinceInspectionId?: string;
      maxNodes?: number;
      maxTextChars?: number;
      screenshot?: { enabled: boolean; format?: "png" | "jpeg"; quality?: number };
    } = {},
  ): Promise<BrowserInspectResult> {
    const record = this.resolveInspectionTab(input.tabId, sessionId);
    const maxNodes = clampInteger(input.maxNodes ?? DEFAULT_INSPECTION_MAX_NODES, 1, 1_000);
    const maxTextChars = clampInteger(input.maxTextChars ?? DEFAULT_INSPECTION_MAX_TEXT_CHARS, 250, 60_000);
    const nodeCharBudget = input.maxNodes === undefined ? DEFAULT_INSPECTION_NODE_CHARS : MAX_INSPECTION_NODE_CHARS;
    const screenshotEnabled = input.screenshot?.enabled === true;
    return this.runAction(record, sessionId, "read", async (signal) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const startGeneration = record.info.generation;
          const captured = await this.captureSnapshot(record, maxNodes, maxTextChars, signal);
          const bounded = boundInspectionSnapshot(captured.snapshot, nodeCharBudget);
          if (bounded.nodesTruncated && record.snapshot) {
            const refs = new Set(bounded.snapshot.nodes.map((node) => node.ref));
            record.snapshot.refs = refs;
            record.snapshot.nodes = new Map([...record.snapshot.nodes].filter(([ref]) => refs.has(ref)));
            record.snapshot.frames = new Map([...record.snapshot.frames].filter(([ref]) => refs.has(ref)));
          }

          const snapshot = bounded.snapshot;
          const viewport = await this.captureViewportMetrics(record);
          let screenshot: BrowserScreenshotResult | undefined;
          let screenshotUnavailable = false;
          if (screenshotEnabled) {
            try {
              screenshot = await this.captureScreenshot(
                record,
                {
                  mode: "viewport",
                  format: input.screenshot?.format ?? "jpeg",
                  quality: input.screenshot?.quality ?? 70,
                },
                signal,
              );
            } catch (error) {
              if (
                error instanceof BrowserError &&
                ["INSPECTION_STALE", "TAB_NOT_FOUND", "TAB_NOT_OWNED", "TAB_CRASHED"].includes(error.code)
              ) {
                throw error;
              }
              screenshotUnavailable = true;
            }
          }
          if (record.info.generation !== startGeneration || snapshot.generation !== startGeneration) {
            throw new BrowserError("INSPECTION_STALE", "Browser page changed during inspection", {
              details: { reason: "generation-changed" },
            });
          }
          const screenshotBytes = screenshot ? Buffer.byteLength(screenshot.base64, "base64") : 0;
          const screenshotTruncated = screenshotBytes > MAX_INSPECTION_SCREENSHOT_BYTES;
          const contentHash = createHash("sha256")
            .update(
              JSON.stringify({
                generation: startGeneration,
                url: snapshot.url,
                title: snapshot.title,
                loading: record.info.loading,
                text: snapshot.text,
                nodes: snapshot.nodes,
                blockers: snapshot.blockers ?? [],
                viewport: viewport
                  ? {
                      innerWidth: viewport.innerWidth,
                      innerHeight: viewport.innerHeight,
                      clientWidth: viewport.clientWidth,
                      scrollWidth: viewport.scrollWidth,
                      devicePixelRatio: viewport.devicePixelRatio,
                    }
                  : null,
              }),
            )
            .digest("hex");
          const viewportHash = screenshot
            ? createHash("sha256").update(screenshot.base64).digest("hex")
            : "screenshot-disabled";
          const state = this.inspections.record({
            sessionId,
            tabId: record.info.id,
            generation: startGeneration,
            snapshotId: snapshot.snapshotId,
            contentHash,
            viewportHash,
            nodes: snapshot.nodes,
            text: snapshot.text,
            sinceInspectionId: input.sinceInspectionId,
          });
          const delta = state.delta;
          const hasDelta = Boolean(
            delta && (delta.added.length || delta.changed.length || delta.removed.length || delta.textChanged),
          );
          const accessibleTabs = this.list(sessionId);
          const tabs = accessibleTabs.slice(0, 20).map(tabSummary);
          return {
            inspectionId: state.inspectionId,
            snapshotId: snapshot.snapshotId,
            tabId: record.info.id,
            generation: startGeneration,
            tabs,
            url: redactBrowserUrl(record.info.url),
            title: record.info.title.slice(0, 512),
            loading: record.info.loading,
            device: record.info.device ?? { mode: "desktop" },
            ...(viewport ? { viewport } : {}),
            changed: state.changed,
            ...(snapshot.blockers?.length ? { blockers: snapshot.blockers } : {}),
            ...(state.changed ? (state.refsChanged || !hasDelta || !delta ? { snapshot } : { delta }) : {}),
            ...(state.changed && screenshot && !screenshotTruncated ? { screenshot } : {}),
            truncated: {
              text: captured.truncated.text,
              nodes: captured.truncated.nodes || bounded.nodesTruncated,
              screenshot: screenshotTruncated || screenshotUnavailable,
              tabs: accessibleTabs.length > tabs.length,
            },
            untrustedWebContent: true,
          };
        } catch (error) {
          if (
            !(error instanceof BrowserError) ||
            error.code !== "INSPECTION_STALE" ||
            error.details?.reason !== "generation-changed" ||
            attempt >= 2
          ) {
            throw error;
          }
          if (record.info.loading && typeof record.view.webContents.isLoading === "function") {
            await this.waitForLoad(
              record,
              Math.min(2_000, this.options.getSettings().navigation.actionTimeoutMs),
              signal,
            ).catch(() => undefined);
          }
          await abortableDelay(100, signal);
        }
      }
      throw new BrowserError("INSPECTION_STALE", "Browser page changed during inspection", {
        details: { reason: "generation-changed" },
      });
    });
  }

  async screenshot(
    tabId: string,
    sessionId: string,
    options: BrowserScreenshotOptions = {},
  ): Promise<BrowserScreenshotResult> {
    const record = this.requireOwnedTab(tabId, sessionId);
    return this.runAction(record, sessionId, "read", (signal) => this.captureScreenshot(record, options, signal));
  }

  private async captureSnapshot(
    record: TabRecord,
    maxNodes: number,
    maxTextChars: number,
    signal: AbortSignal,
  ): Promise<CapturedSnapshot> {
    record.pendingFileUpload = undefined;
    const captured = await collectBrowserSnapshot(
      {
        contents: record.view.webContents,
        info: () => record.info,
        timeoutMs: () => this.options.getSettings().navigation.actionTimeoutMs,
      },
      maxNodes,
      maxTextChars,
      signal,
    );
    if (record.info.generation !== captured.state.generation) {
      throw new BrowserError("INSPECTION_STALE", "Browser page changed while collecting a snapshot", {
        details: { reason: "generation-changed" },
      });
    }
    record.snapshot = captured.state;
    return captured;
  }

  private async assertSnapshotViewportCurrent(record: TabRecord): Promise<void> {
    const capturedViewport = record.snapshot?.viewport;
    if (!capturedViewport) return;
    const currentViewport = await this.captureViewportMetrics(record);
    if (!currentViewport) return;
    if (
      Math.abs(currentViewport.innerWidth - capturedViewport.width) > 2 ||
      Math.abs(currentViewport.innerHeight - capturedViewport.height) > 2
    ) {
      throw new BrowserError(
        "STALE_ELEMENT_REF",
        `Browser viewport changed since snapshot (${capturedViewport.width}x${capturedViewport.height} -> ${currentViewport.innerWidth}x${currentViewport.innerHeight}); inspect the page again`,
        {
          retryable: true,
          recovery: { reason: "stale-state", remediation: "refresh-inspection" },
          details: {
            reason: "viewport-changed",
            snapshotViewport: capturedViewport,
            currentViewport: { width: currentViewport.innerWidth, height: currentViewport.innerHeight },
          },
        },
      );
    }
  }

  private async captureScreenshot(
    record: TabRecord,
    options: BrowserScreenshotOptions,
    signal: AbortSignal,
  ): Promise<BrowserScreenshotResult> {
    if (options.mode === "element") {
      if (!options.snapshotId || !options.ref || options.generation === undefined) {
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Element screenshot requires a snapshot reference");
      }
      this.assertSnapshotRef(record, options.ref, options.snapshotId, options.generation);
      await this.assertSnapshotViewportCurrent(record);
    }
    return this.withHiddenScreenshotViewport(record, signal, async () => {
      const hideCursor = Boolean(record.cursorMounted);
      if (hideCursor) {
        await this.setCursorOverlayHidden(record, true);
      }
      try {
        const emulated = hasEmulatedDeviceViewport(record.info.device);
        const screenshot = await captureBrowserScreenshot(
          {
            contents: record.view.webContents,
            tabId: record.info.id,
            generation: () => record.info.generation,
            element: options.ref ? record.snapshot?.nodes.get(options.ref) : undefined,
            deviceEmulated: emulated,
            devicePixelRatio: emulated ? (record.info.device!.dpr ?? 1) : undefined,
          },
          this.cdp,
          options,
        );
        // Chromium may reset touch emulation while completing a surface capture.
        // Re-assert the active device state before returning control to input actions.
        const device = record.info.device;
        if (hasEmulatedDeviceViewport(device) && !record.view.webContents.isDestroyed()) {
          const scale = record.deviceScale ?? browserDevicePresentation(device, this.layoutBounds(record)).scale;
          await applyBrowserDeviceMetrics(this.cdp, record.info.id, device, scale);
          record.deviceScale = scale;
        }
        const viewport = await this.captureViewportMetrics(record);
        return viewport ? { ...screenshot, viewport } : screenshot;
      } finally {
        if (hideCursor) {
          await this.setCursorOverlayHidden(record, false);
        }
      }
    });
  }

  private async captureViewportMetrics(record: TabRecord): Promise<BrowserViewportMetrics | undefined> {
    const contents = record.view.webContents;
    if (!contents || contents.isDestroyed() || typeof contents.executeJavaScriptInIsolatedWorld !== "function") {
      return undefined;
    }
    try {
      const raw = await contents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
        { code: VIEWPORT_METRICS_SCRIPT },
      ]);
      return parseViewportMetrics(raw);
    } catch {
      return undefined;
    }
  }

  private async withHiddenScreenshotViewport<T>(
    record: TabRecord,
    signal: AbortSignal,
    task: () => Promise<T>,
  ): Promise<T> {
    const bounds = this.layoutBounds(record);
    if (
      record.info.visible ||
      this.isBackgroundHosted(record) ||
      hasEmulatedDeviceViewport(record.info.device) ||
      !bounds ||
      bounds.width <= 1 ||
      bounds.height <= 1
    ) {
      return task();
    }
    const release = this.cdp.acquire(record.info.id);
    let applied = false;
    try {
      await this.cdp.sendCommand(record.info.id, "Emulation.setDeviceMetricsOverride", {
        width: bounds.width,
        height: bounds.height,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: bounds.width,
        screenHeight: bounds.height,
      });
      applied = true;
      await this.waitForScreenshotViewport(record, signal);
      return await task();
    } finally {
      if (applied) {
        await this.cdp.sendCommand(record.info.id, "Emulation.clearDeviceMetricsOverride").catch(() => undefined);
      }
      release();
    }
  }

  private async waitForScreenshotViewport(record: TabRecord, signal: AbortSignal): Promise<void> {
    const bounds = this.layoutBounds(record);
    if (record.info.visible || !bounds || bounds.width <= 1 || bounds.height <= 1) return;
    const deadline = Date.now() + Math.min(1_500, this.options.getSettings().navigation.actionTimeoutMs);
    while (Date.now() < deadline) {
      try {
        const viewport = (await withTimeout(
          record.view.webContents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
            { code: "({ width: innerWidth, height: innerHeight })" },
          ]),
          500,
          "ACTION_TIMEOUT",
          signal,
        )) as { width?: unknown; height?: unknown };
        if (Number(viewport.width) > 1 && Number(viewport.height) > 1) return;
      } catch (error) {
        if (signal.aborted) throw error;
      }
      await abortableDelay(20, signal);
    }
    throw new BrowserError("ACTION_TIMEOUT", "Browser screenshot viewport is not ready", { retryable: true });
  }

  async click(
    tabId: string,
    sessionId: string,
    ref: string,
    snapshotId: string,
    generation: number,
    button: "left" | "middle" | "right" = "left",
    clickCount: 1 | 2 = 1,
    modifiers: BrowserInputModifier[] = [],
  ): Promise<BrowserClickResult> {
    modifiers = validateInputModifiers(modifiers);
    if (!["left", "middle", "right"].includes(button) || (clickCount !== 1 && clickCount !== 2)) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser click options are invalid");
    }
    const record = this.requireOwnedTab(tabId, sessionId);
    this.assertSnapshotRef(record, ref, snapshotId, generation);
    return this.runAction(record, sessionId, "interact", async (signal) => {
      await this.ensureTabReadyForInput(record, signal);
      await this.assertSnapshotViewportCurrent(record);
      record.pendingFileUpload = undefined;
      const node = record.snapshot?.nodes.get(ref);
      if (node && isHighRiskNode(node)) {
        await this.approveSensitiveAction(record, `Click ${node.name || node.role}`, "high");
      } else if (node && isSensitiveNode(node)) {
        await this.approveSensitiveAction(record, `Click ${node.name || node.role}`, "standard");
      }
      const frameContext = record.snapshot?.frames.get(ref);
      if (!frameContext) throw new BrowserError("STALE_ELEMENT_REF", "Browser frame is no longer available");
      const point = await withTimeout(
        frameContext.frame.executeJavaScript(stableElementPointScript(snapshotId, ref, node?.role === "file-upload")),
        this.options.getSettings().navigation.actionTimeoutMs,
        "ACTION_TIMEOUT",
        signal,
        {
          message: "Browser element stability check timed out",
          recovery: { reason: "stale-state", remediation: "wait-and-retry-once", retryAfterMs: 250 },
        },
      );
      if (!isPoint(point)) throw new BrowserError("STALE_ELEMENT_REF", "Browser element is no longer actionable");
      return this.executeTargetedClick(
        record,
        tabId,
        frameContext,
        point,
        { snapshotId, ref },
        { button, clickCount, modifiers, isFileUpload: node?.role === "file-upload" },
        signal,
        node?.role === "file-upload" ? { snapshotId, ref, generation } : undefined,
      );
    });
  }

  async clickLocator(
    tabId: string,
    sessionId: string,
    input: {
      text?: string;
      exact?: boolean;
      selector?: string;
      nearText?: string;
      index?: number;
      button?: "left" | "middle" | "right";
      clickCount?: 1 | 2;
      modifiers?: BrowserInputModifier[];
    },
  ): Promise<BrowserClickResult> {
    const button = input.button ?? "left";
    const clickCount = input.clickCount ?? 1;
    const modifiers = validateInputModifiers(input.modifiers ?? []);
    if (!["left", "middle", "right"].includes(button) || (clickCount !== 1 && clickCount !== 2)) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser click options are invalid");
    }
    const text = typeof input.text === "string" ? input.text.trim() : undefined;
    const selector = typeof input.selector === "string" ? input.selector.trim() : undefined;
    const nearText = typeof input.nearText === "string" ? input.nearText.trim() : undefined;
    if ((!text && !selector) || (text && text.length > 500) || (selector && selector.length > 1000)) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser locator requires a valid text or selector");
    }
    if (nearText && nearText.length > 500) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser locator nearText is too long");
    }
    const index = input.index === undefined ? 0 : input.index;
    if (!Number.isInteger(index) || index < 0 || index > 1000) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser locator index is invalid");
    }
    const record = this.requireOwnedTab(tabId, sessionId);
    return this.runAction(record, sessionId, "interact", async (signal) => {
      await this.ensureTabReadyForInput(record, signal);
      record.pendingFileUpload = undefined;
      const highlightToken = { snapshotId: randomUUID(), ref: "__locator__" };
      const frames = await collectFrameContexts(record.view.webContents);
      let remainingIndex = index;
      let matchedFrame: { frame: WebFrameMain; offsetX: number; offsetY: number } | undefined;
      let matchedPoint:
        | {
            x: number;
            y: number;
            externalUrl?: string;
            actionable?: boolean;
            reason?: string;
            coveredBy?: string;
            label?: string;
          }
        | undefined;
      for (const frameContext of frames) {
        let raw: unknown;
        try {
          raw = await withTimeout(
            frameContext.frame.executeJavaScript(
              stableLocatorPointScript(
                {
                  ...(text ? { text } : {}),
                  ...(input.exact !== undefined ? { exact: Boolean(input.exact) } : {}),
                  ...(selector ? { selector } : {}),
                  ...(nearText ? { nearText } : {}),
                  index: remainingIndex,
                },
                highlightToken,
              ),
            ),
            this.options.getSettings().navigation.actionTimeoutMs,
            "ACTION_TIMEOUT",
            signal,
            {
              message: "Browser locator stability check timed out",
              recovery: { reason: "stale-state", remediation: "wait-and-retry-once", retryAfterMs: 250 },
            },
          );
        } catch (error) {
          if (error instanceof BrowserError && error.code === "ACTION_TIMEOUT") throw error;
          continue;
        }
        if (!raw || typeof raw !== "object") continue;
        const candidate = raw as { found?: unknown; matchCount?: unknown; invalidSelector?: unknown; label?: unknown };
        if (typeof candidate.invalidSelector === "string" && candidate.invalidSelector) {
          throw new BrowserError("INVALID_BROWSER_REQUEST", `Invalid CSS selector: ${candidate.invalidSelector}`);
        }
        if (candidate.found === true && isPoint(raw)) {
          matchedFrame = frameContext;
          matchedPoint = { ...raw, ...(typeof candidate.label === "string" ? { label: candidate.label } : {}) };
          break;
        }
        if (typeof candidate.matchCount === "number" && candidate.matchCount >= 0) {
          remainingIndex -= candidate.matchCount;
          if (remainingIndex < 0) break;
        }
      }
      if (!matchedFrame || !matchedPoint) {
        throw new BrowserError("ELEMENT_NOT_ACTIONABLE", "No visible element matched the requested locator", {
          retryable: true,
          recovery: { reason: "stale-state", remediation: "refresh-inspection" },
          details: { reason: "not-found" },
        });
      }
      const label = matchedPoint.label || text || selector || "locator target";
      if (isHighRiskText(label)) {
        await this.approveSensitiveAction(record, `Click ${label}`, "high");
      } else if (isSensitiveText(label)) {
        await this.approveSensitiveAction(record, `Click ${label}`, "standard");
      }
      return this.executeTargetedClick(
        record,
        tabId,
        matchedFrame,
        matchedPoint,
        highlightToken,
        { button, clickCount, modifiers },
        signal,
      );
    });
  }

  private async executeTargetedClick(
    record: TabRecord,
    tabId: string,
    frameContext: { frame: WebFrameMain; offsetX: number; offsetY: number },
    point: { x: number; y: number; externalUrl?: string; actionable?: boolean; reason?: string; coveredBy?: string },
    highlight: { snapshotId: string; ref: string },
    options: {
      button: "left" | "middle" | "right";
      clickCount: 1 | 2;
      modifiers: BrowserInputModifier[];
      isFileUpload?: boolean;
    },
    signal: AbortSignal,
    pendingFileUpload?: { snapshotId: string; ref: string; generation: number },
  ): Promise<BrowserClickResult> {
    if (!options.isFileUpload) assertActionablePoint(point);
    const clickX = point.x + frameContext.offsetX;
    const clickY = point.y + frameContext.offsetY;
    if (point.externalUrl) {
      if (!isAllowedExternalProtocolUrl(point.externalUrl)) {
        const protocol = externalProtocolOf(point.externalUrl);
        throw new BrowserError(
          "UNSUPPORTED_PROTOCOL",
          `External Browser protocol is not allowed${protocol ? `: ${protocol}` : ""}`,
          { details: { ...(protocol ? { protocol } : {}) } },
        );
      }
      await (this.options.openExternal?.(point.externalUrl) ?? Promise.resolve());
      return {
        ok: true,
        action: "external-protocol",
        tabId,
        url: record.info.url,
        generation: record.info.generation,
      };
    }
    const capture: NonNullable<TabRecord["activeClickCapture"]> = {};
    record.activeClickCapture = capture;
    let sendingSyntheticInput = false;
    try {
      const showHighlight = this.options.getSettings().automation.showActionHighlight;
      if (showHighlight) {
        await frameContext.frame.executeJavaScript(elementHighlightScript(highlight.snapshotId, highlight.ref, true));
        // Visible cursor clicks hold at least 120ms before pressing (minDurationMs),
        // giving the user time to see the highlight; background tabs have no cursor
        // glide, so keep the highlight dwell there.
        if (!record.info.visible) await abortableDelay(120, signal);
      }
      record.syntheticInput += 1;
      sendingSyntheticInput = true;
      await this.sendMouseClick(record, clickX, clickY, options.button, options.clickCount, signal, options.modifiers);
      // Chromium delivers synthetic mouse events asynchronously. Keep the
      // synthetic-input guard through the next task so they cannot be mistaken
      // for a local user takeover.
      if (!options.isFileUpload) await abortableDelay(0, signal);
    } finally {
      if (!record.view.webContents.isDestroyed()) {
        void frameContext.frame
          .executeJavaScript(elementHighlightScript(highlight.snapshotId, highlight.ref, false))
          .catch(() => undefined);
      }
      if (sendingSyntheticInput) record.syntheticInput -= 1;
    }
    try {
      // File inputs hand control to the local upload picker. Return as soon as
      // Chromium has focused the input; waiting for navigation would allow the
      // native chooser lifecycle to clear that focus before file injection.
      if (options.isFileUpload && pendingFileUpload) {
        record.pendingFileUpload = pendingFileUpload;
        return {
          ok: true,
          action: "clicked",
          tabId,
          url: record.info.url,
          generation: record.info.generation,
        };
      }
      await abortableDelay(CLICK_NAVIGATION_DETECTION_MS, signal);
      const observation = capture.observation;
      if (!observation) {
        return {
          ok: true,
          action: "clicked",
          tabId,
          url: record.info.url,
          generation: record.info.generation,
        };
      }
      if (observation.kind === "new-tab") {
        const navigation = await observation.result;
        return {
          ok: true,
          action: "clicked",
          tabId,
          url: record.info.url,
          generation: record.info.generation,
          navigation,
        };
      }
      await this.waitForLoad(record, this.options.getSettings().navigation.navigationTimeoutMs, signal);
      const failure = record.lastLoadFailure ? structuredClone(record.lastLoadFailure) : undefined;
      return {
        ok: true,
        action: "clicked",
        tabId,
        url: record.info.url,
        generation: record.info.generation,
        navigation: {
          kind: "same-tab",
          status: failure ? "failed" : "completed",
          tabId,
          url: failure?.url ?? record.info.url,
          generation: record.info.generation,
          ...(failure ? { error: failure } : {}),
        },
      };
    } finally {
      if (record.activeClickCapture === capture) record.activeClickCapture = undefined;
    }
  }

  async type(
    tabId: string,
    sessionId: string,
    ref: string,
    snapshotId: string,
    generation: number,
    text: string,
    submit = false,
  ): Promise<"key-events" | "mixed-insert-text"> {
    validateBrowserText(text);
    const record = this.requireOwnedTab(tabId, sessionId);
    this.assertSnapshotRef(record, ref, snapshotId, generation);
    return this.runAction(record, sessionId, "interact", async (signal) => {
      await this.ensureTabReadyForInput(record, signal);
      await this.assertSnapshotViewportCurrent(record);
      if (submit) await this.approveSensitiveAction(record, "Submit a form after entering text", "standard");
      const frameContext = record.snapshot?.frames.get(ref);
      if (!frameContext) throw new BrowserError("STALE_ELEMENT_REF", "Browser frame is no longer available");
      return typeBrowserText(this.inputTarget(record), frameContext, snapshotId, ref, text, submit, signal);
    });
  }

  async clickAt(
    tabId: string,
    sessionId: string,
    x: number,
    y: number,
    button: "left" | "middle" | "right" = "left",
    clickCount: 1 | 2 = 1,
    modifiers: BrowserInputModifier[] = [],
  ): Promise<BrowserClickResult> {
    modifiers = validateInputModifiers(modifiers);
    const record = this.requireOwnedTab(tabId, sessionId);
    if (
      ![x, y].every(Number.isFinite) ||
      !["left", "middle", "right"].includes(button) ||
      (clickCount !== 1 && clickCount !== 2)
    ) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser click coordinates are invalid");
    }
    return this.runAction(record, sessionId, "interact", async (signal) => {
      await this.ensureTabReadyForInput(record, signal);
      const cssX = x;
      const cssY = y;
      const viewport = (await record.view.webContents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
        {
          code: `({ width: Math.max(0, innerWidth), height: Math.max(0, innerHeight), sensitivity: (() => {
            const e = document.elementFromPoint(${Math.round(cssX)}, ${Math.round(cssY)});
            const text = (e?.getAttribute?.('aria-label') || e?.innerText || e?.getAttribute?.('name') || '').slice(0, 200);
            if (/\\b(?:buy|purchase|pay|checkout|delete|remove|authorize|approve)\\b/i.test(text)) return 'high';
            if (/\\b(?:send|submit|confirm|download|upload|sign[ -]?in|log[ -]?in)\\b/i.test(text)) return 'standard';
            return 'none';
          })() })`,
        },
      ])) as { width?: unknown; height?: unknown; sensitivity?: unknown };
      const width = Number(viewport.width);
      const height = Number(viewport.height);
      if (cssX < 0 || cssY < 0 || cssX >= width || cssY >= height) {
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser click coordinates are outside the viewport");
      }
      if (viewport.sensitivity === "high" || viewport.sensitivity === "standard") {
        await this.approveSensitiveAction(record, "Coordinate click on a sensitive control", viewport.sensitivity);
      }
      record.syntheticInput += 1;
      try {
        await this.sendMouseClick(record, Math.round(cssX), Math.round(cssY), button, clickCount, signal, modifiers);
      } finally {
        record.syntheticInput -= 1;
      }
      return {
        ok: true,
        action: "clicked",
        tabId,
        url: record.info.url,
        generation: record.info.generation,
      };
    });
  }

  async press(tabId: string, sessionId: string, key: string, modifiers: BrowserInputModifier[] = []): Promise<void> {
    modifiers = validateInputModifiers(modifiers);
    validateBrowserKey(key);
    const record = this.requireOwnedTab(tabId, sessionId);
    await this.runAction(record, sessionId, "interact", async (signal) => {
      await this.ensureTabReadyForInput(record, signal);
      await pressBrowserKey(this.inputTarget(record), key, modifiers);
    });
  }

  async scroll(
    tabId: string,
    sessionId: string,
    input: { deltaX?: number; deltaY: number; x?: number; y?: number },
  ): Promise<void> {
    const deltaX = clampInteger(input.deltaX ?? 0, -100_000, 100_000);
    const deltaY = clampInteger(input.deltaY, -100_000, 100_000);
    if (deltaX === 0 && deltaY === 0) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser scroll delta is empty");
    }
    const record = this.requireOwnedTab(tabId, sessionId);
    await this.runAction(record, sessionId, "interact", async (signal) => {
      await this.ensureTabReadyForInput(record, signal);
      await scrollBrowserPage(this.inputTarget(record), input, deltaX, deltaY, signal);
    });
  }

  async hover(
    tabId: string,
    sessionId: string,
    ref: string,
    snapshotId: string,
    generation: number,
  ): Promise<{ ok: true }> {
    const record = this.requireOwnedTab(tabId, sessionId);
    return this.runAction(record, sessionId, "interact", async (signal) => {
      await this.ensureTabReadyForInput(record, signal);
      const point = await this.resolveActionPoint(record, ref, snapshotId, generation, signal);
      await hoverBrowserPoint(this.inputTarget(record), point.x, point.y, signal);
      return { ok: true as const };
    });
  }

  async drag(
    tabId: string,
    sessionId: string,
    fromRef: string,
    toRef: string,
    snapshotId: string,
    generation: number,
    steps = 8,
  ): Promise<{ ok: true }> {
    const stepCount = clampInteger(steps, 2, 50);
    const record = this.requireOwnedTab(tabId, sessionId);
    return this.runAction(record, sessionId, "interact", async (signal) => {
      await this.ensureTabReadyForInput(record, signal);
      const from = await this.resolveActionPoint(record, fromRef, snapshotId, generation, signal);
      const to = await this.resolveActionPoint(record, toRef, snapshotId, generation, signal);
      await dragBrowserPoints(this.inputTarget(record), from, to, stepCount, signal);
      return { ok: true as const };
    });
  }

  async dragAt(
    tabId: string,
    sessionId: string,
    from: { x: number; y: number },
    to: { x: number; y: number },
    steps = 8,
  ): Promise<{ ok: true }> {
    const stepCount = clampInteger(steps, 2, 50);
    const record = this.requireOwnedTab(tabId, sessionId);
    if (![from.x, from.y, to.x, to.y].every(Number.isFinite)) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser drag coordinates are invalid");
    }
    return this.runAction(record, sessionId, "interact", async (signal) => {
      await this.ensureTabReadyForInput(record, signal);
      const viewport = (await record.view.webContents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
        { code: "({ width: Math.max(0, innerWidth), height: Math.max(0, innerHeight) })" },
      ])) as { width?: unknown; height?: unknown };
      const width = Number(viewport.width);
      const height = Number(viewport.height);
      if (
        from.x < 0 ||
        from.y < 0 ||
        from.x >= width ||
        from.y >= height ||
        to.x < 0 ||
        to.y < 0 ||
        to.x >= width ||
        to.y >= height
      ) {
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser drag coordinates are outside the viewport");
      }
      await dragBrowserPoints(this.inputTarget(record), from, to, stepCount, signal);
      return { ok: true as const };
    });
  }

  async select(
    tabId: string,
    sessionId: string,
    ref: string,
    snapshotId: string,
    generation: number,
    choice: { value?: string; label?: string; index?: number },
  ): Promise<{ ok: true; value: string; label: string }> {
    if (
      (typeof choice.value !== "string" || !choice.value) &&
      (typeof choice.label !== "string" || !choice.label) &&
      !Number.isInteger(choice.index)
    ) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "A select value, label, or index is required");
    }
    const record = this.requireOwnedTab(tabId, sessionId);
    return this.runAction(record, sessionId, "interact", async () => {
      this.assertSnapshotRef(record, ref, snapshotId, generation);
      await this.assertSnapshotViewportCurrent(record);
      const frameContext = record.snapshot?.frames.get(ref);
      if (!frameContext) throw new BrowserError("STALE_ELEMENT_REF", "Browser frame is no longer available");
      const node = record.snapshot?.nodes.get(ref);
      if (node && node.role !== "combobox") {
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser ref is not a select element");
      }
      const result = (await frameContext.frame.executeJavaScript(selectOptionScript(snapshotId, ref, choice))) as {
        ok?: unknown;
        reason?: unknown;
        value?: unknown;
        label?: unknown;
      };
      if (result?.ok !== true) {
        if (result?.reason === "stale") {
          throw new BrowserError("STALE_ELEMENT_REF", "Browser select element is no longer available");
        }
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser select option was not found");
      }
      return { ok: true as const, value: String(result.value ?? ""), label: String(result.label ?? "") };
    });
  }

  private async resolveActionPoint(
    record: TabRecord,
    ref: string,
    snapshotId: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<{ x: number; y: number }> {
    this.assertSnapshotRef(record, ref, snapshotId, generation);
    await this.assertSnapshotViewportCurrent(record);
    const frameContext = record.snapshot?.frames.get(ref);
    if (!frameContext) throw new BrowserError("STALE_ELEMENT_REF", "Browser frame is no longer available");
    const point = await withTimeout(
      frameContext.frame.executeJavaScript(elementPointScript(snapshotId, ref, false)),
      this.options.getSettings().navigation.actionTimeoutMs,
      "ACTION_TIMEOUT",
      signal,
      {
        message: "Browser element lookup timed out",
        recovery: { reason: "stale-state", remediation: "wait-and-retry-once", retryAfterMs: 250 },
      },
    );
    if (!isPoint(point)) throw new BrowserError("STALE_ELEMENT_REF", "Browser element is no longer actionable");
    assertActionablePoint(point);
    return { x: point.x + frameContext.offsetX, y: point.y + frameContext.offsetY };
  }

  async wait(
    tabId: string,
    sessionId: string,
    input: {
      timeoutMs?: number;
      condition?: "load" | "network-idle" | "dom-stable" | "selector" | "text" | "actionable";
      value?: string;
      ref?: string;
      snapshotId?: string;
      generation?: number;
    },
  ): Promise<number> {
    const record = this.requireOwnedTab(tabId, sessionId);
    const timeout = clampInteger(input.timeoutMs ?? this.options.getSettings().navigation.actionTimeoutMs, 50, 120_000);
    const started = Date.now();
    await this.runAction(record, sessionId, "read", async (signal) => {
      const deadline = Date.now() + timeout;
      if (!input.condition || input.condition === "load") {
        await this.waitForLoad(record, timeout, signal);
        return;
      }
      if (input.condition === "network-idle") {
        await this.waitForLoad(record, Math.max(1_000, deadline - Date.now()), signal);
        const probed = await this.networkIdle.wait(record.info.id, {
          timeoutMs: Math.max(1_000, deadline - Date.now()),
          signal,
        });
        // If the Network domain is unavailable, keep the previous bounded
        // settle behavior instead of failing the whole wait.
        if (!probed) await abortableDelay(300, signal);
        return;
      }
      if (input.condition === "dom-stable") {
        await this.waitForDomStable(record, Math.max(1_000, deadline - Date.now()), signal);
        return;
      }
      if (input.condition === "actionable") {
        if (!input.ref || !input.snapshotId || input.generation === undefined) {
          throw new BrowserError("INVALID_BROWSER_REQUEST", "Actionable wait requires ref, snapshotId and generation");
        }
        this.assertSnapshotRef(record, input.ref, input.snapshotId, input.generation);
        const frameContext = record.snapshot?.frames.get(input.ref);
        if (!frameContext) throw new BrowserError("STALE_ELEMENT_REF", "Browser frame is no longer available");
        while (Date.now() < deadline) {
          if (signal.aborted) throw new BrowserError("USER_TOOK_CONTROL", "User took control of the Browser tab");
          const point = await frameContext.frame.executeJavaScript(
            elementPointScript(input.snapshotId, input.ref, false),
          );
          if (isPoint(point) && point.actionable !== false) return;
          await abortableDelay(100, signal);
        }
        throw new BrowserError("ACTION_TIMEOUT", "Browser element did not become actionable", {
          retryable: true,
          recovery: { reason: "stale-state", remediation: "refresh-inspection" },
        });
      }
      if (typeof input.value !== "string" || !input.value || input.value.length > 4_096) {
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser wait value is invalid");
      }
      while (Date.now() < deadline) {
        if (signal.aborted) throw new BrowserError("USER_TOOK_CONTROL", "User took control of the Browser tab");
        const code =
          input.condition === "selector"
            ? `Boolean(document.querySelector(${JSON.stringify(input.value)}))`
            : `(document.body?.innerText || "").includes(${JSON.stringify(input.value)})`;
        if (await record.view.webContents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [{ code }])) return;
        await abortableDelay(100, signal);
      }
      throw new BrowserError("ACTION_TIMEOUT", "Browser wait timed out", { retryable: true });
    });
    return Date.now() - started;
  }

  private async waitForDomStable(record: TabRecord, timeout: number, signal: AbortSignal): Promise<void> {
    const code = `(() => new Promise((resolve) => {
      const quietMs = 400;
      let settleTimer;
      const done = () => { observer.disconnect(); clearTimeout(settleTimer); resolve(true); };
      const observer = new MutationObserver(() => { clearTimeout(settleTimer); settleTimer = setTimeout(done, quietMs); });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      settleTimer = setTimeout(done, quietMs);
    }))()`;
    await withTimeout(
      record.view.webContents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [{ code }]),
      timeout,
      "ACTION_TIMEOUT",
      signal,
      {
        message: "Browser DOM stability wait timed out",
        recovery: { reason: "stale-state", remediation: "wait-and-retry-once", retryAfterMs: 250 },
      },
    );
  }

  async executeJavaScript(
    tabId: string,
    sessionId: string,
    source: string,
    options: BrowserScriptOptions = {},
  ): Promise<{ value?: unknown; exception?: string; untrustedWebContent: true }> {
    validateBrowserJavaScriptSource(source);
    const record = this.requireOwnedTab(tabId, sessionId);
    await record.advancedReady;
    return this.runAction(record, sessionId, "advanced", (signal) =>
      executeBrowserJavaScript(
        {
          contents: record.view.webContents,
          tabId: record.info.id,
          timeoutMs: () => this.options.getSettings().navigation.actionTimeoutMs,
        },
        this.cdp,
        source,
        options,
        signal,
      ),
    );
  }

  async sendCdpCommand(
    tabId: string,
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    validateBrowserCdpParams(params);
    const record = this.requireOwnedTab(tabId, sessionId);
    await record.advancedReady;
    const isSyntheticInput = /^input\./i.test(method.trim());
    return this.runAction(record, sessionId, "advanced", () => {
      const execute = () => sendBrowserCdpCommand(this.cdp, record.info.id, method, params);
      return isSyntheticInput ? this.inputTarget(record).withSyntheticInput(execute) : execute();
    });
  }

  async networkList(
    tabId: string,
    sessionId: string,
    input: {
      after?: string;
      resourceTypes?: string[];
      urlPattern?: string;
      status?: number;
      limit?: number;
    },
  ): Promise<BrowserNetworkPage> {
    const record = this.requireOwnedTab(tabId, sessionId);
    await record.advancedReady;
    const recorder = this.requireNetworkRecorder(record);
    recorder.armBodyCapture();
    return recorder.list(input);
  }

  async networkSummary(
    tabId: string,
    sessionId: string,
    input: { failureLimit?: number; recentLimit?: number } = {},
  ): Promise<BrowserNetworkSummary> {
    const record = this.requireOwnedTab(tabId, sessionId);
    await record.advancedReady;
    const recorder = this.requireNetworkRecorder(record);
    recorder.armBodyCapture();
    return recorder.summary(input);
  }

  async consoleList(
    tabId: string,
    sessionId: string,
    input: { after?: string; levels?: BrowserConsoleLevel[]; limit?: number },
  ): Promise<BrowserConsolePage> {
    const record = this.requireOwnedTab(tabId, sessionId);
    await record.advancedReady;
    return this.runAction(record, sessionId, "advanced", async () => this.requireConsoleBuffer(record).list(input));
  }

  async consoleWait(
    tabId: string,
    sessionId: string,
    input: { after?: string; levels?: BrowserConsoleLevel[]; timeoutMs?: number },
  ): Promise<BrowserConsoleEntry> {
    const record = this.requireOwnedTab(tabId, sessionId);
    await record.advancedReady;
    return this.runAction(record, sessionId, "advanced", (signal) =>
      this.requireConsoleBuffer(record).wait(input, signal),
    );
  }

  async visualCompare(
    sessionId: string,
    input: {
      left: BrowserVisualCompareTarget;
      right: BrowserVisualCompareTarget;
      mode?: BrowserScreenshotMode;
      threshold?: number;
      includeDiff?: boolean;
    },
  ): Promise<BrowserVisualCompareResult> {
    const mode = input.mode ?? "viewport";
    const threshold = clampInteger(input.threshold ?? 16, 0, 255);
    const leftRecord = this.requireOwnedTab(input.left.tabId, sessionId);
    const rightRecord = this.requireOwnedTab(input.right.tabId, sessionId);
    const optionsFor = (target: BrowserVisualCompareTarget): BrowserScreenshotOptions => ({
      mode,
      format: "png",
      ...(mode === "element"
        ? {
            snapshotId: target.snapshotId,
            ref: target.ref,
            generation: target.generation,
          }
        : {}),
    });
    let left: BrowserScreenshotResult;
    let right: BrowserScreenshotResult;
    try {
      left = await this.screenshot(leftRecord.info.id, sessionId, optionsFor(input.left));
      right = await this.screenshot(rightRecord.info.id, sessionId, optionsFor(input.right));
    } catch (error) {
      if (
        error instanceof BrowserError &&
        ["STALE_ELEMENT_REF", "TAB_NOT_FOUND", "TAB_NOT_OWNED", "INSPECTION_STALE"].includes(error.code)
      ) {
        throw error;
      }
      throw new BrowserError("VISUAL_COMPARE_UNAVAILABLE", "Browser visual comparison capture is unavailable", {
        details: {
          causeCode: error instanceof BrowserError ? error.code : "UNKNOWN",
        },
        cause: error,
      });
    }
    if (leftRecord.info.generation !== left.generation || rightRecord.info.generation !== right.generation) {
      throw new BrowserError("VISUAL_COMPARE_UNAVAILABLE", "Browser page changed during visual comparison");
    }
    return compareScreenshots(left, right, threshold, input.includeDiff === true);
  }

  async networkWait(
    tabId: string,
    sessionId: string,
    input: { urlPattern?: string; resourceType?: string; timeoutMs?: number },
  ): Promise<BrowserNetworkRequest> {
    const record = this.requireOwnedTab(tabId, sessionId);
    await record.advancedReady;
    const recorder = this.requireNetworkRecorder(record);
    recorder.armBodyCapture();
    return this.runAction(record, sessionId, "advanced", (signal) => recorder.wait(input, signal));
  }

  async networkBody(
    tabId: string,
    sessionId: string,
    requestId: string,
    input: { direction?: BrowserNetworkBodyDirection; full?: boolean; offset?: number; maxBytes?: number },
  ): Promise<BrowserNetworkBodyResult> {
    const record = this.requireOwnedTab(tabId, sessionId);
    await record.advancedReady;
    return this.runAction(record, sessionId, "advanced", (signal) =>
      readBrowserNetworkBody(this.networkActionServices(record), requestId, input, signal),
    );
  }

  async networkReplay(
    tabId: string,
    sessionId: string,
    requestId: string,
    overrides: { url?: string; headers?: Record<string, string>; body?: string } | undefined,
    reason: string,
  ): Promise<BrowserNetworkReplayResult> {
    if (typeof reason !== "string" || !reason.trim() || reason.length > 512 || /[\0\r\n]/.test(reason)) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "A concise request replay reason is required");
    }
    const record = this.requireOwnedTab(tabId, sessionId);
    await record.advancedReady;
    return this.runAction(record, sessionId, "advanced", (signal) =>
      replayBrowserRequest(this.networkActionServices(record), requestId, overrides, reason, signal, (description) =>
        this.approveSensitiveAction(record, description, "high"),
      ),
    );
  }

  async chooseUploadFiles(tabId: string, paths: string[]): Promise<void> {
    const record = this.requireTab(tabId);
    if (
      !paths.length ||
      paths.length > 20 ||
      paths.some((entry) => typeof entry !== "string" || entry.length > 4_096)
    ) {
      throw new BrowserError("UPLOAD_DENIED", "No approved upload files were selected");
    }
    const releaseDebugger = this.cdp.acquire(record.info.id);
    try {
      const pending = record.pendingFileUpload;
      const hasPendingTarget = Boolean(
        pending &&
        pending.generation === record.info.generation &&
        record.snapshot?.id === pending.snapshotId &&
        record.snapshot.refs.has(pending.ref),
      );
      const document = await this.cdp.sendCommand<{
        root?: { nodeId?: number };
      }>(record.info.id, "DOM.getDocument", {
        depth: -1,
        pierce: true,
      });
      let result = await this.cdp.sendCommand<{ nodeId?: number }>(record.info.id, "DOM.querySelector", {
        nodeId: document.root?.nodeId,
        selector:
          hasPendingTarget && pending
            ? `input[type="file"][data-pi-browser-ref="${pending.snapshotId}:${pending.ref}"]`
            : 'input[type="file"]:focus',
      });
      // Local users can focus an upload input without an Agent snapshot.
      if (!result.nodeId && hasPendingTarget) {
        result = await this.cdp.sendCommand<{ nodeId?: number }>(record.info.id, "DOM.querySelector", {
          nodeId: document.root?.nodeId,
          selector: 'input[type="file"]:focus',
        });
      }
      if (!result.nodeId) throw new BrowserError("UPLOAD_DENIED", "Focus a file input before choosing upload files");
      await this.cdp.sendCommand(record.info.id, "DOM.setFileInputFiles", {
        files: paths,
        nodeId: result.nodeId,
      });
    } finally {
      record.pendingFileUpload = undefined;
      releaseDebugger();
    }
  }

  close(tabId: string, sessionId?: string): void {
    const record = this.tabs.get(tabId);
    if (!record) throw new BrowserError("TAB_NOT_FOUND", "Browser tab was not found");
    // Agents may inspect or drive a shared user tab, but only its owner
    // session (or the user, via the panel) may close it.
    if (sessionId && record.info.ownerSessionId !== sessionId) {
      throw new BrowserError("TAB_NOT_OWNED", "Browser tab belongs to another session");
    }
    this.tabs.delete(tabId);
    this.options.cancelUserHandoff?.(tabId);
    this.cancelAgentActions(record, "TAB_NOT_FOUND", "Browser tab was closed");
    const host = record.hostWindow ?? this.getVisibleHostWindow() ?? this.options.getWindow();
    if (host && !host.isDestroyed()) {
      try {
        host.contentView.removeChildView(record.view);
      } catch {
        // The View may already have been detached with its parent window.
      }
    }
    record.hostWindow = null;
    this.inspections.clearTab(tabId);
    this.dialogs.detach(tabId);
    void record.consoleBuffer?.stop();
    void record.networkRecorder?.stop();
    this.cdp.disposeTab(tabId);
    const contents = record.view.webContents as WebContents | undefined;
    if (contents && !contents.isDestroyed()) contents.close();
    if (this.tabs.size === 0) this.destroyBackgroundHostWindow();
    if (this.activeTabId === tabId) {
      this.activeTabId = this.tabs.keys().next().value ?? null;
      if (this.activeTabId) this.activate(this.activeTabId);
      else this.options.emit({ type: "active-tab-changed", tabId: null });
    }
    this.options.emit({ type: "tab-closed", tabId });
  }

  closeAll(options: { unsafeOnly?: boolean } = {}): void {
    for (const [tabId, record] of [...this.tabs]) {
      if (!options.unsafeOnly || this.options.profiles.get(record.info.profileId).mode === "unsafe") this.close(tabId);
    }
  }

  revokeAgentActions(sessionId?: string): void {
    if (sessionId) {
      for (const record of this.tabs.values()) {
        if (record.info.ownerSessionId === sessionId) this.dialogs.detach(record.info.id);
      }
    } else {
      this.dialogs.detachAll();
    }
    for (const record of this.tabs.values()) {
      if (sessionId && record.info.ownerSessionId !== sessionId) continue;
      this.cancelAgentActions(record, "CAPABILITY_LEASE_EXPIRED", "Browser capability was revoked");
      if (record.cursorMounted) this.removeCursorOverlay(record);
      this.setUserControl(record);
      this.emitUpdate(record);
    }
    if (sessionId) this.inspections.clearSession(sessionId);
    else this.inspections.clear();
  }

  clearSessionState(sessionId: string): void {
    this.inspections.clearSession(sessionId);
  }

  /** Restored tabs whose owning conversation is gone become shared user tabs. */
  adoptOrphanTabs(tabIds: readonly string[], knownSessionIds: ReadonlySet<string>): void {
    for (const tabId of tabIds) {
      const record = this.tabs.get(tabId);
      const owner = record?.info.ownerSessionId;
      if (!record || !owner || knownSessionIds.has(owner)) continue;
      record.info.ownerSessionId = null;
      this.emitUpdate(record);
    }
  }

  /** A deleted conversation must not leave unreachable tabs behind. */
  closeSessionTabs(sessionId: string): void {
    for (const [tabId, record] of [...this.tabs]) {
      if (record.info.ownerSessionId === sessionId) this.close(tabId);
    }
    if (this.surfaceSessionId === sessionId) {
      // The presented conversation no longer exists; wait for the Renderer to
      // request visibility for whatever conversation it shows next.
      this.surfaceRequestedVisible = false;
      this.applySurfaceVisibility();
    }
  }

  async clearAdvancedState(): Promise<void> {
    this.dialogs.detachAll();
    const cleanup: Promise<void>[] = [];
    for (const record of [...this.tabs.values()]) {
      record.info.advanced = false;
      const previous = record.advancedReady;
      const pending = previous
        .catch(() => undefined)
        .then(async () => {
          const contents = record.view.webContents as WebContents | undefined;
          await record.consoleBuffer?.stop().catch(() => undefined);
          record.consoleBuffer = undefined;
          await record.networkRecorder?.stop().catch(() => undefined);
          record.networkRecorder = undefined;
          record.identityProfile = undefined;
          try {
            if (contents && !contents.isDestroyed()) {
              await this.identity.clear(record.info.id, contents, record.session, record.nativeUserAgent);
              if (!contents.isDestroyed() && this.tabs.has(record.info.id) && record.deviceIdentity) {
                await this.identity.applyTabOverride(record.info.id, record.deviceIdentity);
                if (!contents.isDestroyed()) contents.setUserAgent(record.deviceIdentity.ua);
              }
            }
          } catch (error) {
            if (this.tabs.has(record.info.id) && !contents?.isDestroyed()) throw error;
          } finally {
            this.cdp.clearKeeps(record.info.id, BROWSER_DEVICE_KEEP);
          }
        });
      record.advancedReady = pending;
      cleanup.push(pending);
      this.emitUpdate(record);
    }
    await Promise.all(cleanup);
    // Advanced cleanup resets identity to native. Reapply the safe
    // Chrome-compatible default without holding a CDP session.
    for (const record of this.tabs.values()) this.applyDefaultIdentity(record);
  }

  countAttachedDebuggers(): number {
    return this.cdp.countAttached();
  }

  getRendererProcessIds(): number[] {
    return [
      ...new Set(
        [...this.tabs.values()]
          .map(({ view }) => {
            const contents = view.webContents as WebContents | undefined;
            return !contents || contents.isDestroyed() ? 0 : contents.getOSProcessId();
          })
          .filter((processId) => processId > 0),
      ),
    ];
  }

  async applyAdvancedMode(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const record of this.tabs.values()) {
      const previous = record.advancedReady;
      record.advancedReady = previous.catch(() => undefined).then(() => this.prepareAdvancedRecord(record));
      pending.push(record.advancedReady);
      this.emitUpdate(record);
    }
    await Promise.all(pending);
  }

  dispose(): void {
    if (this.disposed) return;
    this.closeAll();
    this.destroyBackgroundHostWindow();
    this.dialogs.detachAll();
    this.cdp.dispose();
    this.disposed = true;
    this.networkPolicies.clear();
    this.nativeSessionUserAgents.clear();
    this.inspections.clear();
  }

  private assertAvailable(): void {
    if (this.disposed) throw new BrowserError("BROWSER_DISABLED", "Browser service is shutting down");
  }

  private installTabListeners(record: TabRecord): void {
    const wc = record.view.webContents;
    wc.setWindowOpenHandler((details) => {
      if (/^https?:/i.test(details.url)) {
        const result = this.openManagedPopup(record, details);
        this.captureClickNavigation(record, { kind: "new-tab", result });
        void result;
      } else if (isAllowedExternalProtocolUrl(details.url)) {
        void this.options.openExternal?.(details.url).catch(() => undefined);
      }
      return { action: "deny" };
    });
    wc.on("will-navigate", (event, url) => {
      if (/^(?:https?:|about:blank$)/i.test(url)) {
        record.networkRecorder?.armBodyCapture();
        return;
      }
      if (isLocalFileUrl(url) && isLocalFileUrl(wc.getURL())) {
        record.networkRecorder?.armBodyCapture();
        return;
      }
      event.preventDefault();
      if (isAllowedExternalProtocolUrl(url)) void this.options.openExternal?.(url).catch(() => undefined);
    });
    wc.on("will-prevent-unload", (event) => {
      // Agent navigation must not stall on a page that tries to keep the user.
      // Let the unload proceed; the navigation is already policy-checked.
      if (record.info.ownerSessionId) event.preventDefault();
    });
    wc.on("did-start-navigation", (details) => {
      if (!details.isMainFrame) return;
      record.networkRecorder?.armBodyCapture();
      record.lastLoadFailure = undefined;
      record.pendingFileUpload = undefined;
      this.captureClickNavigation(record, { kind: "same-tab" });
      record.info.loading = true;
      record.snapshot = undefined;
      this.emitUpdate(record);
    });
    wc.on("did-navigate", (_event, url) => {
      record.info.url = redactUrlCredentials(url);
      record.info.generation += 1;
      record.info.crashed = false;
      record.snapshot = undefined;
      record.cursorMounted = false;
      record.lastCursor = undefined;
      this.inspections.clearTab(record.info.id);
      this.refreshHistory(record);
      this.emitUpdate(record);
    });
    wc.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      this.captureClickNavigation(record, { kind: "same-tab" });
      record.info.url = redactUrlCredentials(url);
      record.info.generation += 1;
      record.snapshot = undefined;
      this.inspections.clearTab(record.info.id);
      this.refreshHistory(record);
      this.emitUpdate(record);
    });
    wc.on("page-title-updated", (event, title) => {
      event.preventDefault();
      record.info.title = title.slice(0, 512) || "Untitled";
      this.emitUpdate(record);
    });
    wc.on("did-start-loading", () => {
      record.info.loading = true;
      this.emitUpdate(record);
    });
    wc.on("did-stop-loading", () => {
      record.info.loading = false;
      this.refreshHistory(record);
      this.emitUpdate(record);
    });
    wc.on("dom-ready", () => {
      void wc
        .executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
          { code: externalProtocolGuardScript(record.externalProtocolToken) },
        ])
        .catch(() => undefined);
    });
    wc.on("console-message", (details) => {
      const message = details.message;
      const prefix = `pi-browser-external:${record.externalProtocolToken}:`;
      if (!message.startsWith(prefix)) return;
      const url = message.slice(prefix.length);
      if (isAllowedExternalProtocolUrl(url)) void this.options.openExternal?.(url).catch(() => undefined);
    });
    wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      record.lastLoadFailure = {
        errorCode,
        errorDescription,
        url: redactUrlCredentials(validatedUrl || record.info.url),
      };
      record.info.loading = false;
      if (!record.info.title || record.info.title === "New tab") {
        record.info.title = `Load failed: ${errorDescription}`.slice(0, 512);
      }
      this.emitUpdate(record);
    });
    wc.on("render-process-gone", (_event, details) => {
      record.info.crashed = true;
      record.info.loading = false;
      record.cursorMounted = false;
      record.lastCursor = undefined;
      this.cancelAgentActions(record, "TAB_CRASHED", "Browser tab renderer crashed");
      this.emitUpdate(record);
      this.options.emit({ type: "render-process-gone", tabId: record.info.id, reason: details.reason });
    });
    wc.on("unresponsive", () => {
      record.info.loading = false;
      this.emitUpdate(record);
    });
    wc.on("before-input-event", (event, input) => {
      if (isBrowserDevToolsShortcut(input)) {
        event.preventDefault();
        return;
      }
      if (
        record.syntheticInput === 0 &&
        record.info.control === "agent" &&
        this.options.getSettings().automation.userTakeover === "wait"
      ) {
        event.preventDefault();
        return;
      }
      this.handleUserInput(record);
    });
    wc.on("before-mouse-event", (event, input) => {
      if (input.type !== "mouseDown" && input.type !== "mouseWheel") return;
      if (
        record.syntheticInput === 0 &&
        record.info.control === "agent" &&
        this.options.getSettings().automation.userTakeover === "wait"
      ) {
        event.preventDefault();
        return;
      }
      this.handleUserInput(record);
    });
  }

  private captureClickNavigation(record: TabRecord, observation: ClickNavigationObservation): void {
    const capture = record.activeClickCapture;
    if (!capture || capture.observation) return;
    capture.observation = observation;
  }

  private async openManagedPopup(
    opener: TabRecord,
    details: Electron.HandlerDetails,
  ): Promise<BrowserClickNavigationResult> {
    const requestedUrl = redactUrlCredentials(details.url);
    try {
      const tab = await this.create(
        {
          profileId: opener.info.profileId,
          ownerSessionId: opener.info.ownerSessionId,
          url: details.url,
          activate: details.disposition !== "background-tab",
        },
        popupLoadOptions(details),
      );
      const record = this.tabs.get(tab.id);
      const failure = record?.lastLoadFailure ? structuredClone(record.lastLoadFailure) : undefined;
      return {
        kind: "new-tab",
        status: failure ? "failed" : "completed",
        tabId: tab.id,
        url: failure?.url ?? tab.url,
        generation: tab.generation,
        ...(failure ? { error: failure } : {}),
      };
    } catch (error) {
      const navigationError = navigationFailureError(error);
      const errorCode =
        typeof navigationError.details?.netErrorCode === "number" ? navigationError.details.netErrorCode : undefined;
      const errorDescription =
        typeof navigationError.details?.netError === "string"
          ? navigationError.details.netError
          : navigationError.message;
      return {
        kind: "new-tab",
        status: "failed",
        url: requestedUrl,
        error: {
          ...(errorCode === undefined ? {} : { errorCode }),
          errorDescription: errorDescription.slice(0, 256),
          url: requestedUrl,
        },
      };
    }
  }

  private handleUserInput(record: TabRecord): void {
    // During a handoff the user is supposed to interact with the page. Do not
    // treat that input as a takeover that cancels the waiting Agent.
    if (record.syntheticInput > 0 || record.handoff || record.info.control === "user") return;
    record.pendingFileUpload = undefined;
    if (record.cursorMounted) this.removeCursorOverlay(record);
    this.setUserControl(record);
    record.info.generation += 1;
    record.snapshot = undefined;
    this.inspections.clearTab(record.info.id);
    this.cancelAgentActions(record, "USER_TOOK_CONTROL", "User took control of the Browser tab");
    const takeoverSessionId = record.info.ownerSessionId ?? this.surfaceSessionId;
    if (takeoverSessionId) {
      this.options.emit({ type: "user-takeover", sessionId: takeoverSessionId });
    }
    this.emitUpdate(record);
  }

  private cancelAgentActions(record: TabRecord, code: BrowserErrorCode, message: string): void {
    for (const abort of record.pendingActions.keys()) {
      record.pendingActions.set(abort, { code, message });
      abort.abort();
    }
  }

  /**
   * A stopped turn must not leave its in-flight Browser action waiting on a
   * navigation: without this the action can outrun the agent's stop grace and
   * finish with an unknown outcome after the turn already ended.
   */
  cancelSessionActions(sessionId: string): number {
    let cancelled = 0;
    for (const record of this.tabs.values()) {
      if (record.info.ownerSessionId !== sessionId || record.pendingActions.size === 0) continue;
      cancelled += record.pendingActions.size;
      this.cancelAgentActions(record, "ACTION_CANCELLED", "Browser action was cancelled because the session stopped");
    }
    return cancelled;
  }

  private async approveSensitiveAction(
    record: TabRecord,
    description: string,
    level: "high" | "standard" = "standard",
  ): Promise<void> {
    const automation = this.options.getSettings().automation;
    const policy = automation.sensitiveActions;
    if (policy === "deny") throw new BrowserError("PERMISSION_DENIED", "Sensitive Browser action is denied");
    if (policy === "allow-all" || automation.defaultPermission === "full-trust") return;
    if (policy === "high-risk-only" && level !== "high") return;
    const controlGeneration = record.controlGeneration;
    record.info.control = "waiting-for-approval";
    this.emitUpdate(record);
    const accepted = await (this.options.confirmSensitiveAction?.(description) ?? Promise.resolve(false));
    if (!canResumeSensitiveAgentControl(controlGeneration, record.controlGeneration, record.info.control)) {
      throw new BrowserError("USER_TOOK_CONTROL", "User took control during sensitive Browser approval");
    }
    record.info.control = "agent";
    this.emitUpdate(record);
    if (!accepted) throw new BrowserError("PERMISSION_DENIED", "Sensitive Browser action was not approved");
  }

  private applyDefaultIdentity(record: TabRecord): void {
    const settings = this.options.getSettings().advancedBrowserMode;
    const contents = record.view.webContents;
    if (!contents || contents.isDestroyed() || settings.identityMode === "native") {
      record.identityProfile = undefined;
      return;
    }
    if (typeof contents.isLoading === "function" && contents.isLoading()) {
      // setUserAgent during a pending navigation aborts that navigation.
      contents.once("did-stop-loading", () => {
        if (this.tabs.has(record.info.id)) this.applyDefaultIdentity(record);
      });
      return;
    }
    try {
      const profile = this.identity.buildProfile(settings, record.nativeUserAgent);
      contents.setUserAgent(profile.ua);
      record.session.setUserAgent(profile.ua, profile.acceptLanguage);
      record.identityProfile = profile;
    } catch {
      record.identityProfile = undefined;
    }
  }

  private async prepareAdvancedRecord(record: TabRecord): Promise<void> {
    const settings = this.options.getSettings().advancedBrowserMode;
    const contents = record.view.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (!settings.enabled) {
      await record.consoleBuffer?.stop().catch(() => undefined);
      record.consoleBuffer = undefined;
      await record.networkRecorder?.stop().catch(() => undefined);
      record.networkRecorder = undefined;
      record.identityProfile = undefined;
      await this.identity.clear(record.info.id, contents, record.session, record.nativeUserAgent);
      this.applyDefaultIdentity(record);
      if (record.deviceIdentity) {
        await this.identity.applyTabOverride(record.info.id, record.deviceIdentity);
        contents.setUserAgent(record.deviceIdentity.ua);
      }
      return;
    }
    const profile = this.identity.buildProfile(settings, record.nativeUserAgent);
    await this.identity.apply(record.info.id, contents, record.session, profile);
    record.identityProfile = profile;
    if (record.deviceIdentity) {
      await this.identity.applyTabOverride(record.info.id, record.deviceIdentity);
      contents.setUserAgent(record.deviceIdentity.ua);
    }
    if (!record.consoleBuffer) {
      record.consoleBuffer = new BrowserConsoleBuffer(record.info.id, this.cdp);
    }
    await record.consoleBuffer.start();
    if (!record.networkRecorder) {
      record.networkRecorder = new BrowserNetworkRecorder({
        tabId: record.info.id,
        cdp: this.cdp,
        bodyDirectory: path.join(this.options.networkBodyRoot, record.info.id),
        maxRequests: () => this.options.getSettings().advancedBrowserMode.maxRequestsPerTab,
        maxBodyBytes: () => this.options.getSettings().advancedBrowserMode.maxBodyBytesPerTab,
        bodyCaptureIdleMs: this.options.networkBodyCaptureIdleMs,
      });
    }
    await record.networkRecorder.start();
  }

  private networkActionServices(record: TabRecord): BrowserNetworkActionServices {
    return {
      recorder: this.requireNetworkRecorder(record),
      session: record.session,
      checkUrl: (url) =>
        this.getNetworkPolicy(record).check(url, {
          settings: this.options.getSettings().navigation,
          allowAboutBlank: false,
          userApprovedPrivateNetwork: false,
        }),
      timeoutMs: () => this.options.getSettings().navigation.actionTimeoutMs,
    };
  }

  private requireNetworkRecorder(record: TabRecord): BrowserNetworkRecorder {
    if (!this.options.getSettings().advancedBrowserMode.enabled || !record.networkRecorder) {
      throw new BrowserError("ADVANCED_BROWSER_MODE_REQUIRED", "Advanced Browser Mode is required");
    }
    return record.networkRecorder;
  }

  private requireConsoleBuffer(record: TabRecord): BrowserConsoleBuffer {
    if (!this.options.getSettings().advancedBrowserMode.enabled || !record.consoleBuffer) {
      throw new BrowserError("ADVANCED_BROWSER_MODE_REQUIRED", "Advanced Browser Mode is required");
    }
    return record.consoleBuffer;
  }

  private inputTarget(record: TabRecord): BrowserInputTarget {
    return {
      contents: record.view.webContents,
      tabId: record.info.id,
      cdp: this.cdp,
      ...(hasEmulatedDeviceViewport(record.info.device)
        ? {
            device: {
              touch: record.info.device.mode === "mobile" ? record.info.device.touch : false,
              scale: record.deviceScale ?? 1,
            },
          }
        : {}),
      humanized: () => this.options.getSettings().advancedBrowserMode.enabled,
      actionTimeoutMs: () => this.options.getSettings().navigation.actionTimeoutMs,
      visible: () => record.info.visible,
      windowFocused: () => {
        const win = this.getVisibleHostWindow();
        return Boolean(win && !win.isDestroyed() && win.isFocused());
      },
      cursor: this.cursorObserver(record),
      withSyntheticInput: async (task) => {
        record.syntheticInput += 1;
        try {
          return await task();
        } finally {
          record.syntheticInput -= 1;
        }
      },
    };
  }

  private async runCursorCommand(record: TabRecord, command: BrowserCursorCommand): Promise<boolean> {
    const contents = record.view.webContents;
    if (!contents || contents.isDestroyed() || typeof contents.executeJavaScriptInIsolatedWorld !== "function") {
      return false;
    }
    const generation = record.info.generation;
    try {
      const result = await withTimeout(
        contents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [{ code: cursorOverlayScript(command) }]),
        1_500,
        "ACTION_TIMEOUT",
      );
      if (command.type === "remove") {
        record.cursorMounted = false;
      } else if (record.info.generation === generation && !contents.isDestroyed()) {
        // Trust the script's boolean result instead of assuming a mount succeeded.
        record.cursorMounted = result === true;
      }
      return result === true;
    } catch {
      // Visual cursor feedback is best-effort and must never fail an action.
      return false;
    }
  }

  private removeCursorOverlay(record: TabRecord): void {
    record.cursorMounted = false;
    record.lastCursor = undefined;
    void this.runCursorCommand(record, { type: "remove" });
  }

  private async setCursorOverlayHidden(record: TabRecord, hidden: boolean): Promise<void> {
    await this.runCursorCommand(record, { type: "visibility", hidden });
  }

  private cursorObserver(record: TabRecord): BrowserCursorObserver {
    return {
      enabled: () =>
        this.options.getSettings().automation.showActionHighlight &&
        record.info.visible &&
        !record.view.webContents.isDestroyed(),
      lastPoint: () => (record.lastCursor ? { x: record.lastCursor.x, y: record.lastCursor.y } : undefined),
      move: async (point, options) => {
        const previous = record.lastCursor;
        const fromX = previous ? previous.x : Math.max(0, point.x - 24);
        const fromY = previous ? previous.y : Math.max(0, point.y - 24);
        const distance = Math.hypot(point.x - fromX, point.y - fromY);
        const baseDurationMs =
          options?.durationMs ?? (distance >= 2 ? clampInteger(120 + distance * 0.22, 120, 260) : 0);
        const durationMs = Math.max(options?.minDurationMs ?? 0, baseDurationMs);
        record.lastCursor = { x: point.x, y: point.y };
        await this.runCursorCommand(record, {
          type: "move",
          x: point.x,
          y: point.y,
          // Only supply an initial origin; once mounted the script interpolates
          // from its live visual position so interrupted glides never jump.
          ...(previous ? {} : { fromX, fromY }),
          durationMs,
          ...(options?.touch === undefined ? {} : { touch: options.touch }),
        });
        if (durationMs > 0) await abortableDelay(durationMs, options?.signal);
      },
      click: async (point, options) => {
        record.lastCursor = { x: point.x, y: point.y };
        await this.runCursorCommand(record, {
          type: "click",
          x: point.x,
          y: point.y,
          ...(options?.button ? { button: options.button } : {}),
          ...(options?.clickCount ? { clickCount: options.clickCount } : {}),
          ...(options?.touch === undefined ? {} : { touch: options.touch }),
        });
      },
      drag: async (from, to, options) => {
        const distance = Math.hypot(to.x - from.x, to.y - from.y);
        const durationMs = options?.durationMs ?? clampInteger(180 + distance * 0.35, 180, 420);
        record.lastCursor = { x: to.x, y: to.y };
        await this.runCursorCommand(record, {
          type: "drag",
          fromX: from.x,
          fromY: from.y,
          toX: to.x,
          toY: to.y,
          durationMs,
          ...(options?.touch === undefined ? {} : { touch: options.touch }),
        });
        if (durationMs > 0) await abortableDelay(durationMs, options?.signal);
      },
      scroll: async (point, delta) => {
        record.lastCursor = { x: point.x, y: point.y };
        await this.runCursorCommand(record, {
          type: "scroll",
          x: point.x,
          y: point.y,
          deltaX: delta.deltaX,
          deltaY: delta.deltaY,
        });
      },
      type: async (point) => {
        record.lastCursor = { x: point.x, y: point.y };
        await this.runCursorCommand(record, {
          type: "type",
          x: point.x,
          y: point.y,
        });
      },
    };
  }

  private async sendMouseClick(
    record: TabRecord,
    x: number,
    y: number,
    button: "left" | "middle" | "right",
    clickCount: 1 | 2,
    signal: AbortSignal,
    modifiers: BrowserInputModifier[] = [],
    preserveFocusEmulation = false,
  ): Promise<void> {
    return sendBrowserMouseClick(
      this.inputTarget(record),
      x,
      y,
      button,
      clickCount,
      signal,
      modifiers,
      preserveFocusEmulation,
    );
  }

  private requireTab(tabId: string): TabRecord {
    if (typeof tabId !== "string") throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser tab id is invalid");
    const record = this.tabs.get(tabId);
    if (!record) throw new BrowserError("TAB_NOT_FOUND", "Browser tab was not found");
    if (record.info.crashed)
      throw new BrowserError("TAB_CRASHED", "Browser tab renderer has crashed", { retryable: true });
    return record;
  }

  /**
   * Agent commands may use this session's own tabs plus shared (ownerless)
   * tabs the user opened manually — the same tabs the Browser panel shows
   * for this conversation. Another session's owned tabs stay off-limits.
   */
  private canAgentAccessTab(record: TabRecord, sessionId: string): boolean {
    return record.info.ownerSessionId === null || record.info.ownerSessionId === sessionId;
  }

  private requireOwnedTab(tabId: string, sessionId?: string): TabRecord {
    const record = this.tabs.get(tabId);
    if (!record) {
      // Agent callers hit this right after a failed open: say that there is no
      // tab to retry against instead of implying the tabId was merely wrong.
      throw new BrowserError(
        "TAB_NOT_FOUND",
        sessionId && !this.hasAccessibleTab(sessionId)
          ? "No Browser tab exists for this session; call browser_tab open first"
          : "Browser tab was not found",
      );
    }
    if (record.info.crashed)
      throw new BrowserError("TAB_CRASHED", "Browser tab renderer has crashed", { retryable: true });
    if (sessionId && !this.canAgentAccessTab(record, sessionId)) {
      throw new BrowserError("TAB_NOT_OWNED", "Browser tab belongs to another session");
    }
    return record;
  }

  private hasAccessibleTab(sessionId: string): boolean {
    for (const record of this.tabs.values()) {
      if (this.canAgentAccessTab(record, sessionId)) return true;
    }
    return false;
  }

  private canUserAccessTab(record: TabRecord, sessionId?: string | null): boolean {
    if (!sessionId) return true;
    return this.canAgentAccessTab(record, sessionId);
  }

  private resolveInspectionTab(tabId: string | undefined, sessionId: string): TabRecord {
    if (tabId) return this.requireOwnedTab(tabId, sessionId);
    if (this.activeTabId) {
      const active = this.tabs.get(this.activeTabId);
      if (active && this.canAgentAccessTab(active, sessionId)) return this.requireOwnedTab(active.info.id, sessionId);
    }
    const accessible = [...this.tabs.values()].filter((record) => this.canAgentAccessTab(record, sessionId));
    if (accessible.length === 1) return this.requireOwnedTab(accessible[0]!.info.id, sessionId);
    throw new BrowserError(
      "TAB_NOT_FOUND",
      this.hasAccessibleTab(sessionId)
        ? "Specify a Browser tab before inspecting the page"
        : "No Browser tab exists for this session; call browser_tab open first",
    );
  }

  private async historyAction(
    tabId: string,
    sessionId: string | undefined,
    direction: "back" | "forward",
  ): Promise<BrowserTabInfo> {
    const record = this.requireOwnedTab(tabId, sessionId);
    const history = record.view.webContents.navigationHistory;
    if (direction === "back" ? history.canGoBack() : history.canGoForward()) {
      record.networkRecorder?.armBodyCapture();
      await this.runAction(record, sessionId, "read", async () => {
        if (direction === "back") history.goBack();
        else history.goForward();
        await this.waitForLoad(record, this.options.getSettings().navigation.navigationTimeoutMs);
      });
    }
    return structuredClone(record.info);
  }

  private async runAction<T>(
    record: TabRecord,
    sessionId: string | undefined,
    permission: "read" | "interact" | "advanced",
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    void permission;
    if (!sessionId) {
      if (record.pendingActions.size > 0) {
        this.setUserControl(record);
        record.info.generation += 1;
        record.snapshot = undefined;
        if (record.cursorMounted) this.removeCursorOverlay(record);
        this.cancelAgentActions(record, "USER_TOOK_CONTROL", "User took control of the Browser tab");
        this.emitUpdate(record);
      }
      return task(new AbortController().signal);
    }
    let resolveResult!: (value: T) => void;
    let rejectResult!: (reason: unknown) => void;
    const result = new Promise<T>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    const abort = new AbortController();
    record.pendingActions.set(abort, null);
    const run = async () => {
      const queuedCancellation = record.pendingActions.get(abort);
      if (abort.signal.aborted) {
        record.pendingActions.delete(abort);
        const cancellation = queuedCancellation ?? {
          code: "USER_TOOK_CONTROL" as const,
          message: "Browser action was cancelled",
        };
        rejectResult(new BrowserError(cancellation.code, cancellation.message));
        return;
      }
      if (record.handoff) {
        record.pendingActions.delete(abort);
        rejectResult(
          new BrowserError("USER_TOOK_CONTROL", "Browser is waiting for the user to finish the handoff", {
            retryable: false,
            recovery: { reason: "stale-state", remediation: "ask-user" },
          }),
        );
        return;
      }
      const dialogTabId = record.info.ownerSessionId ? record.info.id : undefined;
      const actionSessionId = sessionId ?? record.info.ownerSessionId;
      if (dialogTabId) {
        await this.dialogs.beginAction(dialogTabId).catch(() => undefined);
        // Page.enable can reinitialize the renderer widget and drop the touch
        // emulation applied by device mode. Re-assert it before the action.
        if (record.info.device?.mode === "mobile") {
          await applyBrowserDeviceInput(this.cdp, record.info.id, record.info.device).catch(() => undefined);
        }
      }
      record.activeAbort = abort;
      record.info.control = "agent";
      if (permission === "advanced") record.info.advanced = true;
      this.emitUpdate(record);
      this.options.emit({
        type: "agent-action",
        tabId: record.info.id,
        ...(actionSessionId ? { sessionId: actionSessionId } : {}),
        state: "started",
      });
      try {
        const value = await task(abort.signal);
        if (abort.signal.aborted) throw new BrowserError("USER_TOOK_CONTROL", "User took control of the Browser tab");
        this.options.emit({
          type: "agent-action",
          tabId: record.info.id,
          ...(actionSessionId ? { sessionId: actionSessionId } : {}),
          state: "finished",
        });
        resolveResult(value);
      } catch (error) {
        this.options.emit({
          type: "agent-action",
          tabId: record.info.id,
          ...(actionSessionId ? { sessionId: actionSessionId } : {}),
          state: "failed",
        });
        const cancellation = record.pendingActions.get(abort);
        rejectResult(cancellation ? new BrowserError(cancellation.code, cancellation.message) : error);
      } finally {
        record.pendingActions.delete(abort);
        if (record.activeAbort === abort) record.activeAbort = undefined;
        this.setUserControl(record);
        record.info.advanced = false;
        if (dialogTabId) this.dialogs.endAction(dialogTabId);
        this.emitUpdate(record);
      }
    };
    record.queue = record.queue.then(run, run);
    return result;
  }

  private setUserControl(record: TabRecord): void {
    if (record.info.control !== "user") record.controlGeneration += 1;
    record.info.control = "user";
  }

  private assertSnapshotRef(record: TabRecord, ref: string, snapshotId: string, generation: number): void {
    if (
      !record.snapshot ||
      record.snapshot.id !== snapshotId ||
      record.snapshot.generation !== generation ||
      record.info.generation !== generation ||
      !record.snapshot.refs.has(ref)
    ) {
      throw new BrowserError("STALE_ELEMENT_REF", "Browser element reference is stale; take a new snapshot");
    }
  }

  private async waitForLoad(record: TabRecord, timeout: number, signal?: AbortSignal): Promise<void> {
    if (!record.view.webContents.isLoading()) return;
    const webContents = record.view.webContents;
    let listener: (() => void) | undefined;
    await withTimeout(
      new Promise<void>((resolve) => {
        listener = () => resolve();
        webContents.once("did-stop-loading", listener);
      }),
      timeout,
      "ACTION_TIMEOUT",
      signal,
    ).finally(() => {
      if (listener && !webContents.isDestroyed()) webContents.removeListener("did-stop-loading", listener);
    });
  }

  private getNetworkPolicy(record: TabRecord): BrowserNetworkPolicy {
    let policy = this.networkPolicies.get(record.info.profileId);
    if (!policy) {
      policy = new BrowserNetworkPolicy(createSessionNetworkPolicyOptions(record.session));
      this.networkPolicies.set(record.info.profileId, policy);
    }
    return policy;
  }

  private refreshHistory(record: TabRecord): void {
    record.info.canGoBack = record.view.webContents.navigationHistory.canGoBack();
    record.info.canGoForward = record.view.webContents.navigationHistory.canGoForward();
  }

  private emitUpdate(record: TabRecord): void {
    this.options.emit({ type: "tab-updated", tab: structuredClone(record.info) });
  }
}

export function createSecureView(
  profile: BrowserProfileInfo,
  session: Session,
  advanced: BrowserAdvancedRuntimePolicy,
): WebContentsView {
  const advancedProfile = profile.mode === "unsafe" && advanced.enabled;
  return new WebContentsView({
    webPreferences: {
      session,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      webSecurity: advancedProfile ? !advanced.disableWebSecurity : true,
      allowRunningInsecureContent: advancedProfile && advanced.allowInsecureContent,
      // Programmatic CDP is required for screenshots, uploads, and allowlisted
      // Advanced commands. No remote View receives a DevTools menu/bridge, and
      // common DevTools shortcuts are blocked in Main above.
      devTools: true,
      spellcheck: true,
      webviewTag: false,
      navigateOnDragDrop: false,
    },
  });
}

function tabOrigin(value: string): string {
  try {
    const parsed = new URL(value);
    return parsed.origin === "null" ? parsed.protocol : parsed.origin;
  } catch {
    return "about:blank";
  }
}

function assertActionablePoint(point: { actionable?: boolean; reason?: string; coveredBy?: string }): void {
  if (point.actionable !== false) return;
  throw new BrowserError("ELEMENT_NOT_ACTIONABLE", "Browser element cannot receive input", {
    retryable: false,
    recovery: { reason: "stale-state", remediation: "refresh-inspection" },
    details: {
      ...(point.reason ? { reason: point.reason } : {}),
      ...(point.coveredBy ? { coveredBy: point.coveredBy } : {}),
    },
  });
}

function normalizeAddress(value: string): string {
  if (typeof value !== "string") throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser address is invalid");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 8_192 || /[\0\r\n]/.test(trimmed)) {
    throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser address is invalid");
  }
  if (/^[a-z]:[\\/]/i.test(trimmed) || (trimmed.startsWith("/") && !trimmed.startsWith("//"))) {
    return pathToFileURL(trimmed).href;
  }
  if (trimmed === "about:blank" || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function navigationFailureError(error: unknown): BrowserError {
  if (error instanceof BrowserError && error.code === "NAVIGATION_FAILED") return error;
  const failure =
    error && typeof error === "object" && "errorDescription" in error ? (error as BrowserLoadFailure) : undefined;
  const source = error as { code?: unknown; errno?: unknown; message?: unknown };
  const netError =
    failure?.errorDescription ||
    (typeof source?.code === "string" ? source.code : "") ||
    (typeof source?.message === "string" ? source.message : "Navigation failed");
  const netErrorCode =
    failure?.errorCode ??
    (typeof source?.errno === "number" ? source.errno : typeof source?.code === "number" ? source.code : undefined);
  const permanentTls = /CERT_|SSL_|BLOCKED_BY_CLIENT|DISALLOWED_URL_SCHEME/i.test(netError);
  return new BrowserError("NAVIGATION_FAILED", "Browser navigation failed", {
    retryable: !permanentTls,
    recovery: permanentTls
      ? { reason: "unsupported", remediation: "ask-user" }
      : {
          reason: "transient-network",
          remediation: "wait-and-retry-once",
          retryAfterMs: 250,
        },
    details: {
      netError: netError.slice(0, 256),
      ...(netErrorCode === undefined ? {} : { netErrorCode }),
    },
    cause: error,
  });
}

function popupLoadOptions(details: Electron.HandlerDetails): Electron.LoadURLOptions {
  const options: Electron.LoadURLOptions = {};
  if (details.referrer?.url) options.httpReferrer = details.referrer;
  if (details.postBody?.data?.length) {
    options.postData = details.postBody.data;
    const rawContentType = details.postBody.contentType;
    if (rawContentType && !/[\r\n]/.test(rawContentType)) {
      const boundary = details.postBody.boundary;
      const contentType =
        boundary && !/boundary=/i.test(rawContentType) && !/[\r\n]/.test(boundary)
          ? `${rawContentType}; boundary=${boundary}`
          : rawContentType;
      options.extraHeaders = `Content-Type: ${contentType}`;
    }
  }
  return options;
}

function isHighRiskText(value: string): boolean {
  return /\b(?:buy|purchase|pay|checkout|delete|remove|authorize|approve)\b/.test(value.toLowerCase());
}

function isSensitiveText(value: string): boolean {
  return /\b(?:buy|purchase|pay|checkout|delete|remove|send|submit|authorize|approve|confirm|download|upload|sign[ -]?in|log[ -]?in)\b/.test(
    value.toLowerCase(),
  );
}

function isHighRiskNode(node: BrowserSnapshotNode): boolean {
  return isHighRiskText(`${node.role} ${node.name}`);
}

function isSensitiveNode(node: BrowserSnapshotNode): boolean {
  return isSensitiveText(`${node.role} ${node.name}`);
}

function redactUrlCredentials(value: string): string {
  return redactBrowserUrl(value);
}
