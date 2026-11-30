/**
 * Crash policy for uncaught errors in the agent-host utilityProcess.
 *
 * Node delivers some child-process pipe failures as uncaught exceptions from
 * deep inside the socket layer ("read ENOTCONN" on Windows overlapped pipes).
 * They point at one execFile call whose stdio pipe never came up — the Host is
 * otherwise healthy and the supervisor restart is pure downtime. Classify the
 * transient I/O family as survivable: log it and keep serving.
 */

export type UncaughtErrorAction = "exit" | "continue";

/** I/O errno codes raised from socket/pipe internals that one spawn can hit. */
const TRANSIENT_IO_CODES = new Set([
  "ENOTCONN",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EAGAIN",
  "EMFILE",
  "ENFILE",
]);

const SOCKET_TRACE_FRAMES = ["node:net", "node:internal/streams", "node:internal/child_process", "node:child_process"];

function errorFrom(value: unknown): NodeJS.ErrnoException | null {
  return value instanceof Error && typeof (value as NodeJS.ErrnoException).code === "string"
    ? (value as NodeJS.ErrnoException)
    : null;
}

/**
 * A transient I/O errno whose stack bottoms out in the socket/spawn layer is
 * one failed child-process pipe, not Host corruption: keep running. Everything
 * else (TypeError, assertion failures, any business logic throw) still exits —
 * an unknown-state Host must not keep serving requests.
 */
export function classifyUncaughtError(error: unknown): UncaughtErrorAction {
  const errno = errorFrom(error);
  if (!errno?.code || !TRANSIENT_IO_CODES.has(errno.code)) return "exit";
  const stack = errno.stack ?? "";
  return SOCKET_TRACE_FRAMES.some((frame) => stack.includes(frame)) ? "continue" : "exit";
}
