import { getNativeLanguage } from "./native-language";
import { notificationLabels } from "./notification-labels";
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, Notification, shell } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import type {
  ChannelCredentialWrite,
  DesktopUpdateState,
  LanAddress,
  PeerDeviceInput,
  PeerPlaneSecurity,
  PeerPolicyOverride,
  RemoteControlStatus,
  RelayServiceStatus,
  SaveBinaryFileOptions,
  SaveTextFileOptions,
} from "../contract/desktop";
import type { OfficialAccountService } from "./official-account-service";
import type { ManagedProcessCapability } from "../contract/processes";
import type { ComputerUseAuthorizationDecision } from "../contract/computer-use";
import type { DesktopControlService } from "./desktop-control/desktop-service";
import { exportDiagnostics } from "./diagnostics";
import type { HostManager } from "./host-manager";
import { appendMainLog, getMainLogPath } from "./logger";
import { showFileContextMenu } from "./file-context-menu";
import { inspectLocalFiles } from "./file-context-policy";
import { createHtmlPreviewUrl, releaseHtmlPreviewUrl } from "./protocol";
import { loadUiState, saveUiState, saveUiStateStrict } from "./window-state";
import path from "node:path";
import { realpath } from "node:fs/promises";
import {
  isToolchainActionRequest,
  type PublicToolchainState,
  type ToolchainActionRequest,
} from "../shared/toolchains/types";
import { ToolchainError } from "../shared/toolchains/errors";
import type { BrowserService } from "./browser/browser-service";
import { BrowserError } from "./browser/browser-error";
import { isTrustedDesktopIpcSender, isTrustedDesktopIpcSenderAny } from "./ipc-trust";
import { validateDesktopUiStatePatch } from "./ui-state-patch";
import { parsePeerPolicyOverride } from "./peer-plane-config";
import type {
  BrowserConfirmationKind,
  BrowserConfirmationProof,
  BrowserCreateProfileInput,
  BrowserCreateTabInput,
  BrowserDataType,
  BrowserHeaderRule,
  BrowserHeaderRuleDirection,
  BrowserAgentAuthorizationDecision,
  BrowserPermissionDecision,
  BrowserPresentationMode,
  BrowserProxyCredentialsInput,
  BrowserSettingsPatch,
} from "../contract/browser";

export type DesktopIpcOptions = {
  getHostManager: () => HostManager | null;
  getMainWindow: () => BrowserWindow | null;
  getDetachedBrowserWindow?: () => BrowserWindow | null;
  getUnreadBadge: () => number;
  applyBadgeCount: (count: number) => void;
  getToolchainState: (cwd?: string) => PublicToolchainState | Promise<PublicToolchainState>;
  rescanToolchains: (cwd?: string) => Promise<PublicToolchainState>;
  performToolchainAction: (request: ToolchainActionRequest) => Promise<PublicToolchainState>;
  chooseCustomTool: (
    capability: Extract<ToolchainActionRequest, { action: "choose-custom-tool" }>["capability"],
    executable: string,
  ) => Promise<PublicToolchainState>;
  setChannelCredential: (payload: ChannelCredentialWrite) => void;
  getBrowserService: () => BrowserService | null;
  getComputerUseService?: () => DesktopControlService | null;
  getManagedProcessCapability: () => ManagedProcessCapability;
  getRemoteStatus: () => RemoteControlStatus | null;
  getRelayServiceStatus: () => RelayServiceStatus;
  listLanAddresses: () => LanAddress[];
  reconnectRemote: () => void;
  savePeerDevice: (peer: PeerDeviceInput) => void | Promise<void>;
  removePeerDevice: (hostId: string) => void | Promise<void>;
  setPeerPlaneSecurity: (security: PeerPlaneSecurity) => void | Promise<void>;
  setPeerDevicePolicy: (hostId: string, policy: PeerPolicyOverride | null) => void | Promise<void>;
  setPeerProjectPolicy: (projectId: string, policy: PeerPolicyOverride | null) => void | Promise<void>;
  /** Official account service (null until the main process wires it). */
  getOfficialAccount?: () => OfficialAccountService | null;
  onUiStatePatch?: (patch: ReturnType<typeof validateDesktopUiStatePatch>) => void | Promise<void>;
  updateManager: {
    getState: () => DesktopUpdateState;
    checkForUpdates: () => Promise<DesktopUpdateState>;
    downloadUpdate: () => Promise<DesktopUpdateState>;
    installUpdate: () => Promise<void>;
    setAutomaticChecksEnabled: (enabled: boolean) => DesktopUpdateState;
  };
};

