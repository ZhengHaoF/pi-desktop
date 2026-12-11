import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/i18n";
import {
  Clock,
  ChevronDown,
  Copy,
  EllipsisVertical,
  Folder,
  FolderOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2,
} from "lucide-react";
import type { SessionInfo } from "@/lib/types";
import { abbreviateHomePath } from "@/lib/display-path";
import { copyText } from "@/lib/clipboard";
import { sessionDateGroup, type SessionDateGroup } from "@/lib/session-list";
import { RunningSessionIndicator, SessionTreeItem, UnreadSessionIndicator, type SessionTreeNode } from "./SessionTree";
import { Button } from "@/components/ui/Button";
import { ScheduledTasksDialog } from "@/components/scheduled-tasks/ScheduledTasksDialog";
import { StatusDot } from "@/components/ui/StatusDot";
import { usePopoverAnchor } from "@/components/ui/usePopoverAnchor";
import type { PeerPresenceState } from "../../../contract/desktop";
import type { PeerProjectActivity } from "@/hooks/usePeerActivity";

const groupMenuItemStyle: CSSProperties = {
  width: "100%",
  minHeight: 30,
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "0 9px",
  border: 0,
  borderRadius: 6,
  fontSize: 12,
  textAlign: "left",
};

export interface ProjectSessionGroupProps {
  projectRoot: string;
  projectKey?: string;
  /** Desktop project identity; enables the paired-computer session section. */
  projectId?: string;
  projectName?: string;
  rootCount?: number;
  /** Definition is shared with bound devices (shows a badge in the label). */
  shared?: boolean;
  /** Every folder in the project lives on a paired remote host. */
  remoteOnly?: boolean;
  /** Paired hosts holding this project's remote roots, with live presence. */
  remoteHosts?: Array<{ hostId: string; label?: string; state: PeerPresenceState }>;
  /** Map from hostId -> readable computer label for session badges. */
  hostLabels?: ReadonlyMap<string, string>;
  /** Running sessions on paired hosts for this project (courtesy signal). */
  peerRunning?: PeerProjectActivity;
  homeDir: string;
  /** Fork-tree roots of this project's sessions. */
  nodes: SessionTreeNode[];
  sessionCount: number;
  runningCount: number;
  unreadCount: number;
  /** True while the window context points at this project. */
  isActive: boolean;
  collapsed: boolean;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  unreadSessionIds: Set<string>;
  /** Message-body search snippets keyed by session id. */
  snippets?: ReadonlyMap<string, string>;
  onToggleCollapse: () => void;
  /** Move the window context to the project root (no session opened). */
  onActivateProject: () => void;
  onNewSessionInProject: () => void;
  onEditProject?: () => void;
  /** This project is pinned to the top of the list. */
  pinned?: boolean;
  onToggleProjectPinned?: () => void;
  /** Sessions the user pinned anywhere in the sidebar. */
  pinnedSessionIds?: ReadonlySet<string>;
  onToggleSessionPinned?: (id: string) => void;
  /** Delete every session record of this project (code on disk is untouched). */
  onRemoveProject: () => void | Promise<void>;
  /** True while this project's removal is in flight. */
  removing?: boolean;
  onSelectSession: (session: SessionInfo) => void;
  onRenamed?: () => void;
  onSessionDeleted?: (id: string) => void;
  /** Bulk-manage mode: session rows toggle checkboxes instead of opening. */
  selectionMode?: boolean;
  selectedForBulkIds?: ReadonlySet<string>;
  onToggleBulkSelection?: (id: string) => void;
}

/**
 * One project in the aggregated session list: a collapsible header carrying the
 * project identity and live status, with the project's fork tree underneath.
 */
