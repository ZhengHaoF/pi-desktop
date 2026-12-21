import type { InlineExtension } from "@earendil-works/pi-coding-agent";

/**
 * Records precise per-call model timing on each assistant message.
 *
 * The extension observes the provider stream's `start` event
 * (`message_start`), the first text/thinking delta (`message_update`), and
 * `message_end`, then attaches `usage.modelCall = { durationMs, firstTokenMs? }`
 * via the `message_end` replacement — which the SDK applies before
 * SessionManager persists the message, so the timing lands in the session
 * file with the message. Tool execution between calls never enters these
 * spans. Failed retry attempts produce no persisted message and are not
 * timed; the visible call's span is measured from its last attempt start.
 *
 * `durationMs` runs from the provider stream start (response begun) to the
 * end of the stream, so it includes first-token/prefill wait after the
 * response begins but not connection/response-header time before it.
 */
export function createModelCallTimingExtension(): InlineExtension {
  return {
    name: "pi-desktop:model-call-timing",
    hidden: true,
    factory(pi) {
      let startedAt: number | undefined;
      let firstTokenAt: number | undefined;
      pi.on("message_start", (event) => {
        if (event.message.role !== "assistant") return;
        startedAt = performance.now();
        firstTokenAt = undefined;
      });
      pi.on("message_update", (event) => {
        if (event.message.role !== "assistant" || startedAt === undefined || firstTokenAt !== undefined) return;
        const { assistantMessageEvent } = event;
        if (assistantMessageEvent.type !== "text_delta" && assistantMessageEvent.type !== "thinking_delta") return;
        if (assistantMessageEvent.delta?.length) firstTokenAt = performance.now();
      });
      pi.on("message_end", (event) => {
        if (event.message.role !== "assistant") return;
        const start = startedAt;
        startedAt = undefined;
        const firstToken = firstTokenAt;
        firstTokenAt = undefined;
        const { usage } = event.message;
        if (start === undefined || !usage) return;
        const endedAt = performance.now();
        const durationMs = Math.round(endedAt - start);
        if (durationMs <= 0) return;
        const modelCall = {
          durationMs,
          ...(firstToken !== undefined ? { firstTokenMs: Math.round(firstToken - start) } : {}),
        };
        return {
          message: {
            ...event.message,
            usage: { ...usage, modelCall } as typeof usage,
          },
        };
      });
    },
  };
}
