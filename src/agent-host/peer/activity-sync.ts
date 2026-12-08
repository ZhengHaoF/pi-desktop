/**
 * Lightweight running-session activity sync across paired hosts.
 *
 * Only counts travel: each host pushes {projectId, running} for its *shared*
 * projects when the running set changes (debounced), and pulls peers' counts
 * once the peer plane becomes ready. Received entries live in memory with a
 * TTL so a crashed or sleeping peer decays to "unknown" instead of freezing a
 * stale warning on screen. This is a courtesy signal, never a lock.
 */
export interface ProjectActivity {
  projectId: string;
  running: number;
}

export interface HostActivity {
  hostId: string;
  projects: ProjectActivity[];
}

export interface ActivitySyncOptions {
  hosts: () => readonly string[];
  request: (
    hostId: string,
    method: string,
    params: Record<string, unknown>,
  ) => Promise<{ ok: boolean; result?: unknown; error?: { code: string; message: string } }>;
  /** Local running counts, already filtered to shared projects by the app. */
  localCounts: () => Promise<ProjectActivity[]>;
  /** Receiver-side guard: counts for projects not shared here are dropped. */
  isSharedProject: (projectId: string) => Promise<boolean>;
  onChange?: (hosts: HostActivity[]) => void;
  log?: (message: string) => void;
  ttlMs?: number;
  debounceMs?: number;
}

const ACTIVITY_TTL_MS = 90_000;
const ACTIVITY_DEBOUNCE_MS = 2_000;
const ACTIVITY_SWEEP_MS = 30_000;
const ACTIVITY_MAX_PROJECTS = 50;
const ACTIVITY_MAX_RUNNING = 1000;

export function createActivitySync(options: ActivitySyncOptions) {
  const ttlMs = options.ttlMs ?? ACTIVITY_TTL_MS;
  const debounceMs = options.debounceMs ?? ACTIVITY_DEBOUNCE_MS;
  const received = new Map<string, { projects: ProjectActivity[]; ts: number }>();
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let lastSnapshotKey = "";

  function snapshot(): HostActivity[] {
    const now = Date.now();
    const out: HostActivity[] = [];
    for (const [hostId, entry] of received) {
      if (now - entry.ts >= ttlMs) continue;
      out.push({ hostId, projects: entry.projects });
    }
    return out;
  }

  function emitIfChanged(): void {
    const hosts = snapshot();
    const key = JSON.stringify(hosts);
    if (key === lastSnapshotKey) return;
    lastSnapshotKey = key;
    try {
      options.onChange?.(hosts);
    } catch {
      /* presence delivery is best-effort */
    }
  }

  function ensureSweep(): void {
    if (sweepTimer || disposed) return;
    sweepTimer = setInterval(() => {
      const now = Date.now();
      let removed = false;
      for (const [hostId, entry] of received) {
        if (now - entry.ts >= ttlMs) {
          received.delete(hostId);
          removed = true;
        }
      }
      if (removed) emitIfChanged();
    }, ACTIVITY_SWEEP_MS);
    if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  }

  async function accept(fromHostId: string, params: Record<string, unknown>): Promise<{ ok: true }> {
    const raw = Array.isArray(params.projects) ? params.projects : [];
    const projects: ProjectActivity[] = [];
    for (const item of raw.slice(0, ACTIVITY_MAX_PROJECTS)) {
      if (!item || typeof item !== "object") continue;
      const { projectId, running } = item as { projectId?: unknown; running?: unknown };
      if (typeof projectId !== "string" || !projectId) continue;
      if (typeof running !== "number" || !Number.isInteger(running) || running < 0 || running > ACTIVITY_MAX_RUNNING) {
        continue;
      }
      // Private projects never cross machines, even as bare counts.
      if (!(await options.isSharedProject(projectId))) continue;
      projects.push({ projectId, running });
    }
    received.set(fromHostId, { projects, ts: Date.now() });
    ensureSweep();
    emitIfChanged();
    return { ok: true };
  }

  const extras = {
    "peer.activity.update": (fromHostId: string, params: Record<string, unknown>) => accept(fromHostId, params),
    "peer.activity.get": async () => ({ projects: await options.localCounts() }),
  };

  async function pushNow(): Promise<void> {
    if (disposed) return;
    let projects: ProjectActivity[];
    try {
      projects = await options.localCounts();
    } catch (error) {
      options.log?.(`local counts failed: ${String(error)}`);
      return;
    }
    for (const hostId of options.hosts()) {
      try {
        await options.request(hostId, "peer.activity.update", { projects });
      } catch (error) {
        options.log?.(`push to ${hostId} failed: ${String(error)}`);
      }
    }
  }

  /** Debounced nudge from the running-set subscription; safe to call often. */
  function schedulePush(): void {
    if (disposed || pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void pushNow();
    }, debounceMs);
    if (typeof pushTimer.unref === "function") pushTimer.unref();
  }

  /** Recovery path after a (re)connect: pull every peer's current counts. */
  async function pullAll(): Promise<void> {
    if (disposed) return;
    for (const hostId of options.hosts()) {
      try {
        const response = await options.request(hostId, "peer.activity.get", {});
        if (response.ok) await accept(hostId, (response.result ?? {}) as Record<string, unknown>);
      } catch (error) {
        options.log?.(`pull from ${hostId} failed: ${String(error)}`);
      }
    }
  }

  function dispose(): void {
    disposed = true;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = null;
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
    received.clear();
  }

  return { extras, snapshot, schedulePush, pushNow, pullAll, dispose };
}
