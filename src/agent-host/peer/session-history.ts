/**
 * Cross-machine session history (read-only). A paired host may list and read
 * the transcripts of sessions bound to a SHARED project on this machine;
 * private-project sessions never cross the link. Text is kept in full while
 * tool calls collapse to name/state — raw tool output stays local.
 *
 * Privacy floor: `allow.sessionHistory` in this machine's peer plane config
 * (default on, same-privilege pairing) refuses every method outright.
 */
import type { DesktopProject } from "../../contract/project-types.ts";
import { projectIsShared } from "../../contract/project-types.ts";
import type { RemoteSessionMessage, RemoteSessionSummary, SessionInfo } from "../../contract/types.ts";

export const PEER_SESSION_LIST_MAX = 200;
export const PEER_SESSION_FIRST_MESSAGE_CHARS = 200;
export const PEER_SESSION_PAGE_DEFAULT_TURNS = 40;
export const PEER_SESSION_PAGE_MAX_TURNS = 200;
export const PEER_SESSION_PAGE_DEFAULT_BYTES = 256 * 1024;
export const PEER_SESSION_PAGE_MAX_BYTES = 2 * 1024 * 1024;
export const PEER_SESSION_SUMMARY_MAX_BYTES = 32 * 1024;

export interface SessionHistoryPorts {
  allowSessionHistory: () => boolean;
  getProject: (projectId: string) => Promise<DesktopProject | null>;
  listSessions: () => Promise<SessionInfo[]>;
  resolveSessionPath: (sessionId: string) => Promise<string | null>;
  readContextMessages: (filePath: string) => Array<{ role: string; content: unknown }>;
}

export function createSessionHistoryService(ports: SessionHistoryPorts) {
  async function assertSharedProject(projectId: string): Promise<void> {
    if (!ports.allowSessionHistory()) {
      throw new Error("session history sharing is disabled on this computer");
    }
    const project = await ports.getProject(projectId);
    if (!project || !projectIsShared(project)) {
      throw new Error("session history is only available for shared projects");
    }
  }

  async function list(_fromHostId: string, params: Record<string, unknown>) {
    const projectId = typeof params.projectId === "string" ? params.projectId : "";
    if (!projectId) throw new Error("projectId is required");
    await assertSharedProject(projectId);
    const limitRaw = typeof params.limit === "number" ? Math.trunc(params.limit) : PEER_SESSION_LIST_MAX;
    const limit = Math.min(Math.max(1, limitRaw), PEER_SESSION_LIST_MAX);
    const sessions = (await ports.listSessions())
      .filter((session) => session.projectId === projectId)
      .sort((a, b) => b.modified.localeCompare(a.modified))
      .slice(0, limit);
    return {
      sessions: sessions.map((session): RemoteSessionSummary => ({
        id: session.id,
        ...(session.name ? { name: session.name } : {}),
        created: session.created,
        modified: session.modified,
        messageCount: session.messageCount,
        firstMessage: session.firstMessage.slice(0, PEER_SESSION_FIRST_MESSAGE_CHARS),
        ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      })),
    };
  }

  async function context(_fromHostId: string, params: Record<string, unknown>) {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    if (!sessionId) throw new Error("sessionId is required");
    if (!ports.allowSessionHistory()) {
      throw new Error("session history sharing is disabled on this computer");
    }
    const session = (await ports.listSessions()).find((candidate) => candidate.id === sessionId);
    if (!session) throw new Error("session not found");
    if (!session.projectId) throw new Error("session history is only available for shared projects");
    await assertSharedProject(session.projectId);
    const filePath = await ports.resolveSessionPath(sessionId);
    if (!filePath) throw new Error("session not found");
    const messages = simplifyMessages(ports.readContextMessages(filePath));

    return pageSessionMessages(messages, params);
  }

  async function summary(_fromHostId: string, params: Record<string, unknown>) {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    if (!sessionId) throw new Error("sessionId is required");
    if (!ports.allowSessionHistory()) {
      throw new Error("session history sharing is disabled on this computer");
    }
    const session = (await ports.listSessions()).find((candidate) => candidate.id === sessionId);
    if (!session) throw new Error("session not found");
    if (!session.projectId) throw new Error("session history is only available for shared projects");
    await assertSharedProject(session.projectId);
    const filePath = await ports.resolveSessionPath(sessionId);
    if (!filePath) throw new Error("session not found");
    const messages = simplifyMessages(ports.readContextMessages(filePath));
    return {
      summary: buildSessionSummary(messages, {
        ...(session.name ? { name: session.name } : {}),
        id: session.id,
        messageCount: session.messageCount,
      }),
      ...(session.name ? { name: session.name } : {}),
      messageCount: session.messageCount,
      projectId: session.projectId,
    };
  }

  const extras: Record<string, (fromHostId: string, params: Record<string, unknown>) => Promise<unknown>> = {
    "peer.session.list": list,
    "peer.session.context": context,
    "peer.session.summary": summary,
  };
  return { extras };
}

