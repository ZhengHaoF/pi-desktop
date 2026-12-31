import { COMPUTER_USE_SETTINGS_VERSION, type ComputerUseSettings } from "../contract/computer-use.ts";

export const COMPUTER_USE_TOOL_NAMES = [
  "desktop_screenshot",
  "desktop_observe",
  "desktop_pointer",
  "desktop_input",
  "desktop_app",
] as const;

export type ComputerUseToolName = (typeof COMPUTER_USE_TOOL_NAMES)[number];

export const DEFAULT_COMPUTER_USE_SETTINGS: ComputerUseSettings = {
  version: COMPUTER_USE_SETTINGS_VERSION,
  enabled: false,
  mode: "ask",
};

export function normalizeComputerUseSettings(value: unknown): ComputerUseSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...DEFAULT_COMPUTER_USE_SETTINGS };
  const settings = value as Record<string, unknown>;
  return {
    version: COMPUTER_USE_SETTINGS_VERSION,
    enabled: settings.enabled === true,
    mode: settings.mode === "auto" ? "auto" : "ask",
  };
}

export function validateComputerUseSettings(value: unknown): ComputerUseSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Computer Use settings");
  const settings = value as Record<string, unknown>;
  if (Object.keys(settings).some((key) => !["version", "enabled", "mode"].includes(key))) {
    throw new Error("Unsupported Computer Use setting");
  }
  if (settings.version !== COMPUTER_USE_SETTINGS_VERSION) throw new Error("Unsupported Computer Use settings version");
  if (typeof settings.enabled !== "boolean") throw new Error("Computer Use enabled must be a boolean");
  if (settings.mode !== "ask" && settings.mode !== "auto") throw new Error("Invalid Computer Use control mode");
  return { version: COMPUTER_USE_SETTINGS_VERSION, enabled: settings.enabled, mode: settings.mode };
}
