export const STATIC_HOSTING_TOOL_NAMES = ["static_serve_start", "static_serve_list", "static_serve_stop"] as const;

const STATIC_HOSTING_TOOL_NAME_SET = new Set<string>(STATIC_HOSTING_TOOL_NAMES);

export function isStaticHostingToolName(name: string): boolean {
  return STATIC_HOSTING_TOOL_NAME_SET.has(name);
}
