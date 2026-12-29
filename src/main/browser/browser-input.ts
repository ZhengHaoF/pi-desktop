import { randomUUID } from "node:crypto";
import type { WebContents, WebFrameMain } from "electron";
import { BROWSER_INPUT_KEY_DESCRIPTION, type BrowserInputModifier } from "../../contract/browser.ts";
import type { BrowserCdpCoordinator } from "./browser-cdp-coordinator.ts";
import { BrowserError } from "./browser-error.ts";
import { SNAPSHOT_WORLD_ID, elementPointScript } from "./browser-dom-scripts.ts";
import { abortableDelay, withTimeout } from "./browser-action-timing.ts";
import { clampInteger } from "./browser-bounds.ts";

const NAMED_KEYS = [
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
] as const;
const NAMED_KEY_SET = new Set<string>(NAMED_KEYS);
const NAMED_KEY_BY_LOWER = new Map(NAMED_KEYS.map((key) => [key.toLowerCase(), key]));
const KEY_ALIASES: Readonly<Record<string, string>> = { Esc: "Escape", Del: "Delete" };

/**
 * Focus emulation and Page.enable can reset Chromium's touch overrides. Reassert
 * them immediately before a touch-capable input sequence.
 */
async function ensureTouchEmulation(target: BrowserInputTarget): Promise<void> {
  if (!target.device?.touch) return;
  await target.cdp.sendCommand(target.tabId, "Emulation.setEmitTouchEventsForMouse", {
    enabled: true,
    configuration: "mobile",
  });
  await target.cdp.sendCommand(target.tabId, "Emulation.setTouchEmulationEnabled", {
    enabled: true,
    maxTouchPoints: 5,
  });
}

export interface BrowserCursorObserver {
  enabled: () => boolean;
  lastPoint?: () => { x: number; y: number } | undefined;
  move: (
    point: { x: number; y: number },
    options?: { durationMs?: number; minDurationMs?: number; touch?: boolean; signal?: AbortSignal },
  ) => Promise<void>;
  click: (
    point: { x: number; y: number },
    options?: { button?: "left" | "middle" | "right"; clickCount?: 1 | 2; touch?: boolean },
  ) => Promise<void>;
  drag: (
    from: { x: number; y: number },
    to: { x: number; y: number },
    options?: { durationMs?: number; touch?: boolean; signal?: AbortSignal },
  ) => Promise<void>;
  scroll: (point: { x: number; y: number }, delta: { deltaX: number; deltaY: number }) => Promise<void>;
  type: (point: { x: number; y: number }) => Promise<void>;
}

// The tab owner supplies the input scope and action cancellation. This module
// sends input through the existing WebContents/CDP pair without owning tab state.
export interface BrowserInputTarget {
  contents: Pick<WebContents, "focus" | "sendInputEvent" | "executeJavaScriptInIsolatedWorld">;
  tabId: string;
  cdp: Pick<BrowserCdpCoordinator, "acquire" | "sendCommand">;
  humanized: () => boolean;
  actionTimeoutMs?: () => number;
  visible?: () => boolean;
  /** Whether the host OS window is currently focused (supplied by the tab owner). */
  windowFocused?: () => boolean;
  device?: { touch: boolean; scale: number };
  cursor?: BrowserCursorObserver;
  withSyntheticInput: <T>(task: () => Promise<T>) => Promise<T>;
}

function activeCursor(target: BrowserInputTarget): BrowserCursorObserver | undefined {
  if (target.visible?.() === false) return undefined;
  return target.cursor?.enabled() ? target.cursor : undefined;
}

const CURSOR_FEEDBACK_TIMEOUT_MS = 2_000;
const CURSOR_PRE_CLICK_DWELL_MS = 120;

function userTookControlError(): BrowserError {
  return new BrowserError("USER_TOOK_CONTROL", "User took control of the Browser tab");
}

function throwIfInputAborted(signal: AbortSignal): void {
  if (signal.aborted) throw userTookControlError();
}

/**
 * Visual feedback is best-effort (script errors and overlay timeouts are ignored),
 * but action cancellation is never swallowed and aborts pending overlay waits.
 */
