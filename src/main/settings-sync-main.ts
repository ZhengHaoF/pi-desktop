/**
 * Main-process half of settings sync: only portable appearance preferences.
 * Machine identity, window layout, recent directories, remote control and
 * device pairing never travel.
 */
import { nativeTheme } from "electron";
import type { PortableAppearanceSettings } from "../contract/desktop";
import { isAppLanguage } from "../shared/app-language";
import { isChatAppearancePreferences } from "../shared/chat-appearance";
import { isSessionListMode } from "../shared/session-list-mode";
import { loadUiState, saveUiStateStrict } from "./window-state";

export function readPortableAppearance(): PortableAppearanceSettings {
  const state = loadUiState();
  const result: PortableAppearanceSettings = {};
  if (isAppLanguage(state.language)) result.language = state.language;
  if (state.theme === "light" || state.theme === "dark" || state.theme === "system") result.theme = state.theme;
  if (isChatAppearancePreferences(state.chatAppearance)) result.chatAppearance = state.chatAppearance;
  if (isSessionListMode(state.sessionListMode)) result.sessionListMode = state.sessionListMode;
  return result;
}

export function applyPortableAppearance(value: unknown): { applied: true; restartRequired: true } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid appearance settings");
  const settings = value as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  if ("language" in settings) {
    if (!isAppLanguage(settings.language)) throw new Error("Invalid app language");
    patch.language = settings.language;
  }
  if ("theme" in settings) {
    if (settings.theme !== "light" && settings.theme !== "dark" && settings.theme !== "system") {
      throw new Error("Invalid theme");
    }
    patch.theme = settings.theme;
    nativeTheme.themeSource = settings.theme;
  }
  if ("chatAppearance" in settings) {
    if (!isChatAppearancePreferences(settings.chatAppearance)) throw new Error("Invalid chat appearance");
    patch.chatAppearance = settings.chatAppearance;
  }
  if ("sessionListMode" in settings) {
    if (!isSessionListMode(settings.sessionListMode)) throw new Error("Invalid session list mode");
    patch.sessionListMode = settings.sessionListMode;
  }
  saveUiStateStrict(patch);
  return { applied: true, restartRequired: true };
}
