import { useState, useCallback, useEffect, useRef } from "react";
import { getFileIcon, FolderIcon } from "./FileIcons";
import { getRelativeFilePath } from "@/lib/file-paths";
import { useDirectoryListing, useFileExplorer } from "@/hooks/useFileExplorer";
import { usePeerPresence } from "@/hooks/usePeerPresence";
import type { FileNode } from "@/lib/file-explorer-data";
import type { GitStatusResult } from "@shared/api-types";
import type { AppLanguage } from "../../shared/app-language";
import { useI18n } from "@/i18n";
import { AtSign, ChevronRight, Download, LoaderCircle } from "lucide-react";
import { StatusDot } from "@/components/ui/StatusDot";
import { formatNumber } from "@/lib/locale-format";
import { Button } from "@/components/ui/Button";
import { worktreePathsEqual } from "../../shared/worktree-path";

interface Props {
  cwd: string;
  /** Additional project roots shown as sibling tree sections in multi-folder projects. */
  projectRoots?: import("../../contract/project-types").ProjectRoot[];
  /** True when the project has no local folders (remote-only replica). */
  remoteOnly?: boolean;
  onOpenFile: (filePath: string, fileName: string, hostId?: string) => void;
  refreshKey?: number;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
}

function rootStateKey(path: string, hostId?: string): string {
  return `${hostId ?? ""}\0${path}`;
}

