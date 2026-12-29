import type { CreateProjectRequest, DesktopProject, UpdateProjectRequest } from "../../contract/project-types";
import { projectIsRemoteOnly, projectIsShared } from "../../contract/project-types";
import { localPrimaryProjectPath, primaryProjectPath, sessionBelongsToProject } from "@/lib/desktop-projects";
import { CreateProjectDialog } from "./sidebar/CreateProjectDialog";
import { useSessionBodySearch } from "@/hooks/useSessionBodySearch";
import { subscribeRunning, call } from "@/lib/api-client";
import { Input } from "@/components/ui/Input";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useEffect, useState, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { SessionInfo } from "@/lib/types";
import { useI18n } from "@/i18n";
import { Check, ChevronDown, FileText, ListChecks, RotateCcw, Search, Trash2 } from "lucide-react";
import "./session-sidebar.css";
import {
  loadUnreadSessionIds as loadStoredUnreadSessionIds,
  saveUnreadSessionIds as saveStoredUnreadSessionIds,
} from "@/lib/unread-session-storage";
import {
  filterSessionsForQuery,
  groupSessionsByProject,
  projectMatchesSearchQuery,
  resolveInitialSessionRestore,
  sessionDateGroup,
  type SessionDateGroup,
} from "@/lib/session-list";
import type { SessionListStore } from "@/lib/session-list-store";
import { worktreePathsEqual } from "@shared/worktree-path";
import { buildSessionTree, SessionTreeItem, type SessionTreeNode } from "./sidebar/SessionTree";
import { Pin } from "lucide-react";
import { PiAgentTitle } from "./sidebar/PiAgentTitle";
import { ProjectPicker } from "./sidebar/ProjectPicker";
import { ProjectSessionGroup } from "./sidebar/ProjectSessionGroup";
import { useSidebarWorkspace, getRecentProjects } from "@/hooks/useSidebarWorkspace";
import { usePeerPresence } from "@/hooks/usePeerPresence";
import { usePeerActivity } from "@/hooks/usePeerActivity";
import { useMirrorSessions } from "@/hooks/useMirrorSessions";
import { useSessionListMode } from "@/hooks/useSessionListMode";
import { usePinnedSidebarItems } from "@/hooks/usePinnedSidebarItems";
import { Button } from "@/components/ui/Button";

interface Props {
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onNewSession?: (sessionId: string, cwd: string, projectId?: string) => void;
  projects: DesktopProject[];
  projectsReady: boolean;
  projectError: string | null;
  onRetryProjects: () => Promise<void>;
  selectedProjectId: string | null;
  onSelectProject: (project: DesktopProject) => void;
  onCreateProject: (request: CreateProjectRequest) => Promise<DesktopProject>;
  onUpdateProject?: (request: UpdateProjectRequest) => Promise<DesktopProject>;
  onDeleteProject?: (projectId: string) => Promise<{ deleted: boolean; deletedSessionIds: string[] }>;
  initialSessionId?: string | null;
  onInitialRestoreDone?: () => void;
  sessionList: SessionListStore;
  worktreesRefreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot?: string | null) => void;
}

function loadUnreadSessionIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    return loadStoredUnreadSessionIds(window.localStorage);
  } catch {
    return new Set();
  }
}

const COLLAPSED_PROJECT_GROUPS_KEY = "pi-desktop:collapsed-project-groups";

function loadCollapsedProjectRoots(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(COLLAPSED_PROJECT_GROUPS_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((entry): entry is string => typeof entry === "string"));
  } catch {
    return new Set();
  }
}

function saveCollapsedProjectRoots(roots: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COLLAPSED_PROJECT_GROUPS_KEY, JSON.stringify([...roots]));
  } catch {
    // Keep the in-memory collapse state when persistence is unavailable.
  }
}

