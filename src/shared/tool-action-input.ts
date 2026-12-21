export type ToolActionInput = Record<string, unknown>;

export function shortToolActionText(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}

/** Keep only small display fields in live tool actions; file contents and scripts stay in the transcript. */
export function toolActionInput(toolName: string, value: unknown): ToolActionInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as ToolActionInput;
  const keys = ["path", "file_path", "pattern", "query", "url"];
  if (toolName === "bash" || toolName === "powershell") keys.push("description", "command");
  if (toolName === "delegate_task") keys.push("title", "workerId");
  if (toolName === "browser_extra") keys.push("tool");
  if (toolName.startsWith("browser_")) keys.push("action");
  const entries = keys.flatMap((key) => {
    const text = shortToolActionText(input[key]);
    return text ? [[key, text]] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}