export function installDesktopIpc(options: DesktopIpcOptions): void {
  const {
    getHostManager,
    getMainWindow,
    getDetachedBrowserWindow,
    getUnreadBadge,
    applyBadgeCount,
    getToolchainState,
    rescanToolchains,
    performToolchainAction,
    chooseCustomTool,
    setChannelCredential,
    getBrowserService,
    getComputerUseService,
    getManagedProcessCapability,
    getRemoteStatus,
    getRelayServiceStatus,
    listLanAddresses,
    reconnectRemote,
    savePeerDevice,
    removePeerDevice,
    setPeerPlaneSecurity,
    setPeerDevicePolicy,
    setPeerProjectPolicy,
    getOfficialAccount,
    onUiStatePatch,
    updateManager,
  } = options;
  const assertTrustedSender = (event: IpcMainInvokeEvent): void => {
    const win = getMainWindow();
    if (!isTrustedDesktopIpcSender(win, event)) throw new Error("Untrusted desktop IPC sender");
  };
  const assertTrustedBrowserSender = (event: IpcMainInvokeEvent): void => {
    const windows = [getMainWindow(), getDetachedBrowserWindow?.() ?? null];
    if (!isTrustedDesktopIpcSenderAny(windows, event)) throw new Error("Untrusted desktop IPC sender");
  };
  const registerTrustedHandle = <T extends unknown[], R>(
    channel: string,
    guard: (event: IpcMainInvokeEvent) => void,
    handler: (event: IpcMainInvokeEvent, ...args: T) => R | Promise<R>,
  ): void => {
    ipcMain.handle(channel, (event, ...args) => {
      guard(event);
      return handler(event, ...(args as T));
    });
  };
  const trustedHandle = <T extends unknown[], R>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: T) => R | Promise<R>,
  ): void => registerTrustedHandle(channel, (event) => assertTrustedSender(event), handler);
  const trustedBrowserHandle = <T extends unknown[], R>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: T) => R | Promise<R>,
  ): void => registerTrustedHandle(channel, (event) => assertTrustedBrowserSender(event), handler);
  const trustedOn = <T extends unknown[]>(
    channel: string,
    listener: (event: IpcMainEvent, ...args: T) => void,
  ): void => {
    ipcMain.on(channel, (event, ...args) => {
      if (!isTrustedDesktopIpcSender(getMainWindow(), event)) return;
      listener(event, ...(args as T));
    });
  };
  const requireTrustedBrowser = (event: IpcMainInvokeEvent): BrowserService => {
    assertTrustedSender(event);
    const browser = getBrowserService();
    if (!browser) throw new Error("BROWSER_DISABLED: Browser service is unavailable");
    return browser;
  };
  const requireTrustedBrowserSurface = (event: IpcMainInvokeEvent): BrowserService => {
    assertTrustedBrowserSender(event);
    const browser = getBrowserService();
    if (!browser) throw new Error("BROWSER_DISABLED: Browser service is unavailable");
    return browser;
  };
  const browserHandler = <T extends unknown[], R>(
    channel: string,
    handler: (browser: BrowserService, ...args: T) => R | Promise<R>,
  ): void => {
    trustedHandle(channel, async (event, ...args: T) => {
      const browser = requireTrustedBrowser(event);
      try {
        return await handler(browser, ...(args as T));
      } catch (error) {
        if (error instanceof BrowserError) throw new Error(`${error.code}: ${error.message}`);
        throw error;
      }
    });
  };
  const browserSurfaceHandler = <T extends unknown[], R>(
    channel: string,
    handler: (browser: BrowserService, ...args: T) => R | Promise<R>,
  ): void => {
    trustedBrowserHandle(channel, async (event, ...args: T) => {
      const browser = requireTrustedBrowserSurface(event);
      try {
        return await handler(browser, ...(args as T));
      } catch (error) {
        if (error instanceof BrowserError) throw new Error(`${error.code}: ${error.message}`);
        throw error;
      }
    });
  };

  trustedHandle("desktop:get-version", () => app.getVersion());
  trustedHandle("desktop:update:get-state", () => updateManager.getState());
  trustedHandle("desktop:update:check", () => updateManager.checkForUpdates());
  trustedHandle("desktop:update:download", () => updateManager.downloadUpdate());
  trustedHandle("desktop:update:install", () => updateManager.installUpdate());
  trustedHandle("desktop:update:set-automatic-checks", (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new Error("Automatic update checks must be a boolean");
    saveUiState({ automaticUpdateChecks: enabled });
    return updateManager.setAutomaticChecksEnabled(enabled);
  });
  trustedHandle("desktop:get-host-status", () => getHostManager()?.getStatus() ?? "stopped");
  trustedHandle("desktop:toolchains:get-state", (_event, cwd: unknown) => {
    return getToolchainState(validateOptionalToolchainCwd(cwd));
  });
  trustedHandle("desktop:toolchains:rescan", (_event, cwd: unknown) => {
    const validatedCwd = validateOptionalToolchainCwd(cwd);
    return rescanToolchains(validatedCwd);
  });
  trustedHandle("desktop:toolchains:action", async (event, request: unknown) => {
    if (!isToolchainActionRequest(request)) throw new Error("Invalid toolchain action request");
    if (request.action === "choose-custom-tool") {
      const win = BrowserWindow.fromWebContents(event.sender);
      const result = await dialog.showOpenDialog(win ?? undefined!, {
        title: `Choose executable for ${request.capability}`,
        properties: ["openFile", "dontAddToRecent"],
      });
      if (result.canceled || !result.filePaths[0]) {
        throw new Error("TOOLCHAIN_CANCELLED: Custom tool selection was cancelled");
      }
      return chooseCustomTool(request.capability, result.filePaths[0]);
    }
    const confirmation = toolchainActionConfirmation(request);
    if (confirmation) {
      const win = BrowserWindow.fromWebContents(event.sender);
      const result = await dialog.showMessageBox(win ?? undefined!, confirmation);
      if (result.response !== 1) throw new Error("TOOLCHAIN_CANCELLED: Toolchain action was cancelled");
    }
    try {
      return await performToolchainAction(request);
    } catch (error) {
      if (error instanceof ToolchainError) {
        appendMainLog(
          `toolchain action=${request.action} failed code=${error.code}${error.causeCode ? ` cause=${error.causeCode}` : ""}`,
        );
        throw new Error(`${error.code}: ${error.message}`);
      }
      appendMainLog(`toolchain action=${request.action} failed code=TOOLCHAIN_INTERNAL`);
      throw new Error("TOOLCHAIN_INTERNAL: Developer tool operation failed");
    }
  });

  trustedOn("desktop:connect-host", (event) => {
    const manager = getHostManager();
    if (!manager) return;
    const { port1 } = manager.createRendererChannel();
    event.sender.postMessage("desktop:host-port", null, [port1]);
  });

  trustedBrowserHandle("desktop:open-external", async (_event, url: string) => {
    if (typeof url !== "string") return;
    if (!/^(https?:|mailto:)/i.test(url)) throw new Error("Blocked non-http(s)/mailto URL");
    await shell.openExternal(url);
  });

  trustedHandle("desktop:write-clipboard-text", (_event, text: unknown) => {
    if (typeof text !== "string") throw new Error("Clipboard text must be a string");
    clipboard.writeText(text);
  });

  trustedHandle("desktop:show-item-in-folder", async (_event, fsPath: string) => {
    if (typeof fsPath !== "string" || !path.isAbsolute(fsPath) || fsPath.includes("\0")) return;
    try {
      shell.showItemInFolder(await realpath(fsPath));
    } catch {
      // Missing paths are not revealed.
    }
  });

  trustedHandle("desktop:open-local-path", async (_event, fsPath: string) => {
    if (typeof fsPath !== "string" || !path.isAbsolute(fsPath) || fsPath.includes("\0")) return;
    try {
      const target = await realpath(fsPath);
      await shell.openPath(target);
    } catch {
      // Missing paths are not opened.
    }
  });

  trustedHandle("desktop:select-file", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      properties: ["openFile"],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  });

  // Rich file context menu, built in main from a real path (Chromium does not
  // reliably fill params.linkURL for file: links in Electron 43, so the renderer
  // resolves the path itself and hands it over here).
  trustedHandle("desktop:file-context-menu", async (event, request: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return { shown: false, code: "UNAVAILABLE" };
    return showFileContextMenu(win, request);
  });

  trustedHandle("desktop:inspect-local-files", async (_event, request: unknown) => inspectLocalFiles(request));

  trustedHandle("desktop:select-directories", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      properties: ["openDirectory", "multiSelections"],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths;
  });

  trustedHandle("desktop:select-directory", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const ui = loadUiState();
    const result = await dialog.showOpenDialog(win ?? undefined!, {
      properties: ["openDirectory", "createDirectory"],
      defaultPath: ui.recentCwds?.[0],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const directory = result.filePaths[0];
    const recent = [directory, ...(ui.recentCwds ?? []).filter((entry) => entry !== directory)].slice(0, 12);
    saveUiState({ recentCwds: recent });
    return directory;
  });

  trustedHandle("desktop:set-channel-credential", (_event, payload: ChannelCredentialWrite) => {
    if (!payload || typeof payload !== "object") throw new Error("Invalid channel credential payload");
    if (!payload.credential?.token?.trim() || !payload.credential.baseUrl?.trim()) {
      throw new Error("Channel credential is incomplete");
    }
    setChannelCredential(payload);
  });

  trustedHandle("desktop:save-file", async (event, saveOptions: SaveTextFileOptions) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showSaveDialog(win ?? undefined!, {
      defaultPath: saveOptions.defaultPath,
      filters: saveOptions.filters ?? [{ name: "Markdown", extensions: ["md"] }],
    });
    if (result.canceled || !result.filePath) return null;
    const fs = await import("fs");
    fs.writeFileSync(result.filePath, saveOptions.content, "utf8");
    return result.filePath;
  });

  trustedHandle("desktop:save-binary-file", async (event, saveOptions: SaveBinaryFileOptions) => {
    if (!saveOptions || typeof saveOptions.base64 !== "string") throw new Error("Invalid binary save payload");
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showSaveDialog(win ?? undefined!, { defaultPath: saveOptions.defaultPath });
    if (result.canceled || !result.filePath) return null;
    const fs = await import("fs");
    fs.writeFileSync(result.filePath, Buffer.from(saveOptions.base64, "base64"));
    return result.filePath;
  });

  trustedHandle(
    "desktop:create-html-preview",
    (event, content: string, filePath: string, sourceSessionId?: string | null) =>
      createHtmlPreviewUrl(
        content,
        filePath,
        async (assetPath) => {
          const manager = getHostManager();
          if (!manager) throw new Error("Agent Host is unavailable");
          const meta = await manager.call<{ size: number }>("files.meta", {
            path: assetPath,
            sourceSessionId: sourceSessionId ?? undefined,
          });
          if (meta.size > 20 * 1024 * 1024) throw new Error("HTML preview asset is too large");
          return manager.call<{ base64: string; size: number; mime?: string }>("files.download", {
            path: assetPath,
            sourceSessionId: sourceSessionId ?? undefined,
          });
        },
        event.sender.id,
      ),
  );
  trustedHandle("desktop:release-html-preview", (_event, previewUrl: string) => {
    releaseHtmlPreviewUrl(previewUrl);
  });

  trustedOn("desktop:notify-agent-end", (_event, payload: { sessionId: string; title?: string }) => {
    if (!Notification.isSupported()) return;
    const labels = notificationLabels(getNativeLanguage());
    const notification = new Notification({
      title: payload.title || labels.agentFinishedTitle,
      body: labels.agentFinishedBody,
    });
    notification.on("click", () => {
      const win = getMainWindow();
      if (win) {
        win.show();
        win.focus();
        win.webContents.send("deep-link:session", payload.sessionId);
      }
    });
    notification.show();
    applyBadgeCount(getUnreadBadge() + 1);
  });

  trustedOn("desktop:set-badge-count", (_event, count: number) => applyBadgeCount(count));
  trustedHandle("desktop:get-ui-state", () => loadUiState());
  trustedHandle("desktop:managed-process-capability", () => getManagedProcessCapability());
  trustedHandle("desktop:computer-use:get-state", () => {
    const service = getComputerUseService?.();
    if (service) return service.getState();
    return {
      settings: { version: 1 as const, enabled: false, mode: "ask" as const },
      capability: {
        ready: false,
        platform: process.platform,
        arch: process.arch,
        errorCode: "UNSUPPORTED_PLATFORM" as const,
      },
      snapshot: {
        revision: 0,
        enabled: false,
        mode: "ask" as const,
        ready: false,
        sessionPermissions: {},
        generatedAt: 0,
      },
    };
  });
  trustedHandle("desktop:computer-use:respond-authorization", (_event, requestId: unknown, decision: unknown) => {
    const service = getComputerUseService?.();
    if (!service) throw new Error("Computer Use is unavailable");
    if (typeof requestId !== "string" || !requestId || requestId.length > 256)
      throw new Error("Invalid authorization request");
    if (decision !== "deny" && decision !== "allow-session") throw new Error("Invalid authorization decision");
    service.respondAuthorization(requestId, decision as ComputerUseAuthorizationDecision);
  });
  trustedHandle("desktop:computer-use:stop-all", () => {
    const service = getComputerUseService?.();
    if (!service) throw new Error("Computer Use is unavailable");
    service.stopAll();
  });
  trustedHandle("desktop:get-remote-status", () => getRemoteStatus());
  trustedHandle("desktop:get-relay-service-status", () => getRelayServiceStatus());
  trustedHandle("desktop:list-lan-addresses", () => listLanAddresses());
  trustedHandle("desktop:reconnect-remote", () => reconnectRemote());
  trustedHandle("desktop:peer-device-save", (_event, peer: unknown) => {
    if (!peer || typeof peer !== "object") throw new Error("Invalid peer device");
    const record = peer as Record<string, unknown>;
    if (typeof record.hostId !== "string" || record.hostId.length === 0 || record.hostId.length > 64) {
      throw new Error("Invalid peer host id");
    }
    if (typeof record.e2eePublicKey !== "string" || record.e2eePublicKey.length === 0) {
      throw new Error("Invalid peer public key");
    }
    if (record.label !== undefined && (typeof record.label !== "string" || record.label.length > 64)) {
      throw new Error("Invalid peer label");
    }
    return savePeerDevice({
      hostId: record.hostId,
      e2eePublicKey: record.e2eePublicKey,
      ...(typeof record.label === "string" ? { label: record.label } : {}),
    });
  });
  trustedHandle("desktop:peer-device-remove", (_event, hostId: unknown) => {
    if (typeof hostId !== "string" || hostId.length === 0 || hostId.length > 64) {
      throw new Error("Invalid peer host id");
    }
    return removePeerDevice(hostId);
  });
  trustedHandle("desktop:peer-plane-security", (_event, security: unknown) => {
    if (!security || typeof security !== "object") throw new Error("Invalid peer security settings");
    const record = security as Record<string, unknown>;
    if (
      typeof record.allowWrite !== "boolean" ||
      typeof record.allowShell !== "boolean" ||
      typeof record.requireShellApproval !== "boolean" ||
      (record.allowSessionHistory !== undefined && typeof record.allowSessionHistory !== "boolean") ||
      (record.allowSessionWrite !== undefined && typeof record.allowSessionWrite !== "boolean")
    ) {
      throw new Error("Invalid peer security settings");
    }
    return setPeerPlaneSecurity({
      allowWrite: record.allowWrite,
      allowShell: record.allowShell,
      requireShellApproval: record.requireShellApproval,
      ...(typeof record.allowSessionHistory === "boolean" ? { allowSessionHistory: record.allowSessionHistory } : {}),
      ...(typeof record.allowSessionWrite === "boolean" ? { allowSessionWrite: record.allowSessionWrite } : {}),
    });
  });
  trustedHandle("desktop:peer-device-policy", (_event, hostId: unknown, policy: unknown) => {
    if (typeof hostId !== "string" || hostId.length === 0 || hostId.length > 64) {
      throw new Error("Invalid peer host id");
    }
    const parsed = policy === null ? null : parsePeerPolicyOverride(policy);
    if (parsed === null && policy !== null) throw new Error("Invalid peer device policy");
    return setPeerDevicePolicy(hostId, parsed ?? null);
  });
  trustedHandle("desktop:peer-project-policy", (_event, projectId: unknown, policy: unknown) => {
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) {
      throw new Error("Invalid project id");
    }
    const parsed = policy === null ? null : parsePeerPolicyOverride(policy);
    if (parsed === null && policy !== null) throw new Error("Invalid peer project policy");
    return setPeerProjectPolicy(projectId, parsed ?? null);
  });
  // Official account: every call returns an AccountActionResult that already
  // carries the new state, so the renderer never needs a second round-trip.
  const requireAccount = (): OfficialAccountService => {
    const account = getOfficialAccount?.() ?? null;
    if (!account) throw new Error("Official account service is unavailable");
    return account;
  };
  const accountPayload = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid account request");
    return value as Record<string, unknown>;
  };
  const accountField = (record: Record<string, unknown>, field: string, maxLength: number): string | undefined => {
    const raw = record[field];
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "string" || raw.length > maxLength) throw new Error(`Invalid account ${field}`);
    return raw;
  };
  const accountApiUrl = (record: Record<string, unknown>): { apiUrl?: string } => {
    const apiUrl = accountField(record, "apiUrl", 2_048);
    return apiUrl === undefined ? {} : { apiUrl };
  };
  trustedHandle("desktop:account-state", () => requireAccount().getState());
  trustedHandle("desktop:account-register", (_event, value: unknown) => {
    const record = accountPayload(value);
    return requireAccount().register({
      email: accountField(record, "email", 320) ?? "",
      password: accountField(record, "password", 128) ?? "",
      ...accountApiUrl(record),
    });
  });
  trustedHandle("desktop:account-verify-email", (_event, value: unknown) => {
    const record = accountPayload(value);
    return requireAccount().verifyEmail({
      token: accountField(record, "token", 4_096) ?? "",
      ...accountApiUrl(record),
    });
  });
  trustedHandle("desktop:account-resend-verification", (_event, value: unknown) => {
    const record = accountPayload(value);
    return requireAccount().resendVerification({
      email: accountField(record, "email", 320) ?? "",
      ...accountApiUrl(record),
    });
  });
  trustedHandle("desktop:account-login", (_event, value: unknown) => {
    const record = accountPayload(value);
    return requireAccount().login({
      email: accountField(record, "email", 320) ?? "",
      password: accountField(record, "password", 128) ?? "",
      ...accountApiUrl(record),
    });
  });
  trustedHandle("desktop:account-logout", () => requireAccount().logout());
  trustedHandle("desktop:account-forgot-password", (_event, value: unknown) => {
    const record = accountPayload(value);
    return requireAccount().forgotPassword({
      email: accountField(record, "email", 320) ?? "",
      ...accountApiUrl(record),
    });
  });
  trustedHandle("desktop:account-reset-password", (_event, value: unknown) => {
    const record = accountPayload(value);
    return requireAccount().resetPassword({
      token: accountField(record, "token", 4_096) ?? "",
      newPassword: accountField(record, "newPassword", 128) ?? "",
      ...accountApiUrl(record),
    });
  });
  trustedHandle("desktop:account-refresh-devices", () => requireAccount().refreshDevices());
  trustedHandle("desktop:account-remove-device", (_event, deviceId: unknown) => {
    if (typeof deviceId !== "string" || deviceId.length === 0 || deviceId.length > 128) {
      throw new Error("Invalid account device id");
    }
    return requireAccount().removeDevice(deviceId);
  });
  trustedHandle("desktop:account-delete", (_event, password: unknown) => {
    if (typeof password !== "string" || password.length > 128) throw new Error("Invalid account password");
    return requireAccount().deleteAccount(password);
  });
  trustedHandle("desktop:set-ui-state", async (_event, patch: unknown) => {
    const validated = validateDesktopUiStatePatch(patch);
    saveUiStateStrict(validated);
    await onUiStatePatch?.(validated);
  });
  trustedHandle("desktop:get-theme-source", () => nativeTheme.themeSource);
  trustedHandle("desktop:set-theme-source", (_event, source: "system" | "light" | "dark") => {
    nativeTheme.themeSource = source;
    saveUiState({ theme: source });
  });
  trustedHandle("desktop:open-logs", () => shell.showItemInFolder(getMainLogPath()));
  trustedHandle("desktop:export-diagnostics", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return exportDiagnostics(win, {
      toolchainState: await getToolchainState(),
      browser: getBrowserService()?.getRedactedDiagnostics(),
    });
  });
  browserSurfaceHandler("desktop:browser:get-state", (browser) => browser.getState());
  browserHandler("desktop:browser:get-settings", (browser) => browser.getSettings());
  browserHandler(
    "desktop:browser:request-confirmation",
    (browser, kind: BrowserConfirmationKind, payload?: BrowserSettingsPatch, language?: "en-US" | "zh-CN" | "zh-TW") =>
      browser.requestConfirmation(kind, payload, language),
  );
  browserHandler(
    "desktop:browser:update-settings",
    (browser, patch: BrowserSettingsPatch, proof?: BrowserConfirmationProof) => browser.updateSettings(patch, proof),
  );
  browserSurfaceHandler("desktop:browser:list-tabs", (browser, sessionId?: string) => browser.listTabs(sessionId));
  browserSurfaceHandler("desktop:browser:create-user-tab", (browser, input: BrowserCreateTabInput) =>
    browser.createUserTab(input),
  );
  browserSurfaceHandler("desktop:browser:activate-tab", (browser, tabId: string, ownerSessionId?: string | null) =>
    browser.activateTab(tabId, ownerSessionId),
  );
  browserSurfaceHandler(
    "desktop:browser:navigate-user",
    (browser, tabId: string, url: string, ownerSessionId?: string | null) =>
      browser.navigateUser(tabId, url, ownerSessionId),
  );
  browserSurfaceHandler("desktop:browser:go-back", (browser, tabId: string, ownerSessionId?: string | null) =>
    browser.goBack(tabId, ownerSessionId),
  );
  browserSurfaceHandler("desktop:browser:go-forward", (browser, tabId: string, ownerSessionId?: string | null) =>
    browser.goForward(tabId, ownerSessionId),
  );
  browserSurfaceHandler("desktop:browser:reload", (browser, tabId: string, ownerSessionId?: string | null) =>
    browser.reload(tabId, ownerSessionId),
  );
  browserSurfaceHandler("desktop:browser:stop", (browser, tabId: string, ownerSessionId?: string | null) =>
    browser.stop(tabId, ownerSessionId),
  );
  browserSurfaceHandler("desktop:browser:close-tab", (browser, tabId: string, ownerSessionId?: string | null) =>
    browser.closeTab(tabId, ownerSessionId),
  );
  browserHandler("desktop:browser:close-all-tabs", (browser) => browser.closeAllTabs());
  browserSurfaceHandler(
    "desktop:browser:set-device-mode",
    (browser, tabId: string, device: Parameters<BrowserService["setDeviceMode"]>[1], ownerSessionId?: string | null) =>
      browser.setDeviceMode(tabId, device, ownerSessionId),
  );
  browserSurfaceHandler(
    "desktop:browser:set-bounds",
    (browser, input: Parameters<BrowserService["setBounds"]>[0], ownerSessionId?: string | null) =>
      browser.setBounds(input, ownerSessionId),
  );
  browserSurfaceHandler(
    "desktop:browser:set-surface-visible",
    (
      browser,
      input: { tabId?: string; visible: boolean; host?: BrowserPresentationMode },
      ownerSessionId?: string | null,
    ) => browser.setSurfaceVisible(input, ownerSessionId),
  );
  browserSurfaceHandler(
    "desktop:browser:set-presentation",
    (browser, presentation: BrowserPresentationMode, ownerSessionId?: string | null) => {
      if (presentation !== "sidebar" && presentation !== "window") {
        throw new BrowserError("INVALID_BROWSER_REQUEST", "Invalid browser presentation mode");
      }
      return browser.setPresentation(presentation, ownerSessionId);
    },
  );
  browserSurfaceHandler("desktop:browser:focus-detached-window", (browser) => {
    browser.focusDetachedWindow();
  });
  browserHandler("desktop:browser:revoke-temporary-session-permission", (browser, sessionId: string) =>
    browser.revokeTemporarySessionPermission(sessionId),
  );
  browserHandler(
    "desktop:browser:respond-agent-authorization",
    (browser, requestId: string, decision: BrowserAgentAuthorizationDecision) =>
      browser.respondAgentAuthorization(requestId, decision),
  );
  browserHandler("desktop:browser:respond-resume", (browser, requestId: string, allowed: boolean) =>
    browser.respondResumeRequest(requestId, allowed),
  );
  browserSurfaceHandler(
    "desktop:browser:respond-handoff",
    (
      browser,
      handoffId: string,
      decision: { outcome: "completed" | "cancelled"; accept?: boolean; promptText?: string; note?: string },
    ) => browser.respondUserHandoff(handoffId, decision),
  );
  browserHandler("desktop:browser:list-profiles", (browser) => browser.listProfiles());
  browserHandler("desktop:browser:create-profile", (browser, input: BrowserCreateProfileInput) =>
    browser.createProfile(input),
  );
  browserHandler("desktop:browser:rename-profile", (browser, profileId: string, name: string) =>
    browser.renameProfile(profileId, name),
  );
  browserHandler("desktop:browser:delete-profile", (browser, profileId: string) => browser.deleteProfile(profileId));
  browserHandler("desktop:browser:clear-profile-data", (browser, profileId: string, dataType: BrowserDataType) =>
    browser.clearProfileData(profileId, dataType),
  );
  browserHandler("desktop:browser:set-proxy-credentials", (browser, credentials: BrowserProxyCredentialsInput | null) =>
    browser.setProxyCredentials(credentials),
  );
  browserHandler(
    "desktop:browser:get-header-rules",
    (browser, profileId: string, direction: BrowserHeaderRuleDirection) => browser.getHeaderRules(profileId, direction),
  );
  browserHandler(
    "desktop:browser:set-header-rules",
    (browser, profileId: string, direction: BrowserHeaderRuleDirection, rules: BrowserHeaderRule[]) =>
      browser.setLocalHeaderRules(profileId, direction, rules),
  );
  browserHandler("desktop:browser:store-header-secret", (browser, value: string, existingRef?: string) =>
    browser.storeHeaderSecret(value, existingRef),
  );
  browserHandler("desktop:browser:remove-header-secret", (browser, secretRef: string) =>
    browser.removeHeaderSecret(secretRef),
  );
  browserHandler("desktop:browser:list-page-snippets", (browser) => browser.listPageSnippets());
  browserHandler("desktop:browser:set-page-snippet-enabled", (browser, snippetId: string, enabled: boolean) =>
    browser.setPageSnippetEnabled(snippetId, enabled),
  );
  browserHandler("desktop:browser:delete-page-snippet", (browser, snippetId: string) =>
    browser.deletePageSnippet(snippetId),
  );
  browserHandler("desktop:browser:clear-page-snippets", (browser) => browser.clearPageSnippets());
  browserSurfaceHandler(
    "desktop:browser:respond-permission",
    (browser, requestId: string, decision: BrowserPermissionDecision) => browser.respondPermission(requestId, decision),
  );
  browserSurfaceHandler(
    "desktop:browser:choose-upload-files",
    (browser, tabId: string, ownerSessionId?: string | null) => browser.chooseUploadFiles(tabId, ownerSessionId),
  );
  browserHandler("desktop:browser:reset", (browser) => browser.reset());
}