async function runCursorFeedback(
  signal: AbortSignal,
  task: () => Promise<void>,
  timeoutMs = CURSOR_FEEDBACK_TIMEOUT_MS,
): Promise<void> {
  throwIfInputAborted(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let removeAbortListener: () => void = () => {};
  try {
    await Promise.race([
      task().catch((error: unknown) => {
        if (signal.aborted || (error instanceof BrowserError && error.code === "USER_TOOK_CONTROL")) {
          throw error;
        }
      }),
      new Promise<"timeout">((resolve, reject) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        const onAbort = () => reject(userTookControlError());
        signal.addEventListener("abort", onAbort, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", onAbort);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    removeAbortListener();
  }
  throwIfInputAborted(signal);
}

function focusForForegroundInput(target: BrowserInputTarget): void {
  // Never steal OS window focus when driving a background tab; CDP focus
  // emulation keeps page focus active without disrupting user typing.
  if (target.visible?.() === false) return;
  // A visible tab is not necessarily a foreground OS window: Agent use can
  // auto-open the Browser panel (openOnAgentUse) while the user works in
  // another app. contents.focus() would raise the whole Pi window over
  // that work, so only take native focus when the window already has it.
  // CDP/native input events are still delivered without it.
  if (target.windowFocused && !target.windowFocused()) return;
  target.contents.focus();
}

export function validateBrowserText(text: string): void {
  if (typeof text !== "string" || text.length > 64 * 1024 || /\0/.test(text)) {
    throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser text input is invalid");
  }
}
function invalidBrowserKey(key: unknown): BrowserError {
  const received = String(key).slice(0, 32);
  return new BrowserError(
    "INVALID_BROWSER_REQUEST",
    `Browser key ${JSON.stringify(received)} is not allowed. ${BROWSER_INPUT_KEY_DESCRIPTION}`,
    {
      recovery: { reason: "invalid-input", remediation: "change-input" },
      details: { key: received },
    },
  );
}

export function normalizeBrowserKey(key: string): string {
  if (typeof key !== "string") throw invalidBrowserKey(key);
  const alias = KEY_ALIASES[key] ?? key;
  if (NAMED_KEY_SET.has(alias)) return alias;
  const named = NAMED_KEY_BY_LOWER.get(alias.toLowerCase());
  if (named) return named;
  if (/^[A-Za-z0-9]$/.test(alias)) return alias;
  throw invalidBrowserKey(key);
}

export function validateBrowserKey(key: string): void {
  normalizeBrowserKey(key);
}

export async function typeBrowserText(
  target: BrowserInputTarget,
  frameContext: { frame: Pick<WebFrameMain, "executeJavaScript">; offsetX: number; offsetY: number },
  snapshotId: string,
  ref: string,
  text: string,
  submit: boolean,
  signal: AbortSignal,
): Promise<"key-events" | "mixed-insert-text"> {
  const point = await frameContext.frame.executeJavaScript(elementPointScript(snapshotId, ref, true));
  if (!isPoint(point)) throw new BrowserError("STALE_ELEMENT_REF", "Browser element is no longer editable");
  if (point.actionable === false) {
    throw new BrowserError("ELEMENT_NOT_ACTIONABLE", "Browser element cannot receive text input", {
      retryable: false,
      recovery: { reason: "stale-state", remediation: "refresh-inspection" },
      details: {
        ...(point.reason ? { reason: point.reason } : {}),
        ...(point.coveredBy ? { coveredBy: point.coveredBy } : {}),
      },
    });
  }
  point.x += frameContext.offsetX;
  point.y += frameContext.offsetY;
  return target.withSyntheticInput(async () => {
    const releaseInputFocus = target.cdp.acquire(target.tabId);
    let focusEmulationEnabled = false;
    let usedInsertText = false;
    try {
      await target.cdp.sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
      await ensureTouchEmulation(target);
      focusEmulationEnabled = true;
      focusForForegroundInput(target);
      await sendBrowserMouseClick(target, point.x, point.y, "left", 1, signal, [], true);
      // Keep the renderer focused for the complete input sequence. A hidden
      // Electron view may not have native window focus under Linux/Xvfb, so
      // do not restore focus emulation between the click and text insertion.
      // Re-focus the exact frame element after the trusted click so CDP text
      // insertion also reaches out-of-process iframes deterministically.
      const focusedPoint = await frameContext.frame.executeJavaScript(elementPointScript(snapshotId, ref, true));
      if (!isPoint(focusedPoint)) {
        throw new BrowserError("STALE_ELEMENT_REF", "Browser element is no longer editable");
      }
      focusForForegroundInput(target);
      const cursor = activeCursor(target);
      if (cursor) {
        await runCursorFeedback(signal, () =>
          cursor.type({ x: focusedPoint.x + frameContext.offsetX, y: focusedPoint.y + frameContext.offsetY }),
        );
      }
      throwIfInputAborted(signal);
      const selectModifier: BrowserInputModifier = process.platform === "darwin" ? "meta" : "control";
      const selectModifiers = cdpModifierMask([selectModifier]);
      await target.cdp.sendCommand(target.tabId, "Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "a",
        code: "KeyA",
        modifiers: selectModifiers,
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
      });
      await target.cdp.sendCommand(target.tabId, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "a",
        code: "KeyA",
        modifiers: selectModifiers,
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
      });
      // Keep selection and character events ordered on the same CDP queue,
      // then round-trip through the target OOPIF before inserting text.
      await frameContext.frame.executeJavaScript("true");
      const backgroundMode = target.visible?.() === false;
      for (const character of [...text]) {
        if (signal.aborted) throw new BrowserError("USER_TOOK_CONTROL", "User took control of the Browser tab");
        if (backgroundMode) {
          if (!(await dispatchCdpKey(target, character, []))) {
            await target.cdp.sendCommand(target.tabId, "Input.insertText", {
              text: character,
            });
            usedInsertText = true;
          }
        } else if (/^[\x20-\x7e]$/.test(character)) {
          target.contents.sendInputEvent({ type: "keyDown", keyCode: character });
          target.contents.sendInputEvent({ type: "char", keyCode: character });
          target.contents.sendInputEvent({ type: "keyUp", keyCode: character });
        } else {
          await target.cdp.sendCommand(target.tabId, "Input.dispatchKeyEvent", {
            type: "char",
            key: character,
            text: character,
            unmodifiedText: character,
          });
          usedInsertText = true;
        }
        if (target.humanized()) await abortableDelay(randomBetween(18, 64), signal);
      }
      if (submit) {
        if (target.visible?.() === false) {
          await dispatchCdpKey(target, "Enter", [], signal);
        } else {
          target.contents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
          target.contents.sendInputEvent({ type: "char", keyCode: "Enter" });
          if (target.humanized()) await abortableDelay(randomBetween(28, 85), signal);
          target.contents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
        }
      }
      return usedInsertText ? "mixed-insert-text" : "key-events";
    } finally {
      if (focusEmulationEnabled) {
        await target.cdp
          .sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: false })
          .catch(() => undefined);
      }
      releaseInputFocus();
    }
  });
}

function cdpKeyDescriptor(
  canonicalKey: string,
): { key: string; code: string; windowsVirtualKeyCode: number; text?: string } | undefined {
  switch (canonicalKey) {
    case "Enter":
      return { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
    case "Tab":
      return { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 };
    case "Escape":
      return { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
    case "Backspace":
      return { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 };
    case "Delete":
      return { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 };
    case "ArrowLeft":
      return { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 };
    case "ArrowUp":
      return { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 };
    case "ArrowRight":
      return { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 };
    case "ArrowDown":
      return { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 };
    case "Home":
      return { key: "Home", code: "Home", windowsVirtualKeyCode: 36 };
    case "End":
      return { key: "End", code: "End", windowsVirtualKeyCode: 35 };
    case "PageUp":
      return { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 };
    case "PageDown":
      return { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 };
    case " ":
      return { key: " ", code: "Space", windowsVirtualKeyCode: 32 };
    default: {
      if (/^F([1-9]|1[0-2])$/.test(canonicalKey)) {
        const fnNumber = Number(canonicalKey.slice(1));
        return { key: canonicalKey, code: canonicalKey, windowsVirtualKeyCode: 111 + fnNumber };
      }
      if (/^[A-Za-z]$/.test(canonicalKey)) {
        const upper = canonicalKey.toUpperCase();
        return { key: canonicalKey, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) };
      }
      if (/^[0-9]$/.test(canonicalKey)) {
        return { key: canonicalKey, code: `Digit${canonicalKey}`, windowsVirtualKeyCode: canonicalKey.charCodeAt(0) };
      }
      return undefined;
    }
  }
}

async function dispatchCdpKey(
  target: BrowserInputTarget,
  canonicalKey: string,
  modifiers: BrowserInputModifier[],
  humanizeDelaySignal?: AbortSignal,
): Promise<boolean> {
  const cdpKey = cdpKeyDescriptor(canonicalKey);
  if (!cdpKey) return false;
  const cdpModifiers = cdpModifierMask(modifiers);
  await target.cdp.sendCommand(target.tabId, "Input.dispatchKeyEvent", {
    type: cdpKey.text ? "keyDown" : "rawKeyDown",
    key: cdpKey.key,
    code: cdpKey.code,
    modifiers: cdpModifiers,
    windowsVirtualKeyCode: cdpKey.windowsVirtualKeyCode,
    nativeVirtualKeyCode: cdpKey.windowsVirtualKeyCode,
    ...(cdpKey.text ? { text: cdpKey.text, unmodifiedText: cdpKey.text } : {}),
  });
  if (canonicalKey.length === 1 && !modifiers.some((modifier) => modifier !== "shift")) {
    await target.cdp.sendCommand(target.tabId, "Input.dispatchKeyEvent", {
      type: "char",
      key: cdpKey.key,
      code: cdpKey.code,
      text: canonicalKey,
      unmodifiedText: canonicalKey,
      modifiers: cdpModifiers,
    });
  }
  if (humanizeDelaySignal && target.humanized()) {
    await abortableDelay(randomBetween(28, 85), humanizeDelaySignal);
  }
  await target.cdp.sendCommand(target.tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: cdpKey.key,
    code: cdpKey.code,
    modifiers: cdpModifiers,
    windowsVirtualKeyCode: cdpKey.windowsVirtualKeyCode,
    nativeVirtualKeyCode: cdpKey.windowsVirtualKeyCode,
  });
  return true;
}

function armKeyProbeScript(probeId: string): string {
  return `(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return { armed: false };
    const prev = globalThis.__piKeyProbe;
    if (prev && typeof prev.cleanup === 'function') prev.cleanup();
    const state = { id: ${JSON.stringify(probeId)}, probed: true, keyDown: 0, keyUp: 0 };
    const onEvent = (event) => {
      if (!event.isTrusted) return;
      if (event.type === 'keydown') state.keyDown += 1;
      else if (event.type === 'keyup') state.keyUp += 1;
    };
    const types = ['keydown', 'keyup'];
    for (const type of types) document.addEventListener(type, onEvent, { capture: true, passive: true });
    state.cleanup = () => {
      for (const type of types) document.removeEventListener(type, onEvent, { capture: true });
      if (globalThis.__piKeyProbe === state) globalThis.__piKeyProbe = undefined;
    };
    globalThis.__piKeyProbe = state;
    return { armed: true };
  })()`;
}

function readKeyProbeScript(probeId: string, cleanup: boolean): string {
  return `(() => {
    const state = globalThis.__piKeyProbe;
    if (!state || state.id !== ${JSON.stringify(probeId)}) return { probed: false };
    const snapshot = { probed: true, keyDown: state.keyDown, keyUp: state.keyUp };
    if (${cleanup}) state.cleanup?.();
    return snapshot;
  })()`;
}

function cleanupKeyProbeScript(probeId: string): string {
  return `(() => {
    const state = globalThis.__piKeyProbe;
    if (state && state.id === ${JSON.stringify(probeId)}) state.cleanup?.();
  })()`;
}

async function armKeyProbe(target: BrowserInputTarget, probeId: string): Promise<boolean> {
  try {
    const raw = (await target.contents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
      { code: armKeyProbeScript(probeId) },
    ])) as { armed?: unknown } | null | undefined;
    return raw?.armed === true;
  } catch {
    return false;
  }
}

