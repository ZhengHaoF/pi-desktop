/**
 * Live token rate for the streaming "x t/s" badge and composer footer.
 *
 * The badge is a sliding-window rate over renderer samples: every 300ms the
 * streaming message's estimated output tokens are recorded, and the rate is
 * the token delta over the samples inside the window. A window (rather than
 * the cumulative total divided by total stream time) tracks the provider's
 * current generation speed: a slow ramp-up or a mid-stream stall ages out of
 * the window instead of diluting the rate for the rest of the reply.
 * Remounting mid-stream is safe because the sampler starts from the current
 * token count — no historical span is invented across the gap.
 *
 * Token counts while streaming are estimates (the provider reports final
 * usage at message end): text and thinking are weighted per script — CJK
 * code points count about one token each, everything else about four
 * characters per token — and tool-call inputs use the character estimate.
 * The TTFT shown next to the badge still comes from the host timing anchors
 * forwarded on streaming message copies (`providerWaitMs`), and the completed
 * turn summary keeps its own cumulative average over host-measured calls.
 */

/** How far back the rate window looks. */
const WINDOW_MS = 2000;
/** Samples older than this are stale even if the window is short (throttled ticks). */
const SAMPLE_TTL_MS = 4000;
/** Minimum sampling span before a rate is trustworthy. */
const MIN_SPAN_MS = 1000;
/** Below this the stream is effectively idle; hide the badge instead of showing noise. */
const MIN_RATE = 0.5;

/** Estimated token count from a character total (four characters per token). */
export function estimateTokens(chars: number): number {
  return chars / 4;
}

// Code-point ranges whose characters tokenize at roughly one token each in
// modern BPE vocabularies (Han, kana, Hangul, fullwidth forms). Everything
// below the first bound is ASCII/Latin and uses the character rate instead.
const CJK_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x11ff], // Hangul Jamo
  [0x2e80, 0x9fff], // CJK radicals through unified ideographs (incl. kana, Ext-A)
  [0xa960, 0xa97f], // Hangul Jamo Extended-A
  [0xac00, 0xd7a3], // Hangul syllables
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xfe30, 0xfe4f], // CJK compatibility forms
  [0xff00, 0xffef], // fullwidth and halfwidth forms
  [0x20000, 0x2a6df], // ideograph extensions B
  [0x2a700, 0x2ebef], // ideograph extensions C–I
  [0x30000, 0x3134f], // ideograph extensions G–H
];

function isCjkCodePoint(codePoint: number): boolean {
  if (codePoint < 0x1100) return false;
  return CJK_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high);
}

function textTokenWeight(text: string): number {
  let weight = 0;
  for (const char of text) {
    weight += isCjkCodePoint(char.codePointAt(0) ?? 0) ? 1 : 0.25;
  }
  return weight;
}

/** Script-aware token estimate for visible text: CJK ≈ 1/code point, else ≈ 4 chars/token. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(textTokenWeight(text));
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

export interface StreamedContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  input?: unknown;
}

/**
 * Estimated output tokens for a streaming message's blocks: script-aware
 * weighting for text/thinking, character estimate for tool-call inputs.
 * This single estimator feeds both the "↓ n" counter and the rate sampler,
 * so the two displays always share one numerator definition.
 */
export function estimateStreamedTokens(blocks: readonly StreamedContentBlock[]): number {
  let weight = 0;
  for (const block of blocks) {
    if (block.type === "text" && block.text) weight += textTokenWeight(block.text);
    else if (block.type === "thinking" && block.thinking) weight += textTokenWeight(block.thinking);
    else if (block.type === "toolCall") weight += estimateToolInputChars(block.input) / 4;
  }
  return Math.round(weight);
}

export interface StreamRateSample {
  /** Time of the observation, ms epoch. */
  at: number;
  /** Estimated token count of the whole streaming message at that time. */
  tokens: number;
}

export interface StreamRateState {
  samples: StreamRateSample[];
}

export function createStreamRateState(): StreamRateState {
  return { samples: [] };
}

export function resetStreamRate(state: StreamRateState): void {
  state.samples = [];
}

/**
 * Record a sample and return the rate over the window, in tokens per second.
 * Returns null while there is no usable span (single sample, window under ~1s,
 * or an idle stream), so partial windows don't produce absurd values.
 */
export function updateStreamRate(state: StreamRateState, now: number, tokens: number): number | null {
  const samples = state.samples;
  // Content can shrink (block replaced, stream restarted); start over.
  if (tokens < (samples.at(-1)?.tokens ?? 0)) samples.length = 0;
  samples.push({ at: now, tokens });
  // Keep the window short, but always retain the newest pair for the rate.
  while (samples.length > 2 && now - samples[0].at > WINDOW_MS) samples.shift();
  while (samples.length > 0 && now - samples[0].at > SAMPLE_TTL_MS) samples.shift();

  const first = samples[0];
  if (!first || first === samples.at(-1)) return null;
  const spanMs = now - first.at;
  if (spanMs < MIN_SPAN_MS) return null;
  const rate = (tokens - first.tokens) / (spanMs / 1000);
  return rate > MIN_RATE ? rate : null;
}

/**
 * The latest windowed rate from whichever message is streaming, mirrored here
 * so surfaces away from the streaming message (the composer footer) can show
 * the same value without sampling again. Null while no stream is active.
 */
let liveRate: number | null = null;
const liveRateListeners = new Set<() => void>();

export function setLiveTokenRate(rate: number | null): void {
  if (rate === liveRate) return;
  liveRate = rate;
  for (const listener of [...liveRateListeners]) listener();
}

export function getLiveTokenRate(): number | null {
  return liveRate;
}

export function subscribeLiveTokenRate(listener: () => void): () => void {
  liveRateListeners.add(listener);
  return () => liveRateListeners.delete(listener);
}
