import { useSyncExternalStore } from "react";

/**
 * Coordination between fullscreen DOM overlays and the native Browser surface.
 *
 * The built-in browser renders into a Main-owned Electron WebContentsView that
 * is positioned over the window at the right panel's bounds. Native views
 * composite above all web content, so DOM overlays (image lightbox, modals,
 * …) can never cover it with z-index alone. Overlays that must visually cover
 * the whole window register here while they are open; the Browser dock reads
 * the count and hides the native surface until the last overlay releases.
 *
 * Usage (typically inside a mount effect):
 *
 *   useEffect(() => beginBrowserOcclusion(), []);
 *
 * The returned release function is idempotent, so it is safe as an effect
 * cleanup under StrictMode's double-invoked effects.
 */

let occlusionCount = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function beginBrowserOcclusion(): () => void {
  occlusionCount += 1;
  emit();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // Clamp at zero so a stray release can never unhide the surface while a
    // genuine overlay is still open.
    occlusionCount = Math.max(0, occlusionCount - 1);
    emit();
  };
}

export function subscribeBrowserOcclusion(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isBrowserOccluded(): boolean {
  return occlusionCount > 0;
}

export function useBrowserOccluded(): boolean {
  return useSyncExternalStore(subscribeBrowserOcclusion, isBrowserOccluded, isBrowserOccluded);
}
