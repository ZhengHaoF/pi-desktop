import { BrowserWindow, nativeTheme, screen, shell } from "electron";
import { resolvePreloadPath, resolveRendererEntry } from "../host-manager";
import { isAllowedMainNavigation } from "../window-navigation-policy";
import {
  applyBrowserWindowBounds,
  loadUiState,
  shouldMaximizeBrowserWindow,
  trackBrowserWindowState,
} from "../window-state";
import { installWindowShowFallback } from "../window-show-fallback";

const LIGHT_BACKGROUND = "#f7f6f3";
const DARK_BACKGROUND = "#141210";

export type CreateDetachedBrowserWindowOptions = {
  isDev: boolean;
  title?: string;
  show?: boolean;
  runtimeMainDirectory?: string;
  onBeforeClose?: (window: BrowserWindow) => void;
  onClosed?: (window: BrowserWindow) => void;
  onVisibilityChange?: (visible: boolean) => void;
  onRendererUnavailable?: (reason: string) => void;
};

export function buildDetachedBrowserUrl(isDev: boolean, runtimeMainDirectory?: string): string {
  const url = new URL(resolveRendererEntry(isDev, runtimeMainDirectory));
  url.searchParams.set("window", "browser");
  return url.toString();
}

export function createDetachedBrowserWindow(options: CreateDetachedBrowserWindowOptions): BrowserWindow {
  const ui = loadUiState();
  const primaryWorkArea = screen.getPrimaryDisplay().workArea;
  const bounds = applyBrowserWindowBounds({ width: 1100, height: 760 }, ui, {
    primary: primaryWorkArea,
    all: screen.getAllDisplays().map((display) => display.workArea),
  });

  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: 520,
    minHeight: 420,
    title: options.title ?? "Pi Browser",
    backgroundColor: nativeTheme.shouldUseDarkColors ? DARK_BACKGROUND : LIGHT_BACKGROUND,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: resolvePreloadPath(options.runtimeMainDirectory),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  trackBrowserWindowState(win);
  if (shouldMaximizeBrowserWindow(ui) && !win.isDestroyed()) win.maximize();

  const showWin = () => {
    if (options.show === false) return;
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  };
  installWindowShowFallback(win, showWin);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url) || /^mailto:/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (!isAllowedMainNavigation(url, options.isDev)) {
      event.preventDefault();
      if (/^https?:/i.test(url)) void shell.openExternal(url);
    }
  });

  win.on("hide", () => options.onVisibilityChange?.(false));
  win.on("minimize", () => options.onVisibilityChange?.(false));
  win.on("show", () => options.onVisibilityChange?.(true));
  win.on("restore", () => options.onVisibilityChange?.(true));

  win.on("close", () => {
    options.onBeforeClose?.(win);
  });

  win.on("closed", () => {
    options.onClosed?.(win);
  });

  win.webContents.on("render-process-gone", (_event, details) => {
    options.onRendererUnavailable?.(`render-process-gone:${details.reason}`);
  });

  const targetUrl = buildDetachedBrowserUrl(options.isDev, options.runtimeMainDirectory);
  void win.loadURL(targetUrl);
  return win;
}
