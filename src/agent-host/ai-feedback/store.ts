import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AI_FEEDBACK_DEFAULTS,
  normalizeAiFeedbackInput,
  normalizeAiFeedbackRecord,
  normalizeAiFeedbackReplyInput,
  normalizeAiFeedbackSettings,
  type AiFeedbackInput,
  type AiFeedbackRecord,
  type AiFeedbackReply,
  type AiFeedbackReplyInput,
  type AiFeedbackSettings,
} from "../../shared/ai-feedback.ts";
import { withLockedJsonFile, type JsonRecord } from "../../shared/node/locked-json-file.ts";

interface FeedbackMetadata {
  sessionId?: string;
  projectName?: string;
  appVersion?: string;
}

interface FileStamp {
  mtimeMs: number;
  size: number;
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

function parseRecordsDocument(raw: string): JsonRecord {
  const parsed = JSON.parse(raw.replace(/^\uFEFF/u, "")) as { records?: unknown };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.records)) {
    throw new Error("invalid records array");
  }
  return { ...parsed, records: parsed.records.map(normalizeAiFeedbackRecord) } as JsonRecord;
}

function readRecordsFromCurrent(current: JsonRecord, text: string | null): AiFeedbackRecord[] {
  if (text === null) return [];
  if (!Array.isArray(current.records)) throw new Error("invalid records array");
  return current.records as AiFeedbackRecord[];
}

function readFileStamp(filename: string): FileStamp | null {
  try {
    const stat = statSync(filename);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`AI_FEEDBACK_STORAGE: unable to stat feedback records: ${String(error)}`);
  }
}

/**
 * Desktop-owned feedback preferences and records; the Pi CLI never writes these files.
 * Record mutations use cross-process file locking so an external feedback CLI can safely
 * read and reply while the desktop app is running.
 */
export class AiFeedbackStore {
  private settingsCache: AiFeedbackSettings | undefined;
  private recordsCache: AiFeedbackRecord[] | undefined;
  private recordsStamp: FileStamp | null | undefined;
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
    const stamp = readFileStamp(this.recordsFilename);
    if (stamp === null) {
      this.recordsCache = [];
      this.recordsStamp = null;
      return this.recordsCache;
    }
    if (
      this.recordsCache &&
      this.recordsStamp &&
      this.recordsStamp.mtimeMs === stamp.mtimeMs &&
      this.recordsStamp.size === stamp.size
    ) {
      return this.recordsCache;
    }
    try {
      const raw = readFileSync(this.recordsFilename, "utf8");
      const parsed = parseRecordsDocument(raw);
      this.recordsCache = parsed.records as AiFeedbackRecord[];
      this.recordsStamp = readFileStamp(this.recordsFilename) ?? stamp;
      return this.recordsCache;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.recordsCache = [];
        this.recordsStamp = null;
        return this.recordsCache;
      }
      throw new Error(`AI_FEEDBACK_STORAGE: unable to read feedback records: ${String(error)}`);
    }
  }

  private mutateRecords<T>(
    action: (records: AiFeedbackRecord[], save: (next: AiFeedbackRecord[]) => Promise<void>) => Promise<T> | T,
  ): Promise<T> {
    const operation = this.recordsTail.then(async () => {
      try {
        return await withLockedJsonFile(
          this.recordsFilename,
          async (current, saveJson, text) => {
            const existing = readRecordsFromCurrent(current, text);
            return action(existing, async (nextRecords) => {
              await saveJson({ version: 1, records: nextRecords });
              this.recordsCache = nextRecords;
              this.recordsStamp = readFileStamp(this.recordsFilename);
            });
          },
          undefined,
          { parse: parseRecordsDocument },
        );
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("AI_FEEDBACK_")) throw error;
        throw new Error(`AI_FEEDBACK_STORAGE: unable to read feedback records: ${String(error)}`);
      }
    });
    this.recordsTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  add(input: AiFeedbackInput, metadata: FeedbackMetadata = {}): Promise<AiFeedbackRecord> {
    const normalized = normalizeAiFeedbackInput(input);
    return this.mutateRecords(async (existing, save) => {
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
      await save([...existing, record]);
      return record;
    });
  }

  reply(id: string, input: AiFeedbackReplyInput): Promise<AiFeedbackRecord | null> {
    const targetId = id.trim();
    if (!targetId) throw new Error("AI_FEEDBACK_INVALID_REPLY: feedback id is required");
    const normalized = normalizeAiFeedbackReplyInput(input);
    return this.mutateRecords(async (existing, save) => {
      const index = existing.findIndex((record) => record.id === targetId);
      if (index < 0) return null;
      const now = new Date().toISOString();
      const entry: AiFeedbackReply = {
        id: randomUUID(),
        createdAt: now,
        ...normalized,
      };
      const current = existing[index];
      const updated: AiFeedbackRecord = {
        ...current,
        updatedAt: now,
        ...(normalized.status !== undefined ? { status: normalized.status } : {}),
        replies: [...(current.replies ?? []), entry],
      };
      const next = [...existing];
      next[index] = updated;
      await save(next);
      return updated;
    });
  }

  remove(id: string): Promise<boolean> {
    return this.mutateRecords(async (existing, save) => {
      const remaining = existing.filter((record) => record.id !== id);
      if (remaining.length === existing.length) return false;
      await save(remaining);
      return true;
    });
  }
}
