import { existsSync, readFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  ScheduledTask,
  ScheduledTaskDraft,
  ScheduledTaskLastRun,
  ScheduledTaskModelSelection,
} from "../../contract/scheduled-tasks";
import { atomicWrite } from "../channels/config-store";
import { assertCadence, type ScheduledTaskCadence } from "./cadence";

export interface ScheduledTaskRecord extends ScheduledTask {
  lastRun?: ScheduledTaskLastRun;
}

type ScheduledTaskFile = {
  version: 1;
  tasks: ScheduledTaskRecord[];
};

const EMPTY_FILE: ScheduledTaskFile = { version: 1, tasks: [] };

export interface ScheduledTaskStoreOptions {
  now?: () => number;
  createId?: () => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeModel(value: unknown): ScheduledTaskModelSelection | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new Error("Scheduled task model is invalid");
  return {
    provider: requiredString(value.provider, "Scheduled task model provider"),
    modelId: requiredString(value.modelId, "Scheduled task model ID"),
  };
}

function normalizeCadence(value: unknown): ScheduledTaskCadence {
  const cadence = value as ScheduledTaskCadence;
  assertCadence(cadence);
  return structuredClone(cadence);
}

function normalizeLastRun(value: unknown): ScheduledTaskLastRun | undefined {
  if (!isRecord(value)) return undefined;
  if (value.outcome !== "ok" && value.outcome !== "failed" && value.outcome !== "skipped") return undefined;
  if (typeof value.at !== "number" || !Number.isFinite(value.at) || value.at <= 0) return undefined;
  return {
    outcome: value.outcome,
    at: value.at,
    ...(optionalString(value.error) ? { error: optionalString(value.error) } : {}),
    ...(optionalString(value.sessionId) ? { sessionId: optionalString(value.sessionId) } : {}),
  };
}

function normalizeTimestamp(value: unknown, fallback: string): string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : fallback;
}

function normalizeRecord(value: unknown, nowIso: string): ScheduledTaskRecord | null {
  if (!isRecord(value)) return null;
  try {
    const lastRun = normalizeLastRun(value.lastRun);
    return {
      id: requiredString(value.id, "Scheduled task id"),
      projectId: requiredString(value.projectId, "Scheduled task projectId"),
      cwd: path.resolve(requiredString(value.cwd, "Scheduled task cwd")),
      name: requiredString(value.name, "Scheduled task name"),
      prompt: requiredString(value.prompt, "Scheduled task prompt"),
      cadence: normalizeCadence(value.cadence),
      model: normalizeModel(value.model),
      enabled: value.enabled !== false,
      createdAt: normalizeTimestamp(value.createdAt, nowIso),
      updatedAt: normalizeTimestamp(value.updatedAt, nowIso),
      ...(lastRun ? { lastRun } : {}),
    };
  } catch {
    return null;
  }
}

export interface NormalizedScheduledTaskDraft {
  id?: string;
  projectId: string;
  cwd: string;
  name: string;
  prompt: string;
  cadence: ScheduledTaskCadence;
  model: ScheduledTaskModelSelection | null;
  enabled: boolean;
}

export function normalizeScheduledTaskDraft(draft: ScheduledTaskDraft): NormalizedScheduledTaskDraft {
  if (!isRecord(draft)) throw new Error("Scheduled task is required");
  const id = optionalString(draft.id);
  return {
    ...(id ? { id } : {}),
    projectId: requiredString(draft.projectId, "Scheduled task projectId"),
    cwd: path.resolve(requiredString(draft.cwd, "Scheduled task cwd")),
    name: requiredString(draft.name, "Scheduled task name"),
    prompt: requiredString(draft.prompt, "Scheduled task prompt"),
    cadence: normalizeCadence(draft.cadence),
    model: normalizeModel(draft.model),
    enabled: draft.enabled === true,
  };
}

/**
 * JSON persistence for scheduled tasks.
 *
 * The file is intentionally boring: one versioned object, atomic writes, and a
 * corrupt-syntax backup instead of losing the whole list to a hand-edited file.
 * Individual malformed records are dropped so one bad entry cannot prevent every
 * other task in the project from loading.
 */
export class ScheduledTaskStore {
  private data: ScheduledTaskFile;
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly createId: () => string;

