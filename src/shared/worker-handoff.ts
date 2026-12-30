import type { DelegationOutcomeStatus } from "./multi-agent.ts";

/**
 * Shared `<handoff>{...}</handoff>` protocol parsing.
 *
 * Two layers live here on purpose:
 *
 * - The legacy regex pair (`HANDOFF_TAG_RE` / `HANDOFF_TAG_STRIP_RE`) and
 *   `stripWorkerHandoff` reproduce the agent-host worker runner's original
 *   behaviour verbatim. `parseWorkerHandoff` in `worker-session-runner.ts`
 *   builds on them so delegation reports (`fullReport`, truncation, the
 *   silent-failure fallback) are unchanged.
 * - `splitHandoffFromMessage` is the renderer-facing splitter: it only
 *   extracts a real trailing/standalone handoff block that sits outside
 *   Markdown code, hides a still-streaming unclosed block instead of
 *   flashing half-baked JSON, and leaves malformed blocks in the prose.
 */

export const HANDOFF_TAG_RE = /<handoff>\s*([\s\S]*?)\s*<\/handoff>/iu;
export const HANDOFF_TAG_STRIP_RE = /<handoff>\s*[\s\S]*?\s*<\/handoff>/giu;

/** Remove `<handoff>...</handoff>` protocol blocks from worker prose (legacy semantics). */
export function stripWorkerHandoff(rawText: string): string {
  return rawText.replace(HANDOFF_TAG_STRIP_RE, "").trim();
}

export type TryParseHandoffJsonResult = { ok: true; value: unknown } | { ok: false };

/** `JSON.parse` that reports failure instead of throwing, for handoff payloads. */
export function tryParseHandoffJson(jsonText: string): TryParseHandoffJsonResult {
  try {
    return { ok: true, value: JSON.parse(jsonText) as unknown };
  } catch {
    return { ok: false };
  }
}

export type WorkerHandoffStatus = DelegationOutcomeStatus;

export interface ParsedWorkerHandoff {
  status: WorkerHandoffStatus;
  summary: string;
  evidence: string;
  changedFiles: string[];
  verification: string;
  question?: string;
}

export interface SplitHandoffResult {
  prose: string;
  handoff: ParsedWorkerHandoff | null;
  pendingHandoff: boolean;
}

