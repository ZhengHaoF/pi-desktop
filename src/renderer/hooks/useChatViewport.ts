import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { AgentPhase, StreamingState } from "../lib/session-turn-state";
import {
  isNearChatBottom,
  isUpwardScrollKey,
  isUpwardTouchGesture,
  shouldDisengageScrollMagnet,
  shouldReattachChatAutoFollow,
  shouldStopChatAutoFollow,
} from "./chat-scroll-policy";

// Module-level scroll magnet: survives ChatWindow remounts (each session switch
// uses key={sessionKey} in AppShell, which would otherwise wipe every useRef).
// The preference is scoped to one session: a magnet state recorded for session
// X is invisible to session Y, which starts fresh with follow engaged — so a
// scroll-away in one conversation never stops another from landing on its
// newest content.
let scrollMagnetSession: string | null = null;
let scrollMagnetEngagedForSession = false;
function getScrollMagnetEngaged(sessionId: string | null): boolean {
  if (scrollMagnetSession !== sessionId) return true;
  return scrollMagnetEngagedForSession;
}
function setScrollMagnetEngaged(sessionId: string | null, value: boolean): void {
  scrollMagnetSession = sessionId;
  scrollMagnetEngagedForSession = value;
}
type ChatScrollBehavior = ScrollBehavior | "instant";

/** Programmatic smooth scrolling ignores the CSS preference, so honor reduced motion here. */
function motionSafeScrollBehavior(behavior: ChatScrollBehavior): ScrollBehavior {
  if (behavior !== "smooth") return behavior as ScrollBehavior;
  const reduced =
    typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  return reduced ? "auto" : "smooth";
}

const PROGRAMMATIC_SCROLL_IGNORE_MS = 700;
const USER_SCROLL_INTENT_MS = 1200;
/** After a session mount, content growth inside this window keeps snapping to the bottom. */
const SESSION_SNAP_WINDOW_MS = 800;

/**
 * Near-bottom check that ignores the trailing spacers: the full-viewport
 * run spacer while the agent runs, and the ask-panel spacer that lifts the
 * content end clear of the docked panel. Both can be present at once (the
 * agent is blocked on the ask), so their heights add up.
 */
function isNearBottomExcludingSpacer(container: HTMLElement): boolean {
  // At most one spacer of each kind is rendered, so single lookups suffice.
  const runSpacer = container.querySelector<HTMLElement>("[data-run-spacer]");
  const askSpacer = container.querySelector<HTMLElement>("[data-ask-spacer]");
  const spacerHeight = (runSpacer?.offsetHeight ?? 0) + (askSpacer?.offsetHeight ?? 0);
  return isNearChatBottom({
    scrollTop: container.scrollTop,
    scrollHeight: container.scrollHeight,
    clientHeight: container.clientHeight,
    spacerHeight,
  });
}
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Space", "Spacebar"]);

export interface ChatViewportOptions {
  agentRunning: boolean;
  agentRunningRef: RefObject<boolean>;
  agentPhase: AgentPhase;
  streamState: StreamingState;
  messageCount: number;
  loading: boolean;
  /** Identity of the loaded session — scopes the persisted follow magnet. */
  sessionId: string | null;
}

