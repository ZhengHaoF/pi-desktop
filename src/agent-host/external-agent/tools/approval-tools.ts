/** Pending-dialog tools: list extension-UI requests and answer them (first answer wins). */
import type { ExternalAgentTool } from "../mcp-server.ts";
import type { ExternalAgentApprovals } from "../approvals.ts";

export interface ApprovalToolDeps {
  approvals: ExternalAgentApprovals;
  /** True only for sessions created through this plane; absent = none are external (fail-safe). */
  isExternalSession?: (sessionId: string) => boolean;
}

const RESPONSE_KEYS = new Set(["confirmed", "answers", "cancelled", "value", "turns", "tokens", "text"]);

/**
 * Validate a flat ExtensionUiResponse body (no `type`/`id`: the bridge adds
 * them). Shapes: {confirmed: boolean} | {answers: array} | {cancelled: true}
 * | {value: string} (select/input/editor) | {turns, tokens} (goal_setup).
 */
export function validateExtensionUiResponseBody(response: unknown): Record<string, unknown> {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw new Error(
      "response must be an object (e.g. {confirmed:true}, {answers:[...]}, {value:'...'}, {cancelled:true})",
    );
  }
  const record = response as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!RESPONSE_KEYS.has(key)) throw new Error(`unsupported response field: ${key}`);
  }
  if ("confirmed" in record && typeof record.confirmed !== "boolean") throw new Error("confirmed must be a boolean");
  if ("answers" in record && !Array.isArray(record.answers)) throw new Error("answers must be an array");
  if ("cancelled" in record && record.cancelled !== true) throw new Error("cancelled must be true");
  if ("value" in record && typeof record.value !== "string") throw new Error("value must be a string");
  if ("text" in record && typeof record.text !== "string") throw new Error("text must be a string");
  if ("turns" in record && record.turns !== null && typeof record.turns !== "number") {
    throw new Error("turns must be a number or null");
  }
  if ("tokens" in record && record.tokens !== null && typeof record.tokens !== "number") {
    throw new Error("tokens must be a number or null");
  }
  const hasPrimary =
    "confirmed" in record ||
    "answers" in record ||
    "cancelled" in record ||
    "value" in record ||
    "turns" in record ||
    "tokens" in record;
  if (!hasPrimary && !("text" in record)) {
    throw new Error("response needs one of: confirmed, answers, cancelled, value, turns/tokens");
  }
  // Editor/input text arrives as `value` on the wire; normalize a bare text field.
  if ("text" in record && !("value" in record)) {
    const { text, ...rest } = record;
    return { ...rest, value: text };
  }
  return record;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required`);
  return value;
}

export function createApprovalTools(deps: ApprovalToolDeps): ExternalAgentTool[] {
  const { approvals } = deps;
  const isExternal = (sessionId: string): boolean => {
    try {
      return deps.isExternalSession?.(sessionId) === true;
    } catch {
      return false;
    }
  };
  return [
    {
      name: "pi_pending_requests",
      description:
        "List pending extension-UI dialogs (ask questions, confirms, selects, inputs, goal setups) awaiting an answer, scoped to sessions created through this plane. First answer wins across caller/desktop/phone.",
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string", description: "Restrict to one session" } },
        additionalProperties: false,
      },
      handler: (args) => {
        const sessionId = typeof args.sessionId === "string" && args.sessionId.length > 0 ? args.sessionId : undefined;
        return { pending: approvals.pending(sessionId).filter((entry) => isExternal(entry.sessionId)) };
      },
    },
    {
      name: "pi_respond",
      description:
        "Answer a pending dialog by requestId (external-plane sessions only). response is a flat ExtensionUiResponse body: {confirmed:boolean} | {answers:[{question,selected:[...],other?}]} | {value:string} | {cancelled:true} | {turns,tokens}.",
      inputSchema: {
        type: "object",
        required: ["requestId", "response"],
        properties: {
          requestId: { type: "string" },
          sessionId: { type: "string" },
          response: { type: "object" },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const requestId = requireString(args, "requestId");
        const pending = approvals.pending().find((entry) => entry.requestId === requestId);
        if (pending && !isExternal(pending.sessionId)) {
          throw new Error("pending request belongs to a session not created through this plane");
        }
        const response = validateExtensionUiResponseBody(args.response);
        const sessionId = typeof args.sessionId === "string" && args.sessionId.length > 0 ? args.sessionId : undefined;
        return approvals.respond(requestId, response, sessionId);
      },
    },
  ];
}
