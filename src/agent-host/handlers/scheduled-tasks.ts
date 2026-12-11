import type { ApiHandler } from "../../contract/rpc";
import { RpcError } from "../../contract/types";
import type { ScheduledTaskManager } from "../scheduled/scheduled-task-manager";

export function initializeScheduledTasks(
  manager: Pick<ScheduledTaskManager, "initialize">,
  report: (message: string) => void = (message) => {
    try {
      process.parentPort?.postMessage({ type: "log", message: `[scheduled-tasks] initialization failed: ${message}` });
    } catch {
      /* ignore logging failure */
    }
  },
): void {
  try {
    void manager.initialize().catch((error) => report(error instanceof Error ? error.message : String(error)));
  } catch (error) {
    report(error instanceof Error ? error.message : String(error));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new RpcError({ code: "BAD_REQUEST", message: `${label} is required` });
  }
  return value;
}

type ScheduledTaskHandlers = {
  list: NonNullable<ApiHandler["scheduledTasks.list"]>;
  upsert: NonNullable<ApiHandler["scheduledTasks.upsert"]>;
  remove: NonNullable<ApiHandler["scheduledTasks.delete"]>;
  setEnabled: NonNullable<ApiHandler["scheduledTasks.setEnabled"]>;
  runNow: NonNullable<ApiHandler["scheduledTasks.runNow"]>;
};

export function createScheduledTaskHandlers(
  manager: Pick<ScheduledTaskManager, "list" | "upsert" | "remove" | "setEnabled" | "runNow">,
) {
  return {
    list: async (params) => {
      if (!isRecord(params))
        throw new RpcError({ code: "BAD_REQUEST", message: "Scheduled task list params are required" });
      return manager.list(requiredString(params.projectId, "projectId"), requiredString(params.cwd, "cwd"));
    },

    upsert: async (params) => {
      if (!isRecord(params) || !isRecord(params.task)) {
        throw new RpcError({ code: "BAD_REQUEST", message: "Scheduled task is required" });
      }
      return manager.upsert(params.task as Parameters<ScheduledTaskManager["upsert"]>[0]);
    },

    remove: async (params) => {
      if (!isRecord(params))
        throw new RpcError({ code: "BAD_REQUEST", message: "Scheduled task delete params are required" });
      return manager.remove(
        requiredString(params.projectId, "projectId"),
        requiredString(params.cwd, "cwd"),
        requiredString(params.taskId, "taskId"),
      );
    },

    setEnabled: async (params) => {
      if (!isRecord(params)) throw new RpcError({ code: "BAD_REQUEST", message: "Scheduled task params are required" });
      if (typeof params.enabled !== "boolean") {
        throw new RpcError({ code: "BAD_REQUEST", message: "enabled must be a boolean" });
      }
      return manager.setEnabled(
        requiredString(params.projectId, "projectId"),
        requiredString(params.cwd, "cwd"),
        requiredString(params.taskId, "taskId"),
        params.enabled,
      );
    },

    runNow: async (params) => {
      if (!isRecord(params))
        throw new RpcError({ code: "BAD_REQUEST", message: "Scheduled task run params are required" });
      return manager.runNow(
        requiredString(params.projectId, "projectId"),
        requiredString(params.cwd, "cwd"),
        requiredString(params.taskId, "taskId"),
      );
    },
  } satisfies ScheduledTaskHandlers;
}
