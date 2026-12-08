/**
 * Independent "shared sessions" section: local replicas mirrored from paired
 * computers. Rows stay readable even when the origin is offline — that is the
 * point of the mirror. Read-only for now; writing/takeover arrives with the
 * writer lease. The section only appears once at least one replica exists.
 */
import { useState } from "react";
import { ChevronDown, Layers, RefreshCw } from "lucide-react";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/Button";
import { StatusDot } from "@/components/ui/StatusDot";
import { useMirrorSessions } from "@/hooks/useMirrorSessions";
import { usePeerPresence } from "@/hooks/usePeerPresence";
import type { DesktopProject } from "../../../contract/project-types";
import type { MirrorSessionInfo } from "../../../contract/types";
import { RemoteSessionViewer } from "../RemoteSessionViewer";

export interface MirrorSessionSectionProps {
  projects: DesktopProject[];
}

const STATE_COLOR: Record<MirrorSessionInfo["state"], string> = {
  synced: "success",
  syncing: "accent",
  stale: "warning",
  conflict: "danger",
};

export function MirrorSessionSection({ projects }: MirrorSessionSectionProps) {
  const { t } = useI18n();
  const { sessions, refresh } = useMirrorSessions();
  const presence = usePeerPresence();
  const [expanded, setExpanded] = useState(true);
  const [viewing, setViewing] = useState<MirrorSessionInfo | null>(null);
  if (sessions.length === 0) return null;
  const stateLabel = (state: MirrorSessionInfo["state"]) =>
    state === "syncing"
      ? t("mirrorSessionSyncing", "Syncing…")
      : state === "stale"
        ? t("mirrorSessionStale", "Sync incomplete")
        : state === "conflict"
          ? t("mirrorSessionConflict", "History diverged; both copies kept")
          : null;
  return (
    <div style={{ padding: "0 2px 4px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          title={t("mirrorSessionsHint", "Read-only replicas from paired computers; readable offline.")}
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            gap: 5,
            minHeight: 26,
            padding: "4px 8px 3px 0",
            color: "var(--text-dim)",
            fontSize: 11,
            fontWeight: 650,
            justifyContent: "flex-start",
          }}
        >
          <ChevronDown
            size={13}
            aria-hidden="true"
            style={{ transform: expanded ? "none" : "rotate(-90deg)", transition: "transform 120ms ease" }}
          />
          <Layers size={12} aria-hidden="true" />
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {t("mirrorSessionsHeader", "Shared sessions (mirrored)")}
          </span>
          <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{sessions.length}</span>
        </Button>
        {expanded && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={refresh}
            aria-label={t("refresh", "Refresh")}
            style={{ flexShrink: 0, padding: 4 }}
          >
            <RefreshCw size={12} aria-hidden="true" />
          </Button>
        )}
      </div>

      {expanded && sessions.some((session) => session.state === "conflict") && (
        <div
          role="status"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "4px 8px",
            marginBottom: 2,
            borderRadius: 6,
            border: "1px solid var(--danger)",
            color: "var(--danger)",
            fontSize: 10.5,
          }}
        >
          <StatusDot size="sm" color="danger" />
          <span>{t("mirrorSessionConflict", "History diverged; both copies kept")}</span>
        </div>
      )}
      {expanded && (
        <div style={{ display: "flex", flexDirection: "column", gap: 2, paddingTop: 2 }}>
          {sessions.map((session) => {
            const origin = presence.get(session.originHostId);
            const project = projects.find((candidate) => candidate.id === session.projectId);
            const label = session.name || session.sessionId;
            const stateText = stateLabel(session.state);
            return (
              <Button
                key={session.sessionId}
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setViewing(session)}
                title={label}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-start",
                  gap: 1,
                  width: "100%",
                  padding: "3px 8px",
                  textAlign: "left",
                }}
              >
                <span
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    maxWidth: "100%",
                    fontSize: 11.5,
                    color: "var(--text)",
                  }}
                >
                  <StatusDot
                    size="sm"
                    color={STATE_COLOR[session.state]}
                    pulse={session.state === "syncing"}
                    title={stateText ?? undefined}
                  />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
                </span>
                <span style={{ fontSize: 10, color: "var(--text-dim)", paddingLeft: 11 }}>
                  {project?.name ?? session.projectId} · {origin?.label ?? session.originHostId} ·{" "}
                  {new Date(session.modified).toLocaleDateString()}
                  {stateText ? ` · ${stateText}` : ""}
                  {origin?.state === "offline" ? ` · ${t("mirrorSessionOriginOffline", "Origin offline")}` : ""}
                </span>
              </Button>
            );
          })}
        </div>
      )}

      {viewing && (
        <RemoteSessionViewer
          hostId={viewing.originHostId}
          sessionId={viewing.sessionId}
          title={viewing.name || viewing.sessionId}
          hostLabel={presence.get(viewing.originHostId)?.label ?? viewing.originHostId}
          source="mirror"
          onClose={() => setViewing(null)}
        />
      )}
    </div>
  );
}
