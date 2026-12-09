import { useCallback, useEffect, useMemo, useState } from "react";
import type { SessionInfo } from "@/lib/types";

const PINNED_SESSIONS_KEY = "pi-desktop:pinnedSessions";
const PINNED_PROJECTS_KEY = "pi-desktop:pinnedProjects";

function loadStoredStrings(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function saveStoredStrings(key: string, values: readonly string[]) {
  try {
    window.localStorage.setItem(key, JSON.stringify(values));
  } catch {
    // Storage may be full or disabled; pinning then only lasts for this session.
  }
}

function toggleIn<T>(items: readonly T[], item: T): T[] {
  return items.includes(item) ? items.filter((value) => value !== item) : [...items, item];
}

/** Strip a trailing separator so "C:\repo\" and "C:\repo" pin the same project. */
function normalizePinnedRoot(root: string): string {
  return root.replace(/[\\/]+$/, "") || root;
}

/**
 * Pinned sessions and projects, persisted in localStorage. Pinned sessions are
 * listed in a dedicated cross-project section at the top of the sidebar; pinned
 * projects sort before the others. Session ids that no longer resolve to a
 * known session are pruned so the stored list cannot grow without bound.
 */
export function usePinnedSidebarItems(allSessions: readonly SessionInfo[]) {
  const [pinnedSessionIds, setPinnedSessionIds] = useState<Set<string>>(
    () => new Set(loadStoredStrings(PINNED_SESSIONS_KEY)),
  );
  const [pinnedProjectRoots, setPinnedProjectRoots] = useState<string[]>(() =>
    loadStoredStrings(PINNED_PROJECTS_KEY).map(normalizePinnedRoot),
  );

  useEffect(() => {
    saveStoredStrings(PINNED_SESSIONS_KEY, [...pinnedSessionIds]);
  }, [pinnedSessionIds]);

  useEffect(() => {
    saveStoredStrings(PINNED_PROJECTS_KEY, pinnedProjectRoots);
  }, [pinnedProjectRoots]);

  // Drop pins that no longer match a session, but keep them while the list is
  // still loading so a slow first load does not silently unpin everything.
  useEffect(() => {
    if (allSessions.length === 0) return;
    setPinnedSessionIds((previous) => {
      const known = new Set(allSessions.map((session) => session.id));
      const pruned = new Set([...previous].filter((id) => known.has(id)));
      return pruned.size === previous.size ? previous : pruned;
    });
  }, [allSessions]);

  const toggleSessionPinned = useCallback((id: string) => {
    setPinnedSessionIds((previous) => new Set(toggleIn([...previous], id)));
  }, []);

  const toggleProjectPinned = useCallback((rawRoot: string) => {
    const root = normalizePinnedRoot(rawRoot);
    setPinnedProjectRoots((previous) => toggleIn(previous, root));
  }, []);

  const pinnedSessions = useMemo(
    () => allSessions.filter((session) => pinnedSessionIds.has(session.id)),
    [allSessions, pinnedSessionIds],
  );

  const pinnedProjectKeys = useMemo(
    () => new Set(pinnedProjectRoots.map((root) => normalizePinnedRoot(root).toLowerCase())),
    [pinnedProjectRoots],
  );

  const isProjectPinned = useCallback(
    (root: string | null | undefined) =>
      root ? pinnedProjectKeys.has(normalizePinnedRoot(root).toLowerCase()) : false,
    [pinnedProjectKeys],
  );

  return {
    pinnedSessionIds,
    pinnedSessions,
    toggleSessionPinned,
    isProjectPinned,
    toggleProjectPinned,
  };
}