function toolchainActionConfirmation(request: ToolchainActionRequest): Electron.MessageBoxOptions | undefined {
  const language = getNativeLanguage();
  const chinese = language !== "en-US";
  const traditional = language === "zh-TW";
  if (
    (request.action === "install-component" || request.action === "repair-component") &&
    request.componentId === "herdr"
  ) {
    return {
      type: "question",
      title: chinese ? "管理 Herdr" : "Manage Herdr",
      message: chinese
        ? traditional
          ? "從 Pi Desktop 內建的已驗證複本安裝或修復 Herdr？此操作不會連線網路，也不會修改系統 PATH。"
          : "从 Pi Desktop 内置的已校验副本安装或修复 Herdr？此操作不会联网，也不会修改系统 PATH。"
        : "Install or repair Herdr from the verified copy included with Pi Desktop? This action does not access the network or modify system PATH.",
      buttons: chinese ? ["取消", traditional ? "繼續" : "继续"] : ["Cancel", "Continue"],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    };
  }
  if (
    request.action === "install-profile" ||
    request.action === "install-component" ||
    request.action === "repair-component"
  ) {
    return {
      type: "warning",
      title: chinese ? (traditional ? "安裝開發工具" : "安装开发工具") : "Install developer tools",
      message: chinese
        ? traditional
          ? "Pi Desktop 將從介面所示的官方來源下載固定版本。來源會收到你的 IP 位址、平台和架構；檔案僅保存在應用程式私人資料中，也不會修改系統 PATH。是否繼續？"
          : "Pi Desktop 将从界面所示的官方来源下载固定版本。来源会收到你的 IP 地址、平台和架构；文件仅保存在应用私有数据中，也不会修改系统 PATH。是否继续？"
        : "Pi Desktop will download fixed releases from the official sources shown in Developer Tools. The sources receive your IP address, platform, and architecture. Files stay in private app data and system PATH is not changed.",
      buttons: chinese ? ["取消", traditional ? "繼續" : "继续"] : ["Cancel", "Continue"],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    };
  }
  if (request.action === "remove-component") {
    const herdr = request.componentId === "herdr";
    return {
      type: "warning",
      title: chinese
        ? herdr
          ? traditional
            ? "解除安裝 Herdr"
            : "卸载 Herdr"
          : traditional
            ? "移除受管工具"
            : "移除托管工具"
        : herdr
          ? "Uninstall Herdr"
          : "Remove managed tool",
      message: chinese
        ? herdr
          ? traditional
            ? "移除 Pi Desktop 的 Herdr 私人執行階段？Herdr Session 和應用程式內建的復原複本會保留。"
            : "移除 Pi Desktop 的 Herdr 私有运行时？Herdr Session 和应用内置的恢复副本会保留。"
          : traditional
            ? "移除此 Pi Desktop 受管執行階段？系統工具和自訂工具不會受影響。"
            : "移除此 Pi Desktop 托管运行时？系统工具和自定义工具不会受影响。"
        : herdr
          ? "Remove Pi Desktop's private Herdr runtime? Herdr Sessions and the bundled recovery copy are kept."
          : "Remove this Pi Desktop-managed runtime? System and custom tools are not affected.",
      buttons: chinese ? ["取消", "移除"] : ["Cancel", "Remove"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
  }
  if (request.action === "clear-cache") {
    return {
      type: "question",
      title: chinese ? (traditional ? "清理工具快取" : "清理工具缓存") : "Clear tool cache",
      message: chinese
        ? traditional
          ? "清除此應用程式私人快取？已安裝的執行階段不會被移除。"
          : "清除此应用私有缓存？已安装的运行时不会被移除。"
        : "Clear this private app cache? Installed runtimes are not removed.",
      buttons: chinese ? ["取消", "清理"] : ["Cancel", "Clear"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
  }
  return undefined;
}

function validateOptionalToolchainCwd(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 4_096 || /[\0\r\n]/.test(value) || !path.isAbsolute(value)) {
    throw new Error("Invalid toolchain workspace path");
  }
  return path.normalize(value);
}