async function readKeyProbe(
  target: BrowserInputTarget,
  probeId: string,
  cleanup: boolean,
): Promise<{ probed: boolean; keyDown: number; keyUp: number }> {
  try {
    const raw = (await target.contents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
      { code: readKeyProbeScript(probeId, cleanup) },
    ])) as { probed?: unknown; keyDown?: unknown; keyUp?: unknown } | null | undefined;
    if (!raw || raw.probed !== true) return { probed: false, keyDown: 0, keyUp: 0 };
    return { probed: true, keyDown: Number(raw.keyDown) || 0, keyUp: Number(raw.keyUp) || 0 };
  } catch {
    return { probed: false, keyDown: 0, keyUp: 0 };
  }
}

function noEventsDeliveredError(target: BrowserInputTarget, kind: "click" | "key"): BrowserError {
  const tabHidden = target.visible?.() === false;
  return new BrowserError(
    "ELEMENT_NOT_ACTIONABLE",
    tabHidden
      ? `Browser tab is hidden/inactive (visible=false) and did not receive ${kind} input; call browser_tab action="activate" or open the Browser panel`
      : `Browser ${kind} did not reach the page`,
    {
      retryable: true,
      recovery: { reason: "stale-state", remediation: "wait-and-retry-once", retryAfterMs: 200 },
      details: {
        reason: tabHidden ? "tab-hidden" : "no-events-dispatched",
        ...(tabHidden ? { tabVisible: false } : {}),
      },
    },
  );
}

