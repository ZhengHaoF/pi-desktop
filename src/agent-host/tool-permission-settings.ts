import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  TOOL_PERMISSION_SETTINGS_VERSION,
  normalizeToolPermissionSettings,
  type ToolPermissionSettings,
} from "../shared/tool-permissions.ts";
import { desktopDataRoot } from "./desktop-data-root.ts";

function copySettings(settings: ToolPermissionSettings): ToolPermissionSettings {
  return { version: TOOL_PERMISSION_SETTINGS_VERSION, disabledTools: [...settings.disabledTools] };
}

/** Strict shape check for untrusted input: an array containing only strings. */
export function assertValidDisabledTools(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error("disabledTools must be an array of strings");
  }
}

/**
 * Desktop-local deny list for local Agent tools, persisted atomically as
 * `tool-permissions.json` under the desktop data root (same pattern as
 * `ToolPresetPreferences`). Unlike the stateless preset preferences, one
 * process-wide instance backs the default path so RPC writes, subscription
 * notifications and live `SessionToolPolicy` readers all observe the same
 * cached value immediately; explicit-path instances (tests) stay isolated
 * and always read the file on first use.
 */
export class ToolPermissionPreferences {
  private cache?: ToolPermissionSettings;
  private readonly listeners = new Set<(settings: ToolPermissionSettings) => void>();

  constructor(private readonly filePath: string) {}

  get(): ToolPermissionSettings {
    if (this.cache) return copySettings(this.cache);
    let settings: ToolPermissionSettings;
    try {
      const value: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
      const record = value as { version?: unknown; disabledTools?: unknown } | null;
      if (!record || typeof record !== "object" || record.version !== TOOL_PERMISSION_SETTINGS_VERSION) {
        throw new Error("Invalid tool permission settings");
      }
      assertValidDisabledTools(record.disabledTools);
      settings = normalizeToolPermissionSettings(record.disabledTools);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      settings = normalizeToolPermissionSettings(undefined);
    }
    this.cache = settings;
    return copySettings(settings);
  }

  set(disabledTools: readonly string[]): ToolPermissionSettings {
    assertValidDisabledTools(disabledTools);
    const settings = normalizeToolPermissionSettings(disabledTools);
    mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify(settings) + "\n", { mode: 0o600 });
    try {
      renameSync(temporaryPath, this.filePath);
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        /* ignore cleanup failure */
      }
      throw error;
    }
    this.cache = settings;
    for (const listener of this.listeners) listener(copySettings(settings));
    return copySettings(settings);
  }

  /** Latest disabled tool names (fresh copy) for live policy checks. */
  getDisabledTools(): string[] {
    return this.get().disabledTools;
  }

  /** Notify on every successful `set` through this instance. Returns an unsubscribe function. */
  subscribe(listener: (settings: ToolPermissionSettings) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

let defaultPreferences: ToolPermissionPreferences | undefined;

/** Process-wide preferences for the real desktop data root (RPC writes and live readers share it). */
export function toolPermissionPreferences(): ToolPermissionPreferences {
  defaultPreferences ??= new ToolPermissionPreferences(path.join(desktopDataRoot(), "tool-permissions.json"));
  return defaultPreferences;
}

/** Reader helper for live sessions: always reflects the latest `set`. */
export function getGlobalDisabledTools(): string[] {
  return toolPermissionPreferences().getDisabledTools();
}

export function subscribeToolPermissionSettings(listener: (settings: ToolPermissionSettings) => void): () => void {
  return toolPermissionPreferences().subscribe(listener);
}
