import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { useI18n } from "@/i18n";
import { Check, ChevronDown, CircleAlert, Copy, X } from "lucide-react";
import { copyText } from "@/lib/clipboard";
import type { SessionPresentationStore } from "@/lib/session-presentation-store";
import { LatestRequestGate } from "@/lib/latest-request-gate";
import { Button } from "@/components/ui/Button";
import "./session-info-panel.css";

type SessionCopyField = "file" | "id";
type SessionCopyFeedback = { field: SessionCopyField; status: "copied" | "error" };
type ContextState = "healthy" | "warning" | "danger" | "unknown";

function clampPercent(percent: number | null): number {
  if (percent === null || !Number.isFinite(percent)) return 0;
  return Math.max(0, Math.min(100, percent));
}

function formatCompactToken(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2).replace(/0$/, "")}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(value));
}

function ContextRing({ percent, large = false }: { percent: number | null; large?: boolean }) {
  const size = large ? 54 : 20;
  const radius = large ? 22 : 7.5;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - clampPercent(percent) / 100);
  return (
    <svg
      className={large ? "context-ring context-ring-large" : "context-ring"}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      fill="none"
      aria-hidden="true"
    >
      <circle className="context-ring-track" cx={size / 2} cy={size / 2} r={radius} strokeWidth={large ? 3 : 2} />
      <circle
        className="context-ring-value"
        cx={size / 2}
        cy={size / 2}
        r={radius}
        stroke="currentColor"
        strokeWidth={large ? 3 : 2}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

export function SessionInfoPanel({
  store,
  showChat,
  activeTopPanel,
  toggleTopPanel,
  rightPanelOpen,
  isMobile,
}: {
  store: SessionPresentationStore;
  showChat: boolean;
  activeTopPanel: "session" | null;
  toggleTopPanel: () => void;
  rightPanelOpen: boolean;
  isMobile: boolean;
}) {
  const { t, language } = useI18n();
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const presentation = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const sessionStats = presentation?.stats ?? null;
  const billing = presentation?.billing;
  const pool =
    billing?.pool === "plan"
      ? t("modelPoolPlan", "Subscription")
      : billing?.pool === "payg"
        ? t("modelPoolPayg", "Pay as you go")
        : null;
  const contextUsage = presentation?.contextUsage ?? null;
  const isOpen = activeTopPanel === "session";
  const activeRef = useRef(true);
  const copyRequestGate = useRef(new LatestRequestGate()).current;
  const [sessionCopyFeedback, setSessionCopyFeedback] = useState<SessionCopyFeedback | null>(null);
  const sessionCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleCopySessionField = useCallback(
    (field: SessionCopyField, value: string) => {
      const request = copyRequestGate.begin();
      const sessionId = store.getSnapshot()?.sessionId;
      const isCurrent = () =>
        activeRef.current && copyRequestGate.isCurrent(request) && sessionId === store.getSnapshot()?.sessionId;
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      setSessionCopyFeedback(null);
      void copyText(value)
        .then(() => {
          if (!isCurrent()) return;
          setSessionCopyFeedback({ field, status: "copied" });
          sessionCopyTimerRef.current = setTimeout(() => setSessionCopyFeedback(null), 1_400);
        })
        .catch(() => {
          if (!isCurrent()) return;
          setSessionCopyFeedback({ field, status: "error" });
          sessionCopyTimerRef.current = setTimeout(() => setSessionCopyFeedback(null), 3_000);
        });
    },
    [copyRequestGate, store],
  );

  useEffect(() => {
    copyRequestGate.invalidate();
    setSessionCopyFeedback(null);
    if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
  }, [copyRequestGate, presentation?.sessionId]);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isOpen || typeof document === "undefined") return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      toggleTopPanel();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      toggleTopPanel();
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, toggleTopPanel]);

  // The header reports context occupancy, not lifetime usage. `tokenStats.total`
  // accumulates every response ever recorded (including other branches and
  // cache reads), so it says nothing about how full the window is.
  const ctx = contextUsage ?? sessionStats?.contextUsage ?? null;
  const ctxWindow = ctx?.contextWindow ?? 0;
  const ctxPercent = ctx?.percent ?? null;
  const contextState: ContextState =
    ctxPercent === null ? "unknown" : ctxPercent > 90 ? "danger" : ctxPercent > 70 ? "warning" : "healthy";
  const contextStatus =
    contextState === "danger"
      ? t("usageContextDanger", "Near limit")
      : contextState === "warning"
        ? t("usageContextWarning", "Running low")
        : contextState === "healthy"
          ? t("usageContextHealthy", "Plenty of room")
          : t("usageContextNoData", "No data");
  const triggerPercent = ctxPercent === null ? "—" : `${Math.round(clampPercent(ctxPercent))}%`;
  const contextAria =
    ctxPercent === null
      ? t("usageContextUnknownAria", "Context usage is unavailable, open session stats")
      : t("usageContextAria", "Context {percent}% used, open session stats").replace(
          "{percent}",
          String(Math.round(clampPercent(ctxPercent))),
        );
  const contextUsed = ctx?.tokens != null ? formatCompactToken(ctx.tokens) : "—";
  const contextWindow = ctxWindow > 0 ? formatCompactToken(ctxWindow) : "—";
  const contextRemaining =
    ctxWindow > 0 && ctx?.tokens != null
      ? t("usageContextRemaining", "{count} left").replace(
          "{count}",
          formatCompactToken(Math.max(0, ctxWindow - ctx.tokens)),
        )
      : t("usageContextUnavailable", "Context usage is unavailable until the next model response");

  const tokenStats = sessionStats?.tokens;
  const cost = sessionStats?.cost ?? 0;
  const tooltipParts: string[] = [];
  if (ctxWindow > 0) {
    tooltipParts.push(
      `${t("usageContext", "Context")}: ${
        ctxPercent !== null ? `${ctxPercent.toFixed(1)}%` : t("unknown", "unknown")
      } · ${ctx?.tokens != null ? ctx.tokens.toLocaleString(language) : "—"} / ${ctxWindow.toLocaleString(language)} ${t("tokens", "tokens")}`,
    );
  } else {
    tooltipParts.push(t("usageContextUnavailable", "Context usage is unavailable until the next model response"));
  }
  if (tokenStats) {
    tooltipParts.push(
      `${t("usageCumulativeTokens", "Cumulative tokens")}: ${tokenStats.total.toLocaleString(language)}`,
    );
    if (cost > 0) tooltipParts.push(`${t("usageCost", "Cost")}: $${cost.toFixed(4)}`);
  }

  const sessionRows = sessionStats
    ? [
        ...(sessionStats.sessionName
          ? [{ label: t("sessionName", "Name"), value: sessionStats.sessionName, copyField: null }]
          : []),
        {
          label: t("sessionFile", "File"),
          value: sessionStats.sessionFile ?? t("inMemory", "In-memory"),
          copyField: "file" as const,
        },
        { label: t("sessionId", "ID"), value: sessionStats.sessionId, copyField: "id" as const },
      ]
    : [];
  const messageRows = sessionStats
    ? [
        [t("user", "User"), sessionStats.userMessages.toLocaleString(language)],
        [t("assistant", "Assistant"), sessionStats.assistantMessages.toLocaleString(language)],
        [t("toolCalls", "Tool Calls"), sessionStats.toolCalls.toLocaleString(language)],
        [t("toolResults", "Tool Results"), sessionStats.toolResults.toLocaleString(language)],
        [t("total", "Total"), sessionStats.totalMessages.toLocaleString(language)],
      ]
    : [];

  const copyButton = (field: SessionCopyField, value: string) => {
    const feedback = sessionCopyFeedback?.field === field ? sessionCopyFeedback.status : null;
    const copied = feedback === "copied";
    const failed = feedback === "error";
    const defaultLabel = field === "file" ? t("copyFilePath", "Copy file path") : t("copySessionId", "Copy session ID");
    const label = copied ? t("copied", "Copied") : failed ? t("copyFailed", "Copy failed") : defaultLabel;
    return (
      <Button
        type="button"
        title={label}
        aria-label={label}
        onClick={() => handleCopySessionField(field, value)}
        style={{
          alignSelf: "start",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 22,
          height: 22,
          marginTop: -2,
          borderRadius: 4,
          color: failed ? "var(--danger)" : copied ? "var(--accent)" : undefined,
          flex: "0 0 auto",
        }}
      >
        {/* The inherited md padding exceeds this 22px box, so keep the SVG from collapsing. */}
        {failed ? (
          <CircleAlert size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
        ) : copied ? (
          <Check size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
        ) : (
          <Copy size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
        )}
      </Button>
    );
  };

  const detailRow = (label: string, value: string, copyField: SessionCopyField | null = null) => (
    <div className="session-info-detail-row" key={`${label}:${value}`}>
      <span>{label}</span>
      <strong title={value}>{value}</strong>
      {copyField ? copyButton(copyField, value) : <span />}
    </div>
  );

  return (
    <>
      {showChat && (sessionStats || contextUsage) && (
        <div className="session-info-trigger-wrap" data-state={contextState}>
          <Button
            ref={triggerRef}
            type="button"
            variant="ghost"
            className="session-info-trigger"
            onClick={toggleTopPanel}
            title={tooltipParts.join("\n") || t("sessionInfo", "Session info")}
            aria-label={contextAria}
            aria-expanded={isOpen}
            aria-controls={popoverId}
            style={{ height: 34, padding: "0 10px", fontSize: 12 }}
          >
            <ContextRing percent={ctxPercent} />
            <span>{triggerPercent}</span>
          </Button>
        </div>
      )}

      {isOpen && (
        <div
          ref={popoverRef}
          id={popoverId}
          className="session-info-popover"
          role="dialog"
          aria-label={t("sessionInfo", "Session info")}
          data-state={contextState}
          data-mobile={isMobile || undefined}
          style={{ "--session-info-right": rightPanelOpen ? "8px" : "94px" } as CSSProperties}
        >
          <div className="session-info-popover-head">
            <div>
              <span className="session-info-eyebrow">{t("usageContext", "Context")}</span>
              <h2>{t("usageContextTitle", "Context usage")}</h2>
            </div>
            <Button
              type="button"
              variant="ghost"
              className="session-info-close"
              aria-label={t("closeSessionStats", "Close session stats")}
              onClick={() => {
                toggleTopPanel();
                triggerRef.current?.focus();
              }}
            >
              <X size={15} aria-hidden="true" />
            </Button>
          </div>

          <div className="session-info-context-hero">
            <div className="session-info-large-ring">
              <ContextRing percent={ctxPercent} large />
              <span>{triggerPercent}</span>
            </div>
            <div className="session-info-context-copy">
              <div className="session-info-context-value">
                <strong>{contextUsed}</strong>
                <span>/ {contextWindow}</span>
              </div>
              <div className="session-info-context-meta">
                <span>{contextRemaining}</span>
                <span className="session-info-status">{contextStatus}</span>
              </div>
            </div>
          </div>
          <div
            className="session-info-progress"
            role="progressbar"
            aria-label={t("usageContext", "Context")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={ctxPercent === null ? undefined : Math.round(clampPercent(ctxPercent))}
          >
            <div style={{ width: `${clampPercent(ctxPercent)}%` }} />
          </div>

          {sessionStats && tokenStats ? (
            <div className="session-info-popover-section">
              <div className="session-info-section-heading">
                <h3>{t("usageCumulativeTitle", "Session total")}</h3>
                <span className="session-info-scope">{t("usageSessionScope", "All branches")}</span>
              </div>
              <div className="session-info-total-line">
                <span>{t("usageCumulativeTokens", "Cumulative tokens")}</span>
                <strong title={tokenStats.total.toLocaleString(language)}>
                  {formatCompactToken(tokenStats.total)}
                </strong>
              </div>
              <div className="session-info-metric-grid">
                <div className="session-info-metric">
                  <span>{t("usageInput", "Input")}</span>
                  <strong title={tokenStats.input.toLocaleString(language)}>
                    {formatCompactToken(tokenStats.input)}
                  </strong>
                </div>
                <div className="session-info-metric">
                  <span>{t("usageOutput", "Output")}</span>
                  <strong title={tokenStats.output.toLocaleString(language)}>
                    {formatCompactToken(tokenStats.output)}
                  </strong>
                </div>
                <div className="session-info-metric">
                  <span>{t("cacheRead", "Cache read")}</span>
                  <strong title={tokenStats.cacheRead.toLocaleString(language)}>
                    {formatCompactToken(tokenStats.cacheRead)}
                  </strong>
                </div>
                {tokenStats.cacheWrite > 0 && (
                  <div className="session-info-metric">
                    <span>{t("cacheWrite", "Cache write")}</span>
                    <strong title={tokenStats.cacheWrite.toLocaleString(language)}>
                      {formatCompactToken(tokenStats.cacheWrite)}
                    </strong>
                  </div>
                )}
              </div>
              {cost > 0 && (
                <div className="session-info-cost-row">
                  <span>{t("usageCost", "Cost")}</span>
                  <strong>${cost.toFixed(4)}</strong>
                  <span className="session-info-cost-note">{t("usageCostEstimate", "Estimated total")}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="session-info-empty">
              {t("loadSessionInfoHint", "Send a message or run /session to load session info")}
            </div>
          )}

          {sessionStats && (
            <details className="session-info-details">
              <summary>
                {t("usageSessionDetails", "Session details")}
                <ChevronDown size={14} aria-hidden="true" />
              </summary>
              <div className="session-info-details-body">
                {sessionRows.map((row) => detailRow(row.label, row.value, row.copyField))}
                {pool && billing && (
                  <div className="session-info-detail-row">
                    <span>{t("modelLastPool", "Last request")}</span>
                    <strong
                      title={billing.provider + "/" + billing.modelId}
                      style={{ color: billing.pool === "payg" ? "var(--warning)" : "var(--text-muted)" }}
                    >
                      {pool} · {billing.modelId}
                    </strong>
                    <span />
                  </div>
                )}
                <div className="session-info-detail-group">
                  <div className="session-info-detail-title">{t("messages", "Messages")}</div>
                  {messageRows.map(([label, value]) => detailRow(label, value))}
                </div>
                {!!sessionStats.modelUsage?.length && (
                  <div className="session-info-detail-group">
                    <div className="session-info-detail-title">{t("modelUsageBreakdown", "Usage by actual model")}</div>
                    {sessionStats.modelUsage.map((row) => (
                      <div
                        className="session-info-detail-row session-info-model-row"
                        key={`${row.provider}:${row.model}`}
                      >
                        <span>
                          {row.model
                            ? `${row.provider}/${row.model}`
                            : t("modelUnattributedUsage", "Tools and summaries")}
                        </span>
                        <strong>{`${row.tokens.toLocaleString(language)} · $${row.cost.toFixed(4)}`}</strong>
                        <span />
                      </div>
                    ))}
                  </div>
                )}
                {sessionCopyFeedback?.status === "error" && (
                  <div role="alert" className="session-info-copy-error">
                    {t("copyFailed", "Copy failed")}.{" "}
                    {t("checkClipboardPermission", "Check clipboard permission and retry.")}
                  </div>
                )}
              </div>
            </details>
          )}
          {tokenStats && (
            <p className="session-info-footnote">
              {t(
                "usageCumulativeHint",
                "Cumulative totals cover the whole session file (all branches), not the current context.",
              )}
            </p>
          )}
        </div>
      )}
    </>
  );
}