function createTempSessionId(): string {
  // Generate a temporary UUID client-side — no backend call needed.
  // Pi will be spawned lazily when the user sends the first message.
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function saveUnreadSessionIds(ids: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    saveStoredUnreadSessionIds(window.localStorage, ids);
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

export function SessionSidebar({
  selectedSessionId,
  projects,
  projectsReady,
  projectError,
  onRetryProjects,
  selectedProjectId,
  onSelectProject,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onSelectSession,
  onNewSession,
  initialSessionId,
  onInitialRestoreDone,
  sessionList,
  worktreesRefreshKey,
  onSessionDeleted,
  selectedCwd: selectedCwdProp,
  onCwdChange,
}: Props) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const {
    sessions: indexedSessions,
    loading,
    error: listError,
    runningSessionIds: fallbackRunningIds,
    waitingSessionIds: fallbackWaitingIds,
    projectInfoRevision,
  } = useSyncExternalStore(sessionList.subscribe, sessionList.getSnapshot, sessionList.getSnapshot);
  const { sessions: mirrorSessions, refresh: refreshMirrorSessions } = useMirrorSessions();
  const allSessions = useMemo(() => {
    const existingIds = new Set(indexedSessions.map((session) => session.id));
    const mergedMirrors: SessionInfo[] = mirrorSessions
      .filter((mirror) => !existingIds.has(mirror.sessionId))
      .map((mirror) => {
        const project = projects.find((item) => item.id === mirror.projectId);
        const cwd = project ? localPrimaryProjectPath(project) || primaryProjectPath(project) : "";
        return {
          id: mirror.sessionId,
          path: "",
          cwd,
          ...(mirror.name ? { name: mirror.name } : {}),
          created: mirror.modified,
          modified: mirror.modified,
          messageCount: mirror.messageCount ?? 0,
          firstMessage: mirror.firstMessage ?? mirror.name ?? mirror.sessionId,
          projectId: mirror.projectId,
          originHostId: mirror.originHostId,
          mirrorState: mirror.state,
          isMirror: true,
        };
      });
    return mergedMirrors.length > 0 ? [...indexedSessions, ...mergedMirrors] : indexedSessions;
  }, [indexedSessions, mirrorSessions, projects]);
  const error =
    listError == null
      ? null
      : (listError instanceof Error ? listError.message : String(listError)) ||
        t("sessionListLoadFailed", "Failed to load sessions.");
  const { selectedCwd, setSelectedCwd, selectedProject, homeDir } = useSidebarWorkspace({
    allSessions,
    selectedCwd: selectedCwdProp,
    onCwdChange,
    worktreesRefreshKey,
    projectInfoRevision,
  });
  const [searchBody, setSearchBody] = useState(false);
  const [sessionFilter, setSessionFilter] = useState("");
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  const [waitingSessionIds, setWaitingSessionIds] = useState<Set<string>>(() => new Set());
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  const [collapsedProjectRoots, setCollapsedProjectRoots] = useState<Set<string>>(() => loadCollapsedProjectRoots());
  const [collapsedProjectSections, setCollapsedProjectSections] = useState<{ interconnected: boolean; local: boolean }>(
    {
      interconnected: false,
      local: false,
    },
  );
  const [hiddenProjects, setHiddenProjects] = useState<Set<string>>(new Set());
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<DesktopProject | null>(null);
  const [initialProjectPath, setInitialProjectPath] = useState<string | undefined>();
  // Paired hosts for the project dialog; fetched on open and on demand because
  // pairing and reachability can change while the app runs.
  const [projectHosts, setProjectHosts] = useState<Array<{ hostId: string; label?: string; online?: boolean }>>([]);
  const loadProjectHosts = useCallback(async () => {
    try {
      const result = await call("projects.hosts");
      setProjectHosts(result.hosts);
    } catch {
      // Keep the last known list; the dialog's refresh control retries.
    }
  }, []);
  const loadProjectHostRoots = useCallback(
    async (hostId: string) => (await call("projects.hostRoots", { hostId })).roots,
    [],
  );
  // Live presence for remote-root badges (pushed over `peers.changed`).
  const peerPresence = usePeerPresence();
  // Received running counts for the concurrency badge (pushed over `peers.activity`).
  const peerActivity = usePeerActivity();
  useEffect(() => {
    if (createProjectOpen) void loadProjectHosts();
  }, [createProjectOpen, loadProjectHosts]);
  const openCreateProject = useCallback((path?: string) => {
    setInitialProjectPath(path);
    setCreateProjectOpen(true);
  }, []);
  const [removingProjectRoot, setRemovingProjectRoot] = useState<string | null>(null);
  // Bulk-manage mode: sessions get checkboxes instead of click-to-open.
  const [bulkSelecting, setBulkSelecting] = useState(false);
  const [bulkSelectedIds, setBulkSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  // Once the live stream has delivered a frame it is the source of truth for
  // running state; late session responses must not overwrite it.
  const streamAuthoritativeRef = useRef(false);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sidebarMountedRef = useRef(false);
  useEffect(() => {
    sidebarMountedRef.current = true;
    return () => {
      sidebarMountedRef.current = false;
      if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
    };
  }, []);

  const loadSessions = useCallback(
    async (showLoading = false) => {
      await sessionList.refresh(showLoading).catch(() => {});
      if (!sidebarMountedRef.current) return;
      if (!showLoading && sessionList.getSnapshot().error === null) {
        setSessionRefreshDone(true);
        if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
        sessionRefreshTimerRef.current = setTimeout(() => {
          sessionRefreshTimerRef.current = null;
          setSessionRefreshDone(false);
        }, 2000);
      }
    },
    [sessionList],
  );

  useEffect(() => {
    if (streamAuthoritativeRef.current) return;
    setRunningSessionIds(new Set(fallbackRunningIds));
    setWaitingSessionIds(new Set(fallbackWaitingIds));
  }, [fallbackRunningIds, fallbackWaitingIds]);

  useEffect(() => {
    if (loading || listError !== null) return;
    const existingIds = new Set(allSessions.map((session) => session.id));
    setUnreadSessionIds((previous) => {
      const next = new Set([...previous].filter((id) => existingIds.has(id)));
      return next.size === previous.size ? previous : next;
    });
    // Drop bulk selections that no longer have a session behind them.
    setBulkSelectedIds((previous) => {
      const next = new Set([...previous].filter((id) => existingIds.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [allSessions, listError, loading]);

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(unreadSessionIds);
  }, [unreadSessionIds]);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void subscribeRunning((event) => {
      if (disposed) return;
      streamAuthoritativeRef.current = true;
      setRunningSessionIds(new Set(event.sessionIds));
      setWaitingSessionIds(new Set(event.waitingSessionIds));
    })
      .then((off) => {
        if (disposed) off();
        else unsubscribe = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    return sessionList.subscribeDeleted((id) => {
      setUnreadSessionIds((previous) => {
        if (!previous.has(id)) return previous;
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
      onSessionDeleted?.(id);
    });
  }, [sessionList, onSessionDeleted]);

  useEffect(() => {
    const previous = previousRunningSessionIdsRef.current;
    const completedInBackground = [...previous].filter((id) => !runningSessionIds.has(id) && id !== selectedSessionId);
    const newlyRunning = [...runningSessionIds];

    if (completedInBackground.length > 0 || newlyRunning.length > 0) {
      setUnreadSessionIds((prev) => {
        const next = new Set(prev);
        newlyRunning.forEach((id) => next.delete(id));
        completedInBackground.forEach((id) => next.add(id));
        return next;
      });
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
  }, [runningSessionIds, selectedSessionId]);

  useEffect(() => {
    if (!selectedSessionId) return;
    setUnreadSessionIds((prev) => {
      if (!prev.has(selectedSessionId)) return prev;
      const next = new Set(prev);
      next.delete(selectedSessionId);
      return next;
    });
  }, [selectedSessionId]);

  const restoredRef = useRef(false);

  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    const restore = resolveInitialSessionRestore(
      allSessions,
      initialSessionId,
      loading,
      error !== null,
      restoredRef.current,
    );
    if (restore.status === "wait") return;
    if (restore.status === "restore") {
      restoredRef.current = true;
      setSelectedCwd(restore.session.cwd);
      onSelectSession(restore.session, true);
      return;
    }
    if (restore.status === "not-found") {
      restoredRef.current = true;
      onInitialRestoreDone?.();
    }

    if (selectedCwd === null) {
      const projects = getRecentProjects(allSessions);
      if (projects.length > 0) setSelectedCwd(projects[0]);
    }
  }, [
    allSessions,
    error,
    initialSessionId,
    loading,
    onInitialRestoreDone,
    onSelectSession,
    selectedCwd,
    setSelectedCwd,
  ]);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees.
  const handleSelectSessionFromList = useCallback(
    (s: SessionInfo) => {
      if (s.cwd) setSelectedCwd(s.cwd);
      onSelectSession(s);
    },
    [onSelectSession, setSelectedCwd],
  );

  const handleNewSession = useCallback(() => {
    if (!selectedCwd) return;
    onNewSession?.(createTempSessionId(), selectedCwd, selectedProjectId ?? undefined);
  }, [selectedCwd, selectedProjectId, onNewSession]);

  // Aggregated mode: start a session directly in a project without picking one
  // of its existing sessions first. The project root (main checkout) is the
  // predictable target — the worktree picker remains for explicit choices.
  const handleNewSessionInProject = useCallback(
    (projectRoot: string, projectId?: string) => {
      setSelectedCwd(projectRoot);
      onNewSession?.(createTempSessionId(), projectRoot, projectId);
    },
    [onNewSession, setSelectedCwd],
  );

  // Remove a project from the sidebar: delete its project definition and
  // session records (across paired computers too for shared/multi-machine
  // projects). Running agents and managed processes are stopped first (force).
  // Code on disk is never touched.
  const handleRemoveProject = useCallback(
    async (projectRoot: string, projectId?: string) => {
      setRemovingProjectRoot(projectId ?? projectRoot);
      const sessionsToDelete = allSessions.filter((session) =>
        sessionBelongsToProject(session, projectId ?? null, projectRoot),
      );
      const selectFallback = () => {
        if (
          projectId
            ? selectedProjectId === projectId
            : !selectedProjectId && selectedProject && worktreePathsEqual(selectedProject, projectRoot)
        ) {
          const fallback = projects.find((project) => project.id !== projectId);
          if (fallback) {
            onSelectProject(fallback);
            setSelectedCwd(localPrimaryProjectPath(fallback) || null);
          } else setSelectedCwd(null);
        }
      };

      if (projectId) {
        try {
          const outcome = onDeleteProject
            ? await onDeleteProject(projectId)
            : await call("projects.delete", { projectId });
          for (const session of sessionsToDelete) {
            sessionList.applyChange({ cwd: session.cwd ?? null, sessionId: session.id, deleted: true });
          }
          for (const deletedId of outcome.deletedSessionIds ?? []) {
            if (!sessionsToDelete.some((s) => s.id === deletedId)) {
              sessionList.applyChange({ cwd: null, sessionId: deletedId, deleted: true });
            }
          }
          selectFallback();
        } catch (error) {
          void confirm({
            title: t("projectDeleteFailedTitle", "Could not remove project"),
            message: error instanceof Error ? error.message : String(error),
            cancelLabel: null,
          });
        } finally {
          setRemovingProjectRoot(null);
        }
        return;
      }

      const failures: string[] = [];
      try {
        for (const session of sessionsToDelete) {
          try {
            await call("sessions.delete", { id: session.id, force: true });
            sessionList.applyChange({ cwd: session.cwd ?? null, sessionId: session.id, deleted: true });
          } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error));
          }
        }
      } finally {
        setRemovingProjectRoot(null);
      }

      if (failures.length === 0) {
        setHiddenProjects((previous) => new Set([...previous, projectRoot]));
        selectFallback();
      }

      if (failures.length > 0) {
        void confirm({
          title: t("projectRemovePartialTitle", "Some session records were not deleted"),
          message: t("projectRemovePartialFailed", "{count} session record(s) could not be deleted: {message}")
            .replace("{count}", String(failures.length))
            .replace("{message}", failures[0]),
          cancelLabel: null,
        });
      }
    },
    [
      allSessions,
      projects,
      selectedProjectId,
      onSelectProject,
      onDeleteProject,
      selectedProject,
      sessionList,
      setSelectedCwd,
      t,
      confirm,
    ],
  );

  const toggleBulkSelection = useCallback((id: string) => {
    setBulkSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const exitBulkMode = useCallback(() => {
    setBulkSelecting(false);
    setBulkSelectedIds(new Set());
  }, []);

  const toggleProjectGroupCollapse = useCallback((projectRoot: string) => {
    setCollapsedProjectRoots((previous) => {
      const next = new Set(previous);
      // Stored roots may use a different path spelling than the live one.
      const collapsedRoot = [...next].find((root) => worktreePathsEqual(root, projectRoot));
      if (collapsedRoot !== undefined) next.delete(collapsedRoot);
      else next.add(projectRoot);
      saveCollapsedProjectRoots(next);
      return next;
    });
  }, []);

  // Reveal the group of a newly opened session (deep link, restore, or a pick
  // in another group) exactly once per selection. A render-time override would
  // fight the user's own collapse choice, so the reveal is event-driven.
  const revealedSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedSessionId || revealedSessionIdRef.current === selectedSessionId) return;
    const selected = allSessions.find((s) => s.id === selectedSessionId);
    const root = selected?.projectId ?? selected?.projectRoot ?? selected?.cwd;
    // The session may not be indexed yet; retry when the list catches up.
    if (!root) return;
    revealedSessionIdRef.current = selectedSessionId;
    setCollapsedProjectRoots((previous) => {
      const collapsedRoot = [...previous].find((entry) => worktreePathsEqual(entry, root));
      if (collapsedRoot === undefined) return previous;
      const next = new Set(previous);
      next.delete(collapsedRoot);
      saveCollapsedProjectRoots(next);
      return next;
    });
  }, [allSessions, selectedSessionId]);

  const { mode: sessionListMode } = useSessionListMode();
  const aggregated = sessionListMode === "aggregated";

  // Sessions of every worktree in the selected project are shown together.
  // Paths come from mixed sources (session files, git output) and may differ
  // in separators/casing on Windows, so compare with worktreePathsEqual.
  const projectSessions = useMemo(
    () =>
      selectedProject || selectedProjectId
        ? allSessions.filter((session) => sessionBelongsToProject(session, selectedProjectId, selectedProject))
        : allSessions,
    [allSessions, selectedProject, selectedProjectId],
  );
  const searchSessions = aggregated ? allSessions : projectSessions;
  const bodySearch = useSessionBodySearch(searchSessions, sessionFilter, searchBody);
  const filteredSessions = filterSessionsForQuery(searchSessions, sessionFilter, bodySearch.matches, projects, t);
  const isSearching = Boolean(sessionFilter.trim());
  const searchMatchingProjectIds = isSearching
    ? new Set(projects.filter((project) => projectMatchesSearchQuery(project, sessionFilter)).map((p) => p.id))
    : new Set<string>();
  const searchStatus = sessionFilter.trim()
    ? `${t("sessionSearchMatchCount", "{count} matches").replace("{count}", String(filteredSessions.length))} · ${
        searchBody
          ? t("sessionSearchBodyEnabled", "Message text search is on")
          : t("sessionSearchMetadataOnly", "Titles, project names, paths, and IDs only")
      }`
    : searchBody
      ? t("sessionSearchBodyEnabled", "Message text search is on")
      : t("sessionSearchMetadataOnly", "Titles, project names, paths, and IDs only");

  // "Select all" targets the currently filtered list — with a search active it
  // must not silently check sessions the user cannot see.
  const toggleBulkSelectAll = useCallback(() => {
    setBulkSelectedIds((previous) => {
      if (previous.size >= filteredSessions.length && filteredSessions.every((s) => previous.has(s.id))) {
        return new Set();
      }
      return new Set(filteredSessions.map((s) => s.id));
    });
  }, [filteredSessions]);

  // Running sessions are never force-deleted here: the user picked them
  // explicitly, so we bail out with an alert instead of stopping live agents.
  const handleBulkDelete = useCallback(async () => {
    const chosen = filteredSessions.filter(
      (session) => bulkSelectedIds.has(session.id) && !runningSessionIds.has(session.id),
    );
    const runningChosen = filteredSessions.filter(
      (session) => bulkSelectedIds.has(session.id) && runningSessionIds.has(session.id),
    );
    if (chosen.length === 0) {
      void confirm({
        title: t("sessionRunningTitle", "Session is running"),
        message: t("bulkDeleteRunningBlocked", "All selected sessions are still running. Stop them before deleting."),
        cancelLabel: null,
      });
      return;
    }
    const confirmed = await confirm({
      title: t("bulkDeleteConfirmTitle", "Delete {count} sessions?").replace("{count}", String(chosen.length)),
      message:
        runningChosen.length > 0
          ? t(
              "bulkDeleteConfirmSkipsRunning",
              "{count} session(s) will be deleted. {skipped} running session(s) will be kept — stop them first. This cannot be undone.",
            )
              .replace("{count}", String(chosen.length))
              .replace("{skipped}", String(runningChosen.length))
          : t("bulkDeleteConfirm", "{count} session(s) will be deleted. This cannot be undone.").replace(
              "{count}",
              String(chosen.length),
            ),
      danger: true,
      confirmLabel: t("delete", "Delete"),
    });
    if (!confirmed) return;

    setBulkDeleting(true);

    setBulkDeleting(true);
    const failures: string[] = [];
    const deletedIds: string[] = [];
    try {
      for (const session of chosen) {
        try {
          await call("sessions.delete", { id: session.id });
          sessionList.applyChange({ cwd: null, sessionId: session.id, deleted: true });
          deletedIds.push(session.id);
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error));
        }
      }
    } finally {
      setBulkDeleting(false);
    }

    // Deleted selections are unchecked; running and failed ones stay checked so
    // the user can see what remains and retry.
    setBulkSelectedIds((previous) => {
      const next = new Set(previous);
      for (const id of deletedIds) next.delete(id);
      return next;
    });

    if (failures.length > 0) {
      void confirm({
        title: t("projectRemovePartialTitle", "Some session records were not deleted"),
        message: t("projectRemovePartialFailed", "{count} session record(s) could not be deleted: {message}")
          .replace("{count}", String(failures.length))
          .replace("{message}", failures[0]),
        cancelLabel: null,
      });
    }
  }, [bulkSelectedIds, confirm, filteredSessions, runningSessionIds, sessionList, t]);

  // Build parent-child tree within the filtered set
  const sessionTree = buildSessionTree(filteredSessions);
  const sessionGroups: { id: SessionDateGroup; label: string; nodes: SessionTreeNode[] }[] = [
    { id: "today", label: t("sessionsToday", "Today"), nodes: [] },
    { id: "recent", label: t("sessionsRecent", "Last 7 days"), nodes: [] },
    { id: "older", label: t("sessionsOlder", "Older"), nodes: [] },
  ];
  for (const node of sessionTree) {
    sessionGroups.find((group) => group.id === sessionDateGroup(node.session.modified))?.nodes.push(node);
  }

  // Aggregated mode groups the same trees by project instead of by date.
  const sessionProjectGroups = aggregated ? groupSessionsByProject(filteredSessions, projects) : [];
  const projectDescriptors = [
    ...sessionProjectGroups.map((group) => {
      const project = projects.find((item) => item.id === group.projectId);
      return { ...group, projectRoot: project ? primaryProjectPath(project) : group.projectRoot };
    }),
    ...projects
      .filter((project) => !sessionProjectGroups.some((group) => group.projectId === project.id))
      .map((project) => ({
        projectRoot: primaryProjectPath(project),
        projectId: project.id,
        sessions: [] as SessionInfo[],
      })),
  ]
    .filter((group) => !hiddenProjects.has(group.projectId ?? group.projectRoot))
    // While searching, empty projects stay visible only when the query names
    // them; otherwise every non-matching project would linger as an empty
    // group below the actual matches.
    .filter(
      (group) =>
        !isSearching ||
        group.sessions.length > 0 ||
        (group.projectId !== undefined && searchMatchingProjectIds.has(group.projectId)),
    );
  const peerHostLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const [hostId, presence] of peerPresence) {
      map.set(hostId, presence.label?.trim() || hostId);
    }
    return map;
  }, [peerPresence]);
  const projectGroups = aggregated
    ? projectDescriptors.map(({ projectRoot, projectId, sessions }) => {
        const project = projects.find((item) => item.id === projectId);
        const key = projectId ?? projectRoot;
        const interconnected = Boolean(project && (projectIsShared(project) || projectIsRemoteOnly(project)));
        return {
          projectRoot,
          projectId,
          key,
          project,
          interconnected,
          nodes: buildSessionTree(sessions),
          sessionCount: sessions.length,
          runningCount: sessions.filter((s) => runningSessionIds.has(s.id)).length,
          unreadCount: sessions.filter((s) => unreadSessionIds.has(s.id)).length,
          // A collapsed group still expands when it holds the open session.
          // The stored spelling may differ from the live one (git vs raw cwd).
          collapsed: collapsedProjectRoots.has(key),
        };
      })
    : [];
  const interconnectedProjectGroups = projectGroups.filter((group) => group.interconnected);
  const localProjectGroups = projectGroups.filter((group) => !group.interconnected);
  const { pinnedSessionIds, pinnedSessions, toggleSessionPinned, isProjectPinned, toggleProjectPinned } =
    usePinnedSidebarItems(allSessions);
  // Pinned projects lead within their section; the rest keep the activity order.
  const groupPinRoot = (group: (typeof projectGroups)[number]) => group.project?.roots[0]?.path ?? group.projectRoot;
  const pinOrder = (groups: typeof projectGroups) => {
    const ordered = [...groups];
    ordered.sort((a, b) => Number(isProjectPinned(groupPinRoot(b))) - Number(isProjectPinned(groupPinRoot(a))));
    return ordered;
  };
  const orderedInterconnected = pinOrder(interconnectedProjectGroups);
  const orderedLocal = pinOrder(localProjectGroups);
  const projectNameOf = (session: SessionInfo) => {
    const root = session.projectRoot ?? session.cwd;
    if (!root) return undefined;
    const group = projectGroups.find(
      (candidate) =>
        worktreePathsEqual(candidate.projectRoot, root) ||
        candidate.project?.roots.some((entry) => worktreePathsEqual(entry.path, root)),
    );
    return (
      group?.project?.name ??
      root
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop()
    );
  };

  return (
    <div
      className="session-sidebar-shell"
      style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}
    >
      {dialog}
      <CreateProjectDialog
        open={createProjectOpen || editingProject !== null}
        initialPath={initialProjectPath}
        editingProject={editingProject}
        onClose={() => {
          setCreateProjectOpen(false);
          setEditingProject(null);
        }}
        selectDirectories={async () => (await window.piBridge?.selectDirectories()) ?? null}
        validateRoots={async (paths) => call("projects.validateRoots", { paths })}
        hosts={projectHosts}
        onRefreshHosts={loadProjectHosts}
        loadRemoteRoots={loadProjectHostRoots}
        onCreate={async (request) => {
          const project = await onCreateProject(request);
          setHiddenProjects((previous) => {
            const next = new Set(previous);
            next.delete(project.id);
            return next;
          });
          onSelectProject(project);
          setSelectedCwd(localPrimaryProjectPath(project) || null);
          setCreateProjectOpen(false);
        }}
        onUpdate={async (request) => {
          const updated = onUpdateProject ? await onUpdateProject(request) : await call("projects.update", request);
          if (selectedProjectId === updated.id) {
            onSelectProject(updated);
            setSelectedCwd(localPrimaryProjectPath(updated) || null);
          }
          setEditingProject(null);
        }}
      />
      {projectError && (
        <div role="alert" style={{ padding: 8, color: "var(--text-dim)" }}>
          {t("projectsLoadFailed", "Could not load projects")}: {projectError}
          <Button onClick={() => void onRetryProjects()}>{t("retry", "Retry")}</Button>
        </div>
      )}
      {/* Header */}
      <div
        className="session-sidebar-header"
        style={{
          padding: "16px 16px 12px",
          borderBottom: "1px solid var(--border)",
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <PiAgentTitle />
          <Button
            onClick={() => loadSessions(false)}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 32,
              height: 32,
              borderRadius: 7,
              padding: 0,
              flexShrink: 0,
              // Refresh-complete flash keeps its own success palette.
              ...(sessionRefreshDone
                ? {
                    background: "color-mix(in srgb, var(--success) 18%, transparent)",
                    border: "1px solid color-mix(in srgb, var(--success) 40%, transparent)",
                    color: "var(--success)",
                    transition: "background 0.3s, color 0.3s, border-color 0.3s",
                  }
                : {}),
            }}
            title={t("refresh", "Refresh")}
          >
            {sessionRefreshDone ? (
              <Check size={15} strokeWidth={2.5} color="var(--success)" />
            ) : (
              <RotateCcw size={15} />
            )}
          </Button>
        </div>

        {aggregated ? (
          /* Aggregated mode: the project groups already show every project, so
             the primary action becomes opening one — including projects that
             have no sessions yet and therefore no group. */
          <ProjectPicker
            compact
            selectedCwd={selectedCwd}
            selectedProject={selectedProject}
            homeDir={homeDir}
            allSessions={allSessions}
            projects={projects}
            selectedProjectId={selectedProjectId}
            onSelectProject={(project) => {
              onSelectProject(project);
              setSelectedCwd(localPrimaryProjectPath(project) || null);
            }}
            onCreateProject={openCreateProject}
            restoringInitialSession={Boolean(initialSessionId && !restoredRef.current)}
            setSelectedCwd={setSelectedCwd}
          />
        ) : (
          <>
            <Button
              onClick={handleNewSession}
              disabled={!selectedCwd || !projectsReady}
              variant="primary"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                width: "100%",
                padding: "8px 10px",
                borderRadius: 7,
                fontSize: 12.5,
                fontWeight: 600,
                fontFamily: "var(--font-mono)",
                flexShrink: 0,
              }}
              title={
                selectedCwd
                  ? `${t("newSessionIn", "New session in selected project")}: ${selectedCwd}`
                  : t("selectProjectFirst", "Select a project first")
              }
            >
              <span style={{ fontSize: 14, lineHeight: 1 }}>+</span>
              {t("newSession", "new session")}
            </Button>
            <ProjectPicker
              selectedCwd={selectedCwd}
              selectedProject={selectedProject}
              homeDir={homeDir}
              allSessions={allSessions}
              projects={projects}
              selectedProjectId={selectedProjectId}
              onSelectProject={(project) => {
                onSelectProject(project);
                setSelectedCwd(localPrimaryProjectPath(project) || null);
              }}
              onCreateProject={openCreateProject}
              restoringInitialSession={Boolean(initialSessionId && !restoredRef.current)}
              setSelectedCwd={setSelectedCwd}
            />
          </>
        )}
      </div>

      {/* Session list */}
      <nav
        aria-label={t("sessions", "Sessions")}
        style={{ flex: "1 1 auto", overflowY: "auto", padding: "0", minHeight: 80 }}
      >
        <div style={{ padding: "10px 10px 6px" }}>
          <div
            style={{
              padding: "0 4px 7px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              fontFamily: "var(--font-mono)",
              fontSize: 12,
              color: "var(--text-dim)",
              letterSpacing: "0.5px",
              textTransform: "uppercase",
            }}
          >
            <span>{t("sessions", "Sessions")}</span>
            {bulkSelecting ? (
              <Button
                onClick={toggleBulkSelectAll}
                pressed={bulkSelectedIds.size > 0 && bulkSelectedIds.size === filteredSessions.length}
                title={t("bulkSelectAll", "Select all")}
                aria-label={t("bulkSelectAll", "Select all")}
                variant="ghost"
                size="sm"
                style={{
                  fontSize: 11,
                  padding: "0 8px",
                  textTransform: "none",
                  letterSpacing: "normal",
                }}
              >
                {t("bulkSelectAll", "Select all")}
              </Button>
            ) : (
              <span
                aria-label={t("sessionCount", "{count} sessions").replace("{count}", String(filteredSessions.length))}
              >
                {filteredSessions.length}
              </span>
            )}
          </div>
          <div style={{ position: "relative" }}>
            <Search
              size={14}
              aria-hidden="true"
              style={{
                position: "absolute",
                left: 10,
                top: "50%",
                transform: "translateY(-50%)",
                color: "var(--text-dim)",
                pointerEvents: "none",
              }}
            />
            {!bulkSelecting && filteredSessions.length > 0 && (
              <Button
                onClick={() => {
                  setBulkSelecting(true);
                  setBulkSelectedIds(new Set());
                }}
                title={t("bulkManageSessions", "Manage sessions in bulk")}
                aria-label={t("bulkManageSessions", "Manage sessions in bulk")}
                variant="ghost"
                style={{
                  position: "absolute",
                  top: 1,
                  // Clear-search button sits at the right edge when a filter is active.
                  right: sessionFilter ? 33 : 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 32,
                  height: 32,
                  borderRadius: 7,
                  padding: 0,
                }}
              >
                <ListChecks size={15} aria-hidden="true" />
              </Button>
            )}
            <Input
              type="search"
              maxLength={256}
              value={sessionFilter}
              onChange={(event) => setSessionFilter(event.target.value)}
              placeholder={t("sessionSearchMetadata", "Title, project name, first message, path, branch or ID")}
              aria-label={t("searchSessions", "Search sessions")}
              aria-description={t("sessionSearchMetadata", "Title, project name, first message, path, branch or ID")}
              style={{
                width: "100%",
                height: 34,
                padding: "0 30px 0 32px",
                borderRadius: 8,
                background: "var(--bg-panel)",
                fontSize: 13,
                outline: "none",
              }}
            />
            {sessionFilter && (
              <Button
                type="button"
                onClick={() => setSessionFilter("")}
                title={t("clearSessionSearch", "Clear session search")}
                aria-label={t("clearSessionSearch", "Clear session search")}
                variant="ghost"
                style={{
                  position: "absolute",
                  top: 1,
                  right: 1,
                  width: 32,
                  height: 32,
                  borderRadius: 7,
                  fontSize: 18,
                  lineHeight: 1,
                }}
              >
                ×
              </Button>
            )}
          </div>
          <div className="session-search-scope" role="group" aria-label={t("sessionSearchScopeLabel", "Search scope")}>
            <Button
              variant="ghost"
              size="sm"
              className="session-search-scope-button"
              data-search-scope="false"
              pressed={!searchBody}
              onClick={() => setSearchBody(false)}
            >
              <Search size={12} strokeWidth={1.7} aria-hidden="true" />
              {t("sessionSearchScopeDefault", "Default scope")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="session-search-scope-button"
              data-search-scope="true"
              pressed={searchBody}
              onClick={() => setSearchBody(true)}
              title={t("sessionSearchIncludeBody", "Include message text")}
            >
              <FileText size={12} strokeWidth={1.7} aria-hidden="true" />
              {t("sessionSearchScopeBody", "Include message text")}
            </Button>
          </div>
          <div className="session-search-status" data-active={searchBody} role="status">
            <Search size={12} strokeWidth={1.7} aria-hidden="true" />
            <span>{searchStatus}</span>
          </div>
          {bodySearch.pending && <span role="status">{t("searching", "Searching…")}</span>}
          {bodySearch.incomplete && (
            <span role="status">{t("sessionSearchIncomplete", "Some conversations could not be searched.")}</span>
          )}
        </div>
        {loading && (
          <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 12 }}>
            {t("loading", "Loading…")}
          </div>
        )}
        {error && <div style={{ padding: "12px 14px", color: "var(--danger)", fontSize: 12 }}>{error}</div>}
        {!loading &&
          !error &&
          !bodySearch.pending &&
          !bodySearch.incomplete &&
          filteredSessions.length === 0 &&
          searchMatchingProjectIds.size === 0 && (
            <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 13 }}>
              {sessionFilter.trim()
                ? t("noMatchingSessions", "No matching sessions")
                : t("noSessionsFound", "No sessions found")}
            </div>
          )}
        {pinnedSessions.length > 0 && !sessionFilter.trim() && !bulkSelecting && (
          <section
            aria-labelledby="pinned-sessions-heading"
            style={{ padding: "0 6px 6px", display: "flex", flexDirection: "column", gap: 2 }}
          >
            <div
              id="pinned-sessions-heading"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                height: 30,
                margin: "0 4px",
                padding: "0 6px",
                color: "var(--text-dim)",
                fontSize: 12,
                fontWeight: 650,
                fontFamily: "var(--font-mono)",
                letterSpacing: "0.5px",
                textTransform: "uppercase",
              }}
            >
              <Pin size={11} aria-hidden="true" />
              {t("pinnedSessions", "Pinned")}
            </div>
            <div role="list" style={{ display: "flex", flexDirection: "column" }}>
              {buildSessionTree(pinnedSessions).map((node) => (
                <SessionTreeItem
                  key={node.session.id}
                  node={node}
                  selectedSessionId={selectedSessionId}
                  snippets={bodySearch.matches}
                  waitingSessionIds={waitingSessionIds}
                  runningSessionIds={runningSessionIds}
                  unreadSessionIds={unreadSessionIds}
                  hostLabels={peerHostLabels}
                  onSelectSession={handleSelectSessionFromList}
                  onRenamed={sessionList.refreshIfDisconnected}
                  onSessionDeleted={(id) => {
                    sessionList.applyChange({ cwd: null, sessionId: id, deleted: true });
                    refreshMirrorSessions();
                  }}
                  pinnedSessionIds={pinnedSessionIds}
                  onTogglePinned={toggleSessionPinned}
                  contextLabelOf={projectNameOf}
                  depth={0}
                />
              ))}
            </div>
          </section>
        )}
        <div style={{ padding: "0 6px 10px", display: "flex", flexDirection: "column", gap: 4 }}>
          {aggregated
            ? (() => {
                const renderGroup = (group: (typeof projectGroups)[number]) => {
                  const executionCwd = group.project ? localPrimaryProjectPath(group.project) : group.projectRoot;
                  // Groups are keyed by project root, but activation below
                  // compares projectIds — a session with a missing/null
                  // projectId (older sessions, root-grouped fallbacks)
                  // displays in this group yet never activates it. A group
                  // holding the currently open session always counts active.
                  const containsSelectedSession = (nodes: typeof group.nodes): boolean =>
                    nodes.some(
                      (node) => node.session.id === selectedSessionId || containsSelectedSession(node.children),
                    );
                  return (
                    <ProjectSessionGroup
                      key={group.key}
                      projectRoot={group.projectRoot}
                      projectKey={group.key}
                      projectId={group.projectId}
                      projectName={group.project?.name}
                      rootCount={group.project?.roots.length}
                      shared={group.project ? projectIsShared(group.project) : undefined}
                      remoteOnly={group.project ? projectIsRemoteOnly(group.project) : undefined}
                      remoteHosts={
                        group.project
                          ? [
                              ...new Set(
                                group.project.roots
                                  .map((root) => root.hostId)
                                  .filter((hostId): hostId is string => Boolean(hostId)),
                              ),
                            ].flatMap((hostId) => {
                              const presence = peerPresence.get(hostId);
                              return presence ? [{ hostId, label: presence.label, state: presence.state }] : [];
                            })
                          : undefined
                      }
                      hostLabels={peerHostLabels}
                      peerRunning={group.projectId ? peerActivity.get(group.projectId) : undefined}
                      homeDir={homeDir}
                      nodes={group.nodes}
                      sessionCount={group.sessionCount}
                      runningCount={group.runningCount}
                      unreadCount={group.unreadCount}
                      isActive={
                        containsSelectedSession(group.nodes) ||
                        (group.projectId
                          ? group.projectId === selectedProjectId
                          : !selectedProjectId &&
                            selectedProject !== null &&
                            worktreePathsEqual(group.projectRoot, selectedProject))
                      }
                      collapsed={group.collapsed}
                      selectedSessionId={selectedSessionId}
                      runningSessionIds={runningSessionIds}
                      unreadSessionIds={unreadSessionIds}
                      snippets={bodySearch.matches}
                      onToggleCollapse={() => toggleProjectGroupCollapse(group.key)}
                      onActivateProject={() => {
                        if (group.project) onSelectProject(group.project);
                        setSelectedCwd(executionCwd || null);
                      }}
                      onNewSessionInProject={() => {
                        if (executionCwd) handleNewSessionInProject(executionCwd, group.projectId);
                      }}
                      onEditProject={
                        group.project
                          ? () => {
                              void loadProjectHosts();
                              setEditingProject(group.project!);
                            }
                          : undefined
                      }
                      onRemoveProject={() => handleRemoveProject(group.projectRoot, group.projectId)}
                      removing={
                        removingProjectRoot !== null && worktreePathsEqual(removingProjectRoot, group.projectRoot)
                      }
                      onSelectSession={handleSelectSessionFromList}
                      onRenamed={sessionList.refreshIfDisconnected}
                      onSessionDeleted={(id) => {
                        sessionList.applyChange({ cwd: null, sessionId: id, deleted: true });
                        refreshMirrorSessions();
                      }}
                      selectionMode={bulkSelecting}
                      selectedForBulkIds={bulkSelectedIds}
                      onToggleBulkSelection={toggleBulkSelection}
                      pinned={isProjectPinned(groupPinRoot(group))}
                      onToggleProjectPinned={() => toggleProjectPinned(groupPinRoot(group))}
                      pinnedSessionIds={pinnedSessionIds}
                      onToggleSessionPinned={toggleSessionPinned}
                    />
                  );
                };
                if (orderedInterconnected.length === 0) {
                  return pinOrder(projectGroups).map(renderGroup);
                }
                const sections: Array<{
                  id: "interconnected" | "local";
                  label: string;
                  groups: (typeof projectGroups)[number][];
                }> = [
                  ...(orderedInterconnected.length > 0
                    ? [
                        {
                          id: "interconnected" as const,
                          label: t("projectGroupInterconnected", "Linked projects"),
                          groups: orderedInterconnected,
                        },
                      ]
                    : []),
                  ...(orderedLocal.length > 0
                    ? [
                        {
                          id: "local" as const,
                          label: t("projectGroupLocal", "Local projects"),
                          groups: orderedLocal,
                        },
                      ]
                    : []),
                ];
                return sections.map((section) => {
                  const collapsed = collapsedProjectSections[section.id];
                  return (
                    <section key={section.id} data-project-section={section.id} style={{ marginTop: 2 }}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-expanded={!collapsed}
                        onClick={() =>
                          setCollapsedProjectSections((prev) => ({ ...prev, [section.id]: !prev[section.id] }))
                        }
                        style={{
                          width: "100%",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "flex-start",
                          gap: 5,
                          minHeight: 24,
                          padding: "4px 8px 3px",
                          fontSize: 11,
                          fontWeight: 650,
                          color: "var(--text-dim)",
                        }}
                      >
                        <ChevronDown
                          size={12}
                          aria-hidden="true"
                          style={{
                            transform: collapsed ? "rotate(-90deg)" : "none",
                            transition: "transform 120ms ease",
                          }}
                        />
                        <span>{section.label}</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10 }}>{section.groups.length}</span>
                      </Button>
                      {!collapsed && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          {section.groups.map(renderGroup)}
                        </div>
                      )}
                    </section>
                  );
                });
              })()
            : sessionGroups.map(
                (group) =>
                  group.nodes.length > 0 && (
                    <section key={group.id} aria-labelledby={`session-group-${group.id}`}>
                      <div
                        id={`session-group-${group.id}`}
                        style={{
                          padding: "7px 8px 4px",
                          color: "var(--text-dim)",
                          fontSize: 12,
                          fontWeight: 650,
                        }}
                      >
                        {group.label}
                      </div>
                      <div role="list" style={{ display: "flex", flexDirection: "column" }}>
                        {group.nodes.map((node) => (
                          <SessionTreeItem
                            key={node.session.id}
                            node={node}
                            selectedSessionId={selectedSessionId}
                            snippets={bodySearch.matches}
                            waitingSessionIds={waitingSessionIds}
                            runningSessionIds={runningSessionIds}
                            unreadSessionIds={unreadSessionIds}
                            hostLabels={peerHostLabels}
                            onSelectSession={handleSelectSessionFromList}
                            onRenamed={sessionList.refreshIfDisconnected}
                            onSessionDeleted={(id) => {
                              sessionList.applyChange({ cwd: null, sessionId: id, deleted: true });
                              refreshMirrorSessions();
                            }}
                            selectionMode={bulkSelecting}
                            selectedForBulkIds={bulkSelectedIds}
                            onToggleBulkSelection={toggleBulkSelection}
                            pinnedSessionIds={pinnedSessionIds}
                            onTogglePinned={toggleSessionPinned}
                            depth={0}
                          />
                        ))}
                      </div>
                    </section>
                  ),
              )}
        </div>
      </nav>

      {bulkSelecting && (
        <div
          role="toolbar"
          aria-label={t("bulkManageToolbar", "Bulk session management")}
          style={{
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "10px 12px",
            borderTop: "1px solid var(--border)",
            background: "var(--bg-panel)",
          }}
        >
          <span
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 12,
              color: "var(--text-muted)",
              fontFamily: "var(--font-mono)",
            }}
            aria-live="polite"
          >
            {t("bulkSelectedCount", "{count} selected").replace("{count}", String(bulkSelectedIds.size))}
          </span>
          <Button
            onClick={() => void handleBulkDelete()}
            disabled={bulkSelectedIds.size === 0 || bulkDeleting}
            variant="danger"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 5,
              padding: "0 12px",
              whiteSpace: "nowrap",
            }}
          >
            <Trash2 size={13} aria-hidden="true" />
            {bulkDeleting
              ? t("bulkDeleting", "Deleting…")
              : t("bulkDeleteSelected", "Delete ({count})").replace("{count}", String(bulkSelectedIds.size))}
          </Button>
          <Button onClick={exitBulkMode} disabled={bulkDeleting} style={{ whiteSpace: "nowrap" }}>
            {t("bulkDone", "Done")}
          </Button>
        </div>
      )}
    </div>
  );
}