export async function pressBrowserKey(
  target: BrowserInputTarget,
  key: string,
  modifiers: BrowserInputModifier[],
): Promise<void> {
  const canonicalKey = normalizeBrowserKey(key);
  const releaseDebugger = target.cdp.acquire(target.tabId);
  let focusEmulationEnabled = false;
  let activeKeyProbeId: string | undefined;
  try {
    await target.cdp
      .sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: true })
      .then(() => {
        focusEmulationEnabled = true;
      })
      .catch(() => undefined);
    await target.withSyntheticInput(async () => {
      const backgroundMode = target.visible?.() === false;
      if (backgroundMode && cdpKeyDescriptor(canonicalKey)) {
        const probeId = randomUUID();
        const probeArmed = await armKeyProbe(target, probeId);
        if (probeArmed) activeKeyProbeId = probeId;
        await dispatchCdpKey(target, canonicalKey, modifiers);
        if (!probeArmed) return;
        await abortableDelay(24);
        const cdpResult = await readKeyProbe(target, probeId, true);
        activeKeyProbeId = undefined;
        if (!cdpResult.probed || cdpResult.keyDown > 0 || cdpResult.keyUp > 0) return;
        throw noEventsDeliveredError(target, "key");
      }

      const probeId = randomUUID();
      const probeArmed = await armKeyProbe(target, probeId);
      if (probeArmed) activeKeyProbeId = probeId;
      focusForForegroundInput(target);
      target.contents.sendInputEvent({ type: "keyDown", keyCode: canonicalKey, modifiers });
      if (canonicalKey.length === 1 && !modifiers.some((modifier) => modifier !== "shift")) {
        target.contents.sendInputEvent({ type: "char", keyCode: canonicalKey, modifiers });
      }
      target.contents.sendInputEvent({ type: "keyUp", keyCode: canonicalKey, modifiers });
      if (!probeArmed) return;

      await abortableDelay(24);
      const result = await readKeyProbe(target, probeId, true);
      activeKeyProbeId = undefined;
      if (!result.probed || result.keyDown > 0 || result.keyUp > 0) return;

      if (cdpKeyDescriptor(canonicalKey)) {
        const fallbackProbeId = randomUUID();
        const fallbackArmed = await armKeyProbe(target, fallbackProbeId);
        if (fallbackArmed) activeKeyProbeId = fallbackProbeId;
        await dispatchCdpKey(target, canonicalKey, modifiers);
        if (fallbackArmed) {
          await abortableDelay(24);
          const fallbackResult = await readKeyProbe(target, fallbackProbeId, true);
          activeKeyProbeId = undefined;
          if (!fallbackResult.probed || fallbackResult.keyDown > 0 || fallbackResult.keyUp > 0) return;
        }
      }
      throw noEventsDeliveredError(target, "key");
    });
  } finally {
    if (activeKeyProbeId) {
      await target.contents
        .executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [{ code: cleanupKeyProbeScript(activeKeyProbeId) }])
        .catch(() => undefined);
    }
    if (focusEmulationEnabled) {
      await target.cdp
        .sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: false })
        .catch(() => undefined);
    }
    releaseDebugger();
  }
}

