import { call } from "@/lib/api-client";
import { memo, useEffect, useState, useCallback, useRef, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Input } from "@/components/ui/Input";
import { Checkbox } from "@/components/ui/Checkbox";
import type { SessionInfo } from "@/lib/types";
import { useI18n } from "@/i18n";
import { ChevronDown, EllipsisVertical, GitBranch, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { getSessionDisplayTitle } from "@/lib/session-list";
import { formatNumber, formatRelativeDateTime } from "@/lib/locale-format";
import { Button } from "@/components/ui/Button";
import { StatusDot } from "@/components/ui/StatusDot";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { usePopoverAnchor } from "@/components/ui/usePopoverAnchor";

export interface SessionTreeNode {
  session: SessionInfo;
  children: SessionTreeNode[];
}

export function buildSessionTree(sessions: SessionInfo[]): SessionTreeNode[] {
  const byId = new Map<string, SessionTreeNode>();
  for (const s of sessions) {
    byId.set(s.id, { session: s, children: [] });
  }

  // Build a map of parentSessionId chains so we can resolve missing ancestors
  const parentOf = new Map<string, string>();
  for (const s of sessions) {
    if (s.parentSessionId) parentOf.set(s.id, s.parentSessionId);
  }

  // Walk up the parentSessionId chain to find the nearest ancestor that exists in byId
  function resolveAncestor(id: string): string | null {
    let cur = parentOf.get(id);
    const visited = new Set<string>();
    while (cur) {
      if (visited.has(cur)) return null; // cycle guard
      visited.add(cur);
      if (byId.has(cur)) return cur;
      cur = parentOf.get(cur);
    }
    return null;
  }

  const roots: SessionTreeNode[] = [];
  for (const node of byId.values()) {
    const ancestor = resolveAncestor(node.session.id);
    if (ancestor) {
      byId.get(ancestor)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Sort each level by modified desc
  const sort = (nodes: SessionTreeNode[]) => {
    nodes.sort((a, b) => b.session.modified.localeCompare(a.session.modified));
    nodes.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
}

export function SessionTreeItem({
  node,
  selectedSessionId,
  runningSessionIds,
  waitingSessionIds,
  snippets,
  unreadSessionIds,
  onSelectSession,
  onRenamed,
  onSessionDeleted,
  depth,
  hostLabels,
  isSharedProject,
  selectionMode,
  selectedForBulkIds,
  onToggleBulkSelection,
  pinnedSessionIds,
  onTogglePinned,
  contextLabelOf,
}: {
  node: SessionTreeNode;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  waitingSessionIds?: Set<string>;
  snippets?: ReadonlyMap<string, string>;
  unreadSessionIds: Set<string>;
  hostLabels?: ReadonlyMap<string, string>;
  isSharedProject?: boolean;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
  onSessionDeleted?: (id: string) => void;
  depth: number;
  /** Bulk-manage mode: rows toggle checkboxes instead of opening sessions. */
  selectionMode?: boolean;
  selectedForBulkIds?: ReadonlySet<string>;
  onToggleBulkSelection?: (id: string) => void;
  /** Sessions the user pinned; their rows show a pin glyph. */
  pinnedSessionIds?: ReadonlySet<string>;
  /** Enables the Pin / Unpin menu item. */
  onTogglePinned?: (id: string) => void;
  /** Extra dim label on the row, e.g. the project name in the pinned section. */
  contextLabelOf?: (session: SessionInfo) => string | undefined;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const hasChildren = node.children.length > 0;
  // Stable handlers let the memoized row skip rendering when another session's state changes.
  const { session } = node;
  const selectSession = useCallback(() => onSelectSession(session), [onSelectSession, session]);
  const toggleCollapse = useCallback(() => setCollapsed((v) => !v), []);
  const toggleBulkSelection = useCallback(
    () => onToggleBulkSelection?.(session.id),
    [onToggleBulkSelection, session.id],
  );
  const togglePinned = useCallback(() => onTogglePinned?.(session.id), [onTogglePinned, session.id]);
  const contextLabel = contextLabelOf?.(session);

  return (
    <div>
      <div style={{ position: "relative" }}>
        {/* Indent line for child sessions */}
        {depth > 0 && (
          <div
            style={{
              position: "absolute",
              left: depth * 12 + 6,
              top: 0,
              bottom: 0,
              width: 1,
              background: "var(--border)",
              pointerEvents: "none",
            }}
          />
        )}
        <SessionItem
          session={node.session}
          isSelected={node.session.id === selectedSessionId}
          snippet={snippets?.get(node.session.id)}
          isWaiting={waitingSessionIds?.has(node.session.id)}
          isRunning={runningSessionIds.has(node.session.id)}
          isUnread={unreadSessionIds.has(node.session.id)}
          hostLabel={
            node.session.originHostId
              ? (hostLabels?.get(node.session.originHostId) ?? node.session.originHostId)
              : undefined
          }
          isSharedSession={Boolean(isSharedProject || node.session.isMirror)}
          onClick={selectSession}
          onRenamed={onRenamed}
          onDeleted={onSessionDeleted}
          depth={depth}
          hasChildren={hasChildren}
          collapsed={collapsed}
          onToggleCollapse={toggleCollapse}
          selectionMode={selectionMode}
          bulkSelected={selectionMode && Boolean(selectedForBulkIds?.has(node.session.id))}
          onToggleBulkSelection={toggleBulkSelection}
          pinned={Boolean(pinnedSessionIds?.has(node.session.id))}
          onTogglePinned={onTogglePinned ? togglePinned : undefined}
          contextLabel={contextLabel}
        />
      </div>
      {hasChildren && !collapsed && (
        <div>
          {node.children.map((child) => (
            <SessionTreeItem
              key={child.session.id}
              node={child}
              selectedSessionId={selectedSessionId}
              snippets={snippets}
              waitingSessionIds={waitingSessionIds}
              runningSessionIds={runningSessionIds}
              unreadSessionIds={unreadSessionIds}
              hostLabels={hostLabels}
              isSharedProject={isSharedProject}
              onSelectSession={onSelectSession}
              onRenamed={onRenamed}
              onSessionDeleted={onSessionDeleted}
              depth={depth + 1}
              selectionMode={selectionMode}
              selectedForBulkIds={selectedForBulkIds}
              onToggleBulkSelection={onToggleBulkSelection}
              pinnedSessionIds={pinnedSessionIds}
              onTogglePinned={onTogglePinned}
              contextLabelOf={contextLabelOf}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function RunningSessionIndicator() {
  const { t } = useI18n();
  return (
    <span
      title={t("agentRunning", "Agent is running…")}
      aria-label={t("agentRunningStatus", "Agent running")}
      style={{
        width: 14,
        height: 14,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--accent)",
      }}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ display: "block" }}>
        <g>
          <path d="M21 12a9 9 0 1 1-3.8-7.4" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
          <animateTransform
            attributeName="transform"
            type="rotate"
            from="0 12 12"
            to="360 12 12"
            dur="0.9s"
            repeatCount="indefinite"
          />
        </g>
      </svg>
    </span>
  );
}

export function UnreadSessionIndicator() {
  const { t } = useI18n();
  return (
    <span
      title={t("newSessionActivity", "New activity")}
      aria-label={t("newSessionActivityLabel", "New session activity")}
      style={{
        width: 14,
        height: 14,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--accent)",
      }}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" style={{ display: "block" }}>
        <circle cx="7" cy="7" r="2.5" fill="currentColor" />
        <circle cx="7" cy="7" r="3" stroke="currentColor" strokeWidth="1.4" opacity="0.32">
          <animate attributeName="r" values="3;6;3" dur="1.6s" repeatCount="indefinite" />
          <animate attributeName="opacity" values="0.32;0;0.32" dur="1.6s" repeatCount="indefinite" />
        </circle>
      </svg>
    </span>
  );
}

const sessionMenuItemStyle: CSSProperties = {
  width: "100%",
  minHeight: 34,
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "0 9px",
  border: 0,
  borderRadius: 6,
  fontSize: 13,
  textAlign: "left",
};

const SessionItem = memo(function SessionItem({
  session,
  isSelected,
  isRunning,
  isWaiting,
  snippet,
  isUnread,
  onClick,
  onRenamed,
  onDeleted,
  depth = 0,
  hasChildren = false,
  collapsed = false,
  onToggleCollapse,
  selectionMode = false,
  bulkSelected = false,
  hostLabel,
  isSharedSession = false,
  onToggleBulkSelection,
  pinned = false,
  onTogglePinned,
  contextLabel,
}: {
  session: SessionInfo;
  isSelected: boolean;
  isRunning?: boolean;
  isWaiting?: boolean;
  snippet?: string;
  isUnread?: boolean;
  hostLabel?: string;
  isSharedSession?: boolean;
  onClick: () => void;
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  depth?: number;
  hasChildren?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  selectionMode?: boolean;
  bulkSelected?: boolean;
  onToggleBulkSelection?: () => void;
  pinned?: boolean;
  onTogglePinned?: () => void;
  contextLabel?: string;
}) {
  const { language, t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const { anchorRef: actionsSummaryRef, rect: actionsRect } = usePopoverAnchor<HTMLButtonElement>(actionsOpen);
  const restoreFocusFrameRef = useRef<number | null>(null);
  const selectInputTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const closeActionsMenu = useCallback(
    (restoreFocus = false) => {
      setActionsOpen(false);
      if (restoreFocus) {
        if (restoreFocusFrameRef.current !== null) window.cancelAnimationFrame(restoreFocusFrameRef.current);
        restoreFocusFrameRef.current = window.requestAnimationFrame(() => {
          restoreFocusFrameRef.current = null;
          actionsSummaryRef.current?.focus();
        });
      }
    },
    [actionsSummaryRef],
  );

  useEffect(() => {
    if (!actionsOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (actionsMenuRef.current?.contains(target) || actionsSummaryRef.current?.contains(target)) return;
      setActionsOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [actionsOpen, actionsSummaryRef]);

  useEffect(
    () => () => {
      if (restoreFocusFrameRef.current !== null) window.cancelAnimationFrame(restoreFocusFrameRef.current);
      if (selectInputTimerRef.current) clearTimeout(selectInputTimerRef.current);
    },
    [],
  );

  const title = getSessionDisplayTitle(session, undefined, t);

  const startRename = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      closeActionsMenu();
      setRenameValue(session.name ?? "");
      setRenaming(true);
      if (selectInputTimerRef.current) clearTimeout(selectInputTimerRef.current);
      selectInputTimerRef.current = setTimeout(() => {
        selectInputTimerRef.current = null;
        inputRef.current?.select();
      }, 0);
    },
    [closeActionsMenu, session.name],
  );

  const commitRename = useCallback(async () => {
    const name = renameValue.trim();
    setRenaming(false);
    if (name === (session.name ?? "")) return;
    try {
      await call("sessions.rename", { id: session.id, name });
      onRenamed?.();
    } catch (e) {
      console.error("rename failed", e);
    }
  }, [renameValue, session.id, session.name, onRenamed]);

  const handleDeleteClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      closeActionsMenu();
      // ISSUE-001: block delete while agent is running
      if (isRunning) {
        void confirm({
          title: t("sessionRunningTitle", "Session is running"),
          message: t("deleteRunningSessionBlocked", "This session is still running. Stop it before deleting."),
          cancelLabel: null,
        });
        return;
      }
      setConfirmDelete(true);
    },
    [closeActionsMenu, isRunning, t, confirm],
  );

  const handleDeleteConfirm = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (isRunning) {
        void confirm({
          title: t("sessionRunningTitle", "Session is running"),
          message: t("deleteRunningSessionBlocked", "This session is still running. Stop it before deleting."),
          cancelLabel: null,
        });
        setConfirmDelete(false);
        return;
      }
      setConfirmDelete(false);
      setDeleting(true);
      try {
        await call("sessions.delete", { id: session.id });
        onDeleted?.(session.id);
      } catch (err) {
        void confirm({
          title: t("deleteSessionFailed", "Failed to delete session."),
          message: err instanceof Error ? err.message : String(err),
          cancelLabel: null,
        });
        setDeleting(false);
      }
    },
    [session.id, onDeleted, isRunning, t, confirm],
  );

  const handleDeleteCancel = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDelete(false);
  }, []);

  // Fixed-height outer wrapper — content swaps in place so the list never reflows
  const ITEM_HEIGHT = 54;

  return (
    <div
      className="session-sidebar-tree-row"
      data-selected={isSelected && !selectionMode ? "true" : "false"}
      data-bulk-selected={bulkSelected ? "true" : "false"}
      data-delete-confirm={confirmDelete ? "true" : "false"}
      role="listitem"
      style={{
        height: ITEM_HEIGHT,
        position: "relative",
        zIndex: actionsOpen ? 20 : undefined,
        display: "flex",
        alignItems: "center",
        margin: "0 4px 3px",
        paddingLeft: depth > 0 ? depth * 12 + 12 : 12,
        paddingRight: 8,
        cursor: "default",
        opacity: deleting ? 0.5 : 1,
        gap: 6,
        overflow: "visible",
      }}
    >
      {dialog}
      {confirmDelete ? (
        /* ── Delete confirmation: same height, two flat buttons ── */
        <>
          <div
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 12,
              color: "var(--text)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {(isSharedSession
              ? t("deleteSharedSessionConfirm", "Delete “{title}” on all linked computers?")
              : t("deleteSessionConfirm", "Delete “{title}”?")
            ).replace("{title}", `${title.slice(0, 22)}${title.length > 22 ? "…" : ""}`)}
          </div>
          <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
            <Button
              onClick={handleDeleteConfirm}
              variant="danger"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 4,
                height: 32,
                padding: "0 11px",
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 600,
                whiteSpace: "nowrap",
                // Solid destructive confirm keeps its filled danger palette.
                background: "var(--danger)",
                borderColor: "var(--danger)",
                color: "#fff",
              }}
            >
              <Trash2 size={12} />
              {t("delete", "Delete")}
            </Button>
            <Button
              onClick={handleDeleteCancel}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                height: 32,
                padding: "0 11px",
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 500,
                whiteSpace: "nowrap",
              }}
            >
              {t("cancel", "Cancel")}
            </Button>
          </div>
        </>
      ) : renaming ? (
        /* ── Rename: input fills the same row ── */
        <Input
          ref={inputRef}
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") void commitRename();
            if (e.key === "Escape") setRenaming(false);
          }}
          autoFocus
          style={{
            flex: 1,
            fontSize: 13,
            padding: "5px 8px",
            border: "1px solid var(--accent)",
            borderRadius: 5,
            outline: "none",
            height: 34,
          }}
        />
      ) : (
        /* ── Normal view ── */
        <>
          {selectionMode && (
            <Checkbox
              size="sm"
              checked={bulkSelected}
              onChange={() => onToggleBulkSelection?.()}
              aria-label={t("sessionSelectForBulk", "Select “{title}”").replace("{title}", title)}
              style={{ flexShrink: 0 }}
            />
          )}
          <Button
            type="button"
            onClick={() => {
              closeActionsMenu();
              if (selectionMode) onToggleBulkSelection?.();
              else onClick();
            }}
            aria-current={isSelected ? "page" : undefined}
            aria-label={
              isWaiting
                ? `${title} · ${t("sessionWaitingForInput", "Waiting for input")}`
                : isRunning
                  ? `${title} · ${t("agentRunningStatus", "Agent running")}`
                  : isUnread
                    ? `${title} · ${t("newSessionActivity", "New activity")}`
                    : title
            }
            variant="ghost"
            className="session-sidebar-session-main"
            style={{
              alignSelf: "stretch",
              flex: 1,
              minWidth: 0,
              display: "flex",
              alignItems: "center",
              gap: 7,
              padding: "0 6px 0 8px",
              border: 0,
              color: "inherit",
              font: "inherit",
              textAlign: "left",
            }}
          >
            {/* Fork indicator for child sessions */}
            {depth > 0 && <GitBranch size={10} color="var(--text-dim)" style={{ flexShrink: 0 }} aria-hidden="true" />}
            {!isWaiting && (
              <span className="session-sidebar-session-status">
                {isRunning ? (
                  <RunningSessionIndicator />
                ) : isUnread ? (
                  <UnreadSessionIndicator />
                ) : (
                  <StatusDot
                    size="sm"
                    color={isSelected && !selectionMode ? "success" : "muted"}
                    style={{ opacity: isSelected && !selectionMode ? 1 : 0.55, flexShrink: 0 }}
                  />
                )}
              </span>
            )}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  minWidth: 0,
                  fontSize: 13,
                  fontWeight: isSelected && !selectionMode ? 600 : 500,
                  lineHeight: 1.4,
                  color: "var(--text)",
                }}
                title={
                  isWaiting
                    ? `${title} · ${t("sessionWaitingForInput", "Waiting for input")}`
                    : isRunning
                      ? `${title} · ${t("agentRunning", "Agent is running…")}`
                      : isUnread
                        ? `${title} · ${t("newSessionActivity", "New activity")}`
                        : title
                }
              >
                {isWaiting && (
                  <small style={{ color: "var(--accent)", flexShrink: 0 }}>
                    {t("sessionWaitingForInput", "Waiting for input")}
                  </small>
                )}
                <span
                  className="session-sidebar-session-title"
                  style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}
                >
                  {title}
                </span>
                {pinned && (
                  <Pin
                    size={11}
                    aria-label={t("sessionPinned", "Pinned")}
                    style={{ flexShrink: 0, color: "var(--text-dim)" }}
                  />
                )}
                {contextLabel && (
                  <span
                    style={{
                      flexShrink: 1,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      color: "var(--text-dim)",
                      fontSize: 11,
                    }}
                  >
                    {contextLabel}
                  </span>
                )}
              </div>
              {snippet && (
                <div title={snippet} className="truncate text-xs text-text-muted">
                  {snippet}
                </div>
              )}
              <div
                style={{
                  marginTop: 2,
                  display: "flex",
                  gap: 8,
                  alignItems: "center",
                  color: "var(--text-dim)",
                  fontSize: 12,
                  minWidth: 0,
                }}
              >
                <span title={session.modified}>{formatRelativeDateTime(session.modified, language)}</span>
                <span
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: 11,
                    color: "var(--accent-chip-fg)",
                    background: "var(--accent-chip-bg)",
                    padding: "1px 6px",
                    borderRadius: 4,
                  }}
                >
                  {t("messageCount", "{count} msgs").replace("{count}", formatNumber(session.messageCount, language))}
                </span>
                {hostLabel && (
                  <span
                    style={{
                      fontSize: 10.5,
                      color:
                        session.mirrorState === "conflict"
                          ? "var(--danger)"
                          : session.mirrorState === "stale"
                            ? "var(--warning)"
                            : "var(--text-dim)",
                      background: "var(--surface)",
                      border: "1px solid var(--border)",
                      padding: "0 5px",
                      borderRadius: 4,
                      maxWidth: 92,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={
                      session.mirrorState === "syncing"
                        ? `${hostLabel} · ${t("sessionMirrorSyncing", "Syncing…")}`
                        : session.mirrorState === "stale"
                          ? `${hostLabel} · ${t("sessionMirrorStale", "Sync paused")}`
                          : session.mirrorState === "conflict"
                            ? `${hostLabel} · ${t("sessionMirrorConflict", "Diverged tail")}`
                            : hostLabel
                    }
                  >
                    {hostLabel}
                  </span>
                )}
                {session.worktreeBranch && (
                  <span
                    title={t("worktreePath", "Worktree: {path}").replace("{path}", session.cwd)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 3,
                      color: "var(--accent)",
                      minWidth: 0,
                      overflow: "hidden",
                    }}
                  >
                    <GitBranch size={9} strokeWidth={2.4} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {session.worktreeBranch}
                    </span>
                  </span>
                )}
              </div>
            </div>
          </Button>

          {/* Collapse toggle — always visible when has children */}
          {hasChildren && (
            <Button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleCollapse?.();
              }}
              title={collapsed ? t("expandForks", "Expand forks") : t("collapseForks", "Collapse forks")}
              aria-label={collapsed ? t("expandForks", "Expand forks") : t("collapseForks", "Collapse forks")}
              aria-expanded={!collapsed}
              variant="ghost"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 32,
                height: 32,
                padding: 0,
                flexShrink: 0,
                border: "none",
                borderRadius: 7,
              }}
            >
              <ChevronDown
                size={10}
                strokeWidth={1.8}
                aria-hidden="true"
                style={{
                  transform: collapsed ? "rotate(-90deg)" : "none",
                  transition: "transform 0.15s",
                }}
              />
            </Button>
          )}

          <div
            style={{
              position: "relative",
              display: "flex",
              alignItems: "center",
              alignSelf: "center",
              flexShrink: 0,
              marginLeft: 4,
            }}
          >
            <Button
              type="button"
              ref={actionsSummaryRef}
              className="session-actions-summary"
              title={t("sessionActions", "Session actions")}
              aria-label={t("sessionActionsFor", "Session actions for {title}").replace("{title}", title)}
              aria-haspopup="menu"
              aria-expanded={actionsOpen}
              onClick={(event) => {
                event.stopPropagation();
                setActionsOpen((open) => !open);
              }}
              variant="ghost"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 32,
                height: 32,
                padding: 0,
                border: "none",
                borderRadius: 7,
                background: "transparent",
                color: "var(--text-dim)",
              }}
            >
              <EllipsisVertical size={16} fill="currentColor" strokeWidth={0} aria-hidden="true" />
            </Button>
            {actionsOpen &&
              actionsRect &&
              typeof document !== "undefined" &&
              createPortal(
                <div
                  ref={actionsMenuRef}
                  role="menu"
                  aria-label={t("sessionActions", "Session actions")}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    closeActionsMenu(true);
                  }}
                  style={{
                    position: "fixed",
                    ...(actionsRect.top > window.innerHeight - 160
                      ? { bottom: window.innerHeight - actionsRect.top + 4 }
                      : { top: actionsRect.bottom + 4 }),
                    right: Math.max(8, window.innerWidth - (actionsRect.left + actionsRect.width)),
                    zIndex: 500,
                    minWidth: 132,
                    maxHeight: "60vh",
                    overflowY: "auto",
                    padding: 4,
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    background: "var(--bg)",
                    boxShadow: "0 8px 24px rgba(0,0,0,0.14)",
                  }}
                >
                  <Button
                    type="button"
                    role="menuitem"
                    variant="ghost"
                    className="session-menu-item"
                    onClick={startRename}
                    style={sessionMenuItemStyle}
                  >
                    <Pencil size={14} aria-hidden="true" />
                    {t("rename", "Rename")}
                  </Button>
                  {onTogglePinned && (
                    <Button
                      type="button"
                      role="menuitem"
                      variant="ghost"
                      className="session-menu-item"
                      onClick={(event) => {
                        event.stopPropagation();
                        closeActionsMenu();
                        onTogglePinned();
                      }}
                      style={sessionMenuItemStyle}
                    >
                      {pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
                      {pinned ? t("unpinSession", "Unpin") : t("pinSession", "Pin")}
                    </Button>
                  )}
                  <Button
                    type="button"
                    role="menuitem"
                    variant="danger"
                    className="session-menu-item"
                    onClick={handleDeleteClick}
                    style={{ ...sessionMenuItemStyle, color: "var(--danger)" }}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    {t("delete", "Delete")}
                  </Button>
                </div>,
                document.body,
              )}
          </div>
        </>
      )}
    </div>
  );
});
