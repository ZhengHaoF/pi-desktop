/**
 * Live token rate for the streaming "x t/s" badge and composer footer.
 *
 * Unlike the previous sliding-window estimate, the rate is a cumulative
 * average over host-measured streaming time: the host attaches timing
 * anchors to forwarded streaming messages (`providerWaitMs` for the
 * dispatch-to-first-event wait, `modelStreamDurationMs` for completed
 * streaming segments, `streamSegmentStartedAtMs` for the open segment), so
 * the live value converges to the same span definition as the persisted
 * per-call `usage.modelCall.durationMs` shown after the turn completes.
 * Output tokens use provider-reported usage when available; otherwise the
 * visible text/thinking is estimated at one token per four code points and
 * flagged as estimated. Remounting mid-stream is safe: everything needed
 * travels on the message itself.
 */

export interface LiveTokenRate {
  /** Dispatch-to-first-event wait accumulated across attempts, when measured. */
  ttftMs?: number;
  /** Tokens per second over measured streaming time. */
  tps: number;
  /** Output tokens came from the visible-text estimate, not provider usage. */
  estimated: boolean;
  /** Output token count used for the rate. */
  outputTokens: number;
}

export interface LiveRateMessage {
  content?: readonly { type: string; text?: string; thinking?: string }[];
  usage?: { output?: number };
  providerWaitMs?: number;
  modelStreamDurationMs?: number;
  streamSegmentStartedAtMs?: number;
}

/** Estimated token count from a character total (four characters per token). */
export function estimateTokens(chars: number): number {
  return chars / 4;
}

/**
 * Character estimate for a tool call input without serializing it.
 * JSON.stringify copies and escapes the entire payload — O(total chars) on
 * every streaming frame for large edit/write inputs — while summing string
 * lengths only walks the value's nodes. The result approximates the JSON text
 * length closely enough for the streaming token estimate.
 */
export function estimateToolInputChars(value: unknown): number {
  if (value === null || value === undefined) return 4;
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (Array.isArray(value)) {
    let total = 2;
    for (const item of value) total += estimateToolInputChars(item) + 1;
    return total;
  }
  if (typeof value === "object") {
    let total = 2;
    for (const [key, item] of Object.entries(value)) total += key.length + 3 + estimateToolInputChars(item) + 1;
    return total;
  }
  return 0;
}

/** Visible-output estimate: text and thinking code points at four per token. */
export function estimateVisibleOutputTokens(message: LiveRateMessage): number {
  let visible = "";
  for (const block of message.content ?? []) {
    if (block.type === "text") visible += block.text ?? "";
    else if (block.type === "thinking") visible += block.thinking ?? "";
  }
  const trimmed = visible.trim();
  return trimmed ? Math.max(1, Math.ceil(Array.from(trimmed).length / 4)) : 0;
}

export function liveTokenRate(message: LiveRateMessage, now = Date.now()): LiveTokenRate | undefined {
  const segmentMs =
    message.streamSegmentStartedAtMs !== undefined ? Math.max(0, now - message.streamSegmentStartedAtMs) : 0;
  const streamMs = (message.modelStreamDurationMs ?? 0) + segmentMs;
  if (streamMs <= 0) return undefined;
  const reported = message.usage?.output ?? 0;
  const estimated = !(reported > 0);
  const outputTokens = estimated ? estimateVisibleOutputTokens(message) : reported;
  if (outputTokens <= 0) return undefined;
  return {
    ...(message.providerWaitMs !== undefined ? { ttftMs: message.providerWaitMs } : {}),
    tps: outputTokens / (streamMs / 1000),
    estimated,
    outputTokens,
  };
}

/**
 * The latest live rate from whichever message is streaming, mirrored here so
 * surfaces away from the streaming message (the composer footer) can show
 * the same value without recomputing. Null while no stream is active.
 */
let liveRate: number | null = null;
const liveRateListeners = new Set<() => void>();

export function setLiveTokenRate(rate: number | null): void {
  if (liveRate === rate) return;
  liveRate = rate;
  for (const listener of [...liveRateListeners]) listener();
}

export function getLiveTokenRate(): number | null {
  return liveRate;
}

export function subscribeLiveTokenRate(listener: () => void): () => void {
  liveRateListeners.add(listener);
  return () => {
    liveRateListeners.delete(listener);
  };
}