export async function scrollBrowserPage(
  target: BrowserInputTarget,
  input: { x?: number; y?: number },
  deltaX: number,
  deltaY: number,
  signal: AbortSignal,
): Promise<void> {
  const viewport = (await target.contents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
    { code: `({ width: Math.max(1, innerWidth), height: Math.max(1, innerHeight) })` },
  ])) as { width?: unknown; height?: unknown };
  const x = clampInteger(input.x ?? Number(viewport.width) / 2, 0, Math.max(0, Number(viewport.width) - 1));
  const y = clampInteger(input.y ?? Number(viewport.height) / 2, 0, Math.max(0, Number(viewport.height) - 1));
  const segments = target.humanized() ? clampInteger(Math.max(Math.abs(deltaX), Math.abs(deltaY)) / 180, 2, 12) : 1;
  const releaseScrollFocus = target.cdp.acquire(target.tabId);
  let focusEmulationEnabled = false;
  try {
    await target.cdp.sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
    await ensureTouchEmulation(target);
    focusEmulationEnabled = true;
    await target.withSyntheticInput(async () => {
      const backgroundMode = target.visible?.() === false;
      focusForForegroundInput(target);
      const cursor = activeCursor(target);
      if (cursor) {
        await runCursorFeedback(signal, () => cursor.move({ x, y }, { touch: Boolean(target.device?.touch), signal }));
        await runCursorFeedback(signal, () => cursor.scroll({ x, y }, { deltaX, deltaY }));
      }
      const scaledX = Math.round(x * (target.device?.scale ?? 1));
      const scaledY = Math.round(y * (target.device?.scale ?? 1));
      for (let index = 0; index < segments; index += 1) {
        throwIfInputAborted(signal);
        const segmentDeltaX = Math.round(deltaX / segments);
        const segmentDeltaY = Math.round(deltaY / segments);
        if (backgroundMode) {
          await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: scaledX,
            y: scaledY,
            deltaX: segmentDeltaX,
            deltaY: segmentDeltaY,
          });
        } else {
          target.contents.sendInputEvent({
            type: "mouseWheel",
            x: scaledX,
            y: scaledY,
            deltaX: segmentDeltaX,
            deltaY: segmentDeltaY,
            canScroll: true,
          });
        }
        if (segments > 1) await abortableDelay(randomBetween(12, 38), signal);
      }
      await abortableDelay(32, signal);
    });
  } finally {
    if (focusEmulationEnabled) {
      await target.cdp
        .sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: false })
        .catch(() => undefined);
    }
    releaseScrollFocus();
  }
}

interface ClickProbeSnapshot {
  probed: boolean;
  touchStart: number;
  touchEnd: number;
  touchCancel: number;
  pointerDown: number;
  pointerUp: number;
  mouseDown: number;
  mouseUp: number;
  click: number;
}

const CLICK_PROBE_EMPTY: ClickProbeSnapshot = {
  probed: false,
  touchStart: 0,
  touchEnd: 0,
  touchCancel: 0,
  pointerDown: 0,
  pointerUp: 0,
  mouseDown: 0,
  mouseUp: 0,
  click: 0,
};

function armClickProbeScript(probeId: string): string {
  return `(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return { armed: false };
    const prev = globalThis.__piClickProbe;
    if (prev && typeof prev.cleanup === 'function') prev.cleanup();
    const state = {
      id: ${JSON.stringify(probeId)},
      probed: true,
      touchStart: 0,
      touchEnd: 0,
      touchCancel: 0,
      pointerDown: 0,
      pointerUp: 0,
      mouseDown: 0,
      mouseUp: 0,
      click: 0,
    };
    const onEvent = (event) => {
      if (!event.isTrusted) return;
      switch (event.type) {
        case 'touchstart': state.touchStart += 1; break;
        case 'touchend': state.touchEnd += 1; break;
        case 'touchcancel': state.touchCancel += 1; break;
        case 'pointerdown': state.pointerDown += 1; break;
        case 'pointerup': state.pointerUp += 1; break;
        case 'mousedown': state.mouseDown += 1; break;
        case 'mouseup': state.mouseUp += 1; break;
        case 'click': state.click += 1; break;
      }
    };
    const types = ['touchstart', 'touchend', 'touchcancel', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click'];
    for (const type of types) document.addEventListener(type, onEvent, { capture: true, passive: true });
    state.cleanup = () => {
      for (const type of types) document.removeEventListener(type, onEvent, { capture: true });
      if (globalThis.__piClickProbe === state) globalThis.__piClickProbe = undefined;
    };
    globalThis.__piClickProbe = state;
    return { armed: true };
  })()`;
}

function readClickProbeScript(probeId: string, cleanup: boolean): string {
  return `(() => {
    const state = globalThis.__piClickProbe;
    if (!state || state.id !== ${JSON.stringify(probeId)}) return { probed: false };
    const snapshot = {
      probed: true,
      touchStart: state.touchStart,
      touchEnd: state.touchEnd,
      touchCancel: state.touchCancel,
      pointerDown: state.pointerDown,
      pointerUp: state.pointerUp,
      mouseDown: state.mouseDown,
      mouseUp: state.mouseUp,
      click: state.click,
    };
    if (${cleanup}) state.cleanup?.();
    return snapshot;
  })()`;
}

function cleanupClickProbeScript(probeId: string): string {
  return `(() => {
    const state = globalThis.__piClickProbe;
    if (state && state.id === ${JSON.stringify(probeId)}) state.cleanup?.();
  })()`;
}

async function armClickProbe(target: BrowserInputTarget, probeId: string): Promise<boolean> {
  try {
    const raw = (await target.contents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
      { code: armClickProbeScript(probeId) },
    ])) as { armed?: unknown } | null | undefined;
    return raw?.armed === true;
  } catch {
    return false;
  }
}

async function readClickProbe(
  target: BrowserInputTarget,
  probeId: string,
  cleanup: boolean,
): Promise<ClickProbeSnapshot> {
  try {
    const raw = (await target.contents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
      { code: readClickProbeScript(probeId, cleanup) },
    ])) as Partial<ClickProbeSnapshot> | null | undefined;
    if (!raw || raw.probed !== true) return CLICK_PROBE_EMPTY;
    return {
      probed: true,
      touchStart: Number(raw.touchStart) || 0,
      touchEnd: Number(raw.touchEnd) || 0,
      touchCancel: Number(raw.touchCancel) || 0,
      pointerDown: Number(raw.pointerDown) || 0,
      pointerUp: Number(raw.pointerUp) || 0,
      mouseDown: Number(raw.mouseDown) || 0,
      mouseUp: Number(raw.mouseUp) || 0,
      click: Number(raw.click) || 0,
    };
  } catch {
    return CLICK_PROBE_EMPTY;
  }
}

