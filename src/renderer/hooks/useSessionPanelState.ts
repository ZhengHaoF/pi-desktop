import { useEffect, useRef } from "react";
import { PANEL_HOME_TAB_ID } from "@/lib/file-tab-state";

/** The part of the right panel one conversation remembers. */
export interface SessionPanelSnapshot {
  open: boolean;
  /** Selected tab. A file tab id that is not open in this session simply fails to select. */
  activeTabId: string;
}

/**
 * Bucket for "no conversation yet" — a fresh draft, or a project with no session
 * selected. Those screens share one panel state; there is no id to scope by.
 */
export const DRAFT_PANEL_KEY = "\u0000draft";

export const DEFAULT_SESSION_PANEL: SessionPanelSnapshot = { open: false, activeTabId: PANEL_HOME_TAB_ID };

export function sessionPanelKey(sessionId: string | null | undefined): string {
  return sessionId ?? DRAFT_PANEL_KEY;
}

/**
 * The right panel belongs to the conversation: opening it, and picking which
 * tool tab it shows, must not follow the user into the next session. Only the
 * panel's own state is scoped here — the tabs inside it keep their own scoping
 * (file tabs by project, Browser tabs by session).
 *
 * The map is deliberately in-memory: a restart returns every conversation to the
 * collapsed panel, and a deleted session leaves nothing behind on disk.
 */
export function useSessionPanelState({
  sessionId,
  open,
  activeTabId,
  onRestore,
}: {
  sessionId: string | null;
  open: boolean;
  activeTabId: string;
  onRestore: (snapshot: SessionPanelSnapshot) => void;
}) {
  const key = sessionPanelKey(sessionId);
  const snapshotsRef = useRef(new Map<string, SessionPanelSnapshot>());
  // Live values, so leaving a conversation stores what it actually looked like.
  // Written during render on purpose: the switch effect must never read the
  // snapshot from a previous commit, or the conversation being left would be
  // remembered as the one being entered.
  const liveRef = useRef<SessionPanelSnapshot>({ open, activeTabId });
  liveRef.current = { open, activeTabId };
  const keyRef = useRef(key);
  const restoreRef = useRef(onRestore);
  restoreRef.current = onRestore;

  useEffect(() => {
    const previousKey = keyRef.current;
    if (previousKey === key) return;
    keyRef.current = key;
    const previous = liveRef.current;
    // A draft that just became a real session keeps the panel the user opened
    // while composing it, instead of snapping shut mid-send.
    if (previousKey === DRAFT_PANEL_KEY) snapshotsRef.current.set(key, previous);
    const next = snapshotsRef.current.get(key) ?? DEFAULT_SESSION_PANEL;
    snapshotsRef.current.set(previousKey, previous);
    restoreRef.current(next);
  }, [key]);
}
