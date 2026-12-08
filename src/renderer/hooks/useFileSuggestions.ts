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
import { projectIsRemoteOnly, type ProjectRoot } from "../../contract/project-types";

/** Owns candidate reads and cache; the composer owns caret and menu interaction. */
export function useFileSuggestions(
  cwd: string | null | undefined,
  atQuery: AtQueryMatch | null,
  projectRoots?: ProjectRoot[],
) {
  const rootKey = JSON.stringify(projectRoots?.map((root) => ({ path: root.path, hostId: root.hostId })) ?? []);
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

  const remoteOnly = Boolean(projectRoots && projectIsRemoteOnly({ roots: projectRoots }));

  useEffect(() => {
    const parsedRoots = JSON.parse(rootKey) as Array<{ path: string; hostId?: string }>;
    if (atTokenKey === null || atQueryText === null || (!cwd && !(remoteOnly && parsedRoots.length > 0))) {
      fileSuggestionRequestRef.current.cancel();
      setAtSuggestionState(null);
      return;
    }
    const fetchCwd = cwd ?? "";
    const query = atQueryText;
    const tokenKey = atTokenKey;
    const state = { cwd: fetchCwd, rootKey, tokenKey, query };
    const platform = window.piBridge?.platform ?? "linux";
    const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
    const compareRoot = (value: string, isRemote: boolean) => {
      const normalized = normalize(value);
      if (isRemote) {
        return /^[a-zA-Z]:\//.test(normalized) ? normalized.toLocaleLowerCase("en-US") : normalized;
      }
      return platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
    };

    const rawSearchRoots: Array<{ path: string; hostId?: string }> = remoteOnly
      ? parsedRoots
      : [...(fetchCwd ? [{ path: fetchCwd }] : []), ...parsedRoots];
    const searchRoots = rawSearchRoots.filter(
      (root, index, roots) =>
        roots.findIndex(
          (candidate) =>
            (candidate.hostId ?? "") === (root.hostId ?? "") &&
            compareRoot(candidate.path, Boolean(candidate.hostId)) === compareRoot(root.path, Boolean(root.hostId)),
        ) === index,
    );
    if (searchRoots.length === 0) {
      fileSuggestionRequestRef.current.cancel();
      setAtSuggestionState(null);
      return;
    }

    const multiRoot = searchRoots.length > 1;
    const hostMatch = /^\[([^\]]+)\](.*)$/.exec(query);
    const filterHostId = hostMatch?.[1];
    const innerQuery = hostMatch ? hostMatch[2] : query;
    const normalizedQuery = innerQuery.replace(/\\/g, "/");
    const absoluteQuery = /^(?:\/|[a-zA-Z]:\/)/.test(normalizedQuery);
    const searches = searchRoots.flatMap((root) => {
      if (filterHostId && root.hostId !== filterHostId) return [];
      if (absoluteQuery && (multiRoot || filterHostId)) {
        const rootPath = normalize(root.path);
        const comparableQuery = compareRoot(normalizedQuery, Boolean(root.hostId));
        const comparableRoot = compareRoot(root.path, Boolean(root.hostId));
        if (comparableQuery !== comparableRoot && !comparableQuery.startsWith(`${comparableRoot}/`)) return [];
        return [
          { root: root.path, hostId: root.hostId, query: normalizedQuery.slice(rootPath.length).replace(/^\//, "") },
        ];
      }
      return [{ root: root.path, hostId: root.hostId, query: normalizedQuery }];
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
              const data = search.hostId
                ? await fileIndex(search.root, search.query, search.hostId)
                : await fileIndex(search.root, search.query);
              return { search, data };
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
              const sameHostRoots = searchRoots.filter((root) => (root.hostId ?? "") === (search.hostId ?? ""));
              const duplicateName =
                sameHostRoots.filter((root) => normalize(root.path).split("/").pop() === basename).length > 1;
              const label = duplicateName ? rootPath : basename;
              const qualifyPath = (relativeEntryPath: string) =>
                search.hostId
                  ? `[${search.hostId}]${rootPath}/${relativeEntryPath}`
                  : `${rootPath}/${relativeEntryPath}`;
              const displayFor = (relativeEntryPath: string) => {
                if (search.hostId) {
                  return sameHostRoots.length > 1
                    ? `[${search.hostId}] ${label}/${relativeEntryPath}`
                    : `[${search.hostId}] ${relativeEntryPath}`;
                }
                return `${label}/${relativeEntryPath}`;
              };
              for (const entry of snapshot.matches) {
                const qualified = qualifyPath(entry.path);
                const identity = `${search.hostId ?? ""}\0${compareRoot(qualified, Boolean(search.hostId))}\0${entry.isDir}`;
                if (seen.has(identity)) continue;
                seen.add(identity);
                matches.push(
                  multiRoot || Boolean(search.hostId)
                    ? { ...entry, path: qualified, displayPath: displayFor(entry.path) }
                    : entry,
                );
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
  }, [atTokenKey, atQueryText, cwd, remoteOnly, rootKey]);

  const suggestionStateInUse =
    atSuggestionState !== null &&
    atSuggestionState.cwd === (cwd ?? "") &&
    atSuggestionState.rootKey === rootKey &&
    atSuggestionState.tokenKey === atTokenKey;
  const activeSuggestionState = suggestionStateInUse ? atSuggestionState : null;
  const atMatches: FileIndexEntry[] = useMemo(() => activeSuggestionState?.matches ?? [], [activeSuggestionState]);

  return { tokenKey: atTokenKey, state: activeSuggestionState, matches: atMatches };
}
