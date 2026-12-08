import { useCallback, useEffect, useState } from "react";
import { call, subscribe } from "@/lib/api-client";
import type { SessionWriter, WriterAcquireResult } from "../../contract/types";

export interface SessionWriterState {
  enabled: boolean;
  writer?: SessionWriter;
  /** This host holds the lease. */
  held: boolean;
  /** A peer holds the lease: sending is blocked until takeover/release. */
  blocked: boolean;
  busy: boolean;
  acquire: (force?: boolean) => Promise<WriterAcquireResult>;
  release: () => Promise<void>;
  refresh: () => void;
}

/**
 * Writer-lease state for one shared session: an initial `sessions.writerState`
 * snapshot plus `sessions.writerChanged` pushes. `blocked` is true only when a
 * peer holds the lease; idle sessions auto-acquire on send, held sessions send
 * normally. Disabled (non-shared / new) sessions are inert.
 */
export function useSessionWriter(sessionId: string | null | undefined, enabled: boolean): SessionWriterState {
  const [writer, setWriter] = useState<SessionWriter | undefined>(undefined);
  const [held, setHeld] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    if (!enabled || !sessionId) return;
    void call("sessions.writerState", { sessionId })
      .then((result) => {
        setWriter(result.writer);
        setHeld(result.held === true);
      })
      .catch(() => {});
  }, [enabled, sessionId]);

  useEffect(() => {
    if (!enabled || !sessionId) {
      setWriter(undefined);
      setHeld(false);
      return;
    }
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    const apply = (result: { writer?: SessionWriter; held?: boolean }) => {
      if (disposed) return;
      setWriter(result.writer);
      setHeld(result.held === true);
    };
    void call("sessions.writerState", { sessionId })
      .then(apply)
      .catch(() => {});
    void subscribe("sessions.writerChanged", "*", (event) => {
      if (disposed || event.sessionId !== sessionId) return;
      setWriter(event.writer);
      // `held` is authoritative only from writerState; re-read it on change.
      void call("sessions.writerState", { sessionId })
        .then(apply)
        .catch(() => {});
    })
      .then((off) => {
        if (disposed) off();
        else unsubscribe = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [enabled, sessionId]);

  const acquire = useCallback(
    async (force?: boolean): Promise<WriterAcquireResult> => {
      if (!sessionId) return { granted: false, reason: "not-found" };
      setBusy(true);
      try {
        const result = await call("sessions.writerAcquire", { sessionId, ...(force ? { force: true } : {}) });
        const state = await call("sessions.writerState", { sessionId });
        setWriter(state.writer);
        setHeld(state.held === true);
        return result;
      } catch {
        return { granted: false, reason: "offline" };
      } finally {
        setBusy(false);
      }
    },
    [sessionId],
  );

  const release = useCallback(async () => {
    if (!sessionId) return;
    await call("sessions.writerRelease", { sessionId }).catch(() => {});
    setHeld(false);
    setWriter(undefined);
  }, [sessionId]);

  return {
    enabled,
    writer,
    held,
    blocked: enabled && writer !== undefined && !held,
    busy,
    acquire,
    release,
    refresh,
  };
}
