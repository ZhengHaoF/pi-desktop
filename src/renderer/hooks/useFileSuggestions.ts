import { useEffect, useMemo, useRef, useState } from "react";
import { fileIndex } from "@/lib/api-client";
import { LatestAbortableRequest } from "@/lib/latest-abortable-request";
import { AT_RESULT_LIMIT, type AtQueryMatch, type FileIndexEntry } from "@/lib/file-fuzzy";
import {
  FileSuggestionLruCache,
  fileSuggestionCacheKey,
  projectFileSuggestionResponse,
  type FileSuggestionDegradedReason,
} from "@/lib/file-suggestion-client";
import type { ProjectRoot } from "../../contract/project-types";

/** Owns candidate reads and cache; the composer owns caret and menu interaction. */
export function useFileSuggestions(
  cwd: string | null | undefined,
  atQuery: AtQueryMatch | null,
  projectRoots?: ProjectRoot[],
) {
  const rootKey = JSON.stringify(projectRoots?.map((root) => root.path) ?? []);
  const [atSuggestionState, setAtSuggestionState] = useState<{
    cwd: string;
    rootKey: string;
    tokenKey: string;
    query: string;
    matches: FileIndexEntry[];
    truncated: boolean;
    degradedReason?: FileSuggestionDegradedReason;
    status: "loading" | "ready" | "error";
  } | null>(null);
  const fileSuggestionCacheRef = useRef(new FileSuggestionLruCache());
  const fileSuggestionRequestRef = useRef(new LatestAbortableRequest());
  const atTokenKey = atQuery ? String(atQuery.start) : null;
  const atQueryText = atQuery?.query ?? null;

  useEffect(() => {
    if (atTokenKey === null || atQueryText === null || !cwd) {
      fileSuggestionRequestRef.current.cancel();
      setAtSuggestionState(null);
      return;
    }
    const fetchCwd = cwd;
    const query = atQueryText;
    const tokenKey = atTokenKey;
    const state = { cwd: fetchCwd, rootKey, tokenKey, query };
    const platform = window.piBridge?.platform ?? "linux";
    const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
    const compare = (value: string) => {
      const normalized = normalize(value);
      return platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
    };
    const rootPaths = JSON.parse(rootKey) as string[];
    const searchRoots = [fetchCwd, ...rootPaths].filter(
      (root, index, roots) => roots.findIndex((candidate) => compare(candidate) === compare(root)) === index,
    );
    const multiRoot = searchRoots.length > 1;
    const normalizedQuery = query.replace(/\\/g, "/");
    const absoluteQuery = /^(?:\/|[a-zA-Z]:\/)/.test(normalizedQuery);
    const searches = searchRoots.flatMap((root) => {
      if (!multiRoot || !absoluteQuery) return [{ root, query }];
      const rootPath = normalize(root);
      const comparableQuery = compare(normalizedQuery);
      const comparableRoot = compare(root);
      if (comparableQuery !== comparableRoot && !comparableQuery.startsWith(`${comparableRoot}/`)) return [];
      return [{ root, query: normalizedQuery.slice(rootPath.length).replace(/^\//, "") }];
    });
    const cacheKey = fileSuggestionCacheKey(JSON.stringify(searchRoots), query, platform);
    const cached = fileSuggestionCacheRef.current.get(cacheKey);
    if (cached) {
      setAtSuggestionState({ ...state, ...cached, status: "ready" });
      return;
    }

    setAtSuggestionState({ ...state, matches: [], truncated: false, status: "loading" });
    const requests = fileSuggestionRequestRef.current;
    let generation: number | null = null;
    const timer = setTimeout(
      () => {
        const request = requests.begin();
        generation = request.generation;
        void Promise.all(
          searches.map(async (search) => {
            try {
              return { search, data: await fileIndex(search.root, search.query) };
            } catch {
              return { search, data: null };
            }
          }),
        )
          .then((responses) => {
            if (!requests.isCurrent(request.generation)) return;
            const available = responses.filter((response) => response.data !== null);
            if (responses.length > 0 && available.length === 0) {
              setAtSuggestionState({ ...state, matches: [], truncated: false, status: "error" });
              return;
            }
            const seen = new Set<string>();
            const matches: FileIndexEntry[] = [];
            let truncated = false;
            let degradedReason: FileSuggestionDegradedReason | undefined =
              available.length < responses.length ? "search-failed" : undefined;
            for (const { search, data } of available) {
              const snapshot = projectFileSuggestionResponse(data!, search.query);
              truncated ||= snapshot.truncated;
              degradedReason ??= snapshot.degradedReason;
              const rootPath = normalize(search.root);
              const basename = rootPath.split("/").pop() || rootPath;
              const duplicateName =
                searchRoots.filter((root) => normalize(root).split("/").pop() === basename).length > 1;
              const label = duplicateName ? rootPath : basename;
              for (const entry of snapshot.matches) {
                const absolute = `${rootPath}/${entry.path}`;
                const identity = `${compare(absolute)}\0${entry.isDir}`;
                if (seen.has(identity)) continue;
                seen.add(identity);
                matches.push(multiRoot ? { ...entry, path: absolute, displayPath: `${label}/${entry.path}` } : entry);
              }
            }
            const snapshot = {
              matches: matches.slice(0, AT_RESULT_LIMIT),
              truncated: truncated || matches.length > AT_RESULT_LIMIT,
              ...(degradedReason ? { degradedReason } : {}),
            };
            // Failed roots must be retried rather than hidden by a successful cache entry.
            if (available.length === responses.length) fileSuggestionCacheRef.current.set(cacheKey, snapshot);
            setAtSuggestionState({ ...state, ...snapshot, status: "ready" });
          })
          .catch((error) => {
            if (!requests.isCurrent(request.generation)) return;
            if ((error as { name?: string })?.name === "AbortError") return;
            setAtSuggestionState({ ...state, matches: [], truncated: false, status: "error" });
          })
          .finally(() => requests.finish(request.generation));
      },
      query === "" || query.endsWith("/") ? 0 : 150,
    );
    return () => {
      clearTimeout(timer);
      if (generation !== null) requests.cancel(generation);
    };
  }, [atTokenKey, atQueryText, cwd, rootKey]);

  const suggestionStateInUse =
    atSuggestionState !== null &&
    atSuggestionState.cwd === cwd &&
    atSuggestionState.rootKey === rootKey &&
    atSuggestionState.tokenKey === atTokenKey;
  const activeSuggestionState = suggestionStateInUse ? atSuggestionState : null;
  const atMatches: FileIndexEntry[] = useMemo(() => activeSuggestionState?.matches ?? [], [activeSuggestionState]);

  return { tokenKey: atTokenKey, state: activeSuggestionState, matches: atMatches };
}