function clickReleaseMissing(snapshot: ClickProbeSnapshot): boolean {
  return snapshot.probed && snapshot.click === 0 && snapshot.mouseUp === 0 && snapshot.pointerUp === 0;
}

async function waitForClickProbe(
  target: BrowserInputTarget,
  probeId: string,
  expectedClicks: number,
  signal: AbortSignal,
  maxWaitMs = 160,
): Promise<ClickProbeSnapshot> {
  const deadline = Date.now() + maxWaitMs;
  let last = CLICK_PROBE_EMPTY;
  for (;;) {
    last = await readClickProbe(target, probeId, false);
    if (!last.probed || last.click >= expectedClicks) return last;
    if (last.touchCancel > 0 && last.click === 0) {
      await abortableDelay(20, signal);
      return await readClickProbe(target, probeId, false);
    }
    if (Date.now() >= deadline) return last;
    await abortableDelay(20, signal);
  }
}

async function dispatchTouchTapSequence(
  target: BrowserInputTarget,
  point: { x: number; y: number },
  logicalPoint: { x: number; y: number },
  clickCount: 1 | 2,
  signal: AbortSignal,
): Promise<void> {
  const touchTimeoutMs = Math.max(3_000, target.actionTimeoutMs?.() ?? 15_000);
  const touchTimeoutOptions = {
    message: "Browser touch input timed out",
    recovery: { reason: "stale-state" as const, remediation: "wait-and-retry-once" as const, retryAfterMs: 250 },
  };
  const cursor = activeCursor(target);
  if (cursor) {
    await runCursorFeedback(signal, () =>
      cursor.move(logicalPoint, { touch: true, signal, minDurationMs: CURSOR_PRE_CLICK_DWELL_MS }),
    );
  }
  for (let index = 0; index < clickCount; index += 1) {
    throwIfInputAborted(signal);
    let pressFailed = false;
    try {
      if (cursor && index === 0) {
        await runCursorFeedback(signal, () => cursor.click(logicalPoint, { button: "left", clickCount, touch: true }));
      }
      throwIfInputAborted(signal);
      await withTimeout(
        target.cdp.sendCommand(target.tabId, "Input.emulateTouchFromMouseEvent", {
          type: "mousePressed",
          x: Math.round(point.x),
          y: Math.round(point.y),
          button: "left",
        }),
        touchTimeoutMs,
        "ACTION_TIMEOUT",
        signal,
        touchTimeoutOptions,
      );
      await abortableDelay(24, signal);
    } catch (error) {
      pressFailed = true;
      throw error;
    } finally {
      const release = withTimeout(
        target.cdp.sendCommand(target.tabId, "Input.emulateTouchFromMouseEvent", {
          type: "mouseReleased",
          x: Math.round(point.x),
          y: Math.round(point.y),
          button: "left",
        }),
        pressFailed ? Math.min(touchTimeoutMs, 3_000) : touchTimeoutMs,
        "ACTION_TIMEOUT",
        undefined,
        touchTimeoutOptions,
      );
      if (pressFailed) {
        await release.catch(() => undefined);
      } else {
        await release;
      }
    }
    if (index + 1 < clickCount) await abortableDelay(32, signal);
  }
  throwIfInputAborted(signal);
}

async function dispatchMouseClickSequence(
  target: BrowserInputTarget,
  x: number,
  y: number,
  logicalPoint: { x: number; y: number },
  scale: number,
  button: "left" | "middle" | "right",
  clickCount: 1 | 2,
  cdpModifiers: number,
  signal: AbortSignal,
): Promise<void> {
  const cursor = activeCursor(target);
  const previousPoint = cursor?.lastPoint?.();
  if (cursor) {
    await runCursorFeedback(signal, () =>
      cursor.move(logicalPoint, { touch: false, signal, minDurationMs: CURSOR_PRE_CLICK_DWELL_MS }),
    );
  }
  throwIfInputAborted(signal);
  if (target.humanized()) {
    let startX: number;
    let startY: number;
    if (previousPoint && Number.isFinite(previousPoint.x) && Number.isFinite(previousPoint.y)) {
      startX = previousPoint.x * scale;
      startY = previousPoint.y * scale;
    } else {
      const viewport = (await target.contents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [
        { code: `({ x: Math.max(0, innerWidth / 2), y: Math.max(0, innerHeight / 2) })` },
      ])) as { x?: unknown; y?: unknown };
      startX = Number(viewport.x) * scale || x;
      startY = Number(viewport.y) * scale || y;
    }
    const segments = randomBetween(3, 7);
    for (let index = 1; index <= segments; index += 1) {
      throwIfInputAborted(signal);
      const progress = index / segments;
      await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: Math.round(startX + (x - startX) * progress),
        y: Math.round(startY + (y - startY) * progress),
        modifiers: cdpModifiers,
      });
      await abortableDelay(randomBetween(8, 24), signal);
    }
  } else {
    throwIfInputAborted(signal);
    await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      modifiers: cdpModifiers,
    });
  }
  if (cursor) {
    await runCursorFeedback(signal, () => cursor.click(logicalPoint, { button, clickCount, touch: false }));
  }
  throwIfInputAborted(signal);
  await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button,
    buttons: cdpButtonMask(button),
    clickCount,
    modifiers: cdpModifiers,
  });
  if (target.humanized()) await abortableDelay(randomBetween(35, 105), signal);
  await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button,
    buttons: 0,
    clickCount,
    modifiers: cdpModifiers,
  });
  // A CDP command acknowledgement only confirms that Chromium accepted the
  // input. Queue a no-op in the isolated world so non-navigation handlers
  // have run before the click result is returned to the next Agent tool.
  await target.contents.executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [{ code: "true" }]).catch(() => undefined);
  await abortableDelay(32, signal);
}

