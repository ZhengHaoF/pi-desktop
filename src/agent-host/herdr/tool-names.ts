import { HERDR_TOOL_NAMES } from "../../shared/tool-permissions.ts";

export { HERDR_TOOL_NAMES };

const HERDR_TOOL_NAME_SET = new Set<string>(HERDR_TOOL_NAMES);

export function isHerdrToolName(name: string): boolean {
  return HERDR_TOOL_NAME_SET.has(name);
}
