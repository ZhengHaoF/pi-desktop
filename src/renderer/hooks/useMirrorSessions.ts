import { useCallback, useEffect, useState } from "react";
import { call, subscribe } from "@/lib/api-client";
import type { MirrorSessionInfo } from "../../contract/types";

/**
 * Local session replicas mirrored from paired computers: one initial
 * `sessions.mirrorList` snapshot plus `sessions.mirrorChanged` pushes from the
 * agent host. Replicas are readable even when the origin is offline.
 */
export function useMirrorSessions(): { sessions: MirrorSessionInfo[]; refresh: () => void } {
  const [sessions, setSessions] = useState<MirrorSessionInfo[]>([]);
  const refresh = useCallback(() => {
    void call("sessions.mirrorList")
      .then((result) => setSessions(result.sessions))
      .catch(() => {});
  }, []);
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    const apply = (list: MirrorSessionInfo[]) => {
      if (!disposed) setSessions(list);
    };
    void call("sessions.mirrorList")
      .then((result) => apply(result.sessions))
      .catch(() => {});
    void subscribe("sessions.mirrorChanged", "*", (event) => apply(event.sessions))
      .then((off) => {
        if (disposed) off();
        else unsubscribe = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);
  return { sessions, refresh };
}