export async function sendBrowserMouseClick(
  target: BrowserInputTarget,
  x: number,
  y: number,
  button: "left" | "middle" | "right",
  clickCount: 1 | 2,
  signal: AbortSignal,
  modifiers: BrowserInputModifier[] = [],
  preserveFocusEmulation = false,
): Promise<void> {
  focusForForegroundInput(target);
  const releaseDebugger = target.cdp.acquire(target.tabId);
  const scale = target.device?.scale ?? 1;
  const logicalPoint = { x, y };
  const point = { x: x * scale, y: y * scale };
  const cdpModifiers = cdpModifierMask(modifiers);
  let focusEmulationEnabled = false;
  let activeProbeId: string | undefined;
  try {
    await target.cdp.sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
    await ensureTouchEmulation(target);
    focusEmulationEnabled = true;
    if (target.device?.touch && button === "left" && modifiers.length === 0) {
      const probeId = randomUUID();
      const probeArmed = await armClickProbe(target, probeId);
      if (probeArmed) activeProbeId = probeId;
      await dispatchTouchTapSequence(target, point, logicalPoint, clickCount, signal);
      if (!probeArmed) {
        await target.contents
          .executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [{ code: "true" }])
          .catch(() => undefined);
        return;
      }
      const result = await waitForClickProbe(target, probeId, clickCount, signal);
      await readClickProbe(target, probeId, true);
      activeProbeId = undefined;
      if (!clickReleaseMissing(result)) return;

      // Touch sequence was cancelled (touchcancel) or dropped without reaching
      // the DOM. Reset Chromium's touch emulator first so any queued tap
      // flushes or clears, then fall back to pure mouse dispatch if needed.
      try {
        const flushProbeId = randomUUID();
        const flushArmed = await armClickProbe(target, flushProbeId);
        if (flushArmed) activeProbeId = flushProbeId;
        await target.cdp
          .sendCommand(target.tabId, "Emulation.setTouchEmulationEnabled", { enabled: false })
          .catch(() => undefined);
        await target.cdp
          .sendCommand(target.tabId, "Emulation.setEmitTouchEventsForMouse", { enabled: false })
          .catch(() => undefined);
        await abortableDelay(16, signal);
        const afterReset = flushArmed ? await readClickProbe(target, flushProbeId, true) : CLICK_PROBE_EMPTY;
        activeProbeId = undefined;
        if (flushArmed && !clickReleaseMissing(afterReset)) return;

        const fallbackProbeId = randomUUID();
        const fallbackArmed = await armClickProbe(target, fallbackProbeId);
        if (fallbackArmed) activeProbeId = fallbackProbeId;
        await dispatchMouseClickSequence(
          target,
          Math.round(point.x),
          Math.round(point.y),
          logicalPoint,
          scale,
          button,
          clickCount,
          cdpModifiers,
          signal,
        );
        if (fallbackArmed) {
          const fallbackResult = await waitForClickProbe(target, fallbackProbeId, clickCount, signal);
          await readClickProbe(target, fallbackProbeId, true);
          activeProbeId = undefined;
          if (clickReleaseMissing(fallbackResult)) {
            throw noEventsDeliveredError(target, "click");
          }
        }
      } finally {
        await ensureTouchEmulation(target).catch(() => undefined);
      }
      return;
    }
    const desktopProbeId = randomUUID();
    const desktopProbeArmed = await armClickProbe(target, desktopProbeId);
    if (desktopProbeArmed) activeProbeId = desktopProbeId;
    await dispatchMouseClickSequence(
      target,
      point.x,
      point.y,
      logicalPoint,
      scale,
      button,
      clickCount,
      cdpModifiers,
      signal,
    );
    if (desktopProbeArmed) {
      const desktopResult = await waitForClickProbe(
        target,
        desktopProbeId,
        button === "left" ? clickCount : 0,
        signal,
        120,
      );
      await readClickProbe(target, desktopProbeId, true);
      activeProbeId = undefined;
      if (clickReleaseMissing(desktopResult)) {
        throw noEventsDeliveredError(target, "click");
      }
    }
  } finally {
    if (activeProbeId) {
      await target.contents
        .executeJavaScriptInIsolatedWorld(SNAPSHOT_WORLD_ID, [{ code: cleanupClickProbeScript(activeProbeId) }])
        .catch(() => undefined);
    }
    if (focusEmulationEnabled && !preserveFocusEmulation) {
      await target.cdp
        .sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: false })
        .catch(() => undefined);
    }
    releaseDebugger();
  }
}

export async function hoverBrowserPoint(
  target: BrowserInputTarget,
  x: number,
  y: number,
  signal: AbortSignal,
): Promise<void> {
  const scale = target.device?.scale ?? 1;
  const release = target.cdp.acquire(target.tabId);
  let focusEmulationEnabled = false;
  try {
    await target.cdp.sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
    await ensureTouchEmulation(target);
    focusEmulationEnabled = true;
    await target.withSyntheticInput(async () => {
      focusForForegroundInput(target);
      const cursor = activeCursor(target);
      if (cursor) {
        await runCursorFeedback(signal, () => cursor.move({ x, y }, { touch: Boolean(target.device?.touch), signal }));
      }
      throwIfInputAborted(signal);
      await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: Math.round(x * scale),
        y: Math.round(y * scale),
      });
      await abortableDelay(target.humanized() ? randomBetween(24, 60) : 16, signal);
    });
  } finally {
    if (focusEmulationEnabled) {
      await target.cdp
        .sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: false })
        .catch(() => undefined);
    }
    release();
  }
}

