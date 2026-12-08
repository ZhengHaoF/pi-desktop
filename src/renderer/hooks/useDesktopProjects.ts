import { useCallback, useEffect, useState } from "react";
import { call, subscribeProjectsChanged } from "@/lib/api-client";
import { KNOWN_PROJECTS_STORAGE_KEY, loadKnownProjectRoots } from "@/lib/known-projects";
import type { CreateProjectRequest, DesktopProject, UpdateProjectRequest } from "../../contract/project-types";

export function useDesktopProjects() {
  const [projects, setProjects] = useState<DesktopProject[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const paths = loadKnownProjectRoots(localStorage);
      if (paths.length) await call("projects.importLegacy", { paths });
      const next = await call("projects.list");
      // Keep the old cache intact on any import/list failure so the next attempt can retry.
      if (paths.length) localStorage.removeItem(KNOWN_PROJECTS_STORAGE_KEY);
      setProjects(next);
      setReady(true);
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  // Replicas pushed by a paired host (or a project created on another window)
  // arrive as events; the list is small, so a full refresh is the simplest
  // correct reaction to a partial invalidation.
  useEffect(() => {
    let off: (() => void) | null = null;
    let disposed = false;
    void subscribeProjectsChanged(() => {
      if (!disposed) void refresh();
    })
      .then((unsubscribe) => {
        if (disposed) unsubscribe();
        else off = unsubscribe;
      })
      .catch(() => {
        /* host not ready yet: the initial refresh covers the current list */
      });
    return () => {
      disposed = true;
      off?.();
    };
  }, [refresh]);
  const create = useCallback(async (request: CreateProjectRequest) => {
    const project = await call("projects.create", request);
    setProjects((previous) => [project, ...previous.filter((item) => item.id !== project.id)]);
    return project;
  }, []);
  const update = useCallback(async (request: UpdateProjectRequest) => {
    const project = await call("projects.update", request);
    setProjects((previous) => previous.map((item) => (item.id === project.id ? project : item)));
    return project;
  }, []);
  const remove = useCallback(async (projectId: string) => {
    const result = await call("projects.delete", { projectId });
    if (result.deleted) {
      setProjects((previous) => previous.filter((item) => item.id !== projectId));
    }
    return result;
  }, []);
  return { projects, ready, error, refresh, create, update, remove };
}
