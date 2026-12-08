import { useEffect, useState } from "react";
import { call, subscribe } from "@/lib/api-client";

export interface PeerProjectActivity {
  total: number;
  hosts: Array<{ hostId: string; running: number }>;
}

/**
 * Received running counts per project, aggregated across paired hosts.
 * Courtesy signal only: the agent host expires stale entries, so an offline
 * peer's counts decay instead of freezing a warning on screen.
 */
export function usePeerActivity(): ReadonlyMap<string, PeerProjectActivity> {
  const [byProject, setByProject] = useState<ReadonlyMap<string, PeerProjectActivity>>(() => new Map());
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    const apply = (hosts: Array<{ hostId: string; projects: Array<{ projectId: string; running: number }> }>) => {
      if (disposed) return;
      const map = new Map<string, PeerProjectActivity>();
      for (const host of hosts) {
        for (const entry of host.projects) {
          if (entry.running <= 0) continue;
          const current = map.get(entry.projectId) ?? { total: 0, hosts: [] };
          current.total += entry.running;
          current.hosts.push({ hostId: host.hostId, running: entry.running });
          map.set(entry.projectId, current);
        }
      }
      setByProject(map);
    };
    void call("peers.activity")
      .then((result) => apply(result.hosts))
      .catch(() => {});
    void subscribe("peers.activity", "*", (event) => apply(event.hosts))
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
  return byProject;
}
