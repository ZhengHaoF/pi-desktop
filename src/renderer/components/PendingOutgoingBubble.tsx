import { LoaderCircle } from "lucide-react";
import { scaledChatFont } from "@/lib/chat-appearance";

/** Data for the transient in-flight send bubble (shared-session writer lease). */
export interface PendingOutgoingMessage {
  /** Composed display text: the message, or an images-only placeholder. */
  text: string;
  /** Accessible label describing the in-flight send. */
  sendingLabel: string;
}

/**
 * Transient user bubble for a message whose send is still in flight: a shared
 * session must acquire the writer lease from the paired computer before the
 * prompt goes out, and that round trip can take seconds. Rendered at the end
 * of the message list; removed when the real optimistic bubble takes over or
 * the send fails and the draft is restored.
 */
export function PendingOutgoingBubble({ pending }: { pending: PendingOutgoingMessage }) {
  return (
    <div className="chat-message-shell">
      <div
        className="message-hover-scope chat-user-message"
        style={{ marginBottom: 20, display: "flex", flexDirection: "column", alignItems: "flex-end" }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            maxWidth: "68ch",
            width: "100%",
            justifyContent: "flex-end",
          }}
        >
          <div
            className="chat-user-bubble"
            data-message-source="local"
            style={{
              minWidth: 0,
              maxWidth: "100%",
              background: "var(--bg-subtle)",
              borderRadius: "12px 12px 4px 12px",
              padding: "11px 15px",
              fontSize: scaledChatFont(13.5),
              lineHeight: 1.7,
              color: "var(--text)",
              wordBreak: "break-word",
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <span style={{ whiteSpace: "pre-wrap" }}>{pending.text}</span>
            <span role="status" aria-label={pending.sendingLabel} style={{ display: "inline-flex", flexShrink: 0 }}>
              <LoaderCircle size={14} color="var(--text-dim)" className="spin" />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
