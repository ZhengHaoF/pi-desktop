/**
 * Collapsible "sessions from paired computers" section under a shared project.
 * Lists are pulled on demand from each online host (read-only, nothing stored
 * on the relay); an offline host falls back to the last cached list marked
 * stale, and stale rows cannot be opened. Opening a row shows the read-only
 * RemoteSessionViewer. This is a courtesy view, never a lock.
 */
import { useCallback, useState } from "react";
import { ChevronDown, MonitorSmartphone, RefreshCw } from "lucide-react";
import { useI18n } from "@/i18n";
import { call } from "@/lib/api-client";
import { Button } from "@/components/ui/Button";
import { StatusDot } from "@/components/ui/StatusDot";
import type { PeerPresenceState } from "../../../contract/desktop";
import type { RemoteSessionSummary } from "../../../contract/types";
import { RemoteSessionViewer } from "../RemoteSessionViewer";

interface PeerHost {
  hostId: string;
  label?: string;
  state: PeerPresenceState;
}

interface HostData {
  sessions: RemoteSessionSummary[];
  stale?: boolean;
  error?: string;
  loading?: boolean;
}

export interface PeerSessionSectionProps {
  projectId: string;
  hosts: PeerHost[];
  onHandoff?: (prefill: string) => void;
}

export function PeerSessionSection({ projectId, hosts, onHandoff }: PeerSessionSectionProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [data, setData] = useState<Record<string, HostData>>({});
  const [viewing, setViewing] = useState<{
    hostId: string;
    hostLabel?: string;
    session: RemoteSessionSummary;
  } | null>(null);

  const fetchHost = useCallback(
    async (host: PeerHost) => {
      setData((prev) => ({
        ...prev,
        [host.hostId]: { sessions: prev[host.hostId]?.sessions ?? [], loading: true },
      }));
      try {
        const result = await call("sessions.remoteList", { projectId, hostId: host.hostId });
        setData((prev) => ({
          ...prev,
          [host.hostId]: { sessions: result.sessions, stale: result.stale, loading: false },
        }));
      } catch (err) {
        setData((prev) => ({
          ...prev,
          [host.hostId]: {
            sessions: prev[host.hostId]?.sessions ?? [],
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          },
        }));
      }
    },
    [projectId],
  );

  const refresh = useCallback(() => {
    for (const host of hosts) void fetchHost(host);
  }, [hosts, fetchHost]);

  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next) refresh();
  };

  return (
    <div style={{ paddingLeft: 28, paddingRight: 8, paddingBottom: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={toggle}
          aria-expanded={expanded}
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
          <MonitorSmartphone size={12} aria-hidden="true" />
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {t("peerSessionsHeader", "Sessions from paired computers")}
          </span>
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

      {expanded && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 2 }}>
          {hosts.map((host) => {
            const hd = data[host.hostId];
            const offline = host.state === "offline";
            return (
              <div key={host.hostId} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 10.5,
                    color: "var(--text-dim)",
                    padding: "2px 0",
                  }}
                >
                  <StatusDot
                    size="sm"
                    color={host.state === "online" ? "success" : host.state === "syncing" ? "accent" : "muted"}
                    pulse={host.state === "syncing"}
                  />
                  <span style={{ fontWeight: 600 }}>{host.label ?? host.hostId}</span>
                  {hd?.stale && (
                    <span style={{ color: "var(--warning)" }}>
                      {t("peerSessionsStale", "Offline; showing cached list")}
                    </span>
                  )}
                  {offline && !hd?.stale && <span>{t("peerSessionsOffline", "Paired computer offline")}</span>}
                </div>
                {hd?.loading ? (
                  <div style={{ fontSize: 11, color: "var(--text-dim)", paddingLeft: 12 }}>
                    {t("peerSessionsLoading", "Loading…")}
                  </div>
                ) : hd?.error ? (
                  <div style={{ fontSize: 11, color: "var(--danger)", paddingLeft: 12 }}>
                    {t("peerSessionsLoadFailed", "Could not load peer sessions")}
                  </div>
                ) : hd && hd.sessions.length > 0 ? (
                  hd.sessions.map((session) => (
                    <Button
                      key={session.id}
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={hd.stale}
                      onClick={() => setViewing({ hostId: host.hostId, hostLabel: host.label, session })}
                      title={session.name || session.firstMessage}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "flex-start",
                        gap: 1,
                        width: "100%",
                        padding: "3px 8px 3px 12px",
                        textAlign: "left",
                      }}
                    >
                      <span
                        style={{
                          fontSize: 11.5,
                          color: "var(--text)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          maxWidth: "100%",
                        }}
                      >
                        {session.name || session.firstMessage || session.id}
                      </span>
                      <span style={{ fontSize: 10, color: "var(--text-dim)" }}>
                        {new Date(session.modified).toLocaleDateString()} ·{" "}
                        {t("remoteSessionCount", "{count} messages").replace("{count}", String(session.messageCount))}
                      </span>
                    </Button>
                  ))
                ) : (
                  <div style={{ fontSize: 11, color: "var(--text-dim)", paddingLeft: 12 }}>
                    {t("peerSessionsEmpty", "No sessions on paired computers")}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {viewing && (
        <RemoteSessionViewer
          hostId={viewing.hostId}
          sessionId={viewing.session.id}
          title={viewing.session.name || viewing.session.firstMessage || viewing.session.id}
          hostLabel={viewing.hostLabel}
          onClose={() => setViewing(null)}
          onHandoff={onHandoff}
        />
      )}
    </div>
  );
}
