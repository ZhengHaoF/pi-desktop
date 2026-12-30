import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (url) => fs.readFileSync(url, "utf8");
const appShell = read(new URL("../AppShell.tsx", import.meta.url));
const settingsConfig = read(new URL("../SettingsConfig.tsx", import.meta.url));
const messageView = read(new URL("../MessageView.tsx", import.meta.url));
const browserDock = read(new URL("./BrowserDock.tsx", import.meta.url));
const browserSettings = read(new URL("./BrowserSettings.tsx", import.meta.url));
const browserAuthorization = read(new URL("./BrowserAuthorizationDialog.tsx", import.meta.url));
const permissionsSettings = read(new URL("../settings/PermissionsSettings.tsx", import.meta.url));

test("Browser remains a fixed right-panel resource and hides its native surface behind Settings", () => {
  assert.match(appShell, /const BROWSER_TAB_ID = "browser"/);
  assert.match(appShell, /t\("browser", "Browser"\)/);
  assert.match(appShell, /rightPanelOpen && !settingsOpen && !browserAuthorization/);
  assert.match(appShell, /persistRightPanelPreferredWidth\(finalWidth, activeFileTabId === BROWSER_TAB_ID\)/);
});

test("BrowserDock synchronizes native bounds, visibility, session ownership, and tool-result navigation", () => {
  assert.match(browserDock, /new ResizeObserver\(sync\)/);
  assert.match(browserDock, /browserSetBounds\(/);
  assert.match(browserDock, /browserSetSurfaceVisible\(/);
  assert.match(browserDock, /tab\.ownerSessionId === null \|\| tab\.ownerSessionId === ownerSessionId/);
  // The global active tab may belong to another conversation. The dock derives
  // both the tab strip and the active tab from the session-visible list.
  assert.match(browserDock, /const visibleTabs = state\?\.tabs\.filter\(isVisibleTab\)/);
  assert.match(browserDock, /const activeTab = visibleTabs\.find/);
  assert.match(browserDock, /message\.includes\("TAB_NOT_FOUND"\)/);
  assert.match(messageView, /pi-desktop:open-browser-tab/);
});

test("Another conversation's Agent cannot open or hijack the Browser panel", () => {
  assert.match(appShell, /const ownerSessionId = event\.tab\.ownerSessionId/);
  assert.match(appShell, /ownerSessionId !== selectedSessionIdRef\.current/);
  assert.match(appShell, /event\.request\.sessionId !== selectedSessionIdRef\.current/);
  assert.match(appShell, /browserActivateTab\(event\.request\.tabId, selectedSessionIdRef\.current\)/);
  // The tab-activation path snapshots the session id before awaiting, then re-checks it so a
  // conversation switch during the await cannot hand the panel to a different session.
  assert.match(appShell, /const sessionId = selectedSessionIdRef\.current;/);
  assert.match(appShell, /await window\.piBridge\.browserActivateTab\(tabId, sessionId\)/);
  assert.match(appShell, /if \(sessionId !== selectedSessionIdRef\.current\) return;/);
  assert.match(
    browserDock,
    /const visibleHandoffs = isDetachedHost[\s\S]*?\.filter\(\(request\) => request\.sessionId === ownerSessionId\)/,
  );
});

test("Browser access is demand-prompted and AppShell never eagerly grants a selected session", () => {
  assert.doesNotMatch(appShell, /browserGrantSession/);
  assert.match(appShell, /agent-authorization-request/);
  assert.match(appShell, /browserRespondAgentAuthorization/);
  // The authorization dialog delegates the shell to the shared Dialog
  // component; the deny flow stays caller-owned (Escape is not wired).
  assert.match(browserAuthorization, /from "@\/components\/ui\/Dialog"/);
  assert.match(browserAuthorization, /closeOnEscape=\{false\}/);
  assert.match(browserAuthorization, /onRespond\("deny"\)/);
});

test("Browser Settings is reachable and delegates agent permissions to the Permissions tab", () => {
  assert.match(settingsConfig, /id: "browser"/);
  assert.match(settingsConfig, /id: "permissions"[\s\S]*id: "browser"/);
  assert.match(settingsConfig, /<BrowserSettings\s+sessionId=/);
  assert.match(settingsConfig, /onNavigatePermissions/);
  assert.doesNotMatch(browserSettings, /browserGrantSession/);
  assert.doesNotMatch(browserSettings, /browserSetUnsafePolicy|ENABLE UNSAFE BROWSER/);
  assert.match(browserSettings, /browserReset\(\)/);
  // Moved permission controls (and the confirmation proof flow) live in
  // PermissionsSettings now; BrowserSettings keeps a jump notice instead.
  assert.doesNotMatch(browserSettings, /browserRequestConfirmation\("advanced-browser-mode"/);
  assert.doesNotMatch(browserSettings, /browserControlModeAsk|browserControlModeAuto|browserControlModeFullTrust/);
  assert.doesNotMatch(browserSettings, /browserLocalDevPreview|browserDownloadPolicy|browserEnableAgentTools/);
  assert.doesNotMatch(browserSettings, /allowAgentJavaScript/);
  assert.match(browserSettings, /settings\.toolPermissions\.browserMovedHint/);
  assert.match(browserSettings, /onNavigatePermissions/);
  assert.match(permissionsSettings, /browserRequestConfirmation\("advanced-browser-mode", patch, language\)/);
  assert.match(permissionsSettings, /browserControlModeAsk/);
  assert.match(permissionsSettings, /browserControlModeAuto/);
  assert.match(permissionsSettings, /browserControlModeFullTrust/);
  assert.match(permissionsSettings, /browserLocalDevPreview/);
  assert.match(permissionsSettings, /allowAgentJavaScript/);
  assert.match(permissionsSettings, /allowChannelSessions/);
  assert.match(permissionsSettings, /browserDownloadPolicy/);
  // Non-permission Browser settings stay intact.
  assert.match(browserSettings, /browserProxyMode/);
  assert.match(browserSettings, /function ProfileSection/);
  assert.match(browserSettings, /browserHeaderRules/);
  assert.match(browserSettings, /browserDiagnosticsReset/);
});

test("Settings categories use a vertical sidebar with matching keyboard navigation", () => {
  assert.match(settingsConfig, /aria-orientation="vertical"/);
  assert.match(settingsConfig, /flexDirection: "column"/);
  assert.match(settingsConfig, /borderRight: "1px solid var\(--border\)"/);
  assert.match(settingsConfig, /id: "plugins"[\s\S]*id: "browser"[\s\S]*id: "channels"/);
  assert.match(settingsConfig, /event\.key === "ArrowDown"/);
  assert.match(settingsConfig, /event\.key === "ArrowUp"/);
  assert.match(settingsConfig, /event\.key === "Home"/);
  assert.match(settingsConfig, /event\.key === "End"/);
  assert.doesNotMatch(settingsConfig, /overflowX: "auto"/);
});

test("Browser Settings uses an in-app text prompt instead of Electron's unsupported window.prompt", () => {
  assert.doesNotMatch(browserSettings, /window\.prompt/);
  assert.match(browserSettings, /function TextPromptDialog/);
  assert.doesNotMatch(browserSettings, /requiredValue: "ENABLE UNSAFE BROWSER"/);
  // The prompt delegates the shell to the shared Dialog component.
  assert.match(browserSettings, /from "@\/components\/ui\/Dialog"/);
});
