import type { CSSProperties } from "react";
import type { ParsedWorkerHandoff } from "@shared/worker-handoff";
import { useI18n } from "@/i18n";
import { scaledChatFont } from "@/lib/chat-appearance";
import { Button } from "./ui/Button";

export interface HandoffCardProps {
  handoff: ParsedWorkerHandoff | null;
  pendingHandoff?: boolean;
  onOpenFile?: (filePath: string) => void;
}

const cardStyle: CSSProperties = {
  marginTop: 10,
  background: "var(--bg-panel)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  padding: "10px 12px",
  fontSize: scaledChatFont(12.5),
  lineHeight: 1.55,
  color: "var(--text)",
};

const sectionLabelStyle: CSSProperties = {
  fontSize: scaledChatFont(11),
  fontWeight: 650,
  color: "var(--text-dim)",
};

const statusToken: Record<ParsedWorkerHandoff["status"], string> = {
  done: "var(--success)",
  needs_input: "var(--warning)",
  failed: "var(--danger)",
};

/**
 * Always-expanded summary of a worker's `<handoff>` report, rendered below
 * the assistant prose. There is deliberately no collapse toggle: the card is
 * the readable record of what the worker finished, changed, and verified.
 */
export function HandoffCard({ handoff, pendingHandoff = false, onOpenFile }: HandoffCardProps) {
  const { t } = useI18n();

  if (!handoff) {
    if (!pendingHandoff) return null;
    return (
      <div data-testid="handoff-card" style={cardStyle}>
        <span role="status" style={{ color: "var(--text-dim)", fontSize: scaledChatFont(12) }}>
          {t("handoffPending", "Preparing handoff summary…")}
        </span>
      </div>
    );
  }

  const token = statusToken[handoff.status];
  const statusLabel =
    handoff.status === "needs_input"
      ? t("handoffStatusNeedsInput", "Needs input")
      : handoff.status === "failed"
        ? t("handoffStatusFailed", "Failed")
        : t("handoffStatusDone", "Done");

  return (
    <div data-testid="handoff-card" style={cardStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontWeight: 650, fontSize: scaledChatFont(13) }}>
          {t("handoffCardTitle", "Handoff summary")}
        </span>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            padding: "1px 7px",
            borderRadius: 999,
            border: `1px solid ${token}`,
            color: token,
            fontSize: scaledChatFont(11),
            fontWeight: 650,
            lineHeight: 1.5,
          }}
        >
          {statusLabel}
        </span>
      </div>

      {handoff.summary && (
        <div style={{ marginTop: 6, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{handoff.summary}</div>
      )}

      {handoff.question && (
        <div
          style={{
            marginTop: 8,
            borderInlineStart: "2px solid var(--warning)",
            background: "color-mix(in srgb, var(--warning) 8%, transparent)",
            borderRadius: 4,
            padding: "6px 10px",
          }}
        >
          <div style={{ ...sectionLabelStyle, color: "var(--warning)" }}>{t("handoffQuestion", "Question")}</div>
          <div style={{ marginTop: 2, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{handoff.question}</div>
        </div>
      )}

      {handoff.changedFiles.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={sectionLabelStyle}>{t("handoffChangedFiles", "Changed files")}</div>
          <ul
            style={{
              margin: "4px 0 0",
              padding: 0,
              listStyle: "none",
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 2,
            }}
          >
            {handoff.changedFiles.map((file) => (
              <li key={file} style={{ maxWidth: "100%" }}>
                {onOpenFile ? (
                  <Button
                    variant="link"
                    size="sm"
                    title={file}
                    onClick={() => onOpenFile(file)}
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: scaledChatFont(12),
                      padding: 0,
                      minHeight: "auto",
                      height: "auto",
                      justifyContent: "flex-start",
                      textAlign: "left",
                      overflowWrap: "anywhere",
                      wordBreak: "break-all",
                    }}
                  >
                    {file}
                  </Button>
                ) : (
                  <span
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: scaledChatFont(12),
                      color: "var(--text)",
                      overflowWrap: "anywhere",
                      wordBreak: "break-all",
                    }}
                  >
                    {file}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {handoff.evidence.trim() && (
        <div style={{ marginTop: 8 }}>
          <div style={sectionLabelStyle}>{t("handoffEvidence", "Evidence")}</div>
          <div style={{ marginTop: 2, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{handoff.evidence}</div>
        </div>
      )}

      {handoff.verification.trim() && (
        <div style={{ marginTop: 8 }}>
          <div style={sectionLabelStyle}>{t("handoffVerification", "Verification")}</div>
          <div style={{ marginTop: 2, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{handoff.verification}</div>
        </div>
      )}
    </div>
  );
}
