import { RpcError } from "../../contract/types.ts";
import type { AiFeedbackRecord, AiFeedbackSnapshot, AiFeedbackSnapshotRecord } from "../../shared/ai-feedback.ts";
import type { AiFeedbackStore } from "./store.ts";

type FeedbackStore = Pick<AiFeedbackStore, "getSettings" | "setEnabled" | "list" | "remove">;

export function createAiFeedbackHandlers(
  store: FeedbackStore,
  resolveSessionFile?: (sessionId: string) => Promise<string | null>,
) {
  const withSessionFile = async (record: AiFeedbackRecord): Promise<AiFeedbackSnapshotRecord> => {
    if (!record.sessionId || !resolveSessionFile) return record;
    try {
      const sessionFile = await resolveSessionFile(record.sessionId);
      return sessionFile ? { ...record, sessionFile } : record;
    } catch {
      // Path lookup is a convenience; a stale/unresolvable session must not hide the feedback.
      return record;
    }
  };
  const snapshot = async (): Promise<AiFeedbackSnapshot> => {
    try {
      const records = await Promise.all(store.list().map(withSessionFile));
      return { settings: store.getSettings(), records };
    } catch (error) {
      throw new RpcError({
        code: "INTERNAL",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return {
    getAiFeedback: async (): Promise<AiFeedbackSnapshot> => snapshot(),

    setAiFeedback: async (params: { enabled: boolean }): Promise<AiFeedbackSnapshot> => {
      if (typeof params?.enabled !== "boolean") {
        throw new RpcError({ code: "BAD_REQUEST", message: "enabled must be a boolean" });
      }
      try {
        await store.setEnabled(params.enabled);
        return await snapshot();
      } catch (error) {
        if (error instanceof RpcError) throw error;
        throw new RpcError({ code: "INTERNAL", message: "AI feedback settings could not be saved" });
      }
    },

    deleteAiFeedback: async (params: { id: string }): Promise<AiFeedbackSnapshot> => {
      const id = typeof params?.id === "string" ? params.id.trim() : "";
      if (!id) throw new RpcError({ code: "BAD_REQUEST", message: "feedback id is required" });
      try {
        await store.remove(id);
        return await snapshot();
      } catch (error) {
        if (error instanceof RpcError) throw error;
        throw new RpcError({ code: "INTERNAL", message: "AI feedback could not be deleted" });
      }
    },
  };
}
