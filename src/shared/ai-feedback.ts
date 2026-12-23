export const AI_FEEDBACK_CATEGORIES = ["tool_gap", "workflow", "permission", "reliability", "other"] as const;

export type AiFeedbackCategory = (typeof AI_FEEDBACK_CATEGORIES)[number];

export interface AiFeedbackSettings {
  enabled: boolean;
}

export interface AiFeedbackInput {
  category: AiFeedbackCategory;
  content: string;
  context?: string;
}

export interface AiFeedbackRecord extends AiFeedbackInput {
  id: string;
  createdAt: string;
  sessionId?: string;
  projectName?: string;
  appVersion?: string;
}

export interface AiFeedbackSnapshotRecord extends AiFeedbackRecord {
  /** Absolute source session file resolved on demand for display/copy; never persisted in feedback records. */
  sessionFile?: string;
}

export interface AiFeedbackSnapshot {
  settings: AiFeedbackSettings;
  records: AiFeedbackSnapshotRecord[];
}

export const AI_FEEDBACK_DEFAULTS: AiFeedbackSettings = { enabled: false };
export const AI_FEEDBACK_MAX_CONTENT_LENGTH = 8_000;
export const AI_FEEDBACK_MAX_CONTEXT_LENGTH = 2_000;
export const AI_FEEDBACK_TOOL_NAME = "ai_feedback";

export function normalizeAiFeedbackSettings(value: unknown): AiFeedbackSettings {
  if (!value || typeof value !== "object") return { ...AI_FEEDBACK_DEFAULTS };
  return { enabled: (value as { enabled?: unknown }).enabled === true };
}

export function isAiFeedbackCategory(value: unknown): value is AiFeedbackCategory {
  return typeof value === "string" && (AI_FEEDBACK_CATEGORIES as readonly string[]).includes(value);
}

export function normalizeAiFeedbackInput(value: unknown): AiFeedbackInput {
  if (!value || typeof value !== "object") throw new Error("AI_FEEDBACK_INVALID: expected an object");
  const input = value as { category?: unknown; content?: unknown; context?: unknown };
  if (!isAiFeedbackCategory(input.category)) throw new Error("AI_FEEDBACK_INVALID: unknown category");
  if (typeof input.content !== "string" || !input.content.trim()) {
    throw new Error("AI_FEEDBACK_INVALID: content is required");
  }
  const content = input.content.trim();
  const context = typeof input.context === "string" ? input.context.trim() : "";
  if (content.length > AI_FEEDBACK_MAX_CONTENT_LENGTH) {
    throw new Error(`AI_FEEDBACK_INVALID: content exceeds ${AI_FEEDBACK_MAX_CONTENT_LENGTH} characters`);
  }
  if (context.length > AI_FEEDBACK_MAX_CONTEXT_LENGTH) {
    throw new Error(`AI_FEEDBACK_INVALID: context exceeds ${AI_FEEDBACK_MAX_CONTEXT_LENGTH} characters`);
  }
  return { category: input.category, content, ...(context ? { context } : {}) };
}

export function normalizeAiFeedbackRecord(value: unknown): AiFeedbackRecord {
  if (!value || typeof value !== "object") throw new Error("AI_FEEDBACK_INVALID_RECORD");
  const record = value as Partial<AiFeedbackRecord> & { id?: unknown; createdAt?: unknown };
  if (typeof record.id !== "string" || !record.id || typeof record.createdAt !== "string") {
    throw new Error("AI_FEEDBACK_INVALID_RECORD");
  }
  const input = normalizeAiFeedbackInput(record);
  const optionalString = (key: "sessionId" | "projectName" | "appVersion") =>
    typeof record[key] === "string" && record[key] ? { [key]: record[key] } : {};
  return {
    id: record.id,
    createdAt: record.createdAt,
    ...input,
    ...optionalString("sessionId"),
    ...optionalString("projectName"),
    ...optionalString("appVersion"),
  };
}
