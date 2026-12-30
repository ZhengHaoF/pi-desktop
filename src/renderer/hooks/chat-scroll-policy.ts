export const CHAT_BOTTOM_PROXIMITY_PX = 96;
export const USER_SCROLL_MIN_PX = 1;
export const TOUCH_SCROLL_UP_MIN_PX = 8;

export function isUpwardScrollKey(key: string): boolean {
  return key === "ArrowUp" || key === "PageUp" || key === "Home";
}

/** A downward finger movement reveals earlier content, equivalent to scrolling the viewport upward. */
export function isUpwardTouchGesture(startClientY: number | null, currentClientY: number): boolean {
  return startClientY !== null && currentClientY - startClientY >= TOUCH_SCROLL_UP_MIN_PX;
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  /** Combined height of the trailing spacers (active-run + docked ask panel), if present. */
  spacerHeight?: number;
}

export function isNearChatBottom(metrics: ScrollMetrics, threshold = CHAT_BOTTOM_PROXIMITY_PX): boolean {
  if (metrics.clientHeight <= 0) return true;
  // Trailing spacers inflate scrollHeight (one viewport for an active run,
  // the docked ask panel's overflow over the composer); the real content
  // ends spacerHeight above the raw scroll bottom.
  const contentHeight = metrics.scrollHeight - Math.max(0, metrics.spacerHeight ?? 0);
  const distance = contentHeight - metrics.clientHeight - metrics.scrollTop;
  return distance <= Math.max(0, threshold);
}

/** Breathing room kept between the last message and the docked ask panel's top edge. */
export const ASK_PANEL_SPACER_GAP_PX = 12;

/**
 * Tail spacer height that keeps the last message readable while the ask
 * panel is docked. The panel is absolutely positioned over the composer
 * dock, so only the part of its height exceeding the dock (which keeps the
 * hidden composer's space) reaches up over the transcript; the spacer must
 * lift the content end by exactly that overflow, plus a small gap. A panel
 * no taller than the dock occludes nothing and needs no spacer.
 */
export function askPanelOcclusionHeight(
  panelHeight: number,
  dockHeight: number,
  gapPx: number = ASK_PANEL_SPACER_GAP_PX,
): number {
  const overflow = Math.max(0, panelHeight) - Math.max(0, dockHeight);
  return overflow > 0 ? overflow + Math.max(0, gapPx) : 0;
}

export function didUserScrollUp(previousScrollTop: number, currentScrollTop: number): boolean {
  return currentScrollTop < previousScrollTop - USER_SCROLL_MIN_PX;
}

export function didUserScrollDown(previousScrollTop: number, currentScrollTop: number): boolean {
  return currentScrollTop > previousScrollTop + USER_SCROLL_MIN_PX;
}

export interface ScrollMagnetDisengageInput {
  previousScrollTop: number;
  currentScrollTop: number;
  now: number;
  userIntentUntil: number;
  sessionChangeIgnoreUntil: number;
}

export function shouldDisengageScrollMagnet(input: ScrollMagnetDisengageInput): boolean {
  if (!didUserScrollUp(input.previousScrollTop, input.currentScrollTop)) return false;
  // Session changes can produce synthetic upward scroll events while content
  // is replaced. Ignore those, but never ignore an explicit wheel/touch/key
  // gesture from the user during the same transition window.
  return input.now >= input.sessionChangeIgnoreUntil || input.now <= input.userIntentUntil;
}

export interface AutoFollowStopInput {
  previousScrollTop: number;
  currentScrollTop: number;
  now: number;
  userIntentUntil: number;
  programmaticScrollUntil: number;
  externalAutoFollow: boolean;
}

export function shouldStopChatAutoFollow(input: AutoFollowStopInput): boolean {
  if (input.now > input.userIntentUntil) return false;
  if (input.now < input.programmaticScrollUntil && !input.externalAutoFollow) return false;
  return didUserScrollUp(input.previousScrollTop, input.currentScrollTop);
}

export interface AutoFollowReattachInput {
  previousScrollTop: number;
  currentScrollTop: number;
  now: number;
  userIntentUntil: number;
  nearBottom: boolean;
}

export function shouldReattachChatAutoFollow(input: AutoFollowReattachInput): boolean {
  if (input.now > input.userIntentUntil) return false;
  if (!input.nearBottom) return false;
  return didUserScrollDown(input.previousScrollTop, input.currentScrollTop);
}
