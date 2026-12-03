import { RpcError } from "../../contract/types.ts";
import type { AiFeedbackSnapshot } from "../../shared/ai-feedback.ts";
import type { AiFeedbackStore } from "./store.ts";

type FeedbackStore = Pick<AiFeedbackStore, "getSettings" | "setEnabled" | "list" | "remove">;

export function createAiFeedbackHandlers(store: FeedbackStore) {
  const snapshot = (): AiFeedbackSnapshot => {
    try {
      return { settings: store.getSettings(), records: store.list() };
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
        return snapshot();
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
        return snapshot();
      } catch (error) {
        if (error instanceof RpcError) throw error;
        throw new RpcError({ code: "INTERNAL", message: "AI feedback could not be deleted" });
      }
    },
  };
}