  constructor(filePath: string, options: ScheduledTaskStoreOptions = {}) {
    this.filePath = filePath;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
    this.data = this.read();
  }

  private read(): ScheduledTaskFile {
    if (!existsSync(this.filePath)) return structuredClone(EMPTY_FILE);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
    } catch (error) {
      if (error instanceof SyntaxError) {
        renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
        return structuredClone(EMPTY_FILE);
      }
      throw error;
    }
    if (!isRecord(parsed) || parsed.version !== 1) {
      throw new Error(`Unsupported scheduled tasks version: ${String(isRecord(parsed) ? parsed.version : undefined)}`);
    }
    const nowIso = new Date(this.now()).toISOString();
    const seen = new Set<string>();
    const tasks: ScheduledTaskRecord[] = [];
    for (const value of Array.isArray(parsed.tasks) ? parsed.tasks : []) {
      const record = normalizeRecord(value, nowIso);
      if (!record || seen.has(record.id)) continue;
      seen.add(record.id);
      tasks.push(record);
    }
    return { version: 1, tasks };
  }

  private persist(): void {
    atomicWrite(this.filePath, this.data);
  }

  private matches(record: ScheduledTaskRecord, projectId: string, cwd: string): boolean {
    return record.projectId === projectId && record.cwd === path.resolve(cwd);
  }

  list(projectId: string, cwd: string): ScheduledTaskRecord[] {
    return structuredClone(this.data.tasks.filter((task) => this.matches(task, projectId, cwd)));
  }

  all(): ScheduledTaskRecord[] {
    return structuredClone(this.data.tasks);
  }

  get(taskId: string): ScheduledTaskRecord | undefined {
    const found = this.data.tasks.find((task) => task.id === taskId);
    return found ? structuredClone(found) : undefined;
  }

  upsert(draft: ScheduledTaskDraft): ScheduledTaskRecord {
    const normalized = normalizeScheduledTaskDraft(draft);
    const nowIso = new Date(this.now()).toISOString();
    const existingIndex = normalized.id ? this.data.tasks.findIndex((task) => task.id === normalized.id) : -1;
    if (existingIndex >= 0) {
      const existing = this.data.tasks[existingIndex];
      if (existing.projectId !== normalized.projectId || existing.cwd !== normalized.cwd) {
        throw new Error("Scheduled task belongs to another project");
      }
      const updated: ScheduledTaskRecord = {
        ...existing,
        projectId: normalized.projectId,
        cwd: normalized.cwd,
        name: normalized.name,
        prompt: normalized.prompt,
        cadence: normalized.cadence,
        model: normalized.model,
        enabled: normalized.enabled,
        updatedAt: nowIso,
      };
      this.data.tasks[existingIndex] = updated;
      this.persist();
      return structuredClone(updated);
    }
    const created: ScheduledTaskRecord = {
      id: normalized.id ?? this.createId(),
      projectId: normalized.projectId,
      cwd: normalized.cwd,
      name: normalized.name,
      prompt: normalized.prompt,
      cadence: normalized.cadence,
      model: normalized.model,
      enabled: normalized.enabled,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    if (this.data.tasks.some((task) => task.id === created.id)) {
      throw new Error("Scheduled task id already exists");
    }
    this.data.tasks.push(created);
    this.persist();
    return structuredClone(created);
  }

  remove(projectId: string, cwd: string, taskId: string): boolean {
    const before = this.data.tasks.length;
    this.data.tasks = this.data.tasks.filter((task) => !(task.id === taskId && this.matches(task, projectId, cwd)));
    if (this.data.tasks.length === before) return false;
    this.persist();
    return true;
  }

  setEnabled(projectId: string, cwd: string, taskId: string, enabled: boolean): ScheduledTaskRecord | undefined {
    const found = this.data.tasks.find((task) => task.id === taskId && this.matches(task, projectId, cwd));
    if (!found) return undefined;
    found.enabled = enabled;
    found.updatedAt = new Date(this.now()).toISOString();
    this.persist();
    return structuredClone(found);
  }

  recordRun(taskId: string, lastRun: ScheduledTaskLastRun): ScheduledTaskRecord | undefined {
    const found = this.data.tasks.find((task) => task.id === taskId);
    if (!found) return undefined;
    found.lastRun = structuredClone(lastRun);
    this.persist();
    return structuredClone(found);
  }
}
