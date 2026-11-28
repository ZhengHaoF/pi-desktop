/**
 * Pure helpers for the extension-UI request/response wire shapes. Kept out of
 * rpc-manager so the class stays within its architecture ceiling.
 */
import type { ExtensionUiResponse } from "../shared/types";

/**
 * Remote clients wrap the response body in `response` (`{type, id, response}`),
 * the local renderer sends it flat. Accept both so older app builds still
 * resolve approvals; the wrapper's id always wins.
 */
export function normalizeExtensionUiResponse(command: Record<string, unknown>): ExtensionUiResponse {
  const nested = command.response;
  if (nested && typeof nested === "object" && !Array.isArray(nested))
    return {
      ...(nested as Record<string, unknown>),
      type: "extension_ui_response",
      id: command.id,
    } as ExtensionUiResponse;
  return command as ExtensionUiResponse;
}
