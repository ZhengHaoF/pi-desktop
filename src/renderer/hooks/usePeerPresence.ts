import { useEffect, useState } from "react";
import { call, subscribe } from "@/lib/api-client";
import type { PeerPresence, PeerPresenceState } from "../../contract/desktop";

/**
 * Live paired-host presence for badges: one initial `projects.hosts` snapshot
 * plus `peers.changed` transitions pushed by the agent host. Hosts the peer
 * plane does not know (plane off / unpaired) simply stay absent from the map.
 */
export function usePeerPresence(): ReadonlyMap<string, PeerPresence> {
  const [hosts, setHosts] = useState<ReadonlyMap<string, PeerPresence>>(() => new Map());
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    const apply = (list: Array<{ hostId: string; label?: string; online?: boolean; state?: PeerPresenceState }>) => {
      if (disposed) return;
      setHosts(
        new Map(
          list.map((host) => [
            host.hostId,
            {
              hostId: host.hostId,
              ...(host.label ? { label: host.label } : {}),
              online: host.online === true,
              state: host.state ?? (host.online === true ? "online" : "offline"),
            },
          ]),
        ),
      );
    };
    void call("projects.hosts")
      .then((result) => apply(result.hosts))
      .catch(() => {});
    void subscribe("peers.changed", "*", (event) => apply(event.hosts))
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
  return hosts;
}
