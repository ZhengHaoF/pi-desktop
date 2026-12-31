import "./app-shell.css";
import { useDesktopProjects } from "@/hooks/useDesktopProjects";
import { projectIsRemoteOnly, type DesktopProject } from "../../contract/project-types";
import { localPrimaryProjectPath, rootDisplayLabels, sessionProjectRoots } from "@/lib/desktop-projects";
import {
  initialRightPanelPreferredWidth,
  persistRightPanelPreferredWidth,
  loadBrowserPanelPreferredWidth,
} from "@/lib/panel-preferences";
import { useSessionList } from "@/hooks/useSessionList";
import { useSidebarWorkspace } from "@/hooks/useSidebarWorkspace";
import { ArrowLeft, ArrowLeftRight, Menu, Moon, PanelLeft, PanelRight, RotateCcw, Settings, Sun } from "lucide-react";
import { call, subscribe } from "@/lib/api-client";
import {
  useState,
  useReducer,
  useCallback,
  useRef,
  useEffect,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { SessionSidebar } from "./SessionSidebar";
import { WorktreePicker } from "./sidebar/WorktreePicker";
import { ChatWindow } from "./ChatWindow";
import { BranchNavigator } from "./BranchNavigator";
import type { SessionBranchNavigation } from "@/lib/branch-navigator-model";
import { SessionInfoPanel } from "./SessionInfoPanel";
import { SessionPresentationStore } from "@/lib/session-presentation-store";
import { FileExplorer } from "./FileExplorer";
import { FileViewer } from "./FileViewer";
import { FileTransferDialog } from "./FileTransferDialog";
import { TabBar } from "./TabBar";
import {
  RightPanelHome,
  RightPanelToolIcon,
  RightPanelToolTab,
  usePanelTabStrip,
  type RightPanelToolKind,
} from "./RightPanelTabs";
import type { SettingsTab } from "./SettingsConfig";
import { preloadSettingsConfig, scheduleSettingsConfigPreload, SettingsConfig, TerminalDock } from "./DeferredPanels";
import { useMcpSettingsRequests } from "../hooks/useMcpSettingsRequests";
import { QuickChannelBinding } from "./channels/QuickChannelBinding";
import { BrowserDock } from "./browser/BrowserDock";
import { BrowserAuthorizationDialog } from "./browser/BrowserAuthorizationDialog";
import { BrowserResumeDialog } from "./browser/BrowserResumeDialog";
import { ComputerUseActiveBanner, ComputerUseAuthorizationDialog } from "./computer-use/ComputerUseOverlay";
import { ProcessPanel } from "./ProcessPanel";
import { StaticHostingPanel } from "./StaticHostingPanel";
import { useTheme } from "@/hooks/useTheme";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useI18n } from "@/i18n";
import { getFileName } from "@/lib/file-paths";
import { getSessionDisplayTitle } from "@/lib/session-list";
import { formatNumber } from "@/lib/locale-format";
import { beginSessionLoadTrace } from "@/lib/session-performance";
import { PANEL_HOME_TAB_ID, reduceFileTabState } from "@/lib/file-tab-state";
import { initialRightPanelTabState, usePersistedRightPanelTools, useProjectPanelTabs } from "@/hooks/useRightPanelTabs";
import { useSessionPanelState, type SessionPanelSnapshot } from "@/hooks/useSessionPanelState";
import { readSessionIdFromSearch, routerCompat } from "@/lib/router-compat";
import { SessionProfiler } from "./SessionProfiler";
import { ChatBranchIndicator } from "./ChatBranchIndicator";
import { useGitBranchStatus } from "@/hooks/useGitBranchStatus";
import { buildAtMentionText } from "@/lib/file-fuzzy";
import { ThinkingExpansionRegistry } from "@/lib/thinking-expansion-store";
import {
  RIGHT_PANEL_DEFAULT_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  clampRightPanelWidth,
  getKeyboardAdjustedRightPanelWidth,
  getRightPanelWidthBounds,
  shouldCollapseSidebarForRightPanel,
  type RightPanelResizeKey,
} from "@/lib/layout-preferences";
import { useSidebarWidth } from "@/hooks/useSidebarWidth";
import type { SessionInfo } from "@/lib/types";
import type { ChatInputHandle } from "./ChatInput";
import type { ChannelsSnapshot } from "@shared/channel-types";
import { withChannelBinding, withChannelStatus } from "@/lib/channel-snapshot";
import type { ChatAppearancePreferences } from "@shared/chat-appearance";
import { worktreePathsEqual } from "@shared/worktree-path";
import type {
  BrowserAgentAuthorizationRequest,
  BrowserAgentAuthorizationDecision,
  BrowserPresentationMode,
  BrowserResumeRequest,
} from "../../contract/browser";
import type { ComputerUseAuthorizationDecision, ComputerUseAuthorizationRequest } from "../../contract/computer-use";
import { QuickHerdrFleet } from "./herdr/QuickHerdrFleet";
import type { HerdrPane } from "@contract/herdr";
import { Button } from "@/components/ui/Button";
import { StatusDot } from "@/components/ui/StatusDot";
import { usePeerActivity } from "@/hooks/usePeerActivity";
import { useHerdrPaneRequest } from "@/hooks/useHerdrPaneRequest";

const EXPLORER_TAB_ID = "explorer";
const BROWSER_TAB_ID = "browser";
const PROCESSES_TAB_ID = "processes";
const STATIC_HOSTING_TAB_ID = "static-hosting";
const HERDR_TERMINAL_TAB_ID = "herdr-terminal";
const RIGHT_PANEL_TOOL_IDS: RightPanelToolKind[] = [
  EXPLORER_TAB_ID,
  BROWSER_TAB_ID,
  PROCESSES_TAB_ID,
  STATIC_HOSTING_TAB_ID,
  HERDR_TERMINAL_TAB_ID,
];
const HERDR_TERMINAL_PANEL_RATIO = 0.55;
const HERDR_TERMINAL_EXPANDED_RATIO = 0.72;
const EMPTY_CHANNELS: ChannelsSnapshot = { accounts: [], statuses: [], pairings: [], bindings: [], activities: [] };

