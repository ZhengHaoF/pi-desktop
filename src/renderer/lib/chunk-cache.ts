/**
 * Shared cache for lazily imported UI chunks, used by both preload helpers
 * (idle/hover/startup) and open-time retries so concurrent callers share one
 * in-flight attempt.
 *
 * Rejection is never cached: the next `load()` retries the loader, and the
 * first successful attempt — from any caller — records the module for
 * `peek()`. This keeps a single transient failure (dev-server restart, a
 * chunk replaced by an app update) from permanently bricking a panel whose
 * later retries succeed.
 */
export function createChunkCache<T>(loader: () => Promise<T>): {
  load: () => Promise<T>;
  peek: () => T | null;
} {
  let pending: Promise<T> | null = null;
  let cached: T | null = null;
  return {
    load() {
      pending ??= loader().then(
        (module) => {
          cached = module;
          return module;
        },
        (error: unknown) => {
          pending = null;
          throw error;
        },
      );
      return pending;
    },
    peek() {
      return cached;
    },
  };
}
