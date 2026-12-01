import { useCallback, useEffect, useState } from "react";
import { call } from "@/lib/api-client";
import { KNOWN_PROJECTS_STORAGE_KEY, loadKnownProjectRoots } from "@/lib/known-projects";
import type { CreateProjectRequest, DesktopProject } from "../../contract/project-types";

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
  const create = useCallback(async (request: CreateProjectRequest) => {
    const project = await call("projects.create", request);
    setProjects((previous) => [project, ...previous.filter((item) => item.id !== project.id)]);
    return project;
  }, []);
  return { projects, ready, error, refresh, create };
}
