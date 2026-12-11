/**
 * Renderer data source for one project's scheduled tasks.
 *
 * The Agent Host owns persistence and the timers; this hook only mirrors the
 * snapshot it publishes and re-reads it when the host announces a change. That
 * keeps the dialog dumb: every mutation returns the host's new snapshot, and a
 * run finishing in the background arrives through the same channel.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  deleteScheduledTask,
  listScheduledTasks,
  runScheduledTaskNow,
  setScheduledTaskEnabled,
  subscribeScheduledTasksChanged,
  upsertScheduledTask,
} from "@/lib/api-client";
import type { ScheduledTaskDraft as ScheduledTaskDraftContract, ScheduledTaskView } from "@contract/scheduled-tasks";

export type {
  ScheduledTaskCadence,
  ScheduledTaskModelSelection,
  ScheduledTaskOutcome,
  ScheduledTaskView,
} from "@contract/scheduled-tasks";

/** Form draft scoped by this hook; projectId/cwd come from the hook arguments. */
export type ScheduledTaskDraft = Omit<ScheduledTaskDraftContract, "projectId" | "cwd">;

export interface ScheduledTasksStore {
  tasks: ScheduledTaskView[];
  loading: boolean;
  error: string | null;
  upsert: (draft: ScheduledTaskDraft) => Promise<void>;
  remove: (taskId: string) => Promise<void>;
  setEnabled: (taskId: string, enabled: boolean) => Promise<void>;
  runNow: (taskId: string) => Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useScheduledTasks(projectId: string, cwd: string): ScheduledTasksStore {
  const [tasks, setTasks] = useState<ScheduledTaskView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const snapshot = await listScheduledTasks(projectId, cwd);
      if (requestRef.current !== request) return;
      setTasks(snapshot.tasks);
      setError(null);
    } catch (cause) {
      if (requestRef.current !== request) return;
      setTasks([]);
      setError(errorMessage(cause));
    } finally {
      if (requestRef.current === request) setLoading(false);
    }
  }, [cwd, projectId]);

  useEffect(() => {
    void load();
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    void subscribeScheduledTasksChanged((event) => {
      if (event.projectId === projectId && event.cwd === cwd) void load();
    })
      .then((off) => {
        if (cancelled) off();
        else unsubscribe = off;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      requestRef.current += 1;
      unsubscribe?.();
    };
  }, [cwd, load, projectId]);

  const applySnapshot = useCallback(
    async (operation: () => Promise<{ tasks: ScheduledTaskView[] }>) => {
      try {
        const snapshot = await operation();
        setTasks(snapshot.tasks);
        setError(null);
      } catch (cause) {
        setError(errorMessage(cause));
        await load();
      }
    },
    [load],
  );

  const upsert = useCallback(
    async (draft: ScheduledTaskDraft) => {
      await applySnapshot(() => upsertScheduledTask({ ...draft, projectId, cwd }));
    },
    [applySnapshot, cwd, projectId],
  );

  const remove = useCallback(
    async (taskId: string) => {
      await applySnapshot(() => deleteScheduledTask(projectId, cwd, taskId));
    },
    [applySnapshot, cwd, projectId],
  );

  const setEnabled = useCallback(
    async (taskId: string, enabled: boolean) => {
      await applySnapshot(() => setScheduledTaskEnabled(projectId, cwd, taskId, enabled));
    },
    [applySnapshot, cwd, projectId],
  );

  const runNow = useCallback(
    async (taskId: string) => {
      try {
        const { result } = await runScheduledTaskNow(projectId, cwd, taskId);
        setError(null);
        setTasks((current) =>
          current.map((task) =>
            task.id === taskId
              ? {
                  ...task,
                  lastRun: {
                    outcome: result.outcome,
                    at: result.finishedAt,
                    ...(result.error ? { error: result.error } : {}),
                    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                  },
                }
              : task,
          ),
        );
      } catch (cause) {
        setError(errorMessage(cause));
        await load();
      }
    },
    [cwd, load, projectId],
  );

  return { tasks, loading, error, upsert, remove, setEnabled, runNow };
}