function TreeNode({
  node,
  depth,
  cwd,
  hostId,
  hostOffline,
  onOpenFile,
  onAtMention,
  expandedPaths,
  onToggleExpanded,
  refreshKey,
}: {
  node: FileNode;
  depth: number;
  cwd: string;
  hostId?: string;
  hostOffline?: boolean;
  onOpenFile: (filePath: string, fileName: string, hostId?: string) => void;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  expandedPaths: Set<string>;
  onToggleExpanded: (pathKey: string, open: boolean) => void;
  refreshKey?: number;
}) {
  const { t } = useI18n();
  const pathKey = rootStateKey(node.fullPath, hostId);
  const open = expandedPaths.has(pathKey);
  const {
    entries: children,
    loaded,
    stale,
    loading,
  } = useDirectoryListing({ path: node.fullPath, directory: node.isDir, open, revision: refreshKey, hostId, t });
  const [hovered, setHovered] = useState(false);
  const [focusedWithin, setFocusedWithin] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const handleClick = useCallback(() => {
    if (node.isDir) {
      // Offline peers cannot list directories; collapsing cached entries stays allowed.
      if (hostOffline && !open) return;
      const next = !open;
      onToggleExpanded(pathKey, next);
    } else {
      onOpenFile(node.fullPath, node.name, hostId);
    }
  }, [hostId, hostOffline, node.isDir, node.fullPath, node.name, onOpenFile, onToggleExpanded, open, pathKey]);

  return (
    <div>
      <div
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocusedWithin(true)}
        onBlur={(event) => {
          const next = event.relatedTarget as Node | null;
          if (!next || !event.currentTarget.contains(next)) setFocusedWithin(false);
        }}
        style={{
          position: "relative",
          margin: "1px 0",
        }}
      >
        <Button
          type="button"
          onClick={handleClick}
          aria-expanded={node.isDir ? open : undefined}
          aria-label={
            node.isDir
              ? open
                ? t("collapseFolder", "Collapse folder {name}").replace("{name}", node.name)
                : t("expandFolder", "Expand folder {name}").replace("{name}", node.name)
              : t("openFile", "Open file {name}").replace("{name}", node.name)
          }
          title={node.fullPath}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            width: "100%",
            paddingLeft: 8 + depth * 14,
            paddingRight: (hovered || focusedWithin) && onAtMention ? (node.isDir ? 88 : 122) : 8,
            height: 40,
            cursor: "pointer",
            background: hovered || focusedWithin ? "var(--bg-hover)" : "transparent",
            border: "none",
            borderRadius: 6,
            userSelect: "none",
            textAlign: "left",
            transition: "background 0.12s, padding-right 0.12s",
          }}
        >
          {node.isDir && (
            <ChevronRight
              size={10}
              strokeWidth={1.8}
              color="var(--text-dim)"
              style={{ flexShrink: 0, transform: open ? "rotate(90deg)" : "none", transition: "transform 0.1s" }}
            />
          )}
          {!node.isDir && <span style={{ width: 10, flexShrink: 0 }} />}
          <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
            {node.isDir ? <FolderIcon size={14} open={open} /> : getFileIcon(node.name, 14)}
          </span>
          <span
            style={{
              fontSize: 13,
              color: "var(--text)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              flex: 1,
            }}
          >
            {node.name}
          </span>
          {loading && <LoaderCircle size={10} color="var(--text-dim)" className="spin" />}
        </Button>
        {onAtMention && (hovered || focusedWithin) && (
          <Button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const mentionTarget = hostId ? `[${hostId}]${node.fullPath}` : getRelativeFilePath(node.fullPath, cwd);
              onAtMention(mentionTarget, node.isDir);
            }}
            title={t("insertPathIntoChat", "Insert path into chat")}
            style={{
              position: "absolute",
              right: !node.isDir ? 40 : 4,
              top: "50%",
              transform: "translateY(-50%)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 4,
              padding: "0 8px",
              height: 30,
              borderRadius: 4,
              color: "var(--accent)",
              fontSize: 12,
              fontWeight: 600,
              whiteSpace: "nowrap",
            }}
          >
            <AtSign size={11} strokeWidth={2.2} />
            {t("mention", "mention")}
          </Button>
        )}
        {(hovered || focusedWithin) && !node.isDir && (
          <Button
            type="button"
            disabled={downloading}
            onClick={(e) => {
              e.stopPropagation();
              setDownloading(true);
              void import("@/lib/file-blob")
                .then(({ downloadFileViaRpc }) => downloadFileViaRpc(node.fullPath, node.name, null, hostId))
                .catch((error) => console.error("download failed", error))
                .finally(() => setDownloading(false));
            }}
            title={t("downloadFile", "Download file")}
            style={{
              position: "absolute",
              right: 4,
              top: "50%",
              transform: "translateY(-50%)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 4,
              padding: "0 5px",
              width: 30,
              height: 30,
              borderRadius: 4,
              cursor: downloading ? "wait" : "pointer",
              fontSize: 12,
              fontWeight: 600,
              whiteSpace: "nowrap",
            }}
          >
            <Download size={11} strokeWidth={2.2} />
          </Button>
        )}
      </div>
      {node.isDir && open && (
        <div>
          {children.map((child) => (
            <TreeNode
              key={rootStateKey(child.fullPath, hostId)}
              node={child}
              depth={depth + 1}
              cwd={cwd}
              hostId={hostId}
              hostOffline={hostOffline}
              onOpenFile={onOpenFile}
              onAtMention={onAtMention}
              expandedPaths={expandedPaths}
              onToggleExpanded={onToggleExpanded}
              refreshKey={refreshKey}
            />
          ))}
          {children.length === 0 && loaded && !stale && (
            <div
              style={{
                paddingLeft: 8 + (depth + 1) * 14,
                fontSize: 12,
                color: "var(--text-dim)",
                height: 32,
                display: "flex",
                alignItems: "center",
              }}
            >
              {t("empty", "empty")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Branch + change counts shared by the local and remote root headers. */
function GitSummary({ gitStatus, language }: { gitStatus: GitStatusResult; language: AppLanguage }) {
  const { t } = useI18n();
  return (
    <>
      <span
        style={{
          fontFamily: "var(--font-mono)",
          color: "var(--text-muted)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {gitStatus.branch ?? "detached"}
      </span>
      {gitStatus.clean ? (
        <span style={{ color: "var(--success)" }}>{t("gitClean", "clean")}</span>
      ) : (
        <span
          title={t("changedPathCount", "{count} changed paths").replace(
            "{count}",
            formatNumber(gitStatus.entries.length, language),
          )}
        >
          {gitStatus.staged
            ? t("gitStagedCount", "+{count} staged ").replace("{count}", formatNumber(gitStatus.staged, language))
            : ""}
          {gitStatus.modified
            ? t("gitModifiedCount", "{count} modified ").replace("{count}", formatNumber(gitStatus.modified, language))
            : ""}
          {gitStatus.untracked
            ? t("gitUntrackedCount", "{count} untracked ").replace(
                "{count}",
                formatNumber(gitStatus.untracked, language),
              )
            : ""}
          {gitStatus.conflicted
            ? t("gitConflictedCount", "{count} conflicted").replace(
                "{count}",
                formatNumber(gitStatus.conflicted, language),
              )
            : ""}
        </span>
      )}
    </>
  );
}

export function FileExplorer({ cwd, projectRoots, remoteOnly = false, onOpenFile, refreshKey, onAtMention }: Props) {
  const { language, t } = useI18n();
  const {
    entries: roots,
    gitStatus,
    watching,
    loading,
    loaded,
    error,
    revision,
  } = useFileExplorer(cwd, refreshKey, t, { enabled: !remoteOnly });
  const peerPresence = usePeerPresence();
  // Multi-folder and pure-remote projects render remote/additional roots as
  // sibling tree sections routed by root path + optional hostId.
  const additionalRoots = (projectRoots ?? []).filter(
    (root) => Boolean(root.hostId) || (!remoteOnly && !worktreePathsEqual(root.path, cwd)),
  );
  const expandedPathCount = additionalRoots.length;
  const firstRemoteKey =
    remoteOnly && additionalRoots[0] ? rootStateKey(additionalRoots[0].path, additionalRoots[0].hostId) : "";
  const [expandedRoots, setExpandedRoots] = useState<Set<string>>(() =>
    firstRemoteKey ? new Set([firstRemoteKey]) : new Set(),
  );
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const previousCwd = useRef(cwd);
  const previousRemoteSeed = useRef(firstRemoteKey);
  const handleToggleExpanded = useCallback((pathKey: string, open: boolean) => {
    setExpandedPaths((previous) => {
      const next = new Set(previous);
      if (open) next.add(pathKey);
      else next.delete(pathKey);
      return next;
    });
  }, []);
  useEffect(() => {
    if (previousCwd.current === cwd) return;
    previousCwd.current = cwd;
    setExpandedPaths(new Set());
  }, [cwd]);
  useEffect(() => {
    if (previousRemoteSeed.current === firstRemoteKey) return;
    previousRemoteSeed.current = firstRemoteKey;
    if (firstRemoteKey) setExpandedRoots(new Set([firstRemoteKey]));
  }, [firstRemoteKey]);
  // Remote trees have no watcher: refresh once when a host comes back online.
  const [presenceRevision, setPresenceRevision] = useState(0);
  const previousHostStates = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    let cameOnline = false;
    for (const root of additionalRoots) {
      if (!root.hostId) continue;
      const state = peerPresence.get(root.hostId)?.state;
      if (!state) continue;
      const previous = previousHostStates.current.get(root.hostId);
      if (state === "online" && previous !== undefined && previous !== "online") cameOnline = true;
      previousHostStates.current.set(root.hostId, state);
    }
    if (cameOnline) setPresenceRevision((value) => value + 1);
  }, [peerPresence, additionalRoots]);

  if (!remoteOnly && !loaded && loading) {
    return (
      <div style={{ padding: "8px 12px", fontSize: 11, color: "var(--text-dim)" }}>
        {t("loadingFiles", "Loading files…")}
      </div>
    );
  }

  if (!remoteOnly && error) {
    return <div style={{ padding: "8px 12px", fontSize: 11, color: "var(--danger)" }}>{error}</div>;
  }

  return (
    <div style={{ padding: "2px 4px" }}>
      {!remoteOnly && (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 7,
              padding: "5px 8px 7px",
              fontSize: 10.5,
              color: "var(--text-dim)",
              borderBottom: "1px solid var(--border)",
              marginBottom: 3,
            }}
          >
            <StatusDot
              size="sm"
              color={watching ? "success" : "border"}
              title={
                watching
                  ? t("projectChangesMonitored", "Project changes are monitored")
                  : t("projectWatcherUnavailable", "Project watcher unavailable")
              }
            />
            {gitStatus?.isGit ? (
              <GitSummary gitStatus={gitStatus} language={language} />
            ) : (
              <span>
                {loaded && !error && !gitStatus
                  ? t("gitStatusUnavailable", "Git status unavailable")
                  : watching
                    ? t("live", "live")
                    : t("static", "static")}
              </span>
            )}
          </div>
          {roots.map((node) => (
            <TreeNode
              key={rootStateKey(node.fullPath)}
              node={node}
              depth={0}
              cwd={cwd}
              onOpenFile={onOpenFile}
              onAtMention={onAtMention}
              expandedPaths={expandedPaths}
              onToggleExpanded={handleToggleExpanded}
              refreshKey={revision}
            />
          ))}
        </>
      )}
      {(remoteOnly || roots.length === 0) && expandedPathCount === 0 && (
        <div style={{ padding: "8px 12px", fontSize: 11, color: "var(--text-dim)" }}>
          {t("noFilesFound", "No files found")}
        </div>
      )}
      {additionalRoots.map((root) => {
        const key = rootStateKey(root.path, root.hostId);
        const isOpen = expandedRoots.has(key);
        const hostPresence = root.hostId ? peerPresence.get(root.hostId) : undefined;
        const hostOffline = hostPresence?.state === "offline";
        const hostStateText =
          hostPresence?.state === "online"
            ? t("peerStateOnline", "Online")
            : hostPresence?.state === "syncing"
              ? t("peerStateSyncing", "Syncing")
              : hostPresence?.state === "offline"
                ? t("peerStateOffline", "Offline")
                : "";
        return (
          <div key={key} style={{ marginTop: 4 }}>
            <Button
              className="file-explorer-root-button"
              type="button"
              variant="ghost"
              onClick={() => {
                // Offline peers cannot list files; collapsing stays allowed.
                if (hostOffline && !isOpen) return;
                setExpandedRoots((previous) => {
                  const next = new Set(previous);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                });
              }}
              aria-expanded={isOpen}
              title={
                hostOffline
                  ? t("peerOfflineHint", "That computer is offline; its files are unavailable for now")
                  : root.hostId
                    ? `[${root.hostId}] ${root.path}`
                    : root.path
              }
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                width: "100%",
                padding: "4px 8px",
                textAlign: "left",
                fontSize: 10.5,
              }}
            >
              <ChevronRight
                size={11}
                strokeWidth={2}
                style={{
                  flexShrink: 0,
                  transform: isOpen ? "rotate(90deg)" : undefined,
                  transition: "transform 120ms",
                }}
              />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{root.path}</span>
              <span style={{ marginLeft: "auto", flexShrink: 0, display: "flex", alignItems: "center", gap: 4 }}>
                {hostPresence && (
                  <StatusDot
                    size="sm"
                    color={
                      hostPresence.state === "online"
                        ? "success"
                        : hostPresence.state === "syncing"
                          ? "accent"
                          : "muted"
                    }
                    pulse={hostPresence.state === "syncing"}
                    title={`${hostPresence.label ?? root.hostId} · ${hostStateText}`}
                  />
                )}
                {root.hostId ? `[${root.hostId}]` : t("projectFolderRoot", "Project folder")}
              </span>
            </Button>
            {isOpen && (
              <DirectoryListingRoot
                rootPath={root.path}
                cwd={cwd}
                hostId={root.hostId}
                hostOffline={hostOffline}
                onOpenFile={onOpenFile}
                onAtMention={onAtMention}
                expandedPaths={expandedPaths}
                onToggleExpanded={handleToggleExpanded}
                refreshKey={(remoteOnly ? (refreshKey ?? 0) : revision) + presenceRevision}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Lazily expanded additional project root listing, sharing the main tree node. */
function DirectoryListingRoot({
  rootPath,
  cwd,
  hostId,
  hostOffline,
  onOpenFile,
  onAtMention,
  expandedPaths,
  onToggleExpanded,
  refreshKey,
}: {
  rootPath: string;
  cwd: string;
  hostId?: string;
  hostOffline?: boolean;
  onOpenFile: (filePath: string, fileName: string, hostId?: string) => void;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  expandedPaths: Set<string>;
  onToggleExpanded: (pathKey: string, open: boolean) => void;
  refreshKey?: number;
}) {
  const { language, t } = useI18n();
  const { entries, gitStatus, loading, loaded, error } = useDirectoryListing({
    path: rootPath,
    directory: true,
    open: true,
    includeGit: Boolean(hostId),
    revision: refreshKey,
    hostId,
    t,
  });
  if (loading && !loaded) {
    return (
      <div style={{ padding: "4px 12px", fontSize: 11, color: "var(--text-dim)" }}>
        {t("loadingFiles", "Loading files…")}
      </div>
    );
  }
  if (error) {
    return <div style={{ padding: "4px 12px", fontSize: 11, color: "var(--danger)" }}>{error}</div>;
  }
  return (
    <div>
      {gitStatus?.isGit && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            padding: "5px 8px 7px",
            fontSize: 10.5,
            color: "var(--text-dim)",
            borderBottom: "1px solid var(--border)",
            marginBottom: 3,
          }}
        >
          <StatusDot size="sm" color="border" title={t("static", "static")} />
          <GitSummary gitStatus={gitStatus} language={language} />
        </div>
      )}
      {entries.map((node) => (
        <TreeNode
          key={rootStateKey(node.fullPath, hostId)}
          node={node}
          depth={1}
          cwd={cwd}
          hostId={hostId}
          hostOffline={hostOffline}
          onOpenFile={onOpenFile}
          onAtMention={onAtMention}
          expandedPaths={expandedPaths}
          onToggleExpanded={onToggleExpanded}
          refreshKey={refreshKey}
        />
      ))}
    </div>
  );
}
