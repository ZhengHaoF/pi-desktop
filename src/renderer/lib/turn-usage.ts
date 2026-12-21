/**
 * Turn-level usage summary shown on the final assistant reply.
 *
 * A turn runs from the user message to the final assistant message; every
 * model call in between (including tool-call rounds) contributes its usage.
 *
 * The average token speed divides output by measured model time only. Each
 * assistant message recorded by the host carries `usage.modelCall.durationMs`
 * (provider stream start to stream end), so tool execution between calls
 * (compiles, commands, …) never enters the average. Calls without that
 * measurement — messages recorded before host timing existed — contribute
 * their tokens to the totals but no time, and when no call in the turn is
 * timed the speed segment is omitted rather than estimated.
 */

export interface TurnUsageSourceMessage {
  role: string;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cost: { total: number };
    modelCall?: { durationMs: number; firstTokenMs?: number };
  };
}

export interface TurnUsageSummary {
  input: number;
  output: number;
  /** Summed cache-read tokens across the turn's model calls (cache writes excluded, matching the per-message line). */
  cacheRead: number;
  costTotal: number;
  /** Summed host-measured model time across the turn's timed calls, or null when no call is timed. */
  generationMs: number | null;
  /** Output tokens per second over timed model generation, or null when no call is timed. */
  averageTps: number | null;
}

// Message objects are treated as immutable once rendered (same assumption as
// the assistant render-parts cache in SessionMessageList), so summaries can be
// reused by identity and stay stable across re-renders of the message list.
const summaryCache = new WeakMap<object, { userMessage: object; summary: TurnUsageSummary | undefined }>();

export function summarizeTurnUsage(
  messages: readonly TurnUsageSourceMessage[],
  userIndex: number,
  finalIndex: number,
): TurnUsageSummary | undefined {
  const userMessage = messages[userIndex];
  const finalMessage = messages[finalIndex];
  if (!userMessage || !finalMessage || finalIndex <= userIndex) return undefined;

  const cached = summaryCache.get(finalMessage);
  if (cached?.userMessage === userMessage) return cached.summary;

  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let costTotal = 0;
  let calls = 0;
  let generationMs = 0;
  let timedOutput = 0;
  let timedSegments = 0;
  for (let idx = userIndex + 1; idx <= finalIndex; idx++) {
    const message = messages[idx];
    if (message?.role !== "assistant" || !message.usage) continue;
    calls += 1;
    input += message.usage.input;
    output += message.usage.output;
    cacheRead += message.usage.cacheRead;
    costTotal += message.usage.cost.total;
    // Pair output with time only for calls the host actually timed, so
    // untimed (legacy) calls cannot skew the average.
    const durationMs = message.usage.modelCall?.durationMs;
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) {
      generationMs += durationMs;
      timedOutput += message.usage.output;
      timedSegments += 1;
    }
  }

  const summary: TurnUsageSummary | undefined =
    calls === 0
      ? undefined
      : {
          input,
          output,
          cacheRead,
          costTotal,
          generationMs: timedSegments > 0 ? generationMs : null,
          averageTps:
            timedSegments > 0 && generationMs > 0 && timedOutput > 0 ? timedOutput / (generationMs / 1000) : null,
        };

  summaryCache.set(finalMessage, { userMessage, summary });
  return summary;
}

export function formatTurnUsage(summary: TurnUsageSummary): string {
  const parts: string[] = [];
  if (summary.input) parts.push(`${summary.input.toLocaleString()} in`);
  if (summary.output) parts.push(`${summary.output.toLocaleString()} out`);
  if (summary.cacheRead) parts.push(`${summary.cacheRead.toLocaleString()} cache`);
  if (summary.costTotal) parts.push(`$${summary.costTotal.toFixed(4)}`);
  if (summary.averageTps !== null) parts.push(`${summary.averageTps.toFixed(1)} t/s`);
  return parts.join(" · ");
}
