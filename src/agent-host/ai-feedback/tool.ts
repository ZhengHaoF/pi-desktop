import path from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  AI_FEEDBACK_CATEGORIES,
  AI_FEEDBACK_MAX_CONTENT_LENGTH,
  AI_FEEDBACK_MAX_CONTEXT_LENGTH,
  AI_FEEDBACK_TOOL_NAME,
  normalizeAiFeedbackInput,
  type AiFeedbackInput,
  type AiFeedbackRecord,
} from "../../shared/ai-feedback.ts";

export interface AiFeedbackToolDependencies {
  isEnabled(): boolean;
  submit(input: AiFeedbackInput, metadata: { sessionId?: string; projectName?: string }): Promise<AiFeedbackRecord>;
}

export function createAiFeedbackTool(dependencies: AiFeedbackToolDependencies) {
  return defineTool({
    name: AI_FEEDBACK_TOOL_NAME,
    label: "Record development feedback",
    description:
      "Record a concrete Pi Desktop development-build problem locally for the developer. Use it for missing tool capabilities, overly complicated workflows, inconvenient permission flows, or unreliable tools that you actually encountered. This does not contact the developer or any external service.",
    promptSnippet: "Record a concrete development-build problem locally for the developer",
    defaultActive: false,
    promptGuidelines: [
      "Before finishing your turn, check whether you encountered a concrete development-build problem. If so, call ai_feedback once before ending the turn; do not wait for the user to ask.",
      "Only report problems actually encountered during the current task; do not speculate or submit the same issue repeatedly.",
      "Never include secrets, credentials, full conversations, or unrelated sensitive file contents.",
    ],
    parameters: Type.Object({
      category: Type.Union(
        AI_FEEDBACK_CATEGORIES.map((category) => Type.Literal(category)),
        {
          description: "The kind of friction encountered",
        },
      ),
      content: Type.String({
        minLength: 1,
        maxLength: AI_FEEDBACK_MAX_CONTENT_LENGTH,
        description: "A concise description of the problem and its impact on the task",
      }),
      context: Type.Optional(
        Type.String({
          maxLength: AI_FEEDBACK_MAX_CONTEXT_LENGTH,
          description: "Optional non-sensitive details about when the problem occurred",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) throw new Error("AI_FEEDBACK_CANCELLED: the turn stopped before feedback was recorded");
      if (!dependencies.isEnabled()) throw new Error("AI_FEEDBACK_DISABLED: feedback mode is turned off");
      const input = normalizeAiFeedbackInput(params);
      const sessionId = ctx.sessionManager?.getSessionId();
      const record = await dependencies.submit(input, {
        ...(sessionId ? { sessionId } : {}),
        ...(ctx.cwd ? { projectName: path.basename(ctx.cwd) } : {}),
      });
      return {
        content: [
          { type: "text" as const, text: "Feedback recorded locally. The user can review or delete it in Settings." },
        ],
        details: { id: record.id, createdAt: record.createdAt },
      };
    },
  });
}