/** Shared cursor/turn/byte pagination for remote and mirrored transcripts. */
export function pageSessionMessages(
  messages: RemoteSessionMessage[],
  params: { cursor?: unknown; maxTurns?: unknown; maxBytes?: unknown },
): { messages: RemoteSessionMessage[]; nextCursor: string | null; totalMessages: number } {
  const offsetRaw = typeof params.cursor === "string" ? Number.parseInt(params.cursor, 10) : 0;
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.min(offsetRaw, messages.length) : 0;
  const turnsRaw = typeof params.maxTurns === "number" ? Math.trunc(params.maxTurns) : PEER_SESSION_PAGE_DEFAULT_TURNS;
  const maxTurns = Math.min(Math.max(1, turnsRaw), PEER_SESSION_PAGE_MAX_TURNS);
  const bytesRaw = typeof params.maxBytes === "number" ? Math.trunc(params.maxBytes) : PEER_SESSION_PAGE_DEFAULT_BYTES;
  const maxBytes = Math.min(Math.max(1024, bytesRaw), PEER_SESSION_PAGE_MAX_BYTES);

  const page: RemoteSessionMessage[] = [];
  let used = 0;
  let index = offset;
  while (index < messages.length && page.length < maxTurns) {
    const message = messages[index];
    const size = Buffer.byteLength(JSON.stringify(message), "utf8");
    if (used + size > maxBytes && page.length > 0) break;
    if (size > maxBytes) {
      // A single oversized message is clipped to the remaining page budget.
      const budget = Math.max(0, maxBytes - used);
      page.push({ ...message, text: message.text.slice(0, budget), truncated: true });
      index += 1;
      break;
    }
    page.push(message);
    used += size;
    index += 1;
  }
  return {
    messages: page,
    nextCursor: index < messages.length ? String(index) : null,
    totalMessages: messages.length,
  };
}

/** Text in full, tool calls collapsed to name/state; raw tool output never crosses. */
export function simplifyMessages(raw: Array<{ role: string; content: unknown }>): RemoteSessionMessage[] {
  const out: RemoteSessionMessage[] = [];
  for (const message of raw) {
    if (message.role === "user") {
      out.push({ role: "user", text: extractText(message.content), tools: [] });
    } else if (message.role === "assistant") {
      const tools: Array<{ name: string; isError?: boolean }> = [];
      if (Array.isArray(message.content)) {
        for (const block of message.content as Array<{ type?: string; toolName?: string }>) {
          if (block?.type === "toolCall" && typeof block.toolName === "string") {
            tools.push({ name: block.toolName });
          }
        }
      }
      out.push({ role: "assistant", text: extractText(message.content), tools });
    } else if (message.role === "toolResult") {
      const result = message as { toolName?: string; isError?: boolean };
      const last = out[out.length - 1];
      if (last?.role === "assistant" && typeof result.toolName === "string") {
        const tool = last.tools.find((candidate) => candidate.name === result.toolName);
        if (tool) tool.isError = result.isError === true;
        else last.tools.push({ name: result.toolName, isError: result.isError === true });
      }
    }
    // custom/bashExecution/system entries stay local in phase 1.
  }
  return out;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as Array<{ type?: string; text?: string }>) {
    if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

/** Deterministic, bounded handoff summary (no model call): goal + recent tail +
 *  latest assistant response + tools used, clipped to 32 KiB. */
export function buildSessionSummary(
  messages: RemoteSessionMessage[],
  meta: { name?: string; id: string; messageCount: number },
): string {
  const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
  const firstUser = messages.find((message) => message.role === "user");
  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
  const tail = messages.slice(-8);
  const tools = [...new Set(messages.flatMap((message) => message.tools.map((tool) => tool.name)))];
  const lines: string[] = [
    "# Session summary",
    `Session: ${meta.name || meta.id}`,
    `Messages: ${meta.messageCount}`,
    "",
    "## Original goal",
    firstUser ? clip(firstUser.text, 4096) : "(none)",
    "",
    "## Recent conversation",
    ...(tail.length
      ? tail.map((message) => `${message.role === "user" ? "You" : "Assistant"}: ${clip(message.text, 2048)}`)
      : ["(none)"]),
    "",
    "## Latest assistant response",
    lastAssistant ? clip(lastAssistant.text, 4096) : "(none)",
  ];
  if (tools.length) lines.push("", "## Tools used", tools.join(", "));
  let text = lines.join("\n");
  if (Buffer.byteLength(text, "utf8") > PEER_SESSION_SUMMARY_MAX_BYTES) {
    text = Buffer.from(text, "utf8")
      .subarray(0, PEER_SESSION_SUMMARY_MAX_BYTES)
      .toString("utf8")
      .replace(/\uFFFD+$/u, "");
  }
  return text;
}
