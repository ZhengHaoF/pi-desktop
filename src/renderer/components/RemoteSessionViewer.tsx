/**
 * Read-only viewer for a session that lives on a paired computer. Pages are
 * pulled on demand from the online host (nothing is stored on the relay); text
 * renders in full while tool calls collapse to name/state chips. The viewer is
 * deliberately inert: no editing, no running — just reading, plus an optional
 * handoff hook (P2-b) to continue locally from a summary.
 */
import { useCallback, useEffect, useState } from "react";
import { X } from "lucide-react";
import { useI18n } from "@/i18n";
import { call } from "@/lib/api-client";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { MarkdownBody } from "@/components/MarkdownBody";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import type { RemoteSessionMessage } from "../../contract/types";

export interface RemoteSessionViewerProps {
  hostId: string;
  sessionId: string;
  title: string;
  hostLabel?: string;
  onClose: () => void;
  /** Continue locally: receives the prefilled composer text (attribution + summary). */
  onHandoff?: (prefill: string) => void;
  /** "remote" pages from the online origin; "mirror" reads the local replica
   *  (available offline, read-only, no handoff until the writer lease lands). */
  source?: "remote" | "mirror";
}

export function RemoteSessionViewer({
  hostId,
  sessionId,
  title,
  hostLabel,
  onClose,
  onHandoff,
  source = "remote",
}: RemoteSessionViewerProps) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [messages, setMessages] = useState<RemoteSessionMessage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPage = useCallback(
    async (cursor?: string) =>
      source === "mirror"
        ? call("sessions.mirrorContext", { sessionId, ...(cursor ? { cursor } : {}) })
        : call("sessions.remoteContext", { hostId, sessionId, ...(cursor ? { cursor } : {}) }),
    [hostId, sessionId, source],
  );

  useEffect(() => {
    let disposed = false;
    setLoading(true);
    setError(null);
    void loadPage()
      .then((result) => {
        if (disposed) return;
        setMessages(result.messages);
        setNextCursor(result.nextCursor);
        setTotal(result.totalMessages);
        setLoading(false);
      })
      .catch((err) => {
        if (disposed) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [loadPage]);

  const loadMore = useCallback(() => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    void loadPage(nextCursor)
      .then((result) => {
        setMessages((prev) => [...prev, ...result.messages]);
        setNextCursor(result.nextCursor);
        setTotal(result.totalMessages);
        setLoadingMore(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        setLoadingMore(false);
      });
  }, [nextCursor, loadingMore, loadPage]);

  const handleHandoff = useCallback(async () => {
    if (!onHandoff || handoffBusy) return;
    const host = hostLabel ?? hostId;
    const ok = await confirm({
      title: t("remoteSessionHandoffConfirmTitle", "Continue on this computer?"),
      message: t(
        "remoteSessionHandoffConfirmMessage",
        "A new local session opens in this project, prefilled with a summary from {host}. The original stays on {host}. Review and edit, then send to continue.",
      ).replaceAll("{host}", host),
    });
    if (!ok) return;
    setHandoffBusy(true);
    try {
      const result = await call("sessions.remoteSummary", { hostId, sessionId });
      const header = t(
        "remoteSessionHandoffPrefill",
        "Continuing a session from {host}. Review the summary below, edit if needed, then send to continue locally.",
      ).replaceAll("{host}", host);
      onHandoff(`${header}\n\n${result.summary}`);
    } catch (err) {
      await confirm({
        title: t("remoteSessionHandoffFailed", "Could not prepare handoff"),
        message: err instanceof Error ? err.message : String(err),
        cancelLabel: null,
      });
    } finally {
      setHandoffBusy(false);
    }
  }, [onHandoff, handoffBusy, confirm, t, hostLabel, hostId, sessionId]);

  return (
    <>
      <Dialog open onClose={onClose} width={720} closeOnBackdrop ariaLabel={title}>
        <div style={{ display: "flex", flexDirection: "column", maxHeight: "80vh" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "12px 16px",
              borderBottom: "1px solid var(--border)",
            }}
          >
            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontSize: 13,
                fontWeight: 650,
                color: "var(--text)",
              }}
            >
              {title}
            </span>
            {hostLabel && <span style={{ fontSize: 11, color: "var(--text-dim)", flexShrink: 0 }}>{hostLabel}</span>}
            <span
              style={{
                fontSize: 10,
                padding: "1px 6px",
                borderRadius: 4,
                border: "1px solid var(--border)",
                color: "var(--text-dim)",
                flexShrink: 0,
              }}
            >
              {t("remoteSessionReadOnly", "Read-only")}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClose}
              aria-label={t("close", "Close")}
              style={{ flexShrink: 0, padding: 4 }}
            >
              <X size={15} aria-hidden="true" />
            </Button>
          </div>

          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: "auto",
              padding: "12px 16px",
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            {loading ? (
              <div style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("peerSessionsLoading", "Loading…")}</div>
            ) : error ? (
              <div style={{ color: "var(--danger)", fontSize: 12 }}>
                {t("remoteSessionLoadFailed", "Could not load session history")}: {error}
              </div>
            ) : messages.length === 0 ? (
              <div style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("remoteSessionEmpty", "No messages")}</div>
            ) : (
              messages.map((message, index) => (
                <div key={index} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 650,
                      color: message.role === "user" ? "var(--accent)" : "var(--text-dim)",
                      textTransform: "uppercase",
                    }}
                  >
                    {message.role === "user"
                      ? t("remoteSessionRoleUser", "You")
                      : t("remoteSessionRoleAssistant", "Assistant")}
                  </span>
                  {message.role === "assistant" ? (
                    <MarkdownBody sourceSessionId={null}>{message.text}</MarkdownBody>
                  ) : (
                    <div
                      style={{ fontSize: 12.5, color: "var(--text)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}
                    >
                      {message.text}
                    </div>
                  )}
                  {message.tools.length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                      {message.tools.map((tool, ti) => (
                        <span
                          key={ti}
                          style={{
                            fontSize: 10,
                            padding: "1px 6px",
                            borderRadius: 4,
                            border: `1px solid ${tool.isError ? "var(--danger)" : "var(--border)"}`,
                            color: tool.isError ? "var(--danger)" : "var(--text-dim)",
                            fontFamily: "var(--font-mono)",
                          }}
                        >
                          {tool.name}
                        </span>
                      ))}
                    </div>
                  )}
                  {message.truncated && (
                    <span style={{ fontSize: 10, color: "var(--warning)" }}>
                      {t("remoteSessionTruncated", "Message truncated")}
                    </span>
                  )}
                </div>
              ))
            )}
            {nextCursor && !loading && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={loadMore}
                disabled={loadingMore}
                style={{ alignSelf: "center" }}
              >
                {loadingMore ? t("peerSessionsLoading", "Loading…") : t("remoteSessionLoadMore", "Load more")}
              </Button>
            )}
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "10px 16px",
              borderTop: "1px solid var(--border)",
            }}
          >
            <span style={{ flex: 1, fontSize: 11, color: "var(--text-dim)" }}>
              {total > 0 ? t("remoteSessionCount", "{count} messages").replace("{count}", String(total)) : ""}
            </span>
            {onHandoff && source !== "mirror" && (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => void handleHandoff()}
                disabled={handoffBusy}
              >
                {handoffBusy
                  ? t("peerSessionsLoading", "Loading…")
                  : t("remoteSessionHandoff", "Continue on this computer")}
              </Button>
            )}
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              {t("close", "Close")}
            </Button>
          </div>
        </div>
      </Dialog>
      {dialog}
    </>
  );
}
