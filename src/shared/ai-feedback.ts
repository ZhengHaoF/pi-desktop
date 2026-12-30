export const AI_FEEDBACK_CATEGORIES = ["tool_gap", "workflow", "permission", "reliability", "other"] as const;
export const AI_FEEDBACK_STATUSES = ["open", "fixed", "wontfix", "invalid"] as const;

export type AiFeedbackCategory = (typeof AI_FEEDBACK_CATEGORIES)[number];
export type AiFeedbackStatus = (typeof AI_FEEDBACK_STATUSES)[number];

export interface AiFeedbackSettings {
  enabled: boolean;
}

export interface AiFeedbackInput {
  category: AiFeedbackCategory;
  content: string;
  context?: string;
}

export interface AiFeedbackReplyInput {
  message: string;
  author?: string;
  status?: AiFeedbackStatus;
  commit?: string;
}

export interface AiFeedbackReply extends AiFeedbackReplyInput {
  id: string;
  createdAt: string;
}

export interface AiFeedbackRecord extends AiFeedbackInput {
  id: string;
  createdAt: string;
  updatedAt?: string;
  status?: AiFeedbackStatus;
  replies?: AiFeedbackReply[];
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
export const AI_FEEDBACK_MAX_REPLY_LENGTH = 8_000;
export const AI_FEEDBACK_MAX_REPLY_AUTHOR_LENGTH = 100;
export const AI_FEEDBACK_MAX_COMMIT_LENGTH = 64;
export const AI_FEEDBACK_TOOL_NAME = "ai_feedback";

export function normalizeAiFeedbackSettings(value: unknown): AiFeedbackSettings {
  if (!value || typeof value !== "object") return { ...AI_FEEDBACK_DEFAULTS };
  return { enabled: (value as { enabled?: unknown }).enabled === true };
}

export function isAiFeedbackCategory(value: unknown): value is AiFeedbackCategory {
  return typeof value === "string" && (AI_FEEDBACK_CATEGORIES as readonly string[]).includes(value);
}

export function isAiFeedbackStatus(value: unknown): value is AiFeedbackStatus {
  return typeof value === "string" && (AI_FEEDBACK_STATUSES as readonly string[]).includes(value);
}

export function getAiFeedbackStatus(record: Pick<AiFeedbackRecord, "status">): AiFeedbackStatus {
  return record.status ?? "open";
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

export function normalizeAiFeedbackReplyInput(value: unknown): AiFeedbackReplyInput {
  if (!value || typeof value !== "object") throw new Error("AI_FEEDBACK_INVALID_REPLY: expected an object");
  const input = value as { message?: unknown; author?: unknown; status?: unknown; commit?: unknown };
  if (typeof input.message !== "string" || !input.message.trim()) {
    throw new Error("AI_FEEDBACK_INVALID_REPLY: message is required");
  }
  const message = input.message.trim();
  if (message.length > AI_FEEDBACK_MAX_REPLY_LENGTH) {
    throw new Error(`AI_FEEDBACK_INVALID_REPLY: message exceeds ${AI_FEEDBACK_MAX_REPLY_LENGTH} characters`);
  }
  const author = typeof input.author === "string" ? input.author.trim() : "";
  if (author.length > AI_FEEDBACK_MAX_REPLY_AUTHOR_LENGTH) {
    throw new Error(`AI_FEEDBACK_INVALID_REPLY: author exceeds ${AI_FEEDBACK_MAX_REPLY_AUTHOR_LENGTH} characters`);
  }
  const commit = typeof input.commit === "string" ? input.commit.trim() : "";
  if (commit.length > AI_FEEDBACK_MAX_COMMIT_LENGTH) {
    throw new Error(`AI_FEEDBACK_INVALID_REPLY: commit exceeds ${AI_FEEDBACK_MAX_COMMIT_LENGTH} characters`);
  }
  if (input.status !== undefined && !isAiFeedbackStatus(input.status)) {
    throw new Error("AI_FEEDBACK_INVALID_REPLY: unknown status");
  }
  return {
    message,
    ...(author ? { author } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(commit ? { commit } : {}),
  };
}

export function normalizeAiFeedbackReply(value: unknown): AiFeedbackReply {
  if (!value || typeof value !== "object") throw new Error("AI_FEEDBACK_INVALID_REPLY");
  const reply = value as Partial<AiFeedbackReply> & { id?: unknown; createdAt?: unknown };
  if (typeof reply.id !== "string" || !reply.id || typeof reply.createdAt !== "string") {
    throw new Error("AI_FEEDBACK_INVALID_REPLY");
  }
  return {
    id: reply.id,
    createdAt: reply.createdAt,
    ...normalizeAiFeedbackReplyInput(reply),
  };
}

export function normalizeAiFeedbackRecord(value: unknown): AiFeedbackRecord {
  if (!value || typeof value !== "object") throw new Error("AI_FEEDBACK_INVALID_RECORD");
  const record = value as Partial<AiFeedbackRecord> & { id?: unknown; createdAt?: unknown };
  if (typeof record.id !== "string" || !record.id || typeof record.createdAt !== "string") {
    throw new Error("AI_FEEDBACK_INVALID_RECORD");
  }
  if (record.status !== undefined && !isAiFeedbackStatus(record.status)) {
    throw new Error("AI_FEEDBACK_INVALID_RECORD: unknown status");
  }
  if (record.updatedAt !== undefined && typeof record.updatedAt !== "string") {
    throw new Error("AI_FEEDBACK_INVALID_RECORD: invalid updatedAt");
  }
  if (record.replies !== undefined && !Array.isArray(record.replies)) {
    throw new Error("AI_FEEDBACK_INVALID_RECORD: invalid replies");
  }
  const input = normalizeAiFeedbackInput(record);
  const optionalString = (key: "sessionId" | "projectName" | "appVersion" | "updatedAt") =>
    typeof record[key] === "string" && record[key] ? { [key]: record[key] } : {};
  const replies = record.replies ? record.replies.map(normalizeAiFeedbackReply) : [];
  return {
    id: record.id,
    createdAt: record.createdAt,
    ...input,
    ...(record.status !== undefined ? { status: record.status } : {}),
    ...optionalString("updatedAt"),
    ...(replies.length > 0 ? { replies } : {}),
    ...optionalString("sessionId"),
    ...optionalString("projectName"),
    ...optionalString("appVersion"),
  };
}