/** Owns DOM anchors, user scroll intent and all follow/restore subscriptions for one chat view. */
export function useChatViewport({
  agentRunning,
  agentRunningRef,
  agentPhase,
  streamState,
  messageCount,
  loading,
  sessionId,
}: ChatViewportOptions) {
  // True when the chat viewport has scrolled away from the bottom; drives the
  // floating "scroll to bottom" affordance in ChatWindow.
  const [isAwayFromBottom, setIsAwayFromBottom] = useState(false);

  const initialScrollDoneRef = useRef(false);
  const lastUserMsgRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToUserRef = useRef(false);
  const pendingHistoryPrependRef = useRef(false);
  const completionScrollAllowedRef = useRef(true);
  const userScrollIntentUntilRef = useRef(0);
  const ignoreProgrammaticScrollUntilRef = useRef(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const liveContentEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastScrollTopRef = useRef(0);
  const touchStartClientYRef = useRef<number | null>(null);
  const externalTurnAutoFollowRef = useRef(false);
  // Set when the user explicitly re-attaches the viewport to the newest
  // content (clicks "scroll to bottom"); live-follow then stays engaged until
  // the user scrolls away again or the run ends.
  // Restored from the module flag so the magnet survives session switches that
  // remount ChatWindow (key={sessionKey}); the flag itself is session-scoped,
  // so a different session id starts fresh with follow engaged.
  const autoFollowMagnetRef = useRef(getScrollMagnetEngaged(sessionId));
  const sessionChangeIgnoreScrollUntilRef = useRef(0);
  // Mount-time snap window: until it expires, any content growth re-snaps the
  // viewport to the bottom. This covers the load race where the first page
  // arrives, scrolls to the end, and then images/code highlighting/auto-loaded
  // older history grow the content while the measured heights were still stale.
  const sessionSnapUntilRef = useRef(0);
  // Whether the pending history prepend was captured while the mount snap
  // window was open (automatic older-page loads during mount) as opposed to a
  // manual load-earlier after the mount settled. Only the latter may cancel
  // the snap window.
  const prependDuringSnapRef = useRef(false);
  const activeRef = useRef(true);
  const interactionRevisionRef = useRef(0);
  const restoreFramesRef = useRef(new Set<number>());
  const disposeViewport = useCallback(() => {
    activeRef.current = false;
    interactionRevisionRef.current++;
    for (const frame of restoreFramesRef.current) cancelAnimationFrame(frame);
    restoreFramesRef.current.clear();
  }, []);
  useEffect(() => {
    activeRef.current = true;
    return disposeViewport;
  }, [disposeViewport]);

  const beginLocalTurn = useCallback(() => {
    if (!activeRef.current) return;
    interactionRevisionRef.current++;
    pendingScrollToUserRef.current = true;
    completionScrollAllowedRef.current = true;
  }, []);
  const beginExternalTurn = useCallback(() => {
    if (!activeRef.current) return;
    const container = scrollContainerRef.current;
    const shouldFollow = container ? isNearBottomExcludingSpacer(container) : true;
    externalTurnAutoFollowRef.current = shouldFollow;
    completionScrollAllowedRef.current = shouldFollow;
    if (container) lastScrollTopRef.current = container.scrollTop;
  }, []);
  const endExternalTurn = useCallback(() => {
    externalTurnAutoFollowRef.current = false;
  }, []);
  const prepareSessionChange = useCallback(() => {
    sessionChangeIgnoreScrollUntilRef.current = Date.now() + 1500;
    // Every session switch lands on the newest content; keep re-snapping while
    // the loaded transcript (and its images/highlights) finishes laying out.
    sessionSnapUntilRef.current = Date.now() + SESSION_SNAP_WINDOW_MS;
  }, []);
  const scheduleRestore = useCallback((callback: () => void) => {
    if (!activeRef.current) return;
    const pending: { frame?: number; completed: boolean } = { completed: false };
    pending.frame = requestAnimationFrame(() => {
      pending.completed = true;
      if (pending.frame !== undefined) restoreFramesRef.current.delete(pending.frame);
      if (activeRef.current) callback();
    });
    if (!pending.completed) restoreFramesRef.current.add(pending.frame);
  }, []);
  // Called when a session load settles: snap to the newest content (twice, so
  // a frame of layout cannot leave the view stranded). The mount snap window
  // keeps re-snapping while content grows. Both yield to explicit user scroll
  // intent — once the user takes over, the load must not yank them back.
  const restoreFollowAfterLoad = useCallback(() => {
    if (!activeRef.current) return;
    // Re-open the snap window at load-settle time: prepareSessionChange opens
    // it at switch time, but the session RPC + first render can take longer
    // than the window, which would expire it before the content even arrives.
    sessionSnapUntilRef.current = Date.now() + SESSION_SNAP_WINDOW_MS;
    const snap = () => {
      if (Date.now() <= userScrollIntentUntilRef.current) return;
      const element = agentRunningRef.current ? liveContentEndRef.current : messagesEndRef.current;
      element?.scrollIntoView({ behavior: "auto", block: "end" });
    };
    scheduleRestore(snap);
    scheduleRestore(() => scheduleRestore(snap));
  }, [agentRunningRef, scheduleRestore]);
  const capturePrependAnchor = useCallback(() => {
    if (!activeRef.current) return;
    pendingHistoryPrependRef.current = true;
    const element = scrollContainerRef.current;
    if (!element) return;
    // Automatic older-page loads during mount are captured while the viewport
    // sits at the newest content (near the bottom). A manual load-earlier is
    // captured with the reader up in history, far from the bottom — that one
    // keeps the classic anchor-restore behavior even inside the window.
    const duringSnap = Date.now() < sessionSnapUntilRef.current && isNearBottomExcludingSpacer(element);
    prependDuringSnapRef.current = duringSnap;
    const height = element.scrollHeight;
    const top = element.scrollTop;
    const run = interactionRevisionRef.current;
    const userIntent = userScrollIntentUntilRef.current;
    const localJumpPending = pendingScrollToUserRef.current;
    return () => {
      if (
        !activeRef.current ||
        scrollContainerRef.current !== element ||
        interactionRevisionRef.current !== run ||
        localJumpPending ||
        pendingScrollToUserRef.current ||
        userScrollIntentUntilRef.current !== userIntent ||
        // During the mount snap window the viewport belongs to the newest
        // content: auto-loaded older history must not pull it upward.
        duringSnap
      )
        return;
      ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
      element.scrollTop = top + element.scrollHeight - height;
    };
  }, []);
  const scrollToBottom = useCallback(
    (behavior: ChatScrollBehavior = "smooth") => {
      if (!activeRef.current) return;
      ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
      // Prefer the live-content end anchor. When the agent is running there is
      // a full-viewport spacer below it (see ChatWindow), and messagesEndRef
      // sits AFTER that spacer — scrolling to it lands in blank footer space
      // with the real content still above the fold.
      const el = agentRunningRef.current ? liveContentEndRef.current : messagesEndRef.current;
      el?.scrollIntoView({ behavior: motionSafeScrollBehavior(behavior), block: "end" });
    },
    [agentRunningRef],
  );

  const scrollLiveContentToBottom = useCallback(() => {
    if (!activeRef.current) return;
    ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    liveContentEndRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, []);

  const scrollUserMsgToTop = useCallback(() => {
    if (!activeRef.current) return;
    const container = scrollContainerRef.current;
    const el = lastUserMsgRef.current;
    if (!container || !el) return;
    const elAbsTop = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    container.scrollTo({ top: elAbsTop - 16, behavior: motionSafeScrollBehavior("smooth") });
  }, []);

  const updateScrollPresence = useCallback(() => {
    if (!activeRef.current) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const nearBottom = isNearBottomExcludingSpacer(container);
    // Bail out of re-renders when the value is unchanged.
    setIsAwayFromBottom((prev) => (prev === !nearBottom ? prev : !nearBottom));
  }, []);

  // Flags only: the live-follow effect owns the actual scrolling. Shared by the
  // explicit reattach button and by the user scrolling back to the bottom.
  const engageAutoFollow = useCallback(() => {
    if (!activeRef.current) return;
    completionScrollAllowedRef.current = true;
    autoFollowMagnetRef.current = true;
    setScrollMagnetEngaged(sessionId, true);
  }, [sessionId]);

  // "Scroll to bottom": snap to the end and re-magnet the viewport so the next
  // streaming ticks keep following until the user scrolls away again.
  const reattachAutoFollow = useCallback(() => {
    if (!activeRef.current) return;
    interactionRevisionRef.current++;
    pendingHistoryPrependRef.current = false;
    externalTurnAutoFollowRef.current = false;
    engageAutoFollow();
    pendingScrollToUserRef.current = false;
    initialScrollDoneRef.current = true;
    userScrollIntentUntilRef.current = 0;
    scrollToBottom("auto");
  }, [engageAutoFollow, scrollToBottom]);

  // Compaction rewrites the transcript in place, so the rows behind the reader
  // are gone: land on the rewritten end even after an explicit scroll away, and
  // keep following from there. The reloaded rows commit a frame later, so snap
  // again once they are laid out.
  const reattachAutoFollowAfterCommit = useCallback(() => {
    reattachAutoFollow();
    scheduleRestore(reattachAutoFollow);
  }, [reattachAutoFollow, scheduleRestore]);

  const disengageAutoFollowForExplicitUpwardGesture = useCallback(() => {
    if (!activeRef.current) return;
    completionScrollAllowedRef.current = false;
    externalTurnAutoFollowRef.current = false;
    autoFollowMagnetRef.current = false;
    setScrollMagnetEngaged(sessionId, false);
  }, [sessionId]);

  const markUserScrollIntent = useCallback(
    (event: Event) => {
      if (!activeRef.current) return;
      if (event instanceof KeyboardEvent) {
        if (!SCROLL_KEYS.has(event.key)) return;
        if (
          event.target instanceof Element &&
          event.target.closest("input, textarea, [contenteditable]:not([contenteditable='false'])")
        )
          return;
      }
      interactionRevisionRef.current++;
      const container = scrollContainerRef.current;
      if (container) lastScrollTopRef.current = container.scrollTop;
      userScrollIntentUntilRef.current = Date.now() + USER_SCROLL_INTENT_MS;

      // Explicit upward gestures release the follow magnet immediately. Waiting
      // for scroll-position deltas loses during streaming: every follow frame
      // refreshes the programmatic-scroll guard, so a small user scroll-up gets
      // swallowed and the view snaps back down.
      const isUpwardGesture =
        (event instanceof WheelEvent && event.deltaY < 0 && !event.ctrlKey) || // ctrl+wheel = pinch-zoom, not scroll
        (event instanceof KeyboardEvent && isUpwardScrollKey(event.key));
      if (isUpwardGesture) disengageAutoFollowForExplicitUpwardGesture();
    },
    [disengageAutoFollowForExplicitUpwardGesture],
  );

  const handleTouchStart = useCallback(
    (event: TouchEvent) => {
      touchStartClientYRef.current = event.touches[0]?.clientY ?? null;
      markUserScrollIntent(event);
    },
    [markUserScrollIntent],
  );

  const handleTouchMove = useCallback(
    (event: TouchEvent) => {
      const currentClientY = event.touches[0]?.clientY;
      if (currentClientY === undefined) return;
      // Every touch movement is explicit intent: a long downward drag must keep
      // the intent window alive so arriving at the bottom can re-attach follow.
      markUserScrollIntent(event);
      if (!isUpwardTouchGesture(touchStartClientYRef.current, currentClientY)) return;
      disengageAutoFollowForExplicitUpwardGesture();
      touchStartClientYRef.current = currentClientY;
    },
    [disengageAutoFollowForExplicitUpwardGesture, markUserScrollIntent],
  );

  const handleTouchEnd = useCallback(() => {
    touchStartClientYRef.current = null;
  }, []);

  const handleScrollPositionChange = useCallback(() => {
    if (!activeRef.current) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const previousScrollTop = lastScrollTopRef.current;
    const currentScrollTop = container.scrollTop;
    lastScrollTopRef.current = currentScrollTop;
    updateScrollPresence();
    if (!agentRunningRef.current) {
      // Idle upward movement normally disengages the magnet so the next run
      // does not unexpectedly resume auto-follow. During session transitions,
      // the policy filters synthetic movement but still accepts explicit user
      // input. Scrolling back to the bottom re-engages the magnet.
      const now = Date.now();
      if (
        shouldDisengageScrollMagnet({
          previousScrollTop,
          currentScrollTop,
          now,
          userIntentUntil: userScrollIntentUntilRef.current,
          sessionChangeIgnoreUntil: sessionChangeIgnoreScrollUntilRef.current,
        })
      ) {
        autoFollowMagnetRef.current = false;
        setScrollMagnetEngaged(sessionId, false);
      } else if (now >= sessionChangeIgnoreScrollUntilRef.current && isNearBottomExcludingSpacer(container)) {
        autoFollowMagnetRef.current = true;
        setScrollMagnetEngaged(sessionId, true);
      }
      return;
    }
    const now = Date.now();
    // Local prompts deliberately move the user's message to the top; retain
    // the old programmatic-scroll guard for that path. During external
    // auto-follow, explicit upward input must win even while follow frames are
    // producing their own scroll events.
    if (
      shouldStopChatAutoFollow({
        previousScrollTop,
        currentScrollTop,
        now,
        userIntentUntil: userScrollIntentUntilRef.current,
        programmaticScrollUntil: ignoreProgrammaticScrollUntilRef.current,
        externalAutoFollow: externalTurnAutoFollowRef.current,
      })
    ) {
      completionScrollAllowedRef.current = false;
      externalTurnAutoFollowRef.current = false;
      // shouldStopChatAutoFollow only accepts explicit user intent, so it must
      // win even while a session-transition guard is active.
      autoFollowMagnetRef.current = false;
      setScrollMagnetEngaged(sessionId, false);
    } else if (
      shouldReattachChatAutoFollow({
        previousScrollTop,
        currentScrollTop,
        now,
        userIntentUntil: userScrollIntentUntilRef.current,
        nearBottom: isNearBottomExcludingSpacer(container),
      })
    ) {
      // Explicitly scrolled back to the newest content mid-run: resume follow
      // immediately instead of resuming out the full intent window.
      interactionRevisionRef.current++;
      pendingHistoryPrependRef.current = false;
      userScrollIntentUntilRef.current = 0;
      engageAutoFollow();
    }
  }, [agentRunningRef, engageAutoFollow, updateScrollPresence, sessionId]);

  useEffect(() => {
    window.addEventListener("keydown", markUserScrollIntent);
    window.addEventListener("pointerdown", markUserScrollIntent, { passive: true });
    return () => {
      window.removeEventListener("keydown", markUserScrollIntent);
      window.removeEventListener("pointerdown", markUserScrollIntent);
    };
  }, [markUserScrollIntent]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.addEventListener("wheel", markUserScrollIntent, { passive: true });
    container.addEventListener("touchstart", handleTouchStart, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: true });
    container.addEventListener("touchend", handleTouchEnd, { passive: true });
    container.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("wheel", markUserScrollIntent);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("touchend", handleTouchEnd);
      container.removeEventListener("touchcancel", handleTouchEnd);
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [
    messageCount,
    loading,
    handleScrollPositionChange,
    markUserScrollIntent,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
  ]);

  useEffect(() => {
    if (messageCount > 0) {
      const prepended = pendingHistoryPrependRef.current;
      pendingHistoryPrependRef.current = false;
      const prependDuringSnap = prependDuringSnapRef.current;
      prependDuringSnapRef.current = false;
      if (pendingScrollToUserRef.current) {
        pendingScrollToUserRef.current = false;
        initialScrollDoneRef.current = true;
        scrollUserMsgToTop();
      } else if (prepended && initialScrollDoneRef.current) {
        // A prepend has its own viewport anchor; completion-follow would undo it.
        // A prepend also means the reader is browsing history — the mount snap
        // window's job is done, so it must not yank the view back down. Except
        // when the prepend was captured inside the snap window (automatic
        // older-page loads during mount): those grow content above the
        // viewport without restoring an anchor, so keep the window open and
        // let the snap effect below re-land on the newest content.
        if (!prependDuringSnap) sessionSnapUntilRef.current = 0;
        return;
      } else if (!initialScrollDoneRef.current) {
        initialScrollDoneRef.current = true;
        scrollToBottom("instant");
      } else if (!agentRunningRef.current && completionScrollAllowedRef.current) {
        scrollToBottom("smooth");
      }
    }
  }, [messageCount, agentRunning, agentRunningRef, scrollToBottom, scrollUserMsgToTop]);

  // Session-switch snap: while the mount window is open, any content growth
  // (auto-loaded older pages, images, highlighting) re-snaps to the bottom so
  // the freshly opened session always lands on its newest content. User scroll
  // intent cancels the remainder of the window — the user has taken over. A
  // prepend (manual "load earlier" or its anchor) also yields: the reader has
  // a position to keep, which only happens after the mount has settled.
  useEffect(() => {
    if (messageCount === 0 || pendingHistoryPrependRef.current) return;
    if (Date.now() >= sessionSnapUntilRef.current) return;
    if (Date.now() <= userScrollIntentUntilRef.current) return;
    const element = agentRunningRef.current ? liveContentEndRef.current : messagesEndRef.current;
    element?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [messageCount, agentRunningRef, messagesEndRef, liveContentEndRef]);

  useEffect(() => {
    if (!agentRunning || !completionScrollAllowedRef.current) return;
    if (!externalTurnAutoFollowRef.current && !autoFollowMagnetRef.current) return;
    const frame = requestAnimationFrame(() => {
      if (!completionScrollAllowedRef.current) return;
      if (!externalTurnAutoFollowRef.current && !autoFollowMagnetRef.current) return;
      if (Date.now() <= userScrollIntentUntilRef.current) return;
      scrollLiveContentToBottom();
    });
    return () => cancelAnimationFrame(frame);
  }, [
    agentRunning,
    agentPhase,
    messageCount,
    isAwayFromBottom,
    scrollLiveContentToBottom,
    streamState.streamingMessage,
  ]);

  // Keep "away from bottom" fresh when the viewport or message layout changes.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const ro = new ResizeObserver(() => {
      updateScrollPresence();
      // Content growth without a messageCount change (images, highlighting,
      // auto-loaded older pages) must re-snap while the mount window is open;
      // each re-snap extends the window so slow layout keeps landing at the
      // newest content instead of stranding the view above it. A pending
      // prepend anchor owns the position; explicit user intent has taken over.
      if (pendingHistoryPrependRef.current) return;
      if (Date.now() >= sessionSnapUntilRef.current) return;
      if (Date.now() <= userScrollIntentUntilRef.current) return;
      sessionSnapUntilRef.current = Date.now() + SESSION_SNAP_WINDOW_MS;
      const element = agentRunningRef.current ? liveContentEndRef.current : messagesEndRef.current;
      element?.scrollIntoView({ behavior: "auto", block: "end" });
    });
    ro.observe(container);
    // scrollHeight can change without resizing the viewport (for example when
    // an image loads or process details expand), so observe the content too.
    const content = liveContentEndRef.current?.parentElement;
    if (content) ro.observe(content);
    updateScrollPresence();
    return () => ro.disconnect();
  }, [loading, messageCount, updateScrollPresence, agentRunningRef]);

  // Content can grow without firing a scroll event (the streaming tail makes
  // the container taller while scrollTop stays put) — re-evaluate presence
  // after messages/streaming change.
  useEffect(() => {
    const t = setTimeout(updateScrollPresence, 30);
    return () => clearTimeout(t);
  }, [messageCount, streamState.isStreaming, streamState.streamingMessage, updateScrollPresence]);

  return {
    isAwayFromBottom,
    reattachAutoFollow,
    reattachAutoFollowAfterCommit,
    capturePrependAnchor,
    beginLocalTurn,
    beginExternalTurn,
    endExternalTurn,
    prepareSessionChange,
    restoreFollowAfterLoad,
    messagesEndRef,
    liveContentEndRef,
    scrollContainerRef,
    lastUserMsgRef,
    pendingScrollToUserRef,
    initialScrollDoneRef,
  };
}
