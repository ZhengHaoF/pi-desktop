import { type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ModelInfo, ModelCatalogStatus, ModelImageInput } from "@contract/types";
import { useI18n } from "@/i18n";
import { scaledChatFont } from "@/lib/chat-appearance";
import { unavailableSessionDirectoryMessage } from "@/lib/session-error-message";
import type { ToolPreset, SelectableToolPreset } from "@shared/tool-presets";
import { thinkingMenuLevels, type ThinkingLevelOption } from "@shared/thinking-levels";
import { Button } from "@/components/ui/Button";
import { StatusDot } from "@/components/ui/StatusDot";
import type { MultiAgentConfig } from "@contract/model-settings";
import { Check, Cpu, Lightbulb, Plus, RefreshCw, ShieldAlert, Shrink, Square, Volume2, VolumeX } from "lucide-react";
import { useModelPicker, ModelPickerControls, ModelLabel, FavoriteModelButton } from "../models/ModelPickerControls";

export interface ComposerToolbarOptions {
  onAbort: () => void;
  isStreaming: boolean;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelImageInputs?: Record<string, ModelImageInput>;
  modelNames?: Record<string, string>;
  modelStatus?: ReactNode;
  modelList?: ModelInfo[];
  modelCatalog?: ModelCatalogStatus;
  modelRefreshing?: boolean;
  /** Cwd the model directory could not be loaded from (folder deleted/moved); drives the picker's directory hint. */
  modelDirectoryUnavailableCwd?: string | null;
  onModelChange?: (provider: string, modelId: string) => void;
  onModelsRefresh?: () => Promise<void> | void;
  onModelsRefreshCancel?: () => void;
  hasCompactContext?: boolean;
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  toolPreset?: ToolPreset;
  onToolPresetChange?: (preset: SelectableToolPreset) => void;
  toolSelectionError?: string;
  thinkingLevel?: ThinkingLevelOption;
  onThinkingLevelChange?: (level: ThinkingLevelOption) => void;
  availableThinkingLevels?: string[] | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  soundEnabled?: boolean;
  onSoundToggle?: () => void;
  multiAgentState?: MultiAgentConfig | null;
  onOpenMultiAgentModal?: () => void;
}

