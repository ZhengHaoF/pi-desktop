import {
  calculateContextTokens,
  estimateTokens,
  type SessionEntry,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { ContextUsage } from "../shared/pi-types";

function hasUsableAssistantUsage(message: SessionProjection["messages"][number]): boolean {
  return (
    message.role === "assistant" &&
    message.stopReason !== "aborted" &&
    message.stopReason !== "error" &&
    calculateContextTokens(message.usage) > 0
  );
}

function findLastUsageIndex(messages: SessionProjection["messages"]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (hasUsableAssistantUsage(messages[index])) return index;
  }
  return -1;
}

function estimateProjectedContextTokens(projection: SessionProjection, branch: SessionEntry[]): number {
  const usageIndex = findLastUsageIndex(projection.messages);
  let usageEntryId: string | undefined;
  let projectedMessageIndex = 0;

  if (usageIndex >= 0) {
    for (const entry of projection.entries) {
      const nextMessageIndex = projectedMessageIndex + entry.messages.length;
      if (usageIndex < nextMessageIndex) {
        usageEntryId = entry.sourceEntry.id;
        break;
      }
      projectedMessageIndex = nextMessageIndex;
    }
  }

  const usageEntryIndex = usageEntryId ? branch.findIndex((entry) => entry.id === usageEntryId) : -1;
  let latestInvalidatingEntryIndex = -1;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type === "context_edit" || entry.type === "compaction") {
      latestInvalidatingEntryIndex = index;
      break;
    }
  }

  if (usageIndex >= 0 && usageEntryIndex > latestInvalidatingEntryIndex) {
    const usageMessage = projection.messages[usageIndex];
    if (usageMessage.role === "assistant") {
      let trailingTokens = 0;
      for (let index = usageIndex + 1; index < projection.messages.length; index++) {
        trailingTokens += estimateTokens(projection.messages[index]);
      }
      return calculateContextTokens(usageMessage.usage) + trailingTokens;
    }
  }

  const currentSystem = getCurrentSystemMessage(projection.messages);
  let tokens = currentSystem ? estimateTokens(currentSystem) : 0;
  for (const message of projection.messages) {
    if (message.role !== "system") tokens += estimateTokens(message);
  }
  return tokens;
}

export function estimateSessionContextUsage(
  projection: SessionProjection,
  branch: SessionEntry[],
  contextWindow: number,
): ContextUsage | undefined {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;

  const latestCompactionIndex = branch.findLastIndex((entry) => entry.type === "compaction");
  if (latestCompactionIndex >= 0) {
    const hasPostCompactionUsage = branch
      .slice(latestCompactionIndex + 1)
      .some((entry) =>
        projection.entries.some(
          (projectedEntry) =>
            projectedEntry.sourceEntry.id === entry.id && projectedEntry.messages.some(hasUsableAssistantUsage),
        ),
      );
    if (!hasPostCompactionUsage) {
      return { tokens: null, contextWindow, percent: null };
    }
  }

  const tokens = estimateProjectedContextTokens(projection, branch);
  return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
}
