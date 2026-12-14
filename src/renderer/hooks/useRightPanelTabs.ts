import { useEffect, useRef, type Dispatch } from "react";
import { PANEL_HOME_TAB_ID, type FileTab, type FileTabAction, type FileTabState } from "@/lib/file-tab-state";
import { readProjectPanelTabs, writeProjectPanelTabs } from "@/lib/panel-project-tabs";
import { normalizeWorktreePathForComparison } from "@shared/worktree-path";

const RIGHT_PANEL_TOOLS_STORAGE_KEY = "pi-desktop:rightPanelTools";
const RIGHT_PANEL_KNOWN_TOOLS_STORAGE_KEY = "pi-desktop:rightPanelKnownTools";
const PREVIOUS_BUILTIN_TOOL_IDS = new Set(["explorer", "browser", "processes", "herdr-terminal"]);

function loadOpenTools<T extends string>(toolIds: readonly T[]): T[] {
  try {
    const raw = window.localStorage.getItem(RIGHT_PANEL_TOOLS_STORAGE_KEY);
    if (raw === null) {
      window.localStorage.setItem(RIGHT_PANEL_KNOWN_TOOLS_STORAGE_KEY, JSON.stringify(toolIds));
      return [...toolIds];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...toolIds];
    const open = toolIds.filter((id) => parsed.includes(id)).sort((a, b) => parsed.indexOf(a) - parsed.indexOf(b));
    const knownRaw = window.localStorage.getItem(RIGHT_PANEL_KNOWN_TOOLS_STORAGE_KEY);
    const known = knownRaw ? JSON.parse(knownRaw) : null;
    const knownSet = Array.isArray(known) ? new Set(known) : PREVIOUS_BUILTIN_TOOL_IDS;
    const newlyIntroduced = toolIds.filter((id) => !knownSet.has(id) && !open.includes(id));
    if (newlyIntroduced.length > 0 || !Array.isArray(known)) {
      window.localStorage.setItem(RIGHT_PANEL_KNOWN_TOOLS_STORAGE_KEY, JSON.stringify(toolIds));
    }
    return newlyIntroduced.length > 0 ? [...open, ...newlyIntroduced] : open;
  } catch {
    return [...toolIds];
  }
}

/**
 * Initial right-panel tab state (for `useReducer`): the open tool tabs and
 * their order are remembered across launches; all tools open on first launch.
 */
export function initialRightPanelTabState<T extends string>(toolIds: readonly T[]): FileTabState {
  const tools = loadOpenTools(toolIds);
  return { tools, tabs: [], activeTabId: tools[0] ?? PANEL_HOME_TAB_ID };
}

/** Remember which tool tabs are open, in order. */
export function usePersistedRightPanelTools(tools: readonly string[]) {
  useEffect(() => {
    try {
      window.localStorage.setItem(RIGHT_PANEL_TOOLS_STORAGE_KEY, JSON.stringify(tools));
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }, [tools]);
}

/**
 * Moving to another directory selects Explorer; moving to another project also
 * restores that project's file tabs and selected tab (worktrees share their
 * repo's tabs), so the restored selection wins over Explorer.
 */
export function useProjectPanelTabs({
  dispatch,
  fileTabs,
  activeTabId,
  activeCwd,
  activeProjectRoot,
  explorerTabId,
  selectExplorerOnCwdChange,
}: {
  dispatch: Dispatch<FileTabAction>;
  fileTabs: FileTab[];
  activeTabId: string;
  activeCwd: string | null;
  activeProjectRoot: string | null;
  explorerTabId: string;
  selectExplorerOnCwdChange: boolean;
}) {
  useEffect(() => {
    if (!activeCwd || !selectExplorerOnCwdChange) return;
    dispatch({ type: "select", tabId: explorerTabId });
  }, [activeCwd, dispatch, explorerTabId, selectExplorerOnCwdChange]);

  const projectKey = activeProjectRoot ? normalizeWorktreePathForComparison(activeProjectRoot) : null;
  const restoredKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!projectKey || projectKey === restoredKeyRef.current) return;
    restoredKeyRef.current = projectKey;
    let saved: ReturnType<typeof readProjectPanelTabs>[string] | undefined;
    try {
      saved = readProjectPanelTabs(window.localStorage)[projectKey];
    } catch {
      saved = undefined;
    }
    dispatch({
      type: "restoreFiles",
      tabs: saved?.tabs ?? [],
      activeTabId: saved?.activeTabId ?? null,
      fallbackTabId: explorerTabId,
    });
  }, [projectKey, dispatch, explorerTabId]);

  useEffect(() => {
    const key = restoredKeyRef.current;
    if (!key) return;
    try {
      writeProjectPanelTabs(window.localStorage, key, fileTabs, activeTabId);
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }, [fileTabs, activeTabId]);
}