export function AppShell({
  chatAppearance,
  chatAppearanceSaving,
  onChatAppearanceChange,
}: {
  chatAppearance: ChatAppearancePreferences;
  chatAppearanceSaving: boolean;
  onChatAppearanceChange: (preferences: ChatAppearancePreferences) => Promise<void>;
}) {
  const router = routerCompat;
  const { isDark, toggleTheme } = useTheme();
  const { language, t } = useI18n();
  const sessionList = useSessionList();
  const isMobile = useIsMobile();
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(null);
  const selectedSessionIdRef = useRef<string | null>(null);
  selectedSessionIdRef.current = selectedSession?.id ?? null;
  const [presentationStore] = useState(() => new SessionPresentationStore());
  const presentation = useSyncExternalStore(
    presentationStore.subscribe,
    presentationStore.getSnapshot,
    presentationStore.getSnapshot,
  );
  const displayedSession =
    presentation?.sessionId === selectedSession?.id ? (presentation?.info ?? selectedSession) : selectedSession;

  const [homeDir, setHomeDir] = useState("");
  useEffect(() => {
    call("system.home")
      .then((d: { home?: string }) => {
        if (d.home) setHomeDir(d.home);
      })
      .catch(() => {});
  }, []);

  // When user clicks +, we only store the cwd — no fake session id
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(null);
  const desktopProjects = useDesktopProjects();
  const [draftProject, setDraftProject] = useState<DesktopProject | null>(null);
  const previousProjectIdsRef = useRef<Set<string>>(new Set());
  const [worktreesRefreshKey, setWorktreesRefreshKey] = useState(0);
  const [sessionKey, setSessionKey] = useState(0);
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);

  useEffect(() => {
    if (!desktopProjects.ready) return;
    const currentIds = new Set(desktopProjects.projects.map((project) => project.id));
    const removedIds = new Set([...previousProjectIdsRef.current].filter((projectId) => !currentIds.has(projectId)));
    previousProjectIdsRef.current = currentIds;
    if (removedIds.size === 0) return;
    if (draftProject && removedIds.has(draftProject.id)) {
      setDraftProject(null);
      if (!selectedSession) setNewSessionCwd(null);
    }
    if (selectedSession?.projectId && removedIds.has(selectedSession.projectId)) {
      setSelectedSession(null);
      setNewSessionCwd(null);
      setActiveTopPanel(null);
      router.replace("/", { scroll: false });
    }
  }, [desktopProjects.projects, desktopProjects.ready, draftProject, router, selectedSession]);

  const selectedProject = selectedSession
    ? (desktopProjects.projects.find((project) => project.id === selectedSession.projectId) ?? null)
    : draftProject;
  const isRemoteOnlyProject = selectedProject
    ? projectIsRemoteOnly(selectedProject)
    : Boolean(
        (displayedSession?.projectContext?.roots.length ?? 0) > 0 &&
        projectIsRemoteOnly({ roots: displayedSession!.projectContext!.roots }),
      );

  const sessionSnapshot = useSyncExternalStore(sessionList.subscribe, sessionList.getSnapshot, sessionList.getSnapshot);
  // Gentle concurrency reminder: both sides running sessions in this project.
  const peerActivity = usePeerActivity();
  const [concurrencyDismissedFor, setConcurrencyDismissedFor] = useState<string | null>(null);
  const [transferOpen, setTransferOpen] = useState(false);
  const [pendingTransfers, setPendingTransfers] = useState(0);
  const concurrencyProjectId = selectedProject?.id ?? null;
  const peerRunningForProject = concurrencyProjectId ? peerActivity.get(concurrencyProjectId) : undefined;
  const localRunningForProject = concurrencyProjectId
    ? sessionSnapshot.sessions.filter(
        (session) =>
          session.projectId === concurrencyProjectId && sessionSnapshot.runningSessionIds.includes(session.id),
      ).length
    : 0;
  const showConcurrencyBanner =
    Boolean(concurrencyProjectId) &&
    (peerRunningForProject?.total ?? 0) > 0 &&
    localRunningForProject > 0 &&
    concurrencyDismissedFor !== concurrencyProjectId;
  useEffect(() => {
    if (!peerRunningForProject || peerRunningForProject.total === 0) setConcurrencyDismissedFor(null);
  }, [peerRunningForProject]);
  // Draft-only worktree entry in the chat toolbar. It mirrors the draft directory
  // without driving navigation, so it must not report cwd changes back up: the
  // sidebar keeps owning that stream, and a toolbar switch only moves the draft.
  const {
    selectedProject: draftWorktreeProject,
    worktreeState: draftWorktreeState,
    worktreeLoadingCwd: draftWorktreeLoadingCwd,
    setSelectedCwd: setDraftWorktreeCwd,
    registerCreatedWorktree,
    refreshWorktrees: refreshDraftWorktrees,
  } = useSidebarWorkspace({
    allSessions: sessionSnapshot.sessions,
    selectedCwd: selectedSession || isRemoteOnlyProject ? null : newSessionCwd,
    worktreesRefreshKey,
    projectInfoRevision: sessionSnapshot.projectInfoRevision,
  });

  // Chat-area branch indicator: git facts for the session cwd, refreshed when
  // the session changes or an agent turn ends (handleAgentEnd bumps the key).
  const branchStatus = useGitBranchStatus(
    isRemoteOnlyProject ? null : (displayedSession?.cwd ?? null),
    worktreesRefreshKey,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("general");
  const [settingsNavigationRequestId, setSettingsNavigationRequestId] = useState(0);
  const [authorizationSettingsSessionId, setAuthorizationSettingsSessionId] = useState<string | null>(null);
  useMcpSettingsRequests(
    setSettingsOpen,
    setSettingsInitialTab,
    setAuthorizationSettingsSessionId,
    setSettingsNavigationRequestId,
  );
  useEffect(() => {
    const onOpenModels = () => {
      setSettingsInitialTab("models");
      setSettingsNavigationRequestId((prev) => prev + 1);
      setSettingsOpen(true);
    };
    window.addEventListener("pi-desktop:open-models-settings", onOpenModels);
    return () => window.removeEventListener("pi-desktop:open-models-settings", onOpenModels);
  }, []);
  const [browserAuthorization, setBrowserAuthorization] = useState<BrowserAgentAuthorizationRequest | null>(null);
  const [browserResume, setBrowserResume] = useState<BrowserResumeRequest | null>(null);
  const [computerUseAuthorization, setComputerUseAuthorization] = useState<ComputerUseAuthorizationRequest | null>(
    null,
  );
  const [computerUseActive, setComputerUseActive] = useState(false);
  const [channelSnapshot, setChannelSnapshot] = useState<ChannelsSnapshot>(EMPTY_CHANNELS);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  const { sidebarWidth, sidebarResizing, startSidebarResize } = useSidebarWidth();

  // On mobile the sidebar is an overlay drawer; hide it by default so the chat
  // is visible on load. Runs once the breakpoint resolves after hydration.
  useEffect(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);
  useEffect(() => {
    setMobileSidebarReady(true);
  }, []);
  // Warm the deferred Settings chunk once the UI is idle so the first open does not wait on it.
  useEffect(() => scheduleSettingsConfigPreload(), []);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const thinkingExpansionRegistryRef = useRef(new ThinkingExpansionRegistry());
  const processDetailsExpansionRegistryRef = useRef(new ThinkingExpansionRegistry());

  const refreshChannelSnapshot = useCallback(async () => {
    try {
      setChannelSnapshot(await call("channels.list"));
    } catch {
      // Channels are optional; the rest of the desktop remains usable if Host is still starting.
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    const unsubs: Array<() => void> = [];
    void refreshChannelSnapshot();
    void Promise.all([
      subscribe("channels.binding", "*", (change) =>
        setChannelSnapshot((current) => withChannelBinding(current, change)),
      ),
      subscribe("channels.status", "*", (status) =>
        setChannelSnapshot((current) => withChannelStatus(current, status)),
      ),
    ])
      .then((items) => {
        if (disposed) items.forEach((unsubscribe) => unsubscribe());
        else unsubs.push(...items);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unsubs.forEach((unsubscribe) => unsubscribe());
    };
  }, [refreshChannelSnapshot]);

  const [activeTopPanel, setActiveTopPanel] = useState<"session" | null>(null);
  const openBranchRef = useRef<(() => void) | null>(null);
  const [branchNavigation, setBranchNavigation] = useState<SessionBranchNavigation | null>(null);

  const toggleTopPanel = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel((cur) => (cur === "session" ? null : "session"));
  }, [isMobile]);

  const openSessionStatsPanel = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel("session");
  }, [isMobile]);

  const handleSidebarToggle = useCallback(() => {
    if (isMobile) setActiveTopPanel(null);
    setSidebarOpen((open) => !open);
  }, [isMobile]);

  // Right panel — file tabs only
  const [{ tools: openToolTabs, tabs: fileTabs, activeTabId: activeFileTabId }, dispatchFileTab] = useReducer(
    reduceFileTabState,
    RIGHT_PANEL_TOOL_IDS,
    initialRightPanelTabState,
  );
  usePersistedRightPanelTools(openToolTabs);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [rightPanelBounds, setRightPanelBounds] = useState(() =>
    getRightPanelWidthBounds(window.innerWidth, sidebarOpen),
  );
  const rightPanelPreferredWidthRef = useRef(RIGHT_PANEL_DEFAULT_WIDTH);
  const rightPanelKindRef = useRef<"files" | "browser" | "processes" | "static-hosting" | "terminal">("files");
  const [herdrTerminalPane, setHerdrTerminalPane] = useState<HerdrPane | null>(null);
  const [herdrTerminalExpanded, setHerdrTerminalExpanded] = useState(false);
  const herdrTerminalRestoreRef = useRef<{ width: number; sidebarOpen: boolean } | null>(null);
  const [managedProcessCount, setManagedProcessCount] = useState(0);
  const [managedProcessAttention, setManagedProcessAttention] = useState(false);
  const [staticHostingCount, setStaticHostingCount] = useState(0);
  const [rightPanelWidth, setRightPanelWidth] = useState(() => {
    const preferredWidth = initialRightPanelPreferredWidth();
    rightPanelPreferredWidthRef.current = preferredWidth;
    return clampRightPanelWidth(preferredWidth, window.innerWidth, sidebarOpen);
  });
  const [rightPanelResizing, setRightPanelResizing] = useState(false);
  const rightPanelResizeCleanupRef = useRef<(() => void) | null>(null);
  const rightPanelMaxRatio =
    activeFileTabId === HERDR_TERMINAL_TAB_ID
      ? herdrTerminalExpanded
        ? HERDR_TERMINAL_EXPANDED_RATIO
        : HERDR_TERMINAL_PANEL_RATIO
      : undefined;

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    const refreshCount = () => {
      void call("processes.list", { includeExited: true })
        .then((snapshot) => {
          if (!disposed) {
            setManagedProcessCount(snapshot.processes.filter((process) => process.active).length);
            setManagedProcessAttention(
              snapshot.processes.some(
                (process) => process.state === "failed" || process.state === "lost" || process.exit?.code,
              ),
            );
          }
        })
        .catch(() => undefined);
    };
    refreshCount();
    void subscribe("processes.changed", "*", (event) => {
      refreshCount();
      if (event.reason === "created" && event.activateUi) {
        if (isMobile) setSidebarOpen(false);
        dispatchFileTab({ type: "openTool", toolId: PROCESSES_TAB_ID });
        setRightPanelOpen(true);
      }
    }).then((value) => {
      if (disposed) value();
      else unsubscribe = value;
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [isMobile]);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    const refreshStaticCount = () => {
      void call("staticHosting.list", undefined)
        .then((snapshot) => {
          if (!disposed) setStaticHostingCount(snapshot.sites.length);
        })
        .catch(() => undefined);
    };
    refreshStaticCount();
    void subscribe("staticHosting.changed", "*", (event) => {
      refreshStaticCount();
      if (event.reason === "started" && event.activateUi) {
        if (isMobile) setSidebarOpen(false);
        dispatchFileTab({ type: "openTool", toolId: STATIC_HOSTING_TAB_ID });
        setRightPanelOpen(true);
      }
    }).then((value) => {
      if (disposed) value();
      else unsubscribe = value;
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [isMobile]);

  const handleRightPanelResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (isMobile || event.button !== 0) return;
      event.preventDefault();
      rightPanelResizeCleanupRef.current?.();

      const startX = event.clientX;
      const startWidth = rightPanelWidth;
      let finalWidth = startWidth;
      let didResize = false;

      const handleMove = (moveEvent: PointerEvent) => {
        if (moveEvent.clientX !== startX) didResize = true;
        finalWidth = clampRightPanelWidth(
          startWidth + startX - moveEvent.clientX,
          window.innerWidth,
          sidebarOpen,
          rightPanelMaxRatio,
        );
        setRightPanelBounds(getRightPanelWidthBounds(window.innerWidth, sidebarOpen, rightPanelMaxRatio));
        setRightPanelWidth(finalWidth);
      };
      const cleanup = (commit: boolean) => {
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerCancel);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        setRightPanelResizing(false);
        rightPanelResizeCleanupRef.current = null;
        if (commit && didResize && !herdrTerminalExpanded && finalWidth >= RIGHT_PANEL_MIN_WIDTH) {
          rightPanelPreferredWidthRef.current = finalWidth;
          persistRightPanelPreferredWidth(finalWidth, activeFileTabId === BROWSER_TAB_ID);
        }
      };
      const handlePointerUp = () => cleanup(true);
      const handlePointerCancel = () => cleanup(false);

      rightPanelResizeCleanupRef.current = () => cleanup(false);
      setRightPanelResizing(true);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerCancel);
    },
    [activeFileTabId, herdrTerminalExpanded, isMobile, rightPanelMaxRatio, rightPanelWidth, sidebarOpen],
  );

  useEffect(() => () => rightPanelResizeCleanupRef.current?.(), []);

  useEffect(() => {
    if (isMobile) return;
    const nextKind =
      activeFileTabId === BROWSER_TAB_ID
        ? "browser"
        : activeFileTabId === PROCESSES_TAB_ID
          ? "processes"
          : activeFileTabId === STATIC_HOSTING_TAB_ID
            ? "static-hosting"
            : activeFileTabId === HERDR_TERMINAL_TAB_ID
              ? "terminal"
              : "files";
    if (rightPanelKindRef.current === nextKind) return;
    persistRightPanelPreferredWidth(rightPanelPreferredWidthRef.current, rightPanelKindRef.current === "browser");
    rightPanelKindRef.current = nextKind;
    const preferred =
      nextKind === "browser"
        ? loadBrowserPanelPreferredWidth()
        : nextKind === "terminal"
          ? Math.max(520, initialRightPanelPreferredWidth())
          : initialRightPanelPreferredWidth();
    rightPanelPreferredWidthRef.current = preferred;
    const maxRatio = nextKind === "terminal" ? HERDR_TERMINAL_PANEL_RATIO : undefined;
    setRightPanelBounds(getRightPanelWidthBounds(window.innerWidth, sidebarOpen, maxRatio));
    setRightPanelWidth(clampRightPanelWidth(preferred, window.innerWidth, sidebarOpen, maxRatio));
  }, [activeFileTabId, isMobile, sidebarOpen]);

  useEffect(() => {
    if (isMobile) return;
    const fitToWindow = () => {
      const bounds = getRightPanelWidthBounds(window.innerWidth, sidebarOpen, rightPanelMaxRatio);
      setRightPanelBounds(bounds);
      setRightPanelWidth(
        activeFileTabId === HERDR_TERMINAL_TAB_ID && herdrTerminalExpanded
          ? bounds.maxWidth
          : clampRightPanelWidth(
              rightPanelPreferredWidthRef.current,
              window.innerWidth,
              sidebarOpen,
              rightPanelMaxRatio,
            ),
      );
    };
    fitToWindow();
    window.addEventListener("resize", fitToWindow);
    return () => window.removeEventListener("resize", fitToWindow);
  }, [activeFileTabId, herdrTerminalExpanded, isMobile, rightPanelMaxRatio, sidebarOpen]);

  const openRightPanel = useCallback(() => {
    const closeSidebar = isMobile || shouldCollapseSidebarForRightPanel(window.innerWidth);
    const nextSidebarOpen = closeSidebar ? false : sidebarOpen;
    if (closeSidebar) setSidebarOpen(false);
    if (!isMobile) {
      setRightPanelBounds(getRightPanelWidthBounds(window.innerWidth, nextSidebarOpen, rightPanelMaxRatio));
      setRightPanelWidth(
        clampRightPanelWidth(
          rightPanelPreferredWidthRef.current,
          window.innerWidth,
          nextSidebarOpen,
          rightPanelMaxRatio,
        ),
      );
    }
    setRightPanelOpen(true);
  }, [isMobile, rightPanelMaxRatio, sidebarOpen]);

  // Clicking a Herdr notification opens the matching pane in the existing Herdr terminal tab.
  useHerdrPaneRequest(
    () => {
      setSettingsOpen(false);
      dispatchFileTab({ type: "openTool", toolId: HERDR_TERMINAL_TAB_ID });
      openRightPanel();
    },
    (found) => {
      if (found) setHerdrTerminalPane(found.pane);
    },
  );

  const handleRightPanelToggle = useCallback(() => {
    if (rightPanelOpen) setRightPanelOpen(false);
    else openRightPanel();
  }, [openRightPanel, rightPanelOpen]);

  // Entering a conversation restores that conversation's own panel instead of
  // inheriting the one the user just left.
  const restoreSessionPanel = useCallback(
    (snapshot: SessionPanelSnapshot) => {
      dispatchFileTab({ type: "select", tabId: snapshot.activeTabId });
      if (snapshot.open) openRightPanel();
      else setRightPanelOpen(false);
    },
    [openRightPanel],
  );

  const browserPresentationRef = useRef<BrowserPresentationMode>("sidebar");

  useEffect(() => {
    void window.piBridge
      .browserGetState?.()
      .then((next) => {
        if (next.presentation) browserPresentationRef.current = next.presentation;
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const openBrowserTab = (event: Event) => {
      void (async () => {
        const tabId = (event as CustomEvent<{ tabId?: string }>).detail?.tabId;
        const sessionId = selectedSessionIdRef.current;
        if (tabId) {
          try {
            await window.piBridge.browserActivateTab(tabId, sessionId);
          } catch {
            return;
          }
          if (sessionId !== selectedSessionIdRef.current) return;
        }
        if (browserPresentationRef.current === "window") {
          void window.piBridge.browserFocusDetachedWindow?.().catch(() => undefined);
          return;
        }
        dispatchFileTab({ type: "openTool", toolId: BROWSER_TAB_ID });
        openRightPanel();
      })();
    };
    window.addEventListener("pi-desktop:open-browser-tab", openBrowserTab);
    return () => window.removeEventListener("pi-desktop:open-browser-tab", openBrowserTab);
  }, [openRightPanel]);

  useEffect(
    () =>
      window.piBridge.onBrowserEvent((event) => {
        if (event.type === "presentation-changed") {
          browserPresentationRef.current = event.presentation;
          if (event.presentation === "sidebar") {
            dispatchFileTab({ type: "openTool", toolId: BROWSER_TAB_ID });
            openRightPanel();
          }
          return;
        }
        if (event.type === "user-handoff-request") {
          if (event.request.sessionId !== selectedSessionIdRef.current) return;
          if (browserPresentationRef.current === "window") {
            void window.piBridge
              .browserActivateTab(event.request.tabId, selectedSessionIdRef.current)
              .catch(() => undefined);
            void window.piBridge.browserFocusDetachedWindow?.().catch(() => undefined);
            return;
          }
          dispatchFileTab({ type: "select", tabId: BROWSER_TAB_ID });
          openRightPanel();
          void window.piBridge
            .browserActivateTab(event.request.tabId, selectedSessionIdRef.current)
            .catch(() => undefined);
          return;
        }
        if ((event.type !== "tab-created" && event.type !== "tab-activated") || !event.tab.ownerSessionId) return;
        // A background conversation's Agent must not open or hijack this
        // conversation's Browser panel.
        const ownerSessionId = event.tab.ownerSessionId;
        if (ownerSessionId !== selectedSessionIdRef.current) return;
        if (browserPresentationRef.current === "window") {
          if (event.type === "tab-activated") {
            void window.piBridge.browserFocusDetachedWindow?.().catch(() => undefined);
          }
          return;
        }
        if (event.type === "tab-activated") {
          dispatchFileTab({ type: "openTool", toolId: BROWSER_TAB_ID });
          openRightPanel();
          return;
        }
        void window.piBridge.browserGetSettings().then((settings) => {
          if (!settings.settings.panel.openOnAgentUse || ownerSessionId !== selectedSessionIdRef.current) return;
          if (browserPresentationRef.current === "window") {
            void window.piBridge.browserFocusDetachedWindow?.().catch(() => undefined);
            return;
          }
          dispatchFileTab({ type: "openTool", toolId: BROWSER_TAB_ID });
          openRightPanel();
        });
      }),
    [openRightPanel],
  );

  useEffect(
    () =>
      window.piBridge.onBrowserEvent((event) => {
        if (event.type === "agent-authorization-request") {
          setBrowserAuthorization(event.request);
          void window.piBridge.browserSetSurfaceVisible({ visible: false }).catch(() => undefined);
        } else if (event.type === "agent-authorization-resolved") {
          setBrowserAuthorization((current) => (current?.id === event.requestId ? null : current));
          setAuthorizationSettingsSessionId(null);
        } else if (event.type === "browser-resume-request") {
          setBrowserResume(event.request);
          void window.piBridge.browserSetSurfaceVisible({ visible: false }).catch(() => undefined);
        } else if (event.type === "browser-resume-resolved") {
          setBrowserResume((current) => (current?.id === event.requestId ? null : current));
        }
      }),
    [],
  );

  const respondToBrowserAuthorization = useCallback(
    (decision: BrowserAgentAuthorizationDecision) => {
      const requestId = browserAuthorization?.id;
      if (!requestId) return;
      void window.piBridge
        .browserRespondAgentAuthorization(requestId, decision)
        .catch(() => undefined)
        .finally(() => setBrowserAuthorization((current) => (current?.id === requestId ? null : current)));
    },
    [browserAuthorization?.id],
  );

  useEffect(
    () =>
      window.piBridge.onComputerUseEvent((event) => {
        if (event.type === "authorization-request") {
          setComputerUseAuthorization(event.request);
        } else if (event.type === "authorization-resolved") {
          setComputerUseAuthorization((current) => (current?.id === event.requestId ? null : current));
        } else if (event.type === "action") {
          setComputerUseActive(event.state === "started");
        }
      }),
    [],
  );

  const respondToComputerUseAuthorization = useCallback(
    (decision: ComputerUseAuthorizationDecision) => {
      const requestId = computerUseAuthorization?.id;
      if (!requestId) return;
      void window.piBridge
        .computerUseRespondAuthorization(requestId, decision)
        .catch(() => undefined)
        .finally(() => setComputerUseAuthorization((current) => (current?.id === requestId ? null : current)));
    },
    [computerUseAuthorization?.id],
  );

  const stopComputerUse = useCallback(() => {
    setComputerUseActive(false);
    void window.piBridge.computerUseStopAll().catch(() => undefined);
  }, []);

  const respondToBrowserResume = useCallback(
    (allowed: boolean) => {
      const requestId = browserResume?.id;
      if (!requestId) return;
      void window.piBridge
        .browserRespondResume(requestId, allowed)
        .catch(() => undefined)
        .finally(() => setBrowserResume((current) => (current?.id === requestId ? null : current)));
    },
    [browserResume?.id],
  );

  const handleRightPanelResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        isMobile ||
        !(["ArrowLeft", "ArrowRight", "Home", "End"] as const).includes(event.key as RightPanelResizeKey)
      ) {
        return;
      }
      event.preventDefault();
      const nextWidth = getKeyboardAdjustedRightPanelWidth(
        rightPanelWidth,
        event.key as RightPanelResizeKey,
        window.innerWidth,
        sidebarOpen,
        event.shiftKey,
        rightPanelMaxRatio,
      );
      setRightPanelBounds(getRightPanelWidthBounds(window.innerWidth, sidebarOpen, rightPanelMaxRatio));
      setRightPanelWidth(nextWidth);
      if (!herdrTerminalExpanded && nextWidth >= RIGHT_PANEL_MIN_WIDTH) {
        rightPanelPreferredWidthRef.current = nextWidth;
        persistRightPanelPreferredWidth(nextWidth, activeFileTabId === BROWSER_TAB_ID);
      }
    },
    [activeFileTabId, herdrTerminalExpanded, isMobile, rightPanelMaxRatio, rightPanelWidth, sidebarOpen],
  );

  const restoreHerdrTerminalLayout = useCallback(() => {
    const restore = herdrTerminalRestoreRef.current;
    const restoreSidebar = restore?.sidebarOpen ?? sidebarOpen;
    const restoreWidth = restore?.width ?? Math.max(520, initialRightPanelPreferredWidth());
    herdrTerminalRestoreRef.current = null;
    setHerdrTerminalExpanded(false);
    setSidebarOpen(restoreSidebar);
    setRightPanelBounds(getRightPanelWidthBounds(window.innerWidth, restoreSidebar, HERDR_TERMINAL_PANEL_RATIO));
    setRightPanelWidth(
      clampRightPanelWidth(restoreWidth, window.innerWidth, restoreSidebar, HERDR_TERMINAL_PANEL_RATIO),
    );
  }, [sidebarOpen]);

  const toggleHerdrTerminalExpanded = useCallback(() => {
    if (herdrTerminalExpanded) {
      restoreHerdrTerminalLayout();
      return;
    }
    herdrTerminalRestoreRef.current = { width: rightPanelWidth, sidebarOpen };
    if (sidebarOpen) setSidebarOpen(false);
    const bounds = getRightPanelWidthBounds(window.innerWidth, false, HERDR_TERMINAL_EXPANDED_RATIO);
    setRightPanelBounds(bounds);
    setRightPanelWidth(bounds.maxWidth);
    setHerdrTerminalExpanded(true);
  }, [herdrTerminalExpanded, restoreHerdrTerminalLayout, rightPanelWidth, sidebarOpen]);

  useEffect(() => {
    if ((activeFileTabId === HERDR_TERMINAL_TAB_ID && rightPanelOpen) || !herdrTerminalExpanded) return;
    restoreHerdrTerminalLayout();
  }, [activeFileTabId, herdrTerminalExpanded, restoreHerdrTerminalLayout, rightPanelOpen]);

  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
  }, []);

  const [initialSessionId] = useState<string | null>(() => readSessionIdFromSearch(window.location.search));
  const [activeCwd, setActiveCwd] = useState<string | null>(null);
  const [activeProjectRoot, setActiveProjectRoot] = useState<string | null>(null);
  // True once the initial ?session= URL param has been resolved (or confirmed absent)
  const [initialSessionRestored, setInitialSessionRestored] = useState<boolean>(() => !initialSessionId);
  // Suppresses sessionKey bump in handleCwdChange during the initial URL restore
  const suppressCwdBumpRef = useRef(false);

  // Deep link + menu actions from Electron main
  useEffect(() => {
    const offDeep = window.piBridge?.onDeepLinkSession?.((sessionId) => {
      void (async () => {
        try {
          const sessions = await sessionList.refresh();
          const found = sessions.find((s) => s.id === sessionId);
          if (found) {
            setNewSessionCwd(null);
            setSelectedSession(found as SessionInfo);
            setSessionKey((k) => k + 1);
            router.replace(`?session=${encodeURIComponent(sessionId)}`);
          }
        } catch (error) {
          console.error("deep link open failed", error);
        }
      })();
    });
    const offNew = window.piBridge?.onMenu?.("new-session", () => {
      if (activeCwd) {
        setSelectedSession(null);
        setNewSessionCwd(activeCwd);
        setSessionKey((k) => k + 1);
      }
    });
    const offSettings = window.piBridge?.onMenu?.("settings", () => {
      setSettingsInitialTab("general");
      setSettingsNavigationRequestId((id) => id + 1);
      setSettingsOpen(true);
    });
    const offCheckForUpdates = window.piBridge?.onMenu?.("check-for-updates", () => {
      setSettingsInitialTab("about");
      setSettingsNavigationRequestId((id) => id + 1);
      setSettingsOpen(true);
      void window.piBridge.checkForUpdates().catch(() => undefined);
    });
    const offShowUpdate = window.piBridge?.onMenu?.("show-update", () => {
      setSettingsInitialTab("about");
      setSettingsNavigationRequestId((id) => id + 1);
      setSettingsOpen(true);
    });
    // ISSUE-016: Switch Session palette — focus sidebar / open project list
    const offSwitch = window.piBridge?.onMenu?.("switch-session", () => {
      setSidebarOpen(true);
      void sessionList.refresh().catch(() => {});
      setWorktreesRefreshKey((k) => k + 1);
    });
    return () => {
      offDeep?.();
      offNew?.();
      offSettings?.();
      offCheckForUpdates?.();
      offShowUpdate?.();
      offSwitch?.();
    };
  }, [activeCwd, router, sessionList]);

  const handleCwdChange = useCallback(
    (cwd: string | null, projectRoot?: string | null) => {
      setActiveCwd(cwd);
      setActiveProjectRoot(cwd ? (projectRoot ?? cwd) : null);
      // Skip if cwd is null (initial mount) or during the initial URL restore.
      if (!cwd) return;
      if (suppressCwdBumpRef.current) {
        suppressCwdBumpRef.current = false;
        return;
      }
      // A draft already sitting on this directory is only following a worktree
      // switch from the toolbar: keep the draft (and its typed text) instead of
      // remounting the chat. Moves to another project still fall through.
      if (!selectedSession && newSessionCwd && worktreePathsEqual(newSessionCwd, cwd)) return;
      // Worktrees of one repo share a project root. Moving the effective cwd
      // within the same project (e.g. switching worktree, or clicking a session
      // that lives in another worktree) must not close the open session.
      // Path strings may differ in separators/casing depending on their source
      // (session file vs git output), so compare with worktreePathsEqual.
      const newProject = projectRoot ?? cwd;
      if (selectedSession && worktreePathsEqual(selectedSession.projectRoot ?? selectedSession.cwd, newProject)) {
        return;
      }
      // Close any session that belongs to a different project — it no longer
      // matches the selected project directory.
      setSelectedSession(null);
      setNewSessionCwd((prev) => {
        if (prev && prev !== cwd) return null;
        return prev;
      });
      setSessionKey((k) => k + 1);
      setActiveTopPanel(null);
      router.replace("/", { scroll: false });
    },
    [router, selectedSession, newSessionCwd],
  );

  /** Toolbar worktree switch for a draft: move the draft, never remount the chat. */
  const handleDraftWorktreeChange = useCallback(
    (cwd: string | null) => {
      if (!cwd) return;
      setDraftWorktreeCwd(cwd);
      setNewSessionCwd(cwd);
    },
    [setDraftWorktreeCwd],
  );

  const handleDraftWorktreeCreated = useCallback(
    (path: string, branch: string) => {
      registerCreatedWorktree(path, branch);
      setNewSessionCwd(path);
    },
    [registerCreatedWorktree],
  );

  const handleDraftWorktreeRefresh = useCallback(() => {
    refreshDraftWorktrees();
  }, [refreshDraftWorktrees]);

  const handleSelectSession = useCallback(
    (session: SessionInfo, isRestore = false) => {
      beginSessionLoadTrace(session.id, isRestore ? "restore" : "selection");
      setNewSessionCwd(null);
      setSelectedSession(session);
      setDraftProject(desktopProjects.projects.find((project) => project.id === session.projectId) ?? null);
      setSessionKey((k) => k + 1);
      setInitialSessionRestored(true);
      // On mobile, collapse the overlay drawer so the chat is revealed after pick.
      if (isMobile && !isRestore) setSidebarOpen(false);
      if (isRestore) {
        // Suppress the redundant sessionKey bump that would come from the
        // onCwdChange effect firing after setSelectedCwd in the sidebar
        suppressCwdBumpRef.current = true;
      }
      // Skip router.replace when restoring from URL — the param is already correct
      // and replacing it during the initial desktop restore causes a remount loop
      if (!isRestore) {
        router.replace(`?session=${encodeURIComponent(session.id)}`, { scroll: false });
      }
    },
    [router, isMobile, desktopProjects.projects],
  );

  const handleSelectProject = useCallback((project: DesktopProject) => {
    // Every member host has a local primary in a multi-machine project. If a
    // replica somehow has no local folder, it still opens read-only without
    // arming a new session.
    const cwd = localPrimaryProjectPath(project) || null;
    setDraftProject(project);
    setSelectedSession(null);
    setSessionKey((key) => key + 1);
    setNewSessionCwd(cwd);
    if (cwd) setActiveCwd(cwd);
    dispatchFileTab({ type: "select", tabId: EXPLORER_TAB_ID });
  }, []);

  const handleNewSession = useCallback(
    (_sessionId: string, cwd: string, projectId?: string) => {
      setSelectedSession(null);
      setDraftProject(desktopProjects.projects.find((project) => project.id === projectId) ?? null);
      setNewSessionCwd(cwd);
      setSessionKey((k) => k + 1);
      setActiveTopPanel(null);
      if (isMobile) setSidebarOpen(false);
      router.replace("/", { scroll: false });
    },
    [router, isMobile, desktopProjects.projects],
  );

  const hydrateSelectedSession = useCallback(
    (sessionId: string) => {
      void sessionList
        .findSession(sessionId)
        .then((full) => {
          if (!full) return;
          setSelectedSession((prev) => (prev && prev.id === sessionId && !prev.projectRoot ? full : prev));
        })
        .catch(() => {});
    },
    [sessionList],
  );

  // Called by ChatWindow when a new session gets its real id from pi
  const handleSessionCreated = useCallback(
    (session: SessionInfo) => {
      setNewSessionCwd(null);
      setSelectedSession(session);
      sessionList.ensureIndexed(session.id);
      hydrateSelectedSession(session.id);
      router.replace(`?session=${encodeURIComponent(session.id)}`, { scroll: false });
    },
    [router, hydrateSelectedSession, sessionList],
  );

  const handleAgentEnd = useCallback(() => {
    if (selectedSession?.id) sessionList.ensureIndexed(selectedSession.id);
    sessionList.refreshIfDisconnected();
    setWorktreesRefreshKey((k) => k + 1);
    setExplorerRefreshKey((k) => k + 1);
  }, [sessionList, selectedSession?.id]);

  const handleSessionForked = useCallback(
    (fork: string | SessionInfo) => {
      if (typeof fork !== "string") {
        suppressCwdBumpRef.current = activeCwd !== fork.cwd;
        sessionList.ensureIndexed(fork.id);
        handleSelectSession(fork);
        return;
      }
      const newSessionId = fork;
      setSessionKey((k) => k + 1);
      setNewSessionCwd(null);
      setSelectedSession((prev) => ({
        ...(prev ?? { path: "", cwd: "", created: "", modified: "", messageCount: 0, firstMessage: "" }),
        id: newSessionId,
      }));
      hydrateSelectedSession(newSessionId);
      router.replace(`?session=${encodeURIComponent(newSessionId)}`, { scroll: false });
    },
    [activeCwd, handleSelectSession, hydrateSelectedSession, router, sessionList],
  );

  const handleInitialRestoreDone = useCallback(() => {
    setInitialSessionRestored(true);
  }, []);

  const handleSessionDeleted = useCallback(
    (sessionId: string) => {
      thinkingExpansionRegistryRef.current.delete(sessionId);
      processDetailsExpansionRegistryRef.current.delete(sessionId);
      if (selectedSession?.id === sessionId) {
        const cwd = selectedSession.cwd;
        setSelectedSession(null);
        setNewSessionCwd(cwd ?? null);
        setSessionKey((k) => k + 1);
        setActiveTopPanel(null);
        router.replace("/", { scroll: false });
      }
    },
    [selectedSession, router],
  );

  const activeFileTab = fileTabs.find((t) => t.id === activeFileTabId) ?? null;
  const explorerCwd = selectedSession?.cwd ?? newSessionCwd ?? activeCwd;
  const contextRoots = sessionProjectRoots(selectedSession, selectedProject, explorerCwd);

  const handleOpenFile = useCallback(
    (filePath: string, fileName: string, sourceSessionId?: string | null, hostId?: string) => {
      const tabId = hostId ? `file:${hostId}:${filePath}` : `file:${filePath}`;
      // Multi-folder projects label duplicate basenames with their root so tabs
      // stay distinguishable (design §5.4).
      const labels = rootDisplayLabels(contextRoots);
      const label = labels.get(fileName) ?? fileName;
      dispatchFileTab({
        type: "open",
        tab: { id: tabId, label, filePath, hostId, sourceSessionId },
      });
      openRightPanel();
    },
    [openRightPanel, contextRoots],
  );

  const handleOpenLinkedFile = useCallback(
    (filePath: string) => {
      handleOpenFile(filePath, getFileName(filePath), selectedSession?.id ?? null);
    },
    [handleOpenFile, selectedSession?.id],
  );

  // Closing the last tab leaves the pinned home page, from which any panel can be reopened.
  const handleCloseFileTab = useCallback((tabId: string) => {
    if (tabId === HERDR_TERMINAL_TAB_ID) setHerdrTerminalPane(null);
    dispatchFileTab({ type: "close", tabId, fallbackTabId: PANEL_HOME_TAB_ID });
  }, []);
  const openRightPanelTool = useCallback((toolId: RightPanelToolKind) => {
    dispatchFileTab({ type: "openTool", toolId });
  }, []);
  const handleMovePanelTab = useCallback((tabId: string, targetTabId: string, after: boolean) => {
    dispatchFileTab({ type: "move", tabId, targetTabId, after });
  }, []);
  const tabStrip = usePanelTabStrip<HTMLDivElement>(handleMovePanelTab);

  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectiveNewSessionCwd = newSessionCwd ?? (selectedSession === null && activeCwd ? activeCwd : null);
  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null;
  // The worktree entry answers "which directory will this conversation run in".
  // It belongs to the draft, so sessions keep the read-only branch indicator
  // that already sits in the same toolbar.
  const showDraftWorktreeEntry = !selectedSession && effectiveNewSessionCwd !== null && !isRemoteOnlyProject;
  // While restoring initial session from URL, don't show the placeholder
  const showPlaceholder = initialSessionRestored && !showChat;

  const rightPanelToolLabels: Record<RightPanelToolKind, string> = {
    [EXPLORER_TAB_ID]: t("explorer", "Explorer"),
    [BROWSER_TAB_ID]: t("browser", "Browser"),
    [PROCESSES_TAB_ID]: t("processes", "Processes"),
    [STATIC_HOSTING_TAB_ID]: t("staticHosting", "Static Hosting"),
    [HERDR_TERMINAL_TAB_ID]: t("herdrTerminal", "Herdr Terminal"),
  };
  const rightPanelToolDescriptions: Record<RightPanelToolKind, string> = {
    [EXPLORER_TAB_ID]: t("panelHomeExplorerHint", "Browse the project's files and open them in tabs."),
    [BROWSER_TAB_ID]: t("panelHomeBrowserHint", "Built-in browser shared with the agent's browser tools."),
    [PROCESSES_TAB_ID]: t("panelHomeProcessesHint", "Dev servers and watchers started for this project."),
    [STATIC_HOSTING_TAB_ID]: t(
      "panelHomeStaticHostingHint",
      "Loopback static previews with Live Reload, shared across conversations.",
    ),
    [HERDR_TERMINAL_TAB_ID]: t("panelHomeHerdrHint", "Watch or take over a Herdr agent pane."),
  };
  const processBadge =
    managedProcessCount > 0 || managedProcessAttention ? (
      <span
        style={{
          minWidth: 16,
          height: 16,
          padding: "0 4px",
          display: "inline-grid",
          placeItems: "center",
          borderRadius: 8,
          background: managedProcessAttention ? "#dc2626" : "var(--accent)",
          color: "white",
          fontSize: 9,
          fontWeight: 700,
        }}
      >
        {managedProcessCount > 0 ? managedProcessCount : "!"}
      </span>
    ) : undefined;
  const staticHostingBadge =
    staticHostingCount > 0 ? (
      <span
        style={{
          minWidth: 16,
          height: 16,
          padding: "0 4px",
          display: "inline-grid",
          placeItems: "center",
          borderRadius: 8,
          background: "var(--accent)",
          color: "var(--accent-contrast)",
          fontSize: 9,
          fontWeight: 700,
        }}
      >
        {staticHostingCount}
      </span>
    ) : undefined;

  useProjectPanelTabs({
    dispatch: dispatchFileTab,
    fileTabs,
    activeTabId: activeFileTabId,
    activeCwd,
    activeProjectRoot,
    explorerTabId: EXPLORER_TAB_ID,
    selectExplorerOnCwdChange: !isMobile,
  });

  // Declared after useProjectPanelTabs so that, when both a project and a
  // session change at once, the session's remembered tab wins over the project's
  // fallback (Explorer).
  useSessionPanelState({
    sessionId: selectedSession?.id ?? null,
    open: rightPanelOpen,
    activeTabId: activeFileTabId,
    onRestore: restoreSessionPanel,
  });

  const sidebarContent = (
    <>
      <SessionSidebar
        selectedSessionId={selectedSession?.id ?? null}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        projects={desktopProjects.projects}
        projectsReady={desktopProjects.ready}
        projectError={desktopProjects.error}
        onRetryProjects={desktopProjects.refresh}
        selectedProjectId={selectedSession?.projectId ?? draftProject?.id ?? null}
        onSelectProject={handleSelectProject}
        onCreateProject={desktopProjects.create}
        onUpdateProject={desktopProjects.update}
        onDeleteProject={desktopProjects.remove}
        initialSessionId={initialSessionId}
        onInitialRestoreDone={handleInitialRestoreDone}
        sessionList={sessionList}
        worktreesRefreshKey={worktreesRefreshKey}
        onSessionDeleted={handleSessionDeleted}
        selectedCwd={selectedSession?.cwd ?? newSessionCwd ?? null}
        onCwdChange={handleCwdChange}
      />
      <div style={{ padding: "8px", flexShrink: 0 }}>
        <Button
          type="button"
          variant="ghost"
          onClick={() => setSettingsOpen(true)}
          title={t("settings", "Settings")}
          style={{
            width: "100%",
            height: 34,
            padding: "0 12px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 7,
            border: "none",
            borderRadius: 9,
            fontSize: 12,
          }}
          onFocus={() => {
            void preloadSettingsConfig().catch((error: unknown) => {
              console.warn("[deferred] settings chunk preload failed; will retry on next open", error);
            });
          }}
          onMouseEnter={() => {
            void preloadSettingsConfig().catch((error: unknown) => {
              console.warn("[deferred] settings chunk preload failed; will retry on next open", error);
            });
          }}
        >
          <Settings size={15} aria-hidden="true" />
          {t("settings", "Settings")}
        </Button>
      </div>
    </>
  );

  return (
    <>
      <style>{`
      @media (max-width: 640px) {
        .sidebar-overlay-backdrop.sidebar-mobile-pending {
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(-100%);
          box-shadow: none;
        }
      }
    `}</style>
      <div className="app-shell">
        {/* Mobile overlay backdrop */}
        <div
          className={`sidebar-overlay-backdrop${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
          onClick={() => setSidebarOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 199,
            background: "rgba(0,0,0,0.4)",
            opacity: sidebarOpen ? 1 : 0,
            pointerEvents: sidebarOpen ? "auto" : "none",
            transition: "opacity 0.25s ease",
          }}
        />

        {/* Left sidebar */}
        <div
          className={`sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${sidebarResizing ? " sidebar-resizing" : ""}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
          inert={!sidebarOpen}
          style={
            {
              background: "var(--bg-sidebar)",
              borderRight: "1px solid var(--border)",
              display: "flex",
              flexDirection: "column",
              flexShrink: 0,
              zIndex: 200,
              "--sidebar-width": `${sidebarWidth}px`,
            } as CSSProperties
          }
        >
          <div
            className="sidebar-resizer"
            role="separator"
            aria-label={t("resizeSidebar", "Resize sidebar")}
            aria-orientation="vertical"
            onPointerDown={startSidebarResize}
          />
          {sidebarContent}
        </div>

        {/* Center: chat */}
        <div
          className="app-shell-chat"
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            minWidth: 0,
            position: "relative",
          }}
        >
          {/* Top bar with sidebar toggle */}
          <header
            className="app-shell-topbar"
            style={{
              display: "flex",
              alignItems: "center",
              flexShrink: 0,
              borderBottom: "1px solid var(--border)",
              height: 54,
              background: "var(--bg-panel)",
              position: "relative",
              zIndex: 2,
              // Leaves room for both fixed right-side buttons (transfer at right:50 + 36px width + 8px gap)
              // when they float over this bar; they sit over the right panel nav when it is open.
              paddingRight: rightPanelOpen ? 8 : 94,
            }}
          >
            <Button
              variant="ghost"
              onClick={handleSidebarToggle}
              title={sidebarOpen ? t("hideSidebar", "Hide sidebar") : t("showSidebar", "Show sidebar")}
              aria-label={sidebarOpen ? t("hideSidebar", "Hide sidebar") : t("showSidebar", "Show sidebar")}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 36,
                height: 36,
                padding: 0,
                border: "none",
                flexShrink: 0,
              }}
            >
              {sidebarOpen ? <PanelLeft size={16} /> : <Menu size={18} />}
            </Button>
            <Button
              variant="ghost"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                toggleTheme({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
              }}
              title={isDark ? t("switchToLight", "Switch to light mode") : t("switchToDark", "Switch to dark mode")}
              aria-label={
                isDark ? t("switchToLight", "Switch to light mode") : t("switchToDark", "Switch to dark mode")
              }
              aria-pressed={isDark}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 36,
                height: 36,
                padding: 0,
                border: "none",
                flexShrink: 0,
              }}
            >
              {isDark ? <Sun size={16} /> : <Moon size={16} />}
            </Button>
            {branchNavigation && branchNavigation.sessionId === selectedSession?.id && (
              <div className="flex shrink-0 items-center self-stretch">
                <BranchNavigator
                  key={branchNavigation.sessionId}
                  openRef={openBranchRef}
                  tree={branchNavigation.tree}
                  activeLeafId={branchNavigation.activeLeafId}
                  onLeafChange={branchNavigation.onLeafChange}
                  onOpen={() => setActiveTopPanel(null)}
                />
              </div>
            )}
            {selectedSession && !isMobile && (
              <div
                role="heading"
                aria-level={1}
                title={getSessionDisplayTitle(displayedSession ?? selectedSession, 240, t)}
                style={{
                  flex: "1 1 auto",
                  minWidth: 0,
                  padding: "0 12px",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  color: "var(--text)",
                  fontSize: 13,
                  fontWeight: 650,
                }}
              >
                {getSessionDisplayTitle(displayedSession ?? selectedSession, undefined, t)}
              </div>
            )}
            {selectedSession && (
              <QuickChannelBinding
                sessionId={selectedSession.id}
                snapshot={channelSnapshot}
                isMobile={isMobile}
                onSnapshotChange={setChannelSnapshot}
              />
            )}
            {showChat && !isMobile && !isRemoteOnlyProject && (
              <ChatBranchIndicator
                status={branchStatus}
                cwd={displayedSession?.cwd ?? null}
                worktreeBranch={displayedSession?.worktreeBranch}
                homeDir={homeDir}
              />
            )}
            {showDraftWorktreeEntry && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  flexShrink: 0,
                  marginLeft: "auto",
                }}
              >
                <WorktreePicker
                  compact
                  selectedCwd={effectiveNewSessionCwd}
                  selectedProject={draftWorktreeProject}
                  homeDir={homeDir}
                  worktreeState={draftWorktreeState}
                  worktreeLoadingCwd={draftWorktreeLoadingCwd}
                  setSelectedCwd={handleDraftWorktreeChange}
                  onCreated={handleDraftWorktreeCreated}
                  onRefresh={handleDraftWorktreeRefresh}
                />
              </div>
            )}
            {showChat && (
              <QuickHerdrFleet
                isMobile={isMobile}
                alignRight={!selectedSession && !showDraftWorktreeEntry}
                onOpenTerminal={(pane) => {
                  setHerdrTerminalPane(pane);
                  dispatchFileTab({ type: "openTool", toolId: HERDR_TERMINAL_TAB_ID });
                  openRightPanel();
                }}
              />
            )}
            <SessionInfoPanel
              store={presentationStore}
              showChat={showChat}
              activeTopPanel={activeTopPanel}
              toggleTopPanel={toggleTopPanel}
              rightPanelOpen={rightPanelOpen}
              isMobile={isMobile}
            />
          </header>

          {/* Chat content */}
          <div style={{ flex: 1, overflow: "hidden", display: "flex", flexDirection: "column" }}>
            {showChat && showConcurrencyBanner && (
              <div
                role="status"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "6px 12px",
                  fontSize: 12,
                  color: "var(--warning)",
                  background: "var(--bg-panel)",
                  borderBottom: "1px solid var(--border)",
                  flexShrink: 0,
                }}
              >
                <StatusDot size="sm" color="warning" />
                <span style={{ flex: 1 }}>
                  {t(
                    "peerConcurrencyBanner",
                    "Paired computers are also running sessions in this project; avoid editing the same remote files from both sides.",
                  )}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  title={t("close", "Close")}
                  aria-label={t("close", "Close")}
                  onClick={() => setConcurrencyDismissedFor(concurrencyProjectId)}
                  style={{ width: 24, height: 24, padding: 0, flexShrink: 0 }}
                >
                  ×
                </Button>
              </div>
            )}
            <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
              {showChat ? (
                <SessionProfiler key={sessionKey} id="ChatWindow">
                  <ChatWindow
                    session={selectedSession}
                    onBranchDataChange={setBranchNavigation}
                    onOpenHistory={() => openBranchRef.current?.()}
                    newSessionCwd={effectiveNewSessionCwd}
                    project={selectedProject}
                    projectRoots={contextRoots}
                    onAgentEnd={handleAgentEnd}
                    onSessionCreated={handleSessionCreated}
                    onSessionForked={handleSessionForked}
                    modelsRefreshKey={modelsRefreshKey}
                    chatInputRef={chatInputRef}
                    presentationStore={presentationStore}
                    onSessionStatsPanelOpen={openSessionStatsPanel}
                    onOpenFile={handleOpenLinkedFile}
                    thinkingExpansionStore={thinkingExpansionRegistryRef.current.get(
                      selectedSession?.id ?? `new:${draftProject?.id ?? effectiveNewSessionCwd ?? "untitled"}`,
                    )}
                    processDetailsExpansionStore={processDetailsExpansionRegistryRef.current.get(
                      selectedSession?.id ?? `new:${draftProject?.id ?? effectiveNewSessionCwd ?? "untitled"}`,
                    )}
                  />
                </SessionProfiler>
              ) : showPlaceholder ? (
                activeCwd ? (
                  <div
                    style={{
                      height: "100%",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: "var(--text-muted)",
                      fontSize: 15,
                    }}
                  >
                    {t("selectSession", "Select a session from the sidebar")}
                  </div>
                ) : (
                  <div
                    style={{
                      position: "absolute",
                      top: 12,
                      left: 12,
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 8,
                      userSelect: "none",
                      pointerEvents: "none",
                    }}
                  >
                    <ArrowLeft
                      size={44}
                      strokeWidth={1.5}
                      color="var(--accent)"
                      style={{ opacity: 0.7, flexShrink: 0 }}
                    />
                    <div>
                      <div style={{ fontSize: 18, fontWeight: 600, color: "var(--text)", marginBottom: 8 }}>
                        {t("getStarted", "Get Started")}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.8 }}>
                        <span style={{ color: "var(--text-dim)", marginRight: 6 }}>1.</span>
                        {t("selectProject", "Select a project directory from the sidebar")}
                        <br />
                        <span style={{ color: "var(--text-dim)", marginRight: 6 }}>2.</span>
                        {t("addModelsFromSettings", "Open Settings at the bottom, then add models")}
                      </div>
                    </div>
                  </div>
                )
              ) : null}
            </div>
          </div>
        </div>

        {/* Right panel: Browser, Explorer, managed processes and file previews */}
        <div
          id="workspace-right-panel"
          className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}${rightPanelResizing ? " right-panel-resizing" : ""}`}
          inert={!rightPanelOpen}
          style={
            {
              display: "flex",
              flexDirection: "column",
              borderLeft: "1px solid var(--border)",
              background: "var(--bg-subtle)",
              "--right-panel-width": `${rightPanelWidth}px`,
              "--right-panel-min-width": `${rightPanelBounds.minWidth}px`,
            } as CSSProperties
          }
        >
          <div
            className="right-panel-resizer"
            role="separator"
            aria-label={t("resizeRightPanel", "Resize right panel")}
            aria-orientation="vertical"
            aria-valuemin={rightPanelBounds.minWidth}
            aria-valuemax={rightPanelBounds.maxWidth}
            aria-valuenow={Math.round(rightPanelWidth)}
            aria-valuetext={t("rightPanelWidthPixels", "{width} pixels").replace(
              "{width}",
              formatNumber(Math.round(rightPanelWidth), language),
            )}
            tabIndex={isMobile ? -1 : 0}
            onPointerDown={handleRightPanelResizeStart}
            onKeyDown={handleRightPanelResizeKeyDown}
          />
          {/* Right panel tab bar */}
          <div
            className="right-panel-navigation"
            style={{
              display: "flex",
              alignItems: "center",
              flexShrink: 0,
              background: "var(--bg-panel)",
              borderBottom: "1px solid var(--border)",
              height: 36,
              // Clears both fixed buttons floating at the viewport's top-right corner.
              paddingRight: 94,
              boxSizing: "border-box",
            }}
          >
            <Button
              variant="ghost"
              onClick={() => dispatchFileTab({ type: "select", tabId: PANEL_HOME_TAB_ID })}
              pressed={activeFileTabId === PANEL_HOME_TAB_ID}
              title={t("panelHome", "Home")}
              aria-label={t("panelHome", "Home")}
              className="right-panel-home-tab"
              style={{
                position: "relative",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 38,
                height: 36,
                padding: 0,
                flexShrink: 0,
                background: activeFileTabId === PANEL_HOME_TAB_ID ? "var(--bg)" : "var(--bg-panel)",
                border: "none",
                borderRight: "1px solid var(--border)",
                color: activeFileTabId === PANEL_HOME_TAB_ID ? "var(--text)" : "var(--text-muted)",
              }}
            >
              <RightPanelToolIcon kind="home" size={14} />
              {((!openToolTabs.includes(PROCESSES_TAB_ID) && (managedProcessCount > 0 || managedProcessAttention)) ||
                (!openToolTabs.includes(STATIC_HOSTING_TAB_ID) && staticHostingCount > 0)) && (
                <span
                  aria-label={t("processes", "Processes")}
                  style={{
                    position: "absolute",
                    top: 8,
                    right: 8,
                    width: 6,
                    height: 6,
                    borderRadius: "50%",
                    background: managedProcessAttention ? "var(--danger)" : "var(--accent)",
                  }}
                />
              )}
            </Button>
            <div
              ref={tabStrip.ref}
              onScroll={tabStrip.onScroll}
              onWheel={tabStrip.onWheel}
              className="right-panel-tab-strip"
              style={{
                flex: 1,
                minWidth: 0,
                display: "flex",
                overflowX: "auto",
                overflowY: "hidden",
                ...tabStrip.style,
              }}
            >
              {openToolTabs.map((toolId) => (
                <RightPanelToolTab
                  key={toolId}
                  kind={toolId as RightPanelToolKind}
                  label={rightPanelToolLabels[toolId as RightPanelToolKind]}
                  active={activeFileTabId === toolId}
                  badge={
                    toolId === PROCESSES_TAB_ID
                      ? processBadge
                      : toolId === STATIC_HOSTING_TAB_ID
                        ? staticHostingBadge
                        : undefined
                  }
                  onSelect={() => dispatchFileTab({ type: "select", tabId: toolId })}
                  onClose={() => handleCloseFileTab(toolId)}
                />
              ))}
              <TabBar
                tabs={fileTabs}
                projectRoot={activeProjectRoot ?? activeCwd ?? undefined}
                activeTabId={activeFileTabId}
                onSelectTab={(tabId) => dispatchFileTab({ type: "select", tabId })}
                onCloseTab={handleCloseFileTab}
              />
            </div>
            {activeFileTabId === EXPLORER_TAB_ID &&
              (explorerCwd || (isRemoteOnlyProject && contextRoots.length > 0)) && (
                <Button
                  variant="ghost"
                  onClick={() => setExplorerRefreshKey((key) => key + 1)}
                  title={t("refreshExplorer", "Refresh explorer")}
                  aria-label={t("refreshExplorer", "Refresh explorer")}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: 34,
                    height: 34,
                    padding: 0,
                    marginRight: 2,
                    flexShrink: 0,
                    border: "none",
                    borderRadius: 5,
                  }}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                </Button>
              )}
          </div>

          {/* Browser, Explorer, Processes or file content */}
          <div style={{ flex: 1, overflow: "hidden" }}>
            {activeFileTabId === BROWSER_TAB_ID ? (
              <BrowserDock
                visible={rightPanelOpen && !settingsOpen && !browserAuthorization && !browserResume}
                ownerSessionId={selectedSession?.id ?? null}
              />
            ) : activeFileTabId === PROCESSES_TAB_ID ? (
              <ProcessPanel
                currentSessionId={selectedSession?.id ?? null}
                onActiveCountChange={setManagedProcessCount}
                onOpenBrowser={() => dispatchFileTab({ type: "openTool", toolId: BROWSER_TAB_ID })}
              />
            ) : activeFileTabId === STATIC_HOSTING_TAB_ID ? (
              <StaticHostingPanel
                currentSessionId={selectedSession?.id ?? null}
                onActiveCountChange={setStaticHostingCount}
                onOpenBrowser={() => dispatchFileTab({ type: "openTool", toolId: BROWSER_TAB_ID })}
              />
            ) : activeFileTabId === HERDR_TERMINAL_TAB_ID ? (
              <TerminalDock
                pane={herdrTerminalPane}
                visible={rightPanelOpen && !settingsOpen && !browserAuthorization}
                expanded={herdrTerminalExpanded}
                onToggleExpanded={toggleHerdrTerminalExpanded}
                onPaneUnavailable={() => setHerdrTerminalPane(null)}
              />
            ) : activeFileTabId === EXPLORER_TAB_ID ? (
              explorerCwd || (isRemoteOnlyProject && contextRoots.length > 0) ? (
                <div style={{ height: "100%", overflowY: "auto", overflowX: "hidden", paddingTop: 4 }}>
                  <FileExplorer
                    cwd={explorerCwd ?? ""}
                    projectRoots={contextRoots}
                    remoteOnly={isRemoteOnlyProject}
                    onOpenFile={(filePath, fileName, hostId) => handleOpenFile(filePath, fileName, null, hostId)}
                    refreshKey={explorerRefreshKey}
                    onAtMention={handleAtMention}
                  />
                </div>
              ) : (
                <div
                  style={{
                    height: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "var(--text-dim)",
                    fontSize: 12,
                  }}
                >
                  {t("selectProjectToBrowseFiles", "Select a project to browse files")}
                </div>
              )
            ) : activeFileTab?.filePath ? (
              <FileViewer
                key={activeFileTab.id ?? activeFileTab.filePath}
                filePath={activeFileTab.filePath}
                cwd={activeCwd ?? undefined}
                hostId={activeFileTab.hostId}
                sourceSessionId={activeFileTab.sourceSessionId}
              />
            ) : (
              <RightPanelHome
                items={RIGHT_PANEL_TOOL_IDS.map((kind) => ({
                  kind,
                  label: rightPanelToolLabels[kind],
                  description: rightPanelToolDescriptions[kind],
                  open: openToolTabs.includes(kind),
                  badge:
                    kind === PROCESSES_TAB_ID
                      ? processBadge
                      : kind === STATIC_HOSTING_TAB_ID
                        ? staticHostingBadge
                        : undefined,
                }))}
                onOpen={openRightPanelTool}
              />
            )}
          </div>
        </div>
      </div>
      {/* File transfer button — beside file panel toggle */}
      <Button
        onClick={() => setTransferOpen(true)}
        pressed={transferOpen}
        title={t("fileTransferTitle", "File transfer")}
        aria-label={t("fileTransferTitle", "File transfer")}
        style={{
          position: "fixed",
          top: 9,
          right: 50,
          zIndex: 300,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: 36,
          height: 36,
          padding: 0,
        }}
      >
        <ArrowLeftRight size={15} />
        {pendingTransfers > 0 && (
          <StatusDot size="sm" color="accent" style={{ position: "absolute", top: 6, right: 6 }} />
        )}
      </Button>
      {/* File panel toggle — always visible at top-right */}
      <Button
        aria-controls="workspace-right-panel"
        aria-expanded={rightPanelOpen}
        onClick={handleRightPanelToggle}
        pressed={rightPanelOpen}
        title={rightPanelOpen ? t("hideFilePanel", "Hide file panel") : t("showFilePanel", "Show file panel")}
        aria-label={rightPanelOpen ? t("hideFilePanel", "Hide file panel") : t("showFilePanel", "Show file panel")}
        style={{
          position: "fixed",
          top: 9,
          right: 8,
          zIndex: 300,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: 36,
          height: 36,
          padding: 0,
        }}
      >
        <PanelRight size={16} />
      </Button>
      <FileTransferDialog
        open={transferOpen}
        onClose={() => setTransferOpen(false)}
        onPendingCountChange={setPendingTransfers}
      />
      {/* Persistent through the exit fade: only `open` flips so the closing
          dialog animates out instead of dropping in one commit. */}
      <SettingsConfig
        open={settingsOpen}
        cwd={activeCwd ?? selectedSession?.cwd ?? newSessionCwd ?? null}
        sessionId={authorizationSettingsSessionId ?? selectedSession?.id ?? null}
        initialTab={settingsInitialTab}
        navigationRequestId={settingsNavigationRequestId}
        onClose={() => {
          setSettingsOpen(false);
          setAuthorizationSettingsSessionId(null);
          setSettingsInitialTab("general");
          setSettingsNavigationRequestId((id) => id + 1);
        }}
        onModelsChanged={() => setModelsRefreshKey((key) => key + 1)}
        onPluginsReloaded={() => setSessionKey((key) => key + 1)}
        onChannelsChanged={setChannelSnapshot}
        chatAppearance={chatAppearance}
        chatAppearanceSaving={chatAppearanceSaving}
        onChatAppearanceChange={onChatAppearanceChange}
      />
      {browserResume && !settingsOpen && !browserAuthorization && (
        <BrowserResumeDialog
          request={browserResume}
          sessionTitle={
            selectedSession?.id === browserResume.sessionId
              ? getSessionDisplayTitle(displayedSession ?? selectedSession, 240, t)
              : browserResume.sessionId
          }
          onRespond={respondToBrowserResume}
        />
      )}
      {browserAuthorization && (!settingsOpen || !authorizationSettingsSessionId) && (
        <BrowserAuthorizationDialog
          request={browserAuthorization}
          sessionTitle={
            selectedSession?.id === browserAuthorization.sessionId
              ? getSessionDisplayTitle(displayedSession ?? selectedSession, 240, t)
              : browserAuthorization.sessionId
          }
          onRespond={respondToBrowserAuthorization}
          onManage={() => {
            setAuthorizationSettingsSessionId(browserAuthorization.sessionId);
            setSettingsInitialTab("browser");
            setSettingsNavigationRequestId((value) => value + 1);
            setSettingsOpen(true);
          }}
        />
      )}
      {computerUseAuthorization && (
        <ComputerUseAuthorizationDialog
          request={computerUseAuthorization}
          sessionTitle={
            selectedSession?.id === computerUseAuthorization.sessionId
              ? getSessionDisplayTitle(displayedSession ?? selectedSession, 240, t)
              : computerUseAuthorization.sessionId
          }
          onRespond={respondToComputerUseAuthorization}
        />
      )}
      {computerUseActive && <ComputerUseActiveBanner onStop={stopComputerUse} />}
    </>
  );
}
