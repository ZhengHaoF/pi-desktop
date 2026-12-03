import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AI_FEEDBACK_DEFAULTS,
  normalizeAiFeedbackInput,
  normalizeAiFeedbackRecord,
  normalizeAiFeedbackSettings,
  type AiFeedbackInput,
  type AiFeedbackRecord,
  type AiFeedbackSettings,
} from "../../shared/ai-feedback.ts";

interface FeedbackMetadata {
  sessionId?: string;
  projectName?: string;
  appVersion?: string;
}

function writeJson(filename: string, value: unknown): void {
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filename}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    renameSync(temporaryPath, filename);
    try {
      chmodSync(filename, 0o600);
    } catch {
      // Best effort on platforms without POSIX modes.
    }
  } catch (error) {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // Preserve the original write error.
    }
    throw error;
  }
}

/** Desktop-owned feedback preferences and records; the Pi CLI never writes these files. */
export class AiFeedbackStore {
  private settingsCache: AiFeedbackSettings | undefined;
  private recordsCache: AiFeedbackRecord[] | undefined;
  private settingsTail: Promise<unknown> = Promise.resolve();
  private recordsTail: Promise<unknown> = Promise.resolve();

  private readonly settingsFilename: string;
  private readonly recordsFilename: string;

  constructor(settingsFilename: string, recordsFilename: string) {
    this.settingsFilename = settingsFilename;
    this.recordsFilename = recordsFilename;
  }

  getSettings(): AiFeedbackSettings {
    if (this.settingsCache) return this.settingsCache;
    try {
      const raw = readFileSync(this.settingsFilename, "utf8");
      this.settingsCache = normalizeAiFeedbackSettings(JSON.parse(raw));
    } catch {
      this.settingsCache = { ...AI_FEEDBACK_DEFAULTS };
    }
    return this.settingsCache;
  }

  setEnabled(enabled: boolean): Promise<AiFeedbackSettings> {
    const operation = this.settingsTail.then(() => {
      const settings = normalizeAiFeedbackSettings({ ...this.getSettings(), enabled });
      writeJson(this.settingsFilename, { version: 1, ...settings });
      this.settingsCache = settings;
      return settings;
    });
    this.settingsTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  list(): AiFeedbackRecord[] {
    return [...this.loadRecords()].reverse();
  }

  private loadRecords(): AiFeedbackRecord[] {
    if (this.recordsCache) return this.recordsCache;
    try {
      const raw = readFileSync(this.recordsFilename, "utf8");
      const parsed = JSON.parse(raw) as { records?: unknown };
      if (!Array.isArray(parsed.records)) throw new Error("invalid records array");
      this.recordsCache = parsed.records.map(normalizeAiFeedbackRecord);
      return this.recordsCache;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.recordsCache = [];
        return this.recordsCache;
      }
      throw new Error(`AI_FEEDBACK_STORAGE: unable to read feedback records: ${String(error)}`);
    }
  }

  add(input: AiFeedbackInput, metadata: FeedbackMetadata = {}): Promise<AiFeedbackRecord> {
    const normalized = normalizeAiFeedbackInput(input);
    const operation = this.recordsTail.then(() => {
      const existing = this.loadRecords();
      if (metadata.sessionId) {
        const duplicate = existing.find(
          (record) =>
            record.sessionId === metadata.sessionId &&
            record.category === normalized.category &&
            record.content === normalized.content,
        );
        if (duplicate) return duplicate;
      }
      const record: AiFeedbackRecord = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        ...normalized,
        ...(metadata.sessionId ? { sessionId: metadata.sessionId } : {}),
        ...(metadata.projectName ? { projectName: metadata.projectName } : {}),
        ...(metadata.appVersion ? { appVersion: metadata.appVersion } : {}),
      };
      const records = [...existing, record];
      writeJson(this.recordsFilename, { version: 1, records });
      this.recordsCache = records;
      return record;
    });
    this.recordsTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  remove(id: string): Promise<boolean> {
    const operation = this.recordsTail.then(() => {
      const records = this.loadRecords();
      const remaining = records.filter((record) => record.id !== id);
      if (remaining.length === records.length) return false;
      writeJson(this.recordsFilename, { version: 1, records: remaining });
      this.recordsCache = remaining;
      return true;
    });
    this.recordsTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
}
