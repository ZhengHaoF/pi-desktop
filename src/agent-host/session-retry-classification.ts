import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

/**
 * Premature stream endings that `@earendil-works/pi-ai`'s classifier misses. Its retryable list
 * enumerates the tails it knows ("stream ended before message_stop", "stream ended before a
 * terminal response event"), so a gateway reporting the same dropped stream as "Upstream response
 * stream ended before completion" fell through as a terminal error: three recorded failures on
 * loc-mode/group/deepseek-v4.1-flash, none retried. Only completion wording is matched here;
 * quota, auth, and policy errors never carry it.
 */
const MISSED_PREMATURE_STREAM_END =
  /(?<![a-z])((?:stream|response)(?:\s+stream)?)\s+ended\s+before\s+(?:the\s+|it\s+(?:was\s+)?)?(?:complet(?:e|ed|ing|ion)|finishing)\b/i;

/** The SDK's own wording for the same transient failure; it is already on the retryable list. */
const RECOGNIZED_PREMATURE_STREAM_END = "$1 was interrupted";

/**
 * A deliberate stop that must stay terminal even when the message also carries retry guidance. The
 * reply-loop guard ends the turn on purpose and asks the user to change the request, so its text is
 * a decision, not a transient provider failure. Recorded guard messages wrap the provider that was
 * cut off, e.g. "…关闭这项检查 (502: you can retry your request)", which the SDK's retryable list
 * accepts on its own.
 */
const TERMINAL_ERROR_MARKER = /这条回复已停止/;

type RetryClassifier = (message: AssistantMessage) => boolean;

/**
 * Rewrite a missed premature ending into the equivalent wording the SDK retries. Substituting the
 * phrase (instead of answering "retryable" ourselves) keeps the SDK in charge of precedence: a
 * quota/billing message is rejected before the retryable list is consulted, even when the same
 * message also reports a dropped stream.
 */
function withRecognizedStreamEnd(message: AssistantMessage): AssistantMessage {
  if (message.stopReason !== "error" || !message.errorMessage) return message;
  const errorMessage = message.errorMessage.replace(MISSED_PREMATURE_STREAM_END, RECOGNIZED_PREMATURE_STREAM_END);
  return errorMessage === message.errorMessage ? message : { ...message, errorMessage };
}

/** A terminal stop marker wins over any retryable wording elsewhere in the message. */
function isTerminalError(message: AssistantMessage): boolean {
  return TERMINAL_ERROR_MARKER.test(message.errorMessage ?? "");
}

/** The SDK's transient-error taxonomy, extended with the premature stream endings it misses. */
export function isRetryableProviderError(message: AssistantMessage): boolean {
  return isTerminalError(message) ? false : isRetryableAssistantError(withRecognizedStreamEnd(message));
}

const extended = new WeakSet<object>();

/**
 * Extend one session's auto-retry classification.
 *
 * Pi decides retries in `AgentSession._isRetryableError`, which feeds both `_handlePostAgentRun`
 * (backoff, retry budget, `_omitRecoveryAttempt`) and the `willRetry` flag on `agent_end`.
 * Replacing that single seam leaves `retry.enabled` / `maxRetries` / `baseDelayMs` /
 * `maxAgentDelayMs`, the omission of a failed attempt (and of the tool results it already
 * produced) from model context, and context-overflow compaction exactly as the SDK defines them.
 */
export function installRetryClassification(session: AgentSession): void {
  if (extended.has(session)) return;
  const sdkClassify: RetryClassifier | undefined = session["_isRetryableError"];
  if (typeof sdkClassify !== "function") {
    console.warn(
      "[pi-desktop] session retry classification hook is unavailable; keeping the SDK retry classifier unchanged",
    );
    return;
  }
  extended.add(session);
  session["_isRetryableError"] = (message: AssistantMessage) =>
    isTerminalError(message) ? false : sdkClassify.call(session, withRecognizedStreamEnd(message));
}
