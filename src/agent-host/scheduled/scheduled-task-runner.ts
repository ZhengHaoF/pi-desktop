import { randomUUID } from "node:crypto";
import type { ScheduledTaskModelSelection } from "../../contract/scheduled-tasks";
import { startRpcSession } from "../rpc-manager";

export type { ScheduledTaskModelSelection } from "../../contract/scheduled-tasks";

/** One scheduled job as the scheduler hands it to the runner. */
export interface ScheduledTaskSpec {
  id: string;
  /** Project the run belongs to; the new session is filed under it. */
  projectId?: string;
  /** Working directory the agent runs in (the project's local primary root). */
  cwd: string;
  prompt: string;
  toolNames?: string[];
  model?: ScheduledTaskModelSelection;
}

export type ScheduledTaskRunOutcome = "ok" | "failed" | "skipped";

export interface ScheduledTaskRunResult {
  taskId: string;
  outcome: ScheduledTaskRunOutcome;
  /** Present for `ok` and `failed`: the conversation this run created. */
  sessionId?: string;
  startedAt: number;
  finishedAt: number;
  error?: string;
}

/** The slice of a live session the runner needs; the seam tests replace. */
export interface ScheduledSessionHandle {
  sessionId: string;
  setModel?: (model: ScheduledTaskModelSelection) => Promise<void>;
  runScheduledTurn: (message: string) => Promise<void>;
}

export type ScheduledSessionStarter = (spec: ScheduledTaskSpec) => Promise<ScheduledSessionHandle>;

/**
 * A run always opens its own conversation, so the scheduled work never mixes
 * with what the user is reading and the transcript shows exactly what the task
 * did. The `__scheduled__` prefix only marks the provisional id; the session
 * gets its real id (and therefore its place in the sidebar) from `pi`.
 */
const startDesktopSession: ScheduledSessionStarter = async (spec) => {
  const started = await startRpcSession(
    `__scheduled__${randomUUID()}`,
    "",
    spec.cwd,
    spec.toolNames,
    undefined,
    spec.projectId,
  );
  return {
    sessionId: started.realSessionId,
    setModel: async (model) => {
      await started.session.send({
        type: "set_model",
        provider: model.provider,
        modelId: model.modelId,
      });
    },
    runScheduledTurn: (message) => started.session.runScheduledTurn(message),
  };
};

export interface ScheduledTaskRunnerOptions {
  startSession?: ScheduledSessionStarter;
  now?: () => number;
  onRun?: (result: ScheduledTaskRunResult) => void;
}

/**
 * Runs one scheduled task end to end and reports the outcome.
 *
 * The runner never throws: a failing task must not take down the timer that
 * drives every other task. It also refuses to start a second concurrent run of
 * the same task — a task whose prompt takes longer than its period would
 * otherwise pile runs on top of each other and grow unbounded.
 */
export class ScheduledTaskRunner {
  private readonly startSession: ScheduledSessionStarter;
  private readonly now: () => number;
  private readonly onRun?: (result: ScheduledTaskRunResult) => void;
  private readonly running = new Set<string>();

  constructor(options: ScheduledTaskRunnerOptions = {}) {
    this.startSession = options.startSession ?? startDesktopSession;
    this.now = options.now ?? Date.now;
    this.onRun = options.onRun;
  }

  isRunning(taskId: string): boolean {
    return this.running.has(taskId);
  }

  async run(spec: ScheduledTaskSpec): Promise<ScheduledTaskRunResult> {
    const startedAt = this.now();
    if (this.running.has(spec.id)) {
      return this.report({ taskId: spec.id, outcome: "skipped", startedAt, finishedAt: startedAt });
    }
    this.running.add(spec.id);
    let sessionId: string | undefined;
    try {
      const handle = await this.startSession(spec);
      sessionId = handle.sessionId;
      if (spec.model) {
        const model = { provider: spec.model.provider.trim(), modelId: spec.model.modelId.trim() };
        if (!model.provider || !model.modelId) {
          throw new Error("Scheduled task model must include a provider and model ID");
        }
        if (!handle.setModel) {
          throw new Error("Scheduled session cannot apply the requested model");
        }
        // Apply the pin before the prompt so an unavailable model fails this
        // run instead of silently spending it on the default model.
        await handle.setModel(model);
      }
      await handle.runScheduledTurn(spec.prompt);
      return this.report({ taskId: spec.id, outcome: "ok", sessionId, startedAt, finishedAt: this.now() });
    } catch (error) {
      return this.report({
        taskId: spec.id,
        outcome: "failed",
        ...(sessionId ? { sessionId } : {}),
        startedAt,
        finishedAt: this.now(),
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.running.delete(spec.id);
    }
  }

  private report(result: ScheduledTaskRunResult): ScheduledTaskRunResult {
    this.onRun?.(result);
    return result;
  }
}
