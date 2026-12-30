import { useCallback, useEffect, useRef } from "react";
import { DEFAULT_TOOL_PRESET, type ToolPreset } from "@shared/tool-presets";

/**
 * Seeds a new session with `DEFAULT_TOOL_PRESET` ("full"): every available
 * local tool is allowed unless the global deny list in Permissions settings
 * removes it at the host boundary. There is no per-session preset picker any
 * more, so an explicit internal choice (markChosen) still wins over the
 * default when resolving the initial tool list.
 */
export function useNewSessionDefaultPreset(isNew: boolean, apply: (preset: ToolPreset) => void) {
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const chosen = useRef(false);
  useEffect(() => {
    if (!isNew || chosen.current) return;
    applyRef.current(DEFAULT_TOOL_PRESET);
  }, [isNew]);
  const markChosen = useCallback(() => {
    chosen.current = true;
  }, []);
  const resolve = useCallback(
    async (current: ToolPreset): Promise<ToolPreset> => (isNew && !chosen.current ? DEFAULT_TOOL_PRESET : current),
    [isNew],
  );
  return { resolve, markChosen };
}
