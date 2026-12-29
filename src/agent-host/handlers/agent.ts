import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ApiHandler, RpcServer } from "../../contract/rpc";
import { RpcError } from "../../contract/types";
import { isAgentCommand } from "../../contract/agent-commands";
import { readEditorDraft, syncEditorDraft } from "../extension-editor";
import { getRpcSession, startRpcSession } from "../rpc-manager";
import { readSessionSnapshot } from "../session-readonly";
import { allowFileRoot } from "../file-access";
import { emitIndexedSessionChange } from "../session-change";
import { assertSessionWorkingDirectory } from "../directory-validation";
import {
  ensureProjectWorkspaceForSession,
  resolveAnySessionPath,
  resolveProjectWorkspaceForSession,
} from "../projects";

export function createAgentNewLockKey(): string {
  return `__new__${randomUUID()}`;
}

type AgentHandlers = {
  new: NonNullable<ApiHandler["agent.new"]>;
  command: NonNullable<ApiHandler["agent.command"]>;
  editorDraft: NonNullable<ApiHandler["agent.editorDraft"]>;
  state: NonNullable<ApiHandler["agent.state"]>;
};
export function createAgentHandlers({
  server,
  bindEvents,
}: {
  server: Pick<RpcServer, "emit">;
  bindEvents: (session: NonNullable<ReturnType<typeof getRpcSession>>, sessionId: string) => void;
}) {
  return {
    new: async (params) => {
      const body = params as {
        cwd: string;
        projectId?: string;
        type?: string;
        message?: string;
        provider?: string;
        modelId?: string;
        modelSelectionExplicit?: boolean;
        toolNames?: string[];
        thinkingLevel?: string;
        [key: string]: unknown;
      };
      const {
        cwd,
        projectId,
        provider,
        modelId,
        modelSelectionExplicit,
        toolNames,
        thinkingLevel,
        editorDraft,
        ...rest
      } = body;
      if (projectId !== undefined && (typeof projectId !== "string" || !projectId.trim()))
        throw new RpcError({ code: "BAD_REQUEST", message: "projectId must be a non-empty string" });
      if (modelSelectionExplicit !== undefined && typeof modelSelectionExplicit !== "boolean")
        throw new RpcError({ code: "BAD_REQUEST", message: "modelSelectionExplicit must be a boolean" });
      if (!cwd || typeof cwd !== "string") {
        throw new RpcError({ code: "BAD_REQUEST", message: "cwd is required" });
      }
      if (!existsSync(cwd)) {
        throw new RpcError({ code: "BAD_REQUEST", message: `Directory does not exist: ${cwd}` });
      }

      const tempKey = createAgentNewLockKey();
      const { session, realSessionId } = await startRpcSession(
        tempKey,
        "",
        cwd,
        toolNames,
        editorDraft === undefined ? undefined : readEditorDraft(editorDraft),
        projectId,
        provider && modelId && modelSelectionExplicit !== false ? { provider, modelId } : undefined,
      );
      allowFileRoot(cwd);

      // ISSUE-003: single event-binding entry only (ensureSessionEvents)
      bindEvents(session, realSessionId);

      if (
        provider &&
        modelId &&
        modelSelectionExplicit !== false &&
        (session.inner.model?.id !== modelId || session.inner.model?.provider !== provider)
      ) {
        await session.send({ type: "set_model", provider, modelId });
      }
      if (thinkingLevel) {
        await session.send({ type: "set_thinking_level", level: thinkingLevel });
      }

      if (rest.type === "ensure_session") {
        return { sessionId: realSessionId, data: null };
      }

      // 没有 type、也没有正文时只是想开一个会话：按 ensure_session 处理。
      // 兜底成空 prompt 会跑一轮只有项目上下文的回合，模型凭空回一句
      // 「已加载这个项目…还没收到具体任务」并落盘（手机端曾这样复现）。
      if (!rest.type && !(typeof body.message === "string" && body.message.trim())) {
        return { sessionId: realSessionId, data: null };
      }

      const command = rest.type ? rest : { type: "prompt", message: body.message ?? "" };
      const data = await session.send(command as Record<string, unknown>);
      await emitIndexedSessionChange(server, realSessionId, cwd);
      return { sessionId: realSessionId, data };
    },

    command: async (params) => {
      const { sessionId, command } = params;
      if (!isAgentCommand(command)) {
        throw new RpcError({ code: "BAD_REQUEST", message: "Agent command must have a non-empty string type" });
      }
      const existing = getRpcSession(sessionId);
      if (existing?.isAlive()) {
        if (["prompt", "steer", "follow_up", "compact"].includes(command.type)) {
          assertSessionWorkingDirectory(existing.cwd || existing.inner.sessionManager.getCwd());
        }
        // Ensure event subscription
        bindEvents(existing, sessionId);
        return existing.send(command);
      }
      const resolved = await resolveAnySessionPath(sessionId);
      if (!resolved) throw new RpcError({ code: "NOT_FOUND", message: "Session not found" });
      const filePath = resolved.filePath;
      const headerCwd = readSessionSnapshot(filePath).getHeader()?.cwd;
      const workspace = await resolveProjectWorkspaceForSession(sessionId, headerCwd);
      const cwd = workspace.cwd ?? headerCwd ?? process.cwd();
      await ensureProjectWorkspaceForSession(sessionId);
      assertSessionWorkingDirectory(cwd);
      const { session } = await startRpcSession(sessionId, filePath, cwd);
      bindEvents(session, sessionId);
      return session.send(command);
    },

    editorDraft: async ({ sessionId, ...update }, context) => {
      const session = getRpcSession(sessionId);
      return syncEditorDraft(sessionId, session?.isAlive() ? session.editor : undefined, update, context);
    },
    state: async (params) => {
      const { sessionId } = params as { sessionId: string };
      const session = getRpcSession(sessionId);
      if (!session || !session.isAlive()) return { running: false };
      const state = (await session.send({ type: "get_state" })) as import("../../contract/types").SessionRuntimeState;
      return { running: true, state };
    },
  } satisfies AgentHandlers;
}