const TOOL_PRESETS = ["off", "default", "full"] as const;
const TOOL_PRESET_MAP: Record<"off" | "default" | "full", "none" | "default" | "full"> = {
  off: "none",
  default: "default",
  full: "full",
};
/** Local menu placement, dismissal and focus ownership for the composer controls. */
function ComposerToolbarView({
  options,
  isMobile,
  hasAttachments,
  onAttach,
}: {
  options: ComposerToolbarOptions;
  isMobile: boolean;
  hasAttachments: boolean;
  onAttach: () => void;
}) {
  const { t } = useI18n();
  const {
    onAbort,
    isStreaming,
    model,
    isAutoModelSelection,
    modelNames,
    modelImageInputs,
    modelStatus,
    modelList,
    modelCatalog,
    modelRefreshing,
    modelDirectoryUnavailableCwd,
    onModelChange,
    onModelsRefresh,
    onModelsRefreshCancel,
    onCompact,
    hasCompactContext = true,
    onAbortCompaction,
    isCompacting,
    compactError,
    toolPreset,
    onToolPresetChange,
    toolSelectionError,
    thinkingLevel,
    onThinkingLevelChange,
    availableThinkingLevels,
    thinkingLevelMap,
    soundEnabled,
    onSoundToggle,
    multiAgentState,
    onOpenMultiAgentModal,
  } = options;
  const compactDisabled = !isCompacting && (isStreaming || !hasCompactContext);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [modelDropdownRect, setModelDropdownRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const [toolDropdownOpen, setToolDropdownOpen] = useState(false);
  const [thinkingDropdownOpen, setThinkingDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  const modelDropdownPanelRef = useRef<HTMLDivElement>(null);
  const modelSearchRef = useRef<HTMLInputElement>(null);
  const toolDropdownRef = useRef<HTMLDivElement>(null);
  const thinkingDropdownRef = useRef<HTMLDivElement>(null);
  const controlsMenuRef = useRef<HTMLDivElement>(null);
  const thinkingButtonRef = useRef<HTMLButtonElement>(null);
  const toolButtonRef = useRef<HTMLButtonElement>(null);

  const modelOptions: ModelInfo[] = modelList?.length
    ? modelList
    : Object.entries(modelNames ?? {}).map(([id, name]) => ({ id, name, provider: model?.provider ?? "unknown" }));
  const picker = useModelPicker(modelOptions, modelQuery);
  const modelsByProvider = picker.groups;
  const resolveModelName = (ref?: { provider: string; modelId: string } | null) =>
    ref ? (modelOptions.find((o) => o.id === ref.modelId && o.provider === ref.provider)?.name ?? ref.modelId) : null;
  const currentName = resolveModelName(model);
  const multiAgentEnabled = multiAgentState?.enabled === true;
  const leadDisplayName = resolveModelName(multiAgentState?.lead ?? model);
  const workerDisplayName = resolveModelName(multiAgentState?.worker);
  const shortModelLabel = (name: string | null) => (name ? (name.split("/").pop() ?? name) : null);
  const leadShortName = shortModelLabel(leadDisplayName);
  const workerShortName = shortModelLabel(workerDisplayName);
  const multiAgentRouteLabel =
    leadShortName && workerShortName ? `${leadShortName} → ${workerShortName}` : (workerShortName ?? leadShortName);

  const thinkingLabels: Record<ThinkingLevelOption, string> = {
    auto: t("thinkingAuto", "Auto"),
    off: t("thinkingOff", "Off"),
    minimal: t("thinkingMinimal", "Minimal"),
    low: t("thinkingLow", "Low"),
    medium: t("thinkingMedium", "Medium"),
    high: t("thinkingHigh", "High"),
    xhigh: t("thinkingXHigh", "Extra high"),
    max: t("thinkingMax", "Maximum"),
  };
  const thinkingDescriptions: Record<ThinkingLevelOption, string> = {
    auto: t("thinkingDefaultDescription", "Use Pi default"),
    off: t("thinkingOffDescription", "Reasoning off"),
    minimal: t("thinkingMinimalDescription", "Minimal reasoning"),
    low: t("thinkingLowDescription", "Low reasoning"),
    medium: t("thinkingMediumDescription", "Medium reasoning"),
    high: t("thinkingHighDescription", "High reasoning"),
    xhigh: t("thinkingXHighDescription", "Extra-high reasoning"),
    max: t("thinkingMaxDescription", "Maximum reasoning"),
  };
  const thinkingChoiceLabel = (level: ThinkingLevelOption): string => {
    const mapped = level === "auto" ? undefined : thinkingLevelMap?.[level];
    return mapped != null && mapped !== level ? `${thinkingLabels[level]} → ${mapped}` : thinkingLabels[level];
  };
  const thinkingDisplayLabel = thinkingChoiceLabel(thinkingLevel ?? "auto");
  const toolPresetKey =
    toolPreset === "custom"
      ? "custom"
      : ((Object.entries(TOOL_PRESET_MAP).find(([, value]) => value === (toolPreset ?? "default"))?.[0] as
          "off" | "default" | "full" | undefined) ?? "default");
  const toolPresetLabels: Record<"off" | "default" | "full" | "custom", string> = {
    off: t("permissionReadOnly", "Read only"),
    default: t("permissionStandard", "Standard"),
    full: t("permissionFull", "Full access"),
    custom: t("permissionCustom", "Custom"),
  };
  const toolPresetLabel = toolPresetLabels[toolPresetKey];
  const closeControlDropdowns = useCallback(() => {
    setThinkingDropdownOpen(false);
    setToolDropdownOpen(false);
  }, []);

  const updateModelDropdownRect = useCallback(() => {
    const button = modelButtonRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const next = { top: rect.top, left: rect.left, width: rect.width };
    setModelDropdownRect((previous) =>
      previous && previous.top === next.top && previous.left === next.left && previous.width === next.width
        ? previous
        : next,
    );
  }, []);

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(e.target as Node) &&
        modelDropdownPanelRef.current &&
        !modelDropdownPanelRef.current.contains(e.target as Node)
      ) {
        setModelDropdownOpen(false);
      }
      if (toolDropdownRef.current && !toolDropdownRef.current.contains(e.target as Node)) {
        setToolDropdownOpen(false);
      }
      if (thinkingDropdownRef.current && !thinkingDropdownRef.current.contains(e.target as Node)) {
        setThinkingDropdownOpen(false);
      }
      if (controlsMenuRef.current && !controlsMenuRef.current.contains(e.target as Node)) {
        closeControlDropdowns();
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [closeControlDropdowns]);

  useEffect(() => {
    closeControlDropdowns();
  }, [closeControlDropdowns, isMobile, isStreaming]);

  const modelDropdownWasOpenRef = useRef(false);
  useEffect(() => {
    if (modelDropdownWasOpenRef.current && !modelDropdownOpen && modelRefreshing) onModelsRefreshCancel?.();
    modelDropdownWasOpenRef.current = modelDropdownOpen;
  }, [modelDropdownOpen, modelRefreshing, onModelsRefreshCancel]);

  // A search term never survives a closed menu; the next open starts unfiltered.
  useEffect(() => {
    if (modelDropdownOpen) return;
    setModelQuery((query) => (query ? "" : query));
  }, [modelDropdownOpen]);

  // Desktop users land in the search field; on mobile that would force the
  // soft keyboard up and resize the viewport the panel is anchored to.
  useEffect(() => {
    if (!modelDropdownOpen || isMobile) return;
    requestAnimationFrame(() => modelSearchRef.current?.focus());
  }, [modelDropdownOpen, isMobile]);

  useEffect(() => {
    if (!modelDropdownOpen) return;
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (modelQuery.trim().length > 0) {
        setModelQuery("");
        modelSearchRef.current?.focus();
        return;
      }
      setModelDropdownOpen(false);
      requestAnimationFrame(() => modelButtonRef.current?.focus());
    };
    document.addEventListener("keydown", handleEscape, true);
    return () => document.removeEventListener("keydown", handleEscape, true);
  }, [modelDropdownOpen, modelQuery]);

  useLayoutEffect(() => {
    if (!modelDropdownOpen) return;
    updateModelDropdownRect();

    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => updateModelDropdownRect());
    if (modelButtonRef.current) observer?.observe(modelButtonRef.current);
    if (dropdownRef.current?.parentElement) observer?.observe(dropdownRef.current.parentElement);

    const visualViewport = window.visualViewport;
    window.addEventListener("resize", updateModelDropdownRect);
    window.addEventListener("scroll", updateModelDropdownRect, true);
    visualViewport?.addEventListener("resize", updateModelDropdownRect);
    visualViewport?.addEventListener("scroll", updateModelDropdownRect);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateModelDropdownRect);
      window.removeEventListener("scroll", updateModelDropdownRect, true);
      visualViewport?.removeEventListener("resize", updateModelDropdownRect);
      visualViewport?.removeEventListener("scroll", updateModelDropdownRect);
    };
  }, [modelDropdownOpen, updateModelDropdownRect]);

  useEffect(() => {
    if (!thinkingDropdownOpen && !toolDropdownOpen) return;
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      const restoreThinkingFocus = thinkingDropdownOpen;
      closeControlDropdowns();
      requestAnimationFrame(() => {
        if (restoreThinkingFocus) thinkingButtonRef.current?.focus();
        else toolButtonRef.current?.focus();
      });
    };
    document.addEventListener("keydown", handleEscape, true);
    return () => document.removeEventListener("keydown", handleEscape, true);
  }, [closeControlDropdowns, thinkingDropdownOpen, toolDropdownOpen]);

  return (
    <div
      className="chat-composer-toolbar"
      style={{
        marginTop: 0,
        display: isMobile ? "grid" : "flex",
        gridTemplateColumns: isMobile ? "minmax(0, 1fr) auto" : undefined,
        alignItems: "center",
        gap: 6,
      }}
    >
      {/* LEFT: attach + model selector (idle) or steer/followup toggle (streaming) */}
      <div
        style={{
          flex: isMobile ? "1 1 auto" : "0 1 auto",
          minWidth: 0,
          display: "flex",
          alignItems: "center",
          gap: isMobile ? 2 : 6,
        }}
      >
        <Button
          variant="ghost"
          onClick={onAttach}
          title={t(
            "attachLocalFilesDescription",
            "Add images or local file references. The agent reads absolute paths on this computer; moved files, remote agents, or sandboxes may not be able to access them.",
          )}
          aria-label={t("attachLocalFiles", "Add images or local file references")}
          style={{
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 32,
            height: 32,
            padding: 0,
            background: hasAttachments ? "var(--accent-soft)" : undefined,
            borderRadius: 999,
            color: hasAttachments ? "var(--accent)" : undefined,
          }}
        >
          <Plus size={16} strokeWidth={1.9} />
        </Button>
        {/* Model selector — visible in single-agent mode; in multi-agent mode Lead AI owns the session model */}
        {!multiAgentEnabled && (onModelsRefresh || (modelOptions.length > 0 && currentName && onModelChange)) && (
          <div ref={dropdownRef} style={{ position: "relative", flex: isMobile ? "1 1 auto" : undefined, minWidth: 0 }}>
            <Button
              variant="ghost"
              ref={modelButtonRef}
              title={currentName ?? undefined}
              onClick={() => {
                setModelQuery("");
                updateModelDropdownRect();
                setModelDropdownOpen((v) => !v);
              }}
              disabled={isStreaming}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                justifyContent: isMobile ? "flex-start" : undefined,
                padding: isMobile ? "8px 10px" : "0 12px",
                minHeight: 32,
                width: isMobile ? "100%" : undefined,
                maxWidth: isMobile ? "100%" : 220,
                overflow: "hidden",
                background: modelDropdownOpen ? "var(--bg-selected)" : undefined,
                borderRadius: 9,
                fontSize: scaledChatFont(12),
              }}
            >
              <Cpu size={11} />
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  minWidth: 0,
                  color: "var(--text)",
                  fontWeight: 550,
                }}
              >
                {shortModelLabel(currentName) ?? t("models", "Models")}
              </span>
            </Button>
            {modelDropdownOpen &&
              modelDropdownRect &&
              typeof document !== "undefined" &&
              createPortal(
                (() => {
                  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
                  const bottom = viewportHeight - modelDropdownRect.top + 6;
                  const maxH = Math.max(120, Math.min(modelDropdownRect.top - 8, viewportHeight * 0.6));
                  // On mobile, pin to a small left margin and cap width to the
                  // viewport so long model names never push the panel off-screen.
                  const panelPos: React.CSSProperties = isMobile
                    ? { left: 8, right: 8, maxWidth: "calc(100vw - 16px)" }
                    : {
                        left: Math.max(8, Math.min(modelDropdownRect.left, window.innerWidth - 448)),
                        width: "min(440px, calc(100vw - 16px))",
                      };
                  return (
                    <div
                      ref={modelDropdownPanelRef}
                      className="chat-appearance-scope"
                      style={{
                        position: "fixed",
                        bottom,
                        ...panelPos,
                        zIndex: 500,
                        display: "flex",
                        flexDirection: "column",
                        background: "var(--bg)",
                        border: "1px solid var(--border)",
                        borderRadius: 8,
                        boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
                        overflow: "hidden",
                        maxHeight: maxH,
                      }}
                    >
                      <div
                        style={{
                          borderBottom: "1px solid var(--border)",
                          minWidth: 240,
                          flexShrink: 0,
                          background: "var(--bg)",
                        }}
                      >
                        <ModelPickerControls
                          chat
                          query={modelQuery}
                          onQuery={setModelQuery}
                          picker={picker}
                          searchRef={modelSearchRef}
                          onClose={() => {
                            setModelDropdownOpen(false);
                            modelButtonRef.current?.focus();
                          }}
                          actions={
                            onModelsRefresh && (
                              <Button
                                type="button"
                                size="sm"
                                disabled={modelRefreshing}
                                aria-busy={modelRefreshing || undefined}
                                onClick={() => void onModelsRefresh?.()}
                                title={
                                  modelRefreshing
                                    ? t("refreshingModels", "Refreshing model directory…")
                                    : t("refreshModels", "Refresh model directory")
                                }
                                aria-label={
                                  modelRefreshing
                                    ? t("refreshingModels", "Refreshing model directory…")
                                    : t("refreshModels", "Refresh model directory")
                                }
                                style={{
                                  flexShrink: 0,
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  width: 26,
                                  height: 26,
                                  padding: 0,
                                  borderRadius: 6,
                                  color: "var(--text)",
                                  cursor: modelRefreshing ? "wait" : "pointer",
                                }}
                              >
                                <RefreshCw size={12} className={modelRefreshing ? "spin" : undefined} />
                              </Button>
                            )
                          }
                        />
                        {(modelCatalog?.source === "offline" || (modelCatalog?.warnings?.length ?? 0) > 0) && (
                          <div style={{ padding: "0 8px 7px" }}>
                            {modelCatalog?.source === "offline" && (
                              <div style={{ color: "var(--text-dim)", fontSize: scaledChatFont(11) }}>
                                {t("modelsOfflineCache", "Offline: using the cached model directory.")}
                              </div>
                            )}
                            {(modelCatalog?.warnings ?? []).map((warning) => (
                              <div
                                key={`${warning.provider}:${warning.code}`}
                                role="alert"
                                style={{
                                  marginTop: 6,
                                  color: "var(--warning)",
                                  fontSize: scaledChatFont(11),
                                  whiteSpace: "normal",
                                }}
                              >
                                {warning.code === "PROVIDER_CONFIG_INVALID"
                                  ? warning.provider +
                                    " · " +
                                    t(
                                      "modelProviderInvalid",
                                      "Provider settings could not be applied. Repair the configuration or choose another provider.",
                                    )
                                  : warning.message}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                      <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" }}>
                        {!modelsByProvider.length && (
                          <div
                            role="status"
                            style={{
                              padding: "18px 12px",
                              color: "var(--text-dim)",
                              fontSize: scaledChatFont(12),
                              textAlign: "center",
                            }}
                          >
                            {modelDirectoryUnavailableCwd ? (
                              <>
                                <div style={{ color: "var(--warning)" }}>
                                  {unavailableSessionDirectoryMessage(modelDirectoryUnavailableCwd, t)}
                                </div>
                                <div style={{ marginTop: 6 }}>
                                  {t(
                                    "modelProjectFolderUnavailable",
                                    "The project folder is unavailable. Select an existing folder in the sidebar.",
                                  )}
                                </div>
                              </>
                            ) : (
                              t("noMatchingModels", "No models match your search.")
                            )}
                          </div>
                        )}
                        {modelsByProvider.map((group, gi) => (
                          <div key={group.provider}>
                            {(modelsByProvider.length > 1 || modelQuery.trim().length > 0) && (
                              <div
                                style={{
                                  padding: "6px 12px 4px",
                                  fontSize: scaledChatFont(10),
                                  fontWeight: 600,
                                  color: "var(--text-dim)",
                                  textTransform: "uppercase",
                                  letterSpacing: "0.07em",
                                  borderTop: gi > 0 ? "1px solid var(--border)" : "none",
                                }}
                              >
                                {group.provider}
                              </div>
                            )}
                            {group.options.map((opt) => {
                              const isActive = opt.id === model?.modelId && opt.provider === model?.provider;
                              const imageInput = modelImageInputs?.[`${opt.provider}:${opt.id}`];
                              return (
                                <div
                                  key={JSON.stringify([opt.provider, opt.id])}
                                  style={{ display: "flex", alignItems: "center", paddingRight: 6 }}
                                >
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    title={opt.provider + "/" + opt.id}
                                    onClick={() => {
                                      setModelDropdownOpen(false);
                                      if (!isActive || isAutoModelSelection) onModelChange?.(opt.provider, opt.id);
                                    }}
                                    style={{
                                      display: "flex",
                                      alignItems: "center",
                                      gap: 8,
                                      flex: 1,
                                      minWidth: 0,
                                      padding: "7px 12px",
                                      background: isActive ? "var(--bg-selected)" : undefined,
                                      border: "none",
                                      borderRadius: 0,
                                      color: isActive ? "var(--text)" : undefined,
                                      fontSize: scaledChatFont(12),
                                      textAlign: "left",
                                      justifyContent: "flex-start",
                                      fontWeight: isActive ? 600 : undefined,
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {isActive ? (
                                      <Check
                                        size={10}
                                        strokeWidth={2}
                                        color="var(--accent)"
                                        style={{ flexShrink: 0 }}
                                      />
                                    ) : (
                                      <span style={{ width: 10, flexShrink: 0 }} />
                                    )}
                                    <span style={{ minWidth: 0, whiteSpace: "normal", overflowWrap: "anywhere" }}>
                                      {opt.name}
                                      <ModelLabel label={opt.label} />
                                    </span>
                                    {imageInput && (
                                      <small style={{ color: "var(--text-muted)", marginLeft: "auto" }}>
                                        {imageInput === "image"
                                          ? t("modelSupportsImages", "Supports images")
                                          : imageInput === "text"
                                            ? t("modelTextOnly", "Text only")
                                            : t("modelRoutedImages", "Depends on routed model")}
                                      </small>
                                    )}
                                  </Button>
                                  <FavoriteModelButton model={opt} favorites={picker.favorites} />
                                </div>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })(),
                document.body,
              )}
          </div>
        )}
        {modelStatus}
        {onOpenMultiAgentModal && (
          <Button
            variant="ghost"
            type="button"
            onClick={() => {
              closeControlDropdowns();
              onOpenMultiAgentModal();
            }}
            title={
              multiAgentEnabled && multiAgentRouteLabel
                ? `${t("multiAgentMode", "Multi-agent mode")} · ${multiAgentRouteLabel}`
                : t("multiAgentMode", "Multi-agent mode")
            }
            aria-label={t("multiAgentMode", "Multi-agent mode")}
            aria-pressed={multiAgentEnabled}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: isMobile ? "8px 8px" : "0 12px",
              minWidth: 32,
              minHeight: 32,
              maxWidth: isMobile ? 160 : 420,
              borderRadius: 9,
              fontSize: scaledChatFont(12),
              background: multiAgentEnabled ? "var(--bg-selected)" : undefined,
              color: multiAgentEnabled ? "var(--text)" : "var(--text-dim)",
            }}
          >
            <StatusDot color={multiAgentEnabled ? "accent" : "muted"} size="sm" />
            <span style={{ flexShrink: 0, whiteSpace: "nowrap" }}>{t("multiAgentMode", "Multi-agent mode")}</span>
            {!isMobile && multiAgentEnabled && multiAgentRouteLabel && (
              <span
                style={{
                  minWidth: 0,
                  maxWidth: 230,
                  padding: "1px 6px",
                  borderRadius: 5,
                  background: "var(--bg-subtle)",
                  fontSize: scaledChatFont(11),
                  color: "var(--text-muted)",
                  fontFamily: "var(--font-mono)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {multiAgentRouteLabel}
              </span>
            )}
          </Button>
        )}
      </div>

      {/* spacer */}
      {!isMobile && <div style={{ flex: 1 }} />}

      {/* RIGHT: reasoning, permissions, compaction, sound, and the streaming stop action. */}
      <div
        ref={controlsMenuRef}
        style={{
          flex: "0 0 auto",
          display: "flex",
          alignItems: "center",
          gap: isMobile ? 2 : 6,
          justifyContent: "flex-end",
          position: "relative",
          marginLeft: isMobile ? 0 : "auto",
        }}
      >
        {isStreaming && (
          <Button
            type="button"
            variant="danger"
            onClick={() => {
              closeControlDropdowns();
              onAbort();
            }}
            title={t("stopAgent", "Stop agent")}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              width: isMobile ? 32 : undefined,
              padding: isMobile ? 0 : "8px 14px",
              minHeight: 32,
              background: "var(--danger-soft)",
              border: "1px solid var(--danger-border)",
              borderRadius: 999,
              fontSize: scaledChatFont(12),
              fontWeight: 600,
              whiteSpace: "nowrap",
              letterSpacing: "-0.01em",
            }}
          >
            <Square size={10} fill="currentColor" strokeWidth={0} />
            {!isMobile && t("stop", "Stop")}
          </Button>
        )}
        <div style={{ display: "contents" }}>
          {onThinkingLevelChange && (
            <div ref={thinkingDropdownRef} style={{ position: "relative" }}>
              <Button
                variant="ghost"
                ref={thinkingButtonRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={thinkingDropdownOpen}
                onClick={() => {
                  if (isStreaming) return;
                  setModelDropdownOpen(false);
                  setToolDropdownOpen(false);
                  setThinkingDropdownOpen((v) => !v);
                }}
                disabled={isStreaming}
                title={`${t("changeThinkingLevel", "Change reasoning level")}: ${thinkingDisplayLabel}`}
                aria-label={`${t("changeThinkingLevel", "Change reasoning level")}: ${thinkingDisplayLabel}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 5,
                  padding: isMobile ? 0 : "0 9px",
                  minWidth: 32,
                  minHeight: 32,
                  background: thinkingDropdownOpen ? "var(--bg-selected)" : undefined,
                  borderRadius: 9,
                  fontSize: scaledChatFont(12),
                }}
              >
                <Lightbulb size={11} />
                {!isMobile && <span style={{ whiteSpace: "nowrap" }}>{thinkingDisplayLabel}</span>}
              </Button>
              {thinkingDropdownOpen && (
                <div
                  role="menu"
                  aria-label={t("changeThinkingLevel", "Change reasoning level")}
                  style={{
                    position: "absolute",
                    bottom: "calc(100% + 6px)",
                    right: 0,
                    zIndex: 100,
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
                    overflow: "hidden",
                    minWidth: 180,
                  }}
                >
                  {thinkingMenuLevels(availableThinkingLevels).map((lvl) => {
                    const isActive = (thinkingLevel ?? "auto") === lvl;
                    const mappedVal = lvl !== "auto" && thinkingLevelMap ? thinkingLevelMap[lvl] : undefined;
                    const displayLabel = thinkingChoiceLabel(lvl);
                    const desc =
                      mappedVal != null && mappedVal !== lvl
                        ? t("thinkingMappedDescription", "Provider value: {value}").replace("{value}", mappedVal)
                        : thinkingDescriptions[lvl];
                    return (
                      <Button
                        key={lvl}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isActive}
                        variant="ghost"
                        onClick={() => {
                          if (!isActive) onThinkingLevelChange(lvl);
                          setThinkingDropdownOpen(false);
                          requestAnimationFrame(() => thinkingButtonRef.current?.focus());
                        }}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          width: "100%",
                          padding: "7px 12px",
                          background: isActive ? "var(--bg-selected)" : undefined,
                          border: "none",
                          borderRadius: 0,
                          color: isActive ? "var(--text)" : undefined,
                          fontSize: scaledChatFont(12),
                          textAlign: "left",
                          fontWeight: isActive ? 600 : undefined,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {isActive ? (
                          <Check size={10} strokeWidth={2} color="var(--accent)" style={{ flexShrink: 0 }} />
                        ) : (
                          <span style={{ width: 10, flexShrink: 0 }} />
                        )}
                        <span style={{ flex: 1 }}>{displayLabel}</span>
                        <span style={{ fontSize: scaledChatFont(11), color: "var(--text-dim)", marginLeft: 8 }}>
                          {desc}
                        </span>
                      </Button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {onToolPresetChange && (
            <div ref={toolDropdownRef} style={{ position: "relative" }}>
              <Button
                variant="ghost"
                ref={toolButtonRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={toolDropdownOpen}
                onClick={() => {
                  if (isStreaming) return;
                  setModelDropdownOpen(false);
                  setThinkingDropdownOpen(false);
                  setToolDropdownOpen((v) => !v);
                }}
                disabled={isStreaming}
                title={`${t("changePermission", "Change permission settings")}: ${toolPresetLabel}`}
                aria-label={`${t("changePermission", "Change permission settings")}: ${toolPresetLabel}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 5,
                  padding: isMobile ? 0 : "0 9px",
                  minWidth: 32,
                  minHeight: 32,
                  background: toolDropdownOpen ? "var(--bg-selected)" : undefined,
                  color: toolPresetKey === "full" ? "var(--danger)" : undefined,
                  fontWeight: toolPresetKey === "full" ? 600 : undefined,
                  borderRadius: 9,
                  fontSize: scaledChatFont(12),
                }}
              >
                <ShieldAlert size={13} />
                {!isMobile && <span style={{ whiteSpace: "nowrap" }}>{toolPresetLabel}</span>}
              </Button>
              {toolDropdownOpen && (
                <div
                  role="menu"
                  aria-label={t("changePermission", "Change permission settings")}
                  style={{
                    position: "absolute",
                    bottom: "calc(100% + 6px)",
                    right: 0,
                    zIndex: 100,
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
                    overflow: "hidden",
                    minWidth: 120,
                  }}
                >
                  {TOOL_PRESETS.map((lvl) => {
                    const preset = TOOL_PRESET_MAP[lvl];
                    const isActive = (toolPreset ?? "default") === preset;
                    const desc =
                      lvl === "off"
                        ? t("permissionReadOnlyDescription", "No tools, read-only")
                        : lvl === "default"
                          ? t("permissionStandardDescription", "4 built-in tools")
                          : t(
                              "permissionFullDescription",
                              "All tools, code orchestration, image generation, classification and search",
                            );
                    return (
                      <Button
                        key={lvl}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isActive}
                        variant="ghost"
                        onClick={() => {
                          onToolPresetChange(preset);
                          setToolDropdownOpen(false);
                          requestAnimationFrame(() => toolButtonRef.current?.focus());
                        }}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          width: "100%",
                          padding: "7px 12px",
                          background: isActive ? "var(--bg-selected)" : undefined,
                          border: "none",
                          borderRadius: 0,
                          color: isActive ? "var(--text)" : undefined,
                          fontSize: scaledChatFont(12),
                          textAlign: "left",
                          fontWeight: isActive ? 600 : undefined,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {isActive ? (
                          <Check size={10} strokeWidth={2} color="var(--accent)" style={{ flexShrink: 0 }} />
                        ) : (
                          <span style={{ width: 10, flexShrink: 0 }} />
                        )}
                        <span style={{ flex: 1 }}>{toolPresetLabels[lvl]}</span>
                        <span style={{ fontSize: scaledChatFont(11), color: "var(--text-dim)", marginLeft: 8 }}>
                          {desc}
                        </span>
                      </Button>
                    );
                  })}
                  {toolSelectionError && (
                    <div role="alert" style={{ color: "var(--danger)", fontSize: scaledChatFont(12), padding: 8 }}>
                      {toolSelectionError}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {onCompact && (
            <div style={{ position: "relative" }}>
              {compactError && (
                <div
                  style={{
                    position: "absolute",
                    bottom: "calc(100% + 6px)",
                    right: 0,
                    background: "var(--danger-soft)",
                    color: "var(--danger)",
                    fontSize: scaledChatFont(11),
                    padding: "4px 8px",
                    borderRadius: 5,
                    whiteSpace: "nowrap",
                    pointerEvents: "none",
                    boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
                    zIndex: 50,
                  }}
                >
                  {compactError}
                </div>
              )}
              <Button
                variant="ghost"
                type="button"
                onClick={() => {
                  closeControlDropdowns();
                  if (isCompacting) onAbortCompaction?.();
                  else onCompact();
                }}
                disabled={compactDisabled}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 5,
                  padding: isMobile ? 0 : "0 9px",
                  minWidth: 32,
                  minHeight: 32,
                  background: isCompacting ? "var(--danger-soft)" : undefined,
                  borderRadius: 9,
                  color: isCompacting ? "var(--danger)" : "var(--text-muted)",
                  cursor: compactDisabled ? "not-allowed" : "pointer",
                  fontSize: scaledChatFont(12),
                  opacity: compactDisabled ? 0.5 : 1,
                }}
                title={
                  !isCompacting && !hasCompactContext
                    ? t("compactEmpty", "Send a message before compacting the conversation.")
                    : isCompacting
                      ? t("stopCompaction", "Stop compaction")
                      : t("compact", "Compact context")
                }
                aria-description={
                  !isCompacting && !hasCompactContext
                    ? t("compactEmpty", "Send a message before compacting the conversation.")
                    : undefined
                }
                aria-label={isCompacting ? t("stopCompaction", "Stop compaction") : t("compact", "Compact context")}
              >
                {isCompacting ? (
                  <>
                    <Square size={10} fill="currentColor" strokeWidth={0} />
                    {!isMobile && <span style={{ whiteSpace: "nowrap" }}>{t("compacting", "Compacting…")}</span>}
                  </>
                ) : (
                  <>
                    <Shrink size={11} />
                    {!isMobile && <span style={{ whiteSpace: "nowrap" }}>{t("compactAction", "Compact")}</span>}
                  </>
                )}
              </Button>
            </div>
          )}

          {onSoundToggle !== undefined && (
            <Button
              variant="ghost"
              type="button"
              pressed={soundEnabled === true}
              onClick={() => {
                closeControlDropdowns();
                onSoundToggle();
              }}
              title={
                soundEnabled
                  ? t("disableCompletionSound", "Disable completion sound")
                  : t("enableCompletionSound", "Enable completion sound")
              }
              aria-label={
                soundEnabled
                  ? t("disableCompletionSound", "Disable completion sound")
                  : t("enableCompletionSound", "Enable completion sound")
              }
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 32,
                height: 32,
                padding: 0,
                borderRadius: 9,
                opacity: soundEnabled ? 1 : 0.55,
              }}
            >
              {soundEnabled ? <Volume2 size={12} /> : <VolumeX size={12} />}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export const ComposerToolbar = memo(ComposerToolbarView, (previous, next) => {
  if (
    previous.isMobile !== next.isMobile ||
    previous.hasAttachments !== next.hasAttachments ||
    previous.onAttach !== next.onAttach
  )
    return false;
  const keys = Object.keys(previous.options) as (keyof ComposerToolbarOptions)[];
  return (
    keys.length === Object.keys(next.options).length &&
    keys.every((key) => Object.is(previous.options[key], next.options[key]))
  );
});
