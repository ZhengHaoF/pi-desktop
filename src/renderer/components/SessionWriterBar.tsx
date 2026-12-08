/**
 * Courtesy writer-lease bar for a shared session. When a peer holds the lease
 * it explains why sending is blocked and offers a force takeover; when this
 * host holds it, it offers a give-up (release). Idle sessions show nothing —
 * the first send auto-acquires. This is a soft coordination signal, never a
 * hard lock on reading.
 */
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/Button";
import { StatusDot } from "@/components/ui/StatusDot";
import type { SessionWriterState } from "@/hooks/useSessionWriter";

export interface SessionWriterBarProps {
  state: SessionWriterState;
  hostLabel?: string;
  conflict?: boolean;
}

export function SessionWriterBar({ state, hostLabel, conflict }: SessionWriterBarProps) {
  const { t } = useI18n();
  if (!state.enabled) return null;
  if (!conflict && !state.blocked && !state.held) return null;
  const host = hostLabel ?? state.writer?.hostId ?? "";
  const barStyle = {
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "6px 12px",
    margin: "0 0 6px",
    borderRadius: 8,
    fontSize: 12,
    border: "1px solid var(--border)",
    background: "var(--bg-subtle)",
    color: "var(--text-dim)",
  } as const;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {conflict && (
        <div role="status" style={{ ...barStyle, borderColor: "var(--danger)", color: "var(--danger)" }}>
          <StatusDot size="sm" color="danger" />
          <span style={{ flex: 1, minWidth: 0 }}>
            {t("mirrorSessionConflict", "History diverged; both copies kept")}
          </span>
        </div>
      )}
      {state.blocked ? (
        <div role="status" style={{ ...barStyle, borderColor: "var(--warning)" }}>
          <StatusDot size="sm" color="warning" />
          <span style={{ flex: 1, minWidth: 0 }}>
            {t("sharedSessionBusyHint", "{host} is writing. You can continue after they finish.").replaceAll(
              "{host}",
              host,
            )}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={state.busy}
            onClick={() => void state.acquire(true)}
            style={{ flexShrink: 0 }}
          >
            {t("sharedSessionTakeover", "Take over")}
          </Button>
        </div>
      ) : state.held ? (
        <div role="status" style={barStyle}>
          <StatusDot size="sm" color="accent" pulse />
          <span style={{ flex: 1, minWidth: 0 }}>
            {t("sharedSessionWriterMine", "You are writing this shared session.")}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void state.release()}
            style={{ flexShrink: 0 }}
          >
            {t("sharedSessionGiveUp", "Give up")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