export function ProjectSessionGroup({
  projectRoot,
  projectKey = projectRoot,
  projectId: _projectId,
  projectName,
  rootCount,
  shared,
  remoteOnly,
  remoteHosts,
  hostLabels,
  peerRunning,
  homeDir,
  nodes,
  sessionCount,
  runningCount,
  unreadCount,
  isActive,
  collapsed,
  selectedSessionId,
  runningSessionIds,
  unreadSessionIds,
  snippets,
  onToggleCollapse,
  onActivateProject,
  onNewSessionInProject,
  onEditProject,
  pinned = false,
  onToggleProjectPinned,
  pinnedSessionIds,
  onToggleSessionPinned,
  onRemoveProject,
  removing = false,
  onSelectSession,
  onRenamed,
  onSessionDeleted,
  selectionMode,
  selectedForBulkIds,
  onToggleBulkSelection,
}: ProjectSessionGroupProps) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [scheduledOpen, setScheduledOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [collapsedDateGroups, setCollapsedDateGroups] = useState<Record<SessionDateGroup, boolean>>({
    today: false,
    recent: true,
    older: true,
  });
  const menuRef = useRef<HTMLDivElement>(null);
  const { anchorRef: menuButtonRef, rect: menuRect } = usePopoverAnchor<HTMLButtonElement>(menuOpen || confirmRemove);

  const closeMenu = useCallback(
    (restoreFocus = false) => {
      setMenuOpen(false);
      setConfirmRemove(false);
      if (restoreFocus) menuButtonRef.current?.focus();
    },
    [menuButtonRef],
  );

  useEffect(() => {
    if (!menuOpen && !confirmRemove) return;
    const handler = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || menuButtonRef.current?.contains(target)) return;
      setMenuOpen(false);
      setConfirmRemove(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [menuOpen, confirmRemove, menuButtonRef]);

  const hasRemoteRoots = Boolean(remoteHosts && remoteHosts.length > 0);
  const scopeBadge = remoteOnly
    ? ` · ${t("projectRemoteBadge", "Remote")}`
    : shared && hasRemoteRoots
      ? ` · ${t("projectJointBadge", "Joint")}`
      : shared
        ? ` · ${t("projectSharedBadge", "Shared")}`
        : "";
  const label = projectName
    ? `${projectName}${rootCount && rootCount > 1 ? ` · ${rootCount}` : ""}${scopeBadge}`
    : abbreviateHomePath(projectRoot, homeDir);

  const dateGroups: { id: SessionDateGroup; label: string; nodes: SessionTreeNode[] }[] = [
    { id: "today", label: t("sessionsToday", "Today"), nodes: [] },
    { id: "recent", label: t("sessionsRecent", "Last 7 days"), nodes: [] },
    { id: "older", label: t("sessionsOlder", "Older"), nodes: [] },
  ];
  for (const node of nodes) {
    dateGroups.find((group) => group.id === sessionDateGroup(node.session.modified))?.nodes.push(node);
  }

  const toggleDateGroup = (id: SessionDateGroup) => {
    setCollapsedDateGroups((previous) => ({ ...previous, [id]: !previous[id] }));
  };

  return (
    <section
      className="session-sidebar-project-group"
      data-active={isActive ? "true" : "false"}
      aria-labelledby={`project-group-label-${projectKey}`}
      style={{
        margin: "0 0 2px",
        borderRadius: 8,
        background: isActive ? "var(--bg-selected)" : "transparent",
        border: isActive ? "1px solid var(--accent-soft-border)" : "1px solid transparent",
      }}
    >
      <div
        className="session-sidebar-project-header"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          minHeight: 32,
          padding: "0 4px 0 2px",
          borderRadius: 8,
        }}
      >
        <Button
          className="session-sidebar-project-toggle"
          type="button"
          onClick={() => onToggleCollapse()}
          title={
            collapsed
              ? t("expandProjectGroup", "Expand project group")
              : t("collapseProjectGroup", "Collapse project group")
          }
          aria-label={
            collapsed
              ? t("expandProjectGroup", "Expand project group")
              : t("collapseProjectGroup", "Collapse project group")
          }
          aria-expanded={!collapsed}
          aria-controls={`project-group-list-${projectKey}`}
          variant="ghost"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 20,
            height: 28,
            padding: 0,
            flexShrink: 0,
            border: "none",
            borderRadius: 6,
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

        <Button
          className="session-sidebar-project-toggle"
          type="button"
          id={`project-group-label-${projectKey}`}
          onClick={() => {
            closeMenu();
            onToggleCollapse();
          }}
          title={
            collapsed
              ? t("expandProjectGroup", "Expand project group")
              : t("collapseProjectGroup", "Collapse project group")
          }
          variant="ghost"
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: 0,
            border: "none",
            font: "inherit",
            textAlign: "left",
          }}
        >
          <Folder size={12} strokeWidth={1.1} color="var(--text-dim)" aria-hidden="true" style={{ flexShrink: 0 }} />
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontFamily: "var(--font-mono)",
              fontSize: 11.5,
              fontWeight: isActive ? 650 : 550,
              color: isActive ? "var(--text)" : "var(--text-muted)",
            }}
          >
            {label}
          </span>
        </Button>

        <span
          title={t("projectSessionCount", "{count} sessions").replace("{count}", String(sessionCount))}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 5,
            padding: "0 2px",
            color: "var(--text-dim)",
            flexShrink: 0,
          }}
        >
          {remoteHosts?.map((host) => (
            <span key={host.hostId} style={{ display: "flex", flexShrink: 0 }}>
              <StatusDot
                size="sm"
                color={host.state === "online" ? "success" : host.state === "syncing" ? "accent" : "muted"}
                pulse={host.state === "syncing"}
                title={`${host.label ?? host.hostId} · ${
                  host.state === "online"
                    ? t("peerStateOnline", "Online")
                    : host.state === "syncing"
                      ? t("peerStateSyncing", "Syncing")
                      : t("peerStateOffline", "Offline")
                }`}
              />
            </span>
          ))}
          {peerRunning && peerRunning.total > 0 && (
            <span
              title={t("peerRunningBadge", "{count} running on paired computers").replace(
                "{count}",
                String(peerRunning.total),
              )}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 3,
                flexShrink: 0,
                color: "var(--warning)",
                fontSize: 10,
              }}
            >
              <StatusDot size="sm" color="warning" />
              {peerRunning.total}
            </span>
          )}
          {runningCount > 0 && (
            <span
              title={t("projectGroupRunning", "{count} running").replace("{count}", String(runningCount))}
              style={{ display: "flex", flexShrink: 0 }}
            >
              <RunningSessionIndicator />
            </span>
          )}
          {unreadCount > 0 && (
            <span
              title={t("projectGroupUnread", "{count} with new activity").replace("{count}", String(unreadCount))}
              style={{ display: "flex", flexShrink: 0 }}
            >
              <UnreadSessionIndicator />
            </span>
          )}
          <span style={{ fontSize: 10 }}>{sessionCount}</span>
        </span>

        <Button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            closeMenu();
            onNewSessionInProject();
          }}
          title={t("newSessionInProject", "New session in this project")}
          aria-label={t("newSessionInProject", "New session in this project")}
          variant="ghost"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 22,
            height: 22,
            padding: 0,
            flexShrink: 0,
            border: "none",
            borderRadius: 6,
          }}
        >
          <Plus size={12} strokeWidth={1.3} aria-hidden="true" />
        </Button>

        {onToggleProjectPinned && (
          <Button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              closeMenu();
              onToggleProjectPinned();
            }}
            aria-pressed={pinned || undefined}
            title={pinned ? t("unpinProject", "Unpin project") : t("pinProject", "Pin project")}
            aria-label={pinned ? t("unpinProject", "Unpin project") : t("pinProject", "Pin project")}
            variant="ghost"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 22,
              height: 22,
              padding: 0,
              flexShrink: 0,
              border: "none",
              borderRadius: 6,
              color: pinned ? "var(--accent)" : undefined,
            }}
          >
            <Pin size={12} strokeWidth={1.3} fill={pinned ? "currentColor" : "none"} aria-hidden="true" />
          </Button>
        )}

        <div style={{ position: "relative", flexShrink: 0 }}>
          <Button
            type="button"
            ref={menuButtonRef}
            onClick={(event) => {
              event.stopPropagation();
              setConfirmRemove(false);
              setMenuOpen((open) => !open);
            }}
            title={t("projectActions", "Project actions")}
            aria-label={t("projectActionsFor", "Project actions for {name}").replace("{name}", label)}
            aria-haspopup="menu"
            aria-expanded={menuOpen || confirmRemove}
            variant="ghost"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 22,
              height: 22,
              padding: 0,
              border: "none",
              borderRadius: 6,
              // The open menu keeps its trigger highlighted.
              ...(menuOpen ? { background: "var(--bg-hover)", color: "var(--text)" } : {}),
            }}
          >
            <EllipsisVertical size={14} fill="currentColor" strokeWidth={0} aria-hidden="true" />
          </Button>
          {(menuOpen || confirmRemove) &&
            menuRect &&
            typeof document !== "undefined" &&
            createPortal(
              <div
                ref={menuRef}
                role={confirmRemove ? "alertdialog" : "menu"}
                aria-label={t("projectActions", "Project actions")}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  closeMenu(true);
                }}
                style={{
                  position: "fixed",
                  ...(menuRect.top > window.innerHeight - 220
                    ? { bottom: window.innerHeight - menuRect.top + 4 }
                    : { top: menuRect.bottom + 4 }),
                  right: Math.max(8, window.innerWidth - (menuRect.left + menuRect.width)),
                  zIndex: 500,
                  minWidth: confirmRemove ? 236 : 148,
                  maxWidth: confirmRemove ? 276 : undefined,
                  maxHeight: "60vh",
                  overflowY: "auto",
                  padding: 4,
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  background: "var(--bg)",
                  boxShadow: "0 8px 24px rgba(0,0,0,0.14)",
                }}
              >
                {confirmRemove ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "6px 8px 4px" }}>
                    <span style={{ fontSize: 12, lineHeight: 1.5, color: "var(--text)" }}>
                      {shared || remoteOnly
                        ? sessionCount > 0
                          ? t(
                              "projectRemoveCrossDeviceConfirm",
                              "Warning: removing “{name}” deletes it on this computer and all linked computers. {count} session record(s) here and any sessions on linked computers will be deleted; project files on disk are untouched. This cannot be undone.",
                            )
                              .replace("{name}", label)
                              .replace("{count}", String(sessionCount))
                          : t(
                              "projectRemoveCrossDeviceConfirmEmpty",
                              "Warning: removing “{name}” deletes it on this computer and all linked computers. Any session records on linked computers will also be deleted; project files on disk are untouched. This cannot be undone.",
                            ).replace("{name}", label)
                        : sessionCount > 0
                          ? t(
                              "projectRemoveConfirm",
                              "Remove “{name}”? Its {count} session records are deleted; code on disk is untouched. This cannot be undone.",
                            )
                              .replace("{name}", label)
                              .replace("{count}", String(sessionCount))
                          : t("projectRemoveConfirmEmpty", "Remove “{name}” from the list?").replace("{name}", label)}
                    </span>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                      <Button
                        type="button"
                        variant="ghost"
                        className="session-menu-item"
                        onClick={(event) => {
                          event.stopPropagation();
                          setConfirmRemove(false);
                        }}
                        disabled={removing}
                        style={{
                          ...groupMenuItemStyle,
                          width: "auto",
                          minHeight: 28,
                          justifyContent: "center",
                          padding: "0 10px",
                        }}
                      >
                        {t("cancel", "Cancel")}
                      </Button>
                      <Button
                        type="button"
                        variant="danger"
                        className="session-menu-item"
                        onClick={(event) => {
                          event.stopPropagation();
                          void onRemoveProject();
                        }}
                        disabled={removing}
                        style={{
                          ...groupMenuItemStyle,
                          width: "auto",
                          minHeight: 28,
                          justifyContent: "center",
                          padding: "0 10px",
                          // Solid destructive confirm keeps its filled danger palette.
                          background: "var(--danger)",
                          borderColor: "var(--danger)",
                          color: "#fff",
                        }}
                      >
                        {removing ? t("projectRemoving", "Removing…") : t("projectRemove", "Remove project")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <Button
                      type="button"
                      role="menuitem"
                      variant="ghost"
                      className="session-menu-item"
                      onClick={(event) => {
                        event.stopPropagation();
                        closeMenu();
                        onActivateProject();
                      }}
                      title={t("switchToProject", "Switch to project “{name}”").replace("{name}", label)}
                      style={groupMenuItemStyle}
                    >
                      <Folder size={13} strokeWidth={1.1} aria-hidden="true" />
                      {t("openProject", "Open project")}
                    </Button>
                    {onEditProject && (
                      <Button
                        type="button"
                        role="menuitem"
                        variant="ghost"
                        className="session-menu-item"
                        onClick={(event) => {
                          event.stopPropagation();
                          closeMenu();
                          onEditProject();
                        }}
                        style={groupMenuItemStyle}
                      >
                        <Pencil size={13} aria-hidden="true" />
                        {t("editProject", "Edit project")}
                      </Button>
                    )}
                    {!remoteOnly && (
                      <Button
                        type="button"
                        role="menuitem"
                        variant="ghost"
                        className="session-menu-item"
                        onClick={(event) => {
                          event.stopPropagation();
                          closeMenu();
                          setScheduledOpen(true);
                        }}
                        style={groupMenuItemStyle}
                      >
                        <Clock size={13} aria-hidden="true" />
                        {t("scheduledTasksMenu", "Scheduled tasks")}
                      </Button>
                    )}
                    {onToggleProjectPinned && (
                      <Button
                        type="button"
                        role="menuitem"
                        variant="ghost"
                        className="session-menu-item"
                        onClick={(event) => {
                          event.stopPropagation();
                          closeMenu();
                          onToggleProjectPinned();
                        }}
                        style={groupMenuItemStyle}
                      >
                        {pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
                        {pinned ? t("unpinProject", "Unpin project") : t("pinProject", "Pin project")}
                      </Button>
                    )}
                    {!remoteOnly && (
                      <Button
                        type="button"
                        role="menuitem"
                        variant="ghost"
                        className="session-menu-item"
                        onClick={(event) => {
                          event.stopPropagation();
                          closeMenu();
                          void window.piBridge?.showItemInFolder(projectRoot);
                        }}
                        style={groupMenuItemStyle}
                      >
                        <FolderOpen size={13} aria-hidden="true" />
                        {t("projectRevealInFolder", "Show in File Explorer")}
                      </Button>
                    )}
                    <Button
                      type="button"
                      role="menuitem"
                      variant="ghost"
                      className="session-menu-item"
                      onClick={(event) => {
                        event.stopPropagation();
                        closeMenu();
                        void copyText(projectRoot).catch(() => {});
                      }}
                      style={groupMenuItemStyle}
                    >
                      <Copy size={13} aria-hidden="true" />
                      {t("projectCopyPath", "Copy project path")}
                    </Button>
                    <Button
                      type="button"
                      role="menuitem"
                      variant="ghost"
                      className="session-menu-item"
                      onClick={(event) => {
                        event.stopPropagation();
                        setMenuOpen(false);
                        setConfirmRemove(true);
                      }}
                      disabled={removing}
                      title={t("projectRemoveHint", "Delete this project's session records; code on disk is untouched")}
                      style={{ ...groupMenuItemStyle, color: "var(--danger)" }}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      {t("projectRemove", "Remove project")}
                    </Button>
                  </>
                )}
              </div>,
              document.body,
            )}
        </div>
      </div>

      {!collapsed &&
        (nodes.length > 0 ? (
          <div
            role="list"
            id={`project-group-list-${projectKey}`}
            style={{ display: "flex", flexDirection: "column", paddingBottom: 4 }}
          >
            {dateGroups.map(
              (group) =>
                group.nodes.length > 0 && (
                  <section key={group.id} aria-labelledby={`project-date-group-${projectKey}-${group.id}`}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => toggleDateGroup(group.id)}
                      aria-expanded={!collapsedDateGroups[group.id]}
                      aria-controls={`project-date-group-list-${projectKey}-${group.id}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 5,
                        width: "100%",
                        minHeight: 26,
                        padding: "4px 8px 3px 28px",
                        color: "var(--text-dim)",
                        fontSize: 11,
                        fontWeight: 650,
                        justifyContent: "flex-start",
                      }}
                    >
                      <ChevronDown
                        size={13}
                        aria-hidden="true"
                        style={{
                          transform: collapsedDateGroups[group.id] ? "rotate(-90deg)" : undefined,
                          transition: "transform 120ms ease",
                        }}
                      />
                      <span id={`project-date-group-${projectKey}-${group.id}`}>{group.label}</span>
                    </Button>
                    {!collapsedDateGroups[group.id] && (
                      <div
                        role="list"
                        id={`project-date-group-list-${projectKey}-${group.id}`}
                        style={{ display: "flex", flexDirection: "column", paddingLeft: 28 }}
                      >
                        {group.nodes.map((node) => (
                          <SessionTreeItem
                            key={node.session.id}
                            node={node}
                            selectedSessionId={selectedSessionId}
                            runningSessionIds={runningSessionIds}
                            unreadSessionIds={unreadSessionIds}
                            snippets={snippets}
                            hostLabels={hostLabels}
                            isSharedProject={Boolean(shared || remoteOnly)}
                            onSelectSession={onSelectSession}
                            onRenamed={onRenamed}
                            onSessionDeleted={onSessionDeleted}
                            selectionMode={selectionMode}
                            selectedForBulkIds={selectedForBulkIds}
                            onToggleBulkSelection={onToggleBulkSelection}
                            pinnedSessionIds={pinnedSessionIds}
                            onTogglePinned={onToggleSessionPinned}
                            depth={0}
                          />
                        ))}
                      </div>
                    )}
                  </section>
                ),
            )}
          </div>
        ) : (
          <div
            style={{
              padding: "0 10px 6px 28px",
              color: "var(--text-dim)",
              fontSize: 11,
            }}
          >
            {t("projectNoSessions", "No sessions yet")}
          </div>
        ))}
      {scheduledOpen && (
        <ScheduledTasksDialog
          // Path-only legacy groups have no project id yet; the working
          // directory is the same identity the sessions are filed under.
          projectId={_projectId ?? projectRoot}
          projectName={label}
          projectPath={projectRoot}
          open
          onClose={() => setScheduledOpen(false)}
        />
      )}
    </section>
  );
}