function normalizeHandoffStatus(value: unknown): WorkerHandoffStatus {
  return value === "needs_input" || value === "failed" ? value : "done";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Parse a closed handoff payload into clean fields, or return null when the
 * payload is not a plausible handoff object (malformed JSON, a non-object
 * JSON value, or an object carrying none of the handoff fields). Renderer
 * callers fall back to leaving the raw text in the prose for null.
 */
function parseValidHandoffPayload(jsonText: string): ParsedWorkerHandoff | null {
  const parsed = tryParseHandoffJson(jsonText);
  if (!parsed.ok || !isPlainRecord(parsed.value)) return null;
  const record = parsed.value;
  const hasKnownField =
    typeof record.status === "string" ||
    typeof record.summary === "string" ||
    typeof record.evidence === "string" ||
    typeof record.verification === "string" ||
    typeof record.question === "string" ||
    Array.isArray(record.changedFiles);
  if (!hasKnownField) return null;
  const question = trimmedString(record.question);
  return {
    status: normalizeHandoffStatus(record.status),
    summary: trimmedString(record.summary),
    evidence: trimmedString(record.evidence),
    changedFiles: Array.isArray(record.changedFiles)
      ? record.changedFiles
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : [],
    verification: trimmedString(record.verification),
    ...(question ? { question } : {}),
  };
}

interface TextRange {
  start: number;
  end: number;
}

interface FenceMarker {
  marker: string;
  size: number;
  info: string;
}

function matchFenceLine(line: string): FenceMarker | null {
  const match = /^(?:[ \t]{0,3}>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const marker = match[1];
  const info = match[2] ?? "";
  // A backtick fence's info string may not contain backticks (CommonMark);
  // a line like ```code``` is inline code, not a fenced block opener here.
  if (marker.startsWith("`") && info.includes("`")) return null;
  return { marker: marker[0], size: marker.length, info };
}

function computeFencedCodeRanges(text: string): TextRange[] {
  const lines: { start: number; text: string; end: number }[] = [];
  let offset = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    lines.push({ start: offset, text: line, end: offset + line.length });
    offset += rawLine.length + 1;
  }
  const ranges: TextRange[] = [];
  let index = 0;
  while (index < lines.length) {
    const open = matchFenceLine(lines[index].text);
    if (!open) {
      index += 1;
      continue;
    }
    let closeIndex = -1;
    for (let candidate = index + 1; candidate < lines.length; candidate += 1) {
      const marker = matchFenceLine(lines[candidate].text);
      if (marker && marker.marker === open.marker && marker.size >= open.size && marker.info.trim() === "") {
        closeIndex = candidate;
        break;
      }
    }
    if (closeIndex < 0) {
      ranges.push({ start: lines[index].start, end: text.length });
      break;
    }
    ranges.push({ start: lines[index].start, end: lines[closeIndex].end });
    index = closeIndex + 1;
  }
  return ranges;
}

function computeInlineCodeRanges(text: string, fencedRanges: TextRange[]): TextRange[] {
  const ranges: TextRange[] = [];
  const segments: TextRange[] = [];
  let cursor = 0;
  for (const range of fencedRanges) {
    if (range.start > cursor) segments.push({ start: cursor, end: range.start });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < text.length) segments.push({ start: cursor, end: text.length });

  for (const segment of segments) {
    let index = segment.start;
    while (index < segment.end) {
      if (text[index] !== "`") {
        index += 1;
        continue;
      }
      const runStart = index;
      while (index < segment.end && text[index] === "`") index += 1;
      const runLength = index - runStart;
      let closeEnd = -1;
      let scan = index;
      while (scan < segment.end) {
        if (text[scan] !== "`") {
          scan += 1;
          continue;
        }
        const closeStart = scan;
        while (scan < segment.end && text[scan] === "`") scan += 1;
        if (scan - closeStart === runLength) {
          closeEnd = scan;
          break;
        }
      }
      if (closeEnd < 0) {
        // Unmatched backtick run: literal text, keep scanning after it.
        continue;
      }
      ranges.push({ start: runStart, end: closeEnd });
      index = closeEnd;
    }
  }
  return ranges;
}

function computeCodeRanges(text: string): TextRange[] {
  const fenced = computeFencedCodeRanges(text);
  const inline = computeInlineCodeRanges(text, fenced);
  return [...fenced, ...inline].sort((a, b) => a.start - b.start);
}

function isInsideRange(position: number, ranges: TextRange[]): boolean {
  return ranges.some((range) => position >= range.start && position < range.end);
}

function isInsideCodeStartedBefore(position: number, boundary: number, ranges: TextRange[]): boolean {
  return ranges.some((range) => range.start < boundary && position >= range.start && position < range.end);
}

function qualifiesAsPendingHandoff(tail: string): boolean {
  const trimmed = tail.trim();
  return trimmed === "" || trimmed.startsWith("{");
}

/**
 * Split a trailing `<handoff>{...}</handoff>` block out of an assistant
 * message for display.
 *
 * - Only a block outside fenced code blocks (```` ``` ```` / `~~~`) and inline
 *   code spans, with nothing but whitespace after `</handoff>`, is extracted.
 *   Mentions inside code or mid-prose stay in `prose`.
 * - While streaming, an unclosed block whose payload already looks like
 *   (partial) JSON is hidden from `prose` with `pendingHandoff: true`.
 * - A closed block with malformed JSON or no valid handoff object shape is
 *   not swallowed: the raw text stays in `prose`.
 */
export function splitHandoffFromMessage(text: string, options?: { isStreaming?: boolean }): SplitHandoffResult {
  const isStreaming = options?.isStreaming === true;
  const codeRanges = computeCodeRanges(text);
  const openTagRe = /<handoff\s*>/giu;
  const closeTagRe = /<\/handoff\s*>/giu;
  let searchFrom = 0;

  for (;;) {
    openTagRe.lastIndex = searchFrom;
    const open = openTagRe.exec(text);
    if (!open) break;
    const openStart = open.index;
    const openEnd = openStart + open[0].length;
    if (isInsideRange(openStart, codeRanges)) {
      searchFrom = openEnd;
      continue;
    }

    closeTagRe.lastIndex = openEnd;
    const close = closeTagRe.exec(text);
    if (!close) {
      if (isStreaming && qualifiesAsPendingHandoff(text.slice(openEnd))) {
        return { prose: text.slice(0, openStart).trimEnd(), handoff: null, pendingHandoff: true };
      }
      searchFrom = openEnd;
      continue;
    }

    const closeStart = close.index;
    const closeEnd = closeStart + close[0].length;
    if (isInsideCodeStartedBefore(closeStart, openStart, codeRanges)) {
      searchFrom = openEnd;
      continue;
    }
    // Only a trailing block is a real handoff; an earlier closed block with
    // prose after it is an example/mention and stays in the prose.
    if (text.slice(closeEnd).trim() !== "") {
      searchFrom = closeEnd;
      continue;
    }

    const handoff = parseValidHandoffPayload(text.slice(openEnd, closeStart));
    if (!handoff) {
      return { prose: text, handoff: null, pendingHandoff: false };
    }
    return { prose: text.slice(0, openStart).trimEnd(), handoff, pendingHandoff: false };
  }

  return { prose: text, handoff: null, pendingHandoff: false };
}