export async function dragBrowserPoints(
  target: BrowserInputTarget,
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps: number,
  signal: AbortSignal,
): Promise<void> {
  const scale = target.device?.scale ?? 1;
  const startX = Math.round(from.x * scale);
  const startY = Math.round(from.y * scale);
  const endX = Math.round(to.x * scale);
  const endY = Math.round(to.y * scale);
  const release = target.cdp.acquire(target.tabId);
  let focusEmulationEnabled = false;
  try {
    await target.cdp.sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
    await ensureTouchEmulation(target);
    focusEmulationEnabled = true;
    await target.withSyntheticInput(async () => {
      focusForForegroundInput(target);
      const cursor = activeCursor(target);
      const touch = Boolean(target.device?.touch);
      if (cursor) {
        await runCursorFeedback(signal, () => cursor.move(from, { touch, signal }));
      }
      throwIfInputAborted(signal);
      await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: startX,
        y: startY,
      });
      throwIfInputAborted(signal);
      await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: startX,
        y: startY,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      let released = false;
      let lastX = startX;
      let lastY = startY;
      try {
        if (cursor) {
          // Advance the overlay glide and the real pointer steps over the same
          // duration so both reach `to` together before mouseReleased.
          const distance = Math.hypot(to.x - from.x, to.y - from.y);
          const durationMs = clampInteger(180 + distance * 0.35, 180, 420);
          const cursorDrag = runCursorFeedback(
            signal,
            () => cursor.drag(from, to, { touch, signal, durationMs }),
            durationMs + CURSOR_FEEDBACK_TIMEOUT_MS,
          );
          const realDrag = (async () => {
            const startedAt = Date.now();
            for (let index = 1; index <= steps; index += 1) {
              throwIfInputAborted(signal);
              const progress = index / steps;
              const nextX = Math.round(startX + (endX - startX) * progress);
              const nextY = Math.round(startY + (endY - startY) * progress);
              await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: nextX,
                y: nextY,
                button: "left",
                buttons: 1,
              });
              lastX = nextX;
              lastY = nextY;
              if (index < steps) {
                const targetElapsedMs = (durationMs * index) / steps;
                const waitMs = targetElapsedMs - (Date.now() - startedAt);
                if (waitMs > 0) await abortableDelay(waitMs, signal);
              }
            }
          })();
          await Promise.all([cursorDrag, realDrag]);
        } else {
          for (let index = 1; index <= steps; index += 1) {
            throwIfInputAborted(signal);
            const progress = index / steps;
            const nextX = Math.round(startX + (endX - startX) * progress);
            const nextY = Math.round(startY + (endY - startY) * progress);
            await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x: nextX,
              y: nextY,
              button: "left",
              buttons: 1,
            });
            lastX = nextX;
            lastY = nextY;
            if (target.humanized()) await abortableDelay(randomBetween(10, 28), signal);
          }
        }
        throwIfInputAborted(signal);
        await target.cdp.sendCommand(target.tabId, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: endX,
          y: endY,
          button: "left",
          buttons: 0,
          clickCount: 1,
        });
        released = true;
      } finally {
        if (!released) {
          await target.cdp
            .sendCommand(target.tabId, "Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: lastX,
              y: lastY,
              button: "left",
              buttons: 0,
              clickCount: 1,
            })
            .catch(() => undefined);
        }
      }
      await abortableDelay(32, signal);
    });
  } finally {
    if (focusEmulationEnabled) {
      await target.cdp
        .sendCommand(target.tabId, "Emulation.setFocusEmulationEnabled", { enabled: false })
        .catch(() => undefined);
    }
    release();
  }
}

export function isPoint(value: unknown): value is {
  x: number;
  y: number;
  externalUrl?: string;
  actionable?: boolean;
  reason?: string;
  coveredBy?: string;
} {
  return (
    !!value &&
    typeof value === "object" &&
    Number.isFinite((value as { x?: unknown }).x) &&
    Number.isFinite((value as { y?: unknown }).y)
  );
}

function randomBetween(minimum: number, maximum: number): number {
  return Math.floor(minimum + Math.random() * (maximum - minimum + 1));
}

export function validateInputModifiers(value: BrowserInputModifier[]): BrowserInputModifier[] {
  if (!Array.isArray(value) || value.length > 4) {
    throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser input modifiers are invalid");
  }
  const allowed = new Set<BrowserInputModifier>(["alt", "control", "meta", "shift"]);
  const result = [...new Set(value)];
  if (result.some((modifier) => !allowed.has(modifier))) {
    throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser input modifiers are invalid");
  }
  return result;
}

function cdpModifierMask(modifiers: BrowserInputModifier[]): number {
  return modifiers.reduce((mask, modifier) => {
    if (modifier === "alt") return mask | 1;
    if (modifier === "control") return mask | 2;
    if (modifier === "meta") return mask | 4;
    return mask | 8;
  }, 0);
}

function cdpButtonMask(button: "left" | "middle" | "right"): number {
  if (button === "left") return 1;
  if (button === "right") return 2;
  return 4;
}
