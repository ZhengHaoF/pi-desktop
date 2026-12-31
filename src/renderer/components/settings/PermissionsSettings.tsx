import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Switch } from "@/components/ui/Switch";
import {
  call,
  getAiFeedbackSnapshot,
  getWebSearchSettings,
  setAiFeedbackEnabled,
  setWebSearchSettings,
} from "@/lib/api-client";
import {
  TOOL_PERMISSION_GROUPS,
  getGroupToggleState,
  normalizeToolPermissionSettings,
  setToolDisabled,
  setToolsDisabled,
  type ToolPermissionGroupDescriptor,
  type ToolPermissionGroupId,
  type ToolPermissionSettings,
} from "@shared/tool-permissions";
import type { BrowserRendererState, BrowserSettingsPatch } from "../../../contract/browser";
import type {
  ComputerUseControlMode,
  ComputerUseRendererState,
  ComputerUseSettings,
} from "../../../contract/computer-use";
import type { ManagedProcessCapability } from "../../../contract/processes";
import { browserErrorMessage as messageOf } from "../browser/browser-error-message";

export type PermissionsNavigateTab = "browser" | "search" | "mcp" | "herdr" | "channels" | "devices" | "externalAgent";

type Translate = ReturnType<typeof useI18n>["t"];

/** Static per-group labels: literal keys keep the i18n checker (no dynamic t()) happy. */
function groupLabel(t: Translate, groupId: ToolPermissionGroupId): string {
  switch (groupId) {
    case "files":
      return t("settings.toolPermissions.groups.files", "Files");
    case "shell":
      return t("settings.toolPermissions.groups.shell", "Shell");
    case "orchestration":
      return t("settings.toolPermissions.groups.orchestration", "Orchestration");
    case "browser":
      return t("settings.toolPermissions.groups.browser", "Browser");
    case "desktop":
      return t("settings.toolPermissions.groups.desktop", "Computer Use");
    case "search":
      return t("settings.toolPermissions.groups.search", "Web search");
    case "herdr":
      return t("settings.toolPermissions.groups.herdr", "Herdr");
  }
}

/** Static per-tool labels matching `settings.toolPermissions.tools.<name>` in the catalog. */
function toolLabel(t: Translate, name: string): string {
  switch (name) {
    case "read":
      return t("settings.toolPermissions.tools.read", "Read");
    case "grep":
      return t("settings.toolPermissions.tools.grep", "Grep");
    case "find":
      return t("settings.toolPermissions.tools.find", "Find");
    case "ls":
      return t("settings.toolPermissions.tools.ls", "List files");
    case "edit":
      return t("settings.toolPermissions.tools.edit", "Edit");
    case "write":
      return t("settings.toolPermissions.tools.write", "Write");
    case "bash":
      return t("settings.toolPermissions.tools.bash", "Bash");
    case "powershell":
      return t("settings.toolPermissions.tools.powershell", "PowerShell");
    case "process_start":
      return t("settings.toolPermissions.tools.process_start", "process_start");
    case "process_list":
      return t("settings.toolPermissions.tools.process_list", "process_list");
    case "process_read":
      return t("settings.toolPermissions.tools.process_read", "process_read");
    case "process_wait":
      return t("settings.toolPermissions.tools.process_wait", "process_wait");
    case "process_write":
      return t("settings.toolPermissions.tools.process_write", "process_write");
    case "process_stop":
      return t("settings.toolPermissions.tools.process_stop", "process_stop");
    case "process_restart":
      return t("settings.toolPermissions.tools.process_restart", "process_restart");
    case "static_serve_start":
      return t("settings.toolPermissions.tools.static_serve_start", "static_serve_start");
    case "static_serve_list":
      return t("settings.toolPermissions.tools.static_serve_list", "static_serve_list");
    case "static_serve_stop":
      return t("settings.toolPermissions.tools.static_serve_stop", "static_serve_stop");
    case "codemode":
      return t("settings.toolPermissions.tools.codemode", "Codemode");
    case "tool_search":
      return t("settings.toolPermissions.tools.tool_search", "Tool search");
    case "delegate_task":
      return t("settings.toolPermissions.tools.delegate_task", "Delegate task");
    case "ai_feedback":
      return t("settings.toolPermissions.tools.ai_feedback", "AI feedback");
    case "ask_question":
      return t("settings.toolPermissions.tools.ask_question", "Ask question");
    case "todo_write":
      return t("settings.toolPermissions.tools.todo_write", "Todo write");
    case "goal_report":
      return t("settings.toolPermissions.tools.goal_report", "Goal report");
    case "pdf_preview":
      return t("settings.toolPermissions.tools.pdf_preview", "PDF preview");
    case "transfer_file":
      return t("settings.toolPermissions.tools.transfer_file", "Transfer file");
    case "browser_tab":
      return t("settings.toolPermissions.tools.browser_tab", "browser_tab");
    case "browser_inspect":
      return t("settings.toolPermissions.tools.browser_inspect", "browser_inspect");
    case "browser_pointer":
      return t("settings.toolPermissions.tools.browser_pointer", "browser_pointer");
    case "browser_input":
      return t("settings.toolPermissions.tools.browser_input", "browser_input");
    case "browser_request_user_help":
      return t("settings.toolPermissions.tools.browser_request_user_help", "browser_request_user_help");
    case "browser_js":
      return t("settings.toolPermissions.tools.browser_js", "browser_js");
    case "browser_extra":
      return t("settings.toolPermissions.tools.browser_extra", "browser_extra");
    case "desktop_screenshot":
      return t("settings.toolPermissions.tools.desktop_screenshot", "Desktop screenshot");
    case "desktop_observe":
      return t("settings.toolPermissions.tools.desktop_observe", "Desktop windows");
    case "desktop_pointer":
      return t("settings.toolPermissions.tools.desktop_pointer", "Desktop pointer");
    case "desktop_input":
      return t("settings.toolPermissions.tools.desktop_input", "Desktop keyboard");
    case "desktop_app":
      return t("settings.toolPermissions.tools.desktop_app", "Desktop apps");
    case "web_search":
      return t("settings.toolPermissions.tools.web_search", "Web search");
    case "web_fetch":
      return t("settings.toolPermissions.tools.web_fetch", "Web fetch");
    case "herdr_status":
      return t("settings.toolPermissions.tools.herdr_status", "herdr_status");
    case "herdr_list":
      return t("settings.toolPermissions.tools.herdr_list", "herdr_list");
    case "herdr_workspace_create":
      return t("settings.toolPermissions.tools.herdr_workspace_create", "herdr_workspace_create");
    case "herdr_tab_create":
      return t("settings.toolPermissions.tools.herdr_tab_create", "herdr_tab_create");
    case "herdr_tab_focus":
      return t("settings.toolPermissions.tools.herdr_tab_focus", "herdr_tab_focus");
    case "herdr_tab_rename":
      return t("settings.toolPermissions.tools.herdr_tab_rename", "herdr_tab_rename");
    case "herdr_pane_split":
      return t("settings.toolPermissions.tools.herdr_pane_split", "herdr_pane_split");
    case "herdr_pane_read":
      return t("settings.toolPermissions.tools.herdr_pane_read", "herdr_pane_read");
    case "herdr_agent_start":
      return t("settings.toolPermissions.tools.herdr_agent_start", "herdr_agent_start");
    case "herdr_agent_prompt":
      return t("settings.toolPermissions.tools.herdr_agent_prompt", "herdr_agent_prompt");
    case "herdr_agent_wait":
      return t("settings.toolPermissions.tools.herdr_agent_wait", "herdr_agent_wait");
    case "herdr_agent_keys":
      return t("settings.toolPermissions.tools.herdr_agent_keys", "herdr_agent_keys");
    case "herdr_agent_explain":
      return t("settings.toolPermissions.tools.herdr_agent_explain", "herdr_agent_explain");
    case "herdr_pane_process_info":
      return t("settings.toolPermissions.tools.herdr_pane_process_info", "herdr_pane_process_info");
    case "herdr_pane_wait_for_output":
      return t("settings.toolPermissions.tools.herdr_pane_wait_for_output", "herdr_pane_wait_for_output");
    case "herdr_workspace_focus":
      return t("settings.toolPermissions.tools.herdr_workspace_focus", "herdr_workspace_focus");
    case "herdr_workspace_rename":
      return t("settings.toolPermissions.tools.herdr_workspace_rename", "herdr_workspace_rename");
    case "herdr_workspace_close":
      return t("settings.toolPermissions.tools.herdr_workspace_close", "herdr_workspace_close");
    case "herdr_pane_focus":
      return t("settings.toolPermissions.tools.herdr_pane_focus", "herdr_pane_focus");
    case "herdr_pane_rename":
      return t("settings.toolPermissions.tools.herdr_pane_rename", "herdr_pane_rename");
    case "herdr_pane_close":
      return t("settings.toolPermissions.tools.herdr_pane_close", "herdr_pane_close");
    case "herdr_agent_focus":
      return t("settings.toolPermissions.tools.herdr_agent_focus", "herdr_agent_focus");
    case "herdr_agent_rename":
      return t("settings.toolPermissions.tools.herdr_agent_rename", "herdr_agent_rename");
    case "herdr_agent_close":
      return t("settings.toolPermissions.tools.herdr_agent_close", "herdr_agent_close");
    default:
      return name;
  }
}

function detectPlatform(prop: string | undefined): string {
  if (prop) return prop;
  try {
    return window.piBridge?.platform ?? "";
  } catch {
    return "";
  }
}

const sectionStyle = {
  border: "1px solid var(--border)",
  borderRadius: 8,
  background: "var(--bg-panel)",
  padding: 16,
  display: "grid",
  gap: 12,
} as const;
const hintStyle = { margin: 0, fontSize: 12, lineHeight: 1.55, color: "var(--text-dim)" } as const;
const errorStyle = { margin: 0, fontSize: 12, lineHeight: 1.55, color: "var(--danger)" } as const;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={sectionStyle}>
      <h3 style={{ margin: 0, fontSize: 13, color: "var(--text)" }}>{title}</h3>
      {children}
    </section>
  );
}

function GateRow({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 20,
        minHeight: 44,
        padding: "8px 12px",
        border: "1px solid var(--border)",
        borderRadius: 8,
        background: "var(--bg)",
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13, color: "var(--text)" }}>{label}</div>
        {hint && <div style={{ marginTop: 3, fontSize: 11, lineHeight: 1.45, color: "var(--text-dim)" }}>{hint}</div>}
      </div>
      <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 8 }}>{children}</div>
    </div>
  );
}

export function PermissionsSettings({
  onNavigateTab,
  platform: platformProp,
}: {
  onNavigateTab?: (tab: PermissionsNavigateTab) => void;
  platform?: string;
}) {
  const { language, t } = useI18n();
  const platform = detectPlatform(platformProp);
  const isWindows = platform === "win32";

  // --- Local tool deny-list -------------------------------------------------
  const [toolSettings, setToolSettings] = useState<ToolPermissionSettings | null>(null);
  const [toolLoading, setToolLoading] = useState(true);
  const [toolSaving, setToolSaving] = useState(false);
  const [toolError, setToolError] = useState<"load" | "save" | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Readonly<Record<string, boolean>>>({});

  useEffect(() => {
    let disposed = false;
    void call("settings.getToolPermissions")
      .then((value) => {
        if (!disposed) setToolSettings(normalizeToolPermissionSettings(value));
      })
      .catch(() => {
        if (!disposed) setToolError("load");
      })
      .finally(() => {
        if (!disposed) setToolLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const saveToolSettings = useCallback(
    async (next: ToolPermissionSettings) => {
      const previous = toolSettings;
      setToolSettings(next);
      setToolSaving(true);
      setToolError(null);
      try {
        setToolSettings(
          normalizeToolPermissionSettings(
            await call("settings.setToolPermissions", { disabledTools: next.disabledTools }),
          ),
        );
      } catch {
        setToolSettings(previous);
        setToolError("save");
      } finally {
        setToolSaving(false);
      }
    },
    [toolSettings],
  );

  const applicableTools = useCallback(
    (group: ToolPermissionGroupDescriptor) => group.tools.filter((tool) => tool.platform !== "win32" || isWindows),
    [isWindows],
  );

  // --- AI feedback gate ------------------------------------------------------
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiLoading, setAiLoading] = useState(true);
  const [aiSaving, setAiSaving] = useState(false);
  const [aiError, setAiError] = useState<"load" | "save" | null>(null);

  useEffect(() => {
    let disposed = false;
    void getAiFeedbackSnapshot()
      .then((snapshot) => {
        if (!disposed) setAiEnabled(snapshot.settings.enabled === true);
      })
      .catch(() => {
        if (!disposed) setAiError("load");
      })
      .finally(() => {
        if (!disposed) setAiLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const saveAiFeedback = useCallback(
    async (enabled: boolean) => {
      const previous = aiEnabled;
      setAiEnabled(enabled);
      setAiSaving(true);
      setAiError(null);
      try {
        const snapshot = await setAiFeedbackEnabled(enabled);
        setAiEnabled(snapshot.settings.enabled === true);
      } catch {
        setAiEnabled(previous);
        setAiError("save");
        try {
          const snapshot = await getAiFeedbackSnapshot();
          setAiEnabled(snapshot.settings.enabled === true);
        } catch {
          /* keep the restored value */
        }
      } finally {
        setAiSaving(false);
      }
    },
    [aiEnabled],
  );

  // --- Web search gate -------------------------------------------------------
  const [webSearchEnabled, setWebSearchEnabled] = useState(false);
  const [webLoading, setWebLoading] = useState(true);
  const [webSaving, setWebSaving] = useState(false);
  const [webError, setWebError] = useState<"load" | "save" | null>(null);

  useEffect(() => {
    let disposed = false;
    void getWebSearchSettings()
      .then((snapshot) => {
        if (!disposed) setWebSearchEnabled(snapshot.settings.enabled === true);
      })
      .catch(() => {
        if (!disposed) setWebError("load");
      })
      .finally(() => {
        if (!disposed) setWebLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const saveWebSearch = useCallback(
    async (enabled: boolean) => {
      const previous = webSearchEnabled;
      setWebSearchEnabled(enabled);
      setWebSaving(true);
      setWebError(null);
      try {
        const snapshot = await setWebSearchSettings({ enabled });
        setWebSearchEnabled(snapshot.settings.enabled === true);
      } catch {
        setWebSearchEnabled(previous);
        setWebError("save");
        try {
          const snapshot = await getWebSearchSettings();
          setWebSearchEnabled(snapshot.settings.enabled === true);
        } catch {
          /* keep the restored value */
        }
      } finally {
        setWebSaving(false);
      }
    },
    [webSearchEnabled],
  );

  // --- Managed background processes -----------------------------------------
  const [managedEnabled, setManagedEnabled] = useState(false);
  const [managedLoading, setManagedLoading] = useState(true);
  const [managedSaving, setManagedSaving] = useState(false);
  const [managedError, setManagedError] = useState<"load" | "save" | null>(null);
  const [managedCapability, setManagedCapability] = useState<ManagedProcessCapability | null>(null);

  useEffect(() => {
    let disposed = false;
    void Promise.all([window.piBridge.getUiState(), window.piBridge.getManagedProcessCapability()])
      .then(([state, capability]) => {
        if (!disposed) {
          setManagedEnabled(state.managedProcessesEnabled !== false);
          setManagedCapability(capability);
        }
      })
      .catch(() => {
        if (!disposed) setManagedError("load");
      })
      .finally(() => {
        if (!disposed) setManagedLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const saveManaged = useCallback(
    async (next: boolean) => {
      const previous = managedEnabled;
      setManagedEnabled(next);
      setManagedSaving(true);
      setManagedError(null);
      try {
        await window.piBridge.setUiState({ managedProcessesEnabled: next });
      } catch {
        setManagedEnabled(previous);
        setManagedError("save");
      } finally {
        setManagedSaving(false);
      }
    },
    [managedEnabled],
  );

  const managedCapabilityMessage = (() => {
    if (!managedCapability || managedCapability.ready) return null;
    switch (managedCapability.errorCode) {
      case "ARCH_UNSUPPORTED":
        return t("managedProcessesArchUnsupported", "Managed processes require Windows x64 on this platform.");
      case "HELPER_MISSING":
        return t(
          "managedProcessesHelperMissing",
          "The Windows process helper is missing. Reinstall the app, then restart it.",
        );
      case "HELPER_INTEGRITY":
        return t(
          "managedProcessesHelperIntegrity",
          "The Windows process helper failed its integrity check. Reinstall the app, then restart it.",
        );
      case "OWNER_IDENTITY_UNAVAILABLE":
        return t(
          "managedProcessesOwnerUnavailable",
          "Windows process ownership could not be verified. Restart the app before enabling this feature.",
        );
      case "REAPER_UNHEALTHY":
        return t(
          "managedProcessesReaperUnhealthy",
          "A previous process tree could not be safely verified as stopped. Restart the app or export diagnostics.",
        );
      default:
        return t("managedProcessesUnsupported", "Managed processes are not available on this platform.");
    }
  })();

  // --- Computer Use ---------------------------------------------------------
  const [computerUseState, setComputerUseState] = useState<ComputerUseRendererState | null>(null);
  const [computerUseLoading, setComputerUseLoading] = useState(true);
  const [computerUseSaving, setComputerUseSaving] = useState(false);
  const [computerUseError, setComputerUseError] = useState<"load" | "save" | null>(null);

  const refreshComputerUse = useCallback(async () => {
    try {
      const getState = window.piBridge.computerUseGetState;
      if (typeof getState !== "function") throw new Error("Computer Use state is unavailable");
      setComputerUseState(await getState());
      setComputerUseError(null);
    } catch {
      setComputerUseError("load");
    } finally {
      setComputerUseLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshComputerUse();
  }, [refreshComputerUse]);

  const saveComputerUse = useCallback(
    async (patch: Partial<ComputerUseSettings>) => {
      const previous = computerUseState;
      if (!previous) return;
      const next: ComputerUseSettings = {
        version: 1,
        enabled: patch.enabled ?? previous.settings.enabled,
        mode: patch.mode ?? previous.settings.mode,
      };
      setComputerUseState({ ...previous, settings: next });
      setComputerUseSaving(true);
      setComputerUseError(null);
      try {
        await window.piBridge.setUiState({ computerUse: next });
        await refreshComputerUse();
      } catch {
        setComputerUseState(previous);
        setComputerUseError("save");
      } finally {
        setComputerUseSaving(false);
      }
    },
    [computerUseState, refreshComputerUse],
  );

  const computerUseCapabilityMessage = (() => {
    if (!computerUseState?.capability || computerUseState.capability.ready) return null;
    switch (computerUseState.capability.errorCode) {
      case "HELPER_MISSING":
        return t(
          "computerUseHelperMissing",
          "The Windows desktop helper is missing. Reinstall the app, then restart it.",
        );
      case "HELPER_INTEGRITY":
        return t(
          "computerUseHelperIntegrity",
          "The Windows desktop helper failed its integrity check. Reinstall the app, then restart it.",
        );
      case "HELPER_PROTOCOL":
        return t(
          "computerUseHelperProtocol",
          "The Windows desktop helper protocol is unavailable. Reinstall the app, then restart it.",
        );
      default:
        return t("computerUseUnsupported", "Computer Use is currently available only on Windows x64.");
    }
  })();

  // --- Browser agent access (moved from BrowserSettings) ---------------------
  const [browserState, setBrowserState] = useState<BrowserRendererState | null>(null);
  const [browserError, setBrowserError] = useState("");
  const [browserBusy, setBrowserBusy] = useState(false);

  const refreshBrowser = useCallback(async () => {
    try {
      setBrowserState(await window.piBridge.browserGetState());
      setBrowserError("");
    } catch (cause) {
      setBrowserError(messageOf(cause));
    }
  }, []);

  useEffect(() => {
    void refreshBrowser();
  }, [refreshBrowser]);

  const updateBrowser = useCallback(
    async (patch: BrowserSettingsPatch) => {
      setBrowserBusy(true);
      setBrowserError("");
      try {
        const advancedMode = patch.advancedBrowserMode;
        const needsConfirmation =
          advancedMode?.enabled === true && !browserState?.settings.settings.advancedBrowserMode.enabled;
        const proof = needsConfirmation
          ? await window.piBridge.browserRequestConfirmation("advanced-browser-mode", patch, language)
          : undefined;
        if (needsConfirmation && !proof) return;
        await window.piBridge.browserUpdateSettings(patch, proof ?? undefined);
        await refreshBrowser();
      } catch (cause) {
        setBrowserError(messageOf(cause));
      } finally {
        setBrowserBusy(false);
      }
    },
    [browserState, language, refreshBrowser],
  );

  const browserSettings = browserState?.settings.settings;
  const controlMode: "ask" | "auto" | "full-trust" =
    browserSettings?.automation.defaultPermission === "full-trust"
      ? "full-trust"
      : browserSettings?.automation.defaultPermission === "auto" ||
          browserSettings?.automation.defaultPermission === "interact"
        ? "auto"
        : "ask";

  const applyControlMode = async (mode: "ask" | "auto" | "full-trust") => {
    if (mode === "full-trust") {
      await updateBrowser({
        automation: {
          enabled: true,
          defaultPermission: "full-trust",
          sensitiveActions: "allow-all",
          allowAgentJavaScript: true,
        },
        navigation: { allowHttp: true, allowPrivateNetwork: true },
        advancedBrowserMode: { enabled: true, persistence: "persistent" },
      });
      return;
    }
    if (mode === "auto") {
      await updateBrowser({
        automation: {
          enabled: true,
          defaultPermission: "auto",
          sensitiveActions: "high-risk-only",
          allowAgentJavaScript: false,
        },
        navigation: { allowHttp: true, allowPrivateNetwork: true },
        advancedBrowserMode: { enabled: false, persistence: "this-launch" },
      });
      return;
    }
    await updateBrowser({
      automation: { defaultPermission: "ask", sensitiveActions: "always-ask", allowAgentJavaScript: false },
      advancedBrowserMode: { enabled: false, persistence: "this-launch" },
    });
  };

  const setAutomationEnabled = async (enabled: boolean) => {
    setBrowserBusy(true);
    setBrowserError("");
    try {
      await window.piBridge.browserUpdateSettings({ automation: { enabled } });
      await refreshBrowser();
    } catch (cause) {
      setBrowserError(messageOf(cause));
    } finally {
      setBrowserBusy(false);
    }
  };

  const navigate = (tab: PermissionsNavigateTab) => onNavigateTab?.(tab);

  return (
    <div style={{ width: "100%", overflowY: "auto", padding: "28px clamp(18px, 5vw, 52px)" }}>
      <div style={{ maxWidth: 720, display: "grid", gap: 18 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 16, color: "var(--text)" }}>
            {t("settings.toolPermissions.title", "Permissions")}
          </h2>
          <p style={{ ...hintStyle, margin: "6px 0 0" }}>
            {t(
              "settings.toolPermissions.description",
              "Control which local Agent tools are available and how feature gates grant access. New sessions start with every local tool allowed except the ones you disable here.",
            )}
          </p>
        </div>

        <Section title={t("settings.toolPermissions.localTools", "Local Agent tools")}>
          <p style={hintStyle}>
            {t(
              "settings.toolPermissions.localToolsHint",
              "Disabling a tool removes it from local sessions. Channels, MCP, peer devices, and external agents keep their own separate boundaries below.",
            )}
          </p>
          {toolLoading && <p style={hintStyle}>{t("loading", "Loading…")}</p>}
          {toolError && (
            <p role="alert" style={errorStyle}>
              {toolError === "load"
                ? t(
                    "settings.toolPermissions.loadFailed",
                    "Tool permissions could not be loaded. Local tools keep their current availability.",
                  )
                : t(
                    "settings.toolPermissions.saveFailed",
                    "Tool permissions could not be saved. The previous setting was restored.",
                  )}
            </p>
          )}
          {toolSettings &&
            TOOL_PERMISSION_GROUPS.map((group) => {
              const applicable = applicableTools(group);
              const disabled = new Set(toolSettings.disabledTools);
              const disabledCount = applicable.filter((entry) => disabled.has(entry.name)).length;
              const enabledCount = applicable.length - disabledCount;
              const expanded = expandedGroups[group.id] === true;
              const groupState = getGroupToggleState(toolSettings, group.id);
              const masterChecked = groupState !== "off";
              const label = groupLabel(t, group.id);
              const countText =
                disabledCount === 0
                  ? t("settings.toolPermissions.enabledCount", "{enabled}/{total} enabled")
                      .replace("{enabled}", String(enabledCount))
                      .replace("{total}", String(applicable.length))
                  : t("settings.toolPermissions.disabledCount", "{count} disabled").replace(
                      "{count}",
                      String(disabledCount),
                    );
              return (
                <div
                  key={group.id}
                  style={{ border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg)" }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                      padding: "8px 10px",
                    }}
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      aria-expanded={expanded}
                      aria-label={`${label}: ${countText}`}
                      onClick={() => setExpandedGroups((prev) => ({ ...prev, [group.id]: !prev[group.id] }))}
                      style={{ flex: 1, minWidth: 0, justifyContent: "flex-start", textAlign: "left" }}
                    >
                      {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text)" }}>{label}</span>
                      <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{countText}</span>
                      {groupState === "mixed" && (
                        <span
                          style={{
                            fontSize: 11,
                            lineHeight: 1.4,
                            padding: "1px 6px",
                            borderRadius: 999,
                            border: "1px solid var(--border)",
                            color: "var(--text-dim)",
                          }}
                        >
                          {t("settings.toolPermissions.partial", "Partial")}
                        </span>
                      )}
                    </Button>
                    <Switch
                      checked={masterChecked}
                      loading={toolSaving}
                      disabled={toolSaving}
                      aria-label={t("settings.toolPermissions.enableGroup", "Enable {group} tools").replace(
                        "{group}",
                        label,
                      )}
                      onChange={(next) => {
                        const names = applicable.map((entry) => entry.name);
                        void saveToolSettings(setToolsDisabled(toolSettings, names, !next));
                      }}
                    />
                  </div>
                  {expanded && (
                    <div style={{ borderTop: "1px solid var(--border)", padding: 8, display: "grid", gap: 4 }}>
                      {applicable.map((entry) => {
                        const entryLabel = toolLabel(t, entry.name);
                        const isDisabled = disabled.has(entry.name);
                        return (
                          <div
                            key={entry.name}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 12,
                              padding: "4px 8px",
                            }}
                          >
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 12, color: "var(--text)" }}>{entryLabel}</div>
                              {entryLabel !== entry.name && (
                                <div
                                  style={{
                                    fontSize: 11,
                                    color: "var(--text-dim)",
                                    fontFamily: "var(--font-mono)",
                                  }}
                                >
                                  {entry.name}
                                </div>
                              )}
                            </div>
                            <Switch
                              checked={!isDisabled}
                              loading={toolSaving}
                              disabled={toolSaving}
                              aria-label={t("settings.toolPermissions.enableTool", "Enable {tool}").replace(
                                "{tool}",
                                entryLabel,
                              )}
                              onChange={(next) =>
                                void saveToolSettings(setToolDisabled(toolSettings, entry.name, !next))
                              }
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
        </Section>

        <Section title={t("settings.toolPermissions.featureGates", "Feature & runtime gates")}>
          <p style={hintStyle}>
            {t(
              "settings.toolPermissions.featureGatesHint",
              "These switches enable whole features. They work together with the tool toggles above: a disabled tool stays unavailable even when its feature is on.",
            )}
          </p>

          <div style={{ display: "grid", gap: 10 }}>
            <h4 style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text)" }}>
              {t("browserAgentAccess", "Agent access")}
            </h4>
            {browserError && (
              <p role="alert" style={errorStyle}>
                {browserError}
              </p>
            )}
            {!browserSettings ? (
              <p style={hintStyle}>{t("browserLoadingSettings", "Loading Browser settings…")}</p>
            ) : (
              <>
                <GateRow label={t("browserEnableAgentTools", "Enable Browser tools for Agent")}>
                  <Switch
                    checked={browserSettings.automation.enabled}
                    loading={browserBusy}
                    disabled={browserBusy}
                    aria-label={t("browserEnableAgentTools", "Enable Browser tools for Agent")}
                    onChange={(enabled) => void setAutomationEnabled(enabled)}
                  />
                </GateRow>
                <GateRow
                  label={t("browserControlMode", "Agent control mode")}
                  hint={
                    <span style={{ color: controlMode === "full-trust" ? "var(--danger)" : undefined }}>
                      {controlMode === "full-trust"
                        ? t(
                            "browserControlModeFullTrustSummary",
                            "Always unlocked across launches for local sessions: enables Advanced Browser Mode (JavaScript, network bodies/replay, cookie read/write, CDP, HTTP/localhost) with no session or action prompts. Remote chat channels remain restricted.",
                          )
                        : controlMode === "auto"
                          ? t(
                              "browserControlModeAutoSummary",
                              "Local sessions browse, interact, and preview localhost automatically. Only high-risk actions (uploads, write replay, destructive/payment clicks) ask for confirmation.",
                            )
                          : t(
                              "browserControlModeAskSummary",
                              "Ask before each new session uses Browser, and confirm sensitive actions each time.",
                            )}
                    </span>
                  }
                >
                  <Select
                    value={controlMode}
                    disabled={browserBusy}
                    onChange={(value) => void applyControlMode(value as "ask" | "auto" | "full-trust")}
                    options={[
                      { value: "ask", label: t("browserControlModeAsk", "Ask every time") },
                      { value: "auto", label: t("browserControlModeAuto", "Auto decide") },
                      { value: "full-trust", label: t("browserControlModeFullTrust", "Full trust") },
                    ]}
                    style={{ minWidth: 170 }}
                  />
                </GateRow>
                <GateRow
                  label={t("settings.toolPermissions.browserAllowJavaScript", "Allow Agent JavaScript")}
                  hint={t(
                    "settings.toolPermissions.browserAllowJavaScriptHint",
                    "JavaScript execution also requires Advanced Browser Mode; Full trust turns both on.",
                  )}
                >
                  <Switch
                    checked={browserSettings.automation.allowAgentJavaScript}
                    loading={browserBusy}
                    disabled={browserBusy}
                    aria-label={t("settings.toolPermissions.browserAllowJavaScript", "Allow Agent JavaScript")}
                    onChange={(enabled) => void updateBrowser({ automation: { allowAgentJavaScript: enabled } })}
                  />
                </GateRow>
                <GateRow
                  label={t(
                    "browserAllowApprovedChannels",
                    "Allow Browser use from chat channels (WeChat, Telegram, Feishu)",
                  )}
                >
                  <Switch
                    checked={browserSettings.automation.allowChannelSessions}
                    loading={browserBusy}
                    disabled={browserBusy}
                    aria-label={t(
                      "browserAllowApprovedChannels",
                      "Allow Browser use from chat channels (WeChat, Telegram, Feishu)",
                    )}
                    onChange={(enabled) => void updateBrowser({ automation: { allowChannelSessions: enabled } })}
                  />
                </GateRow>
                <GateRow label={t("browserHighlightTarget", "Show the Agent's virtual cursor and highlight targets")}>
                  <Switch
                    checked={browserSettings.automation.showActionHighlight}
                    loading={browserBusy}
                    disabled={browserBusy}
                    aria-label={t("browserHighlightTarget", "Show the Agent's virtual cursor and highlight targets")}
                    onChange={(enabled) => void updateBrowser({ automation: { showActionHighlight: enabled } })}
                  />
                </GateRow>
                <GateRow label={t("browserUserTakeover", "When the user acts while the Agent is working")}>
                  <Select
                    value={browserSettings.automation.userTakeover}
                    disabled={browserBusy}
                    onChange={(value) =>
                      void updateBrowser({
                        automation: { userTakeover: value as "cancel-agent-action" | "wait" },
                      })
                    }
                    options={[
                      {
                        value: "cancel-agent-action",
                        label: t("browserCancelAgentAction", "Cancel current Agent action"),
                      },
                      { value: "wait", label: t("browserWaitForAgent", "Wait for Agent action") },
                    ]}
                    style={{ minWidth: 190 }}
                  />
                </GateRow>
                <GateRow
                  label={t("browserLocalDevPreview", "Allow local development previews (HTTP and localhost)")}
                  hint={t(
                    "settings.toolPermissions.browserLocalDevPreviewHint",
                    "Allows Agents to open HTTP and private-network (localhost) pages for local previews.",
                  )}
                >
                  <Switch
                    checked={browserSettings.navigation.allowHttp && browserSettings.navigation.allowPrivateNetwork}
                    loading={browserBusy}
                    disabled={browserBusy}
                    aria-label={t("browserLocalDevPreview", "Allow local development previews (HTTP and localhost)")}
                    onChange={(enabled) =>
                      void updateBrowser({ navigation: { allowHttp: enabled, allowPrivateNetwork: enabled } })
                    }
                  />
                </GateRow>
                <GateRow label={t("browserDownloadPolicy", "Download policy")}>
                  <Select
                    value={browserSettings.downloads.mode}
                    disabled={browserBusy}
                    onChange={(raw) => {
                      const mode = raw as "ask" | "deny" | "allow-to-directory";
                      if (mode !== "allow-to-directory") {
                        void updateBrowser({ downloads: { mode } });
                        return;
                      }
                      void window.piBridge.selectDirectory().then((directory) => {
                        if (directory) void updateBrowser({ downloads: { mode, directory } });
                      });
                    }}
                    options={[
                      { value: "ask", label: t("browserAskEveryTime", "Ask every time") },
                      { value: "deny", label: t("browserDeny", "Deny") },
                      {
                        value: "allow-to-directory",
                        label: t("browserAllowApprovedDirectory", "Allow to approved directory"),
                      },
                    ]}
                    style={{ minWidth: 210 }}
                  />
                </GateRow>
                {browserSettings.downloads.mode === "allow-to-directory" && (
                  <GateRow label={t("browserApprovedDirectory", "Approved directory")}>
                    <Input
                      readOnly
                      value={browserSettings.downloads.directory ?? ""}
                      style={{ flex: 1, minWidth: 160 }}
                    />
                    <Button
                      size="lg"
                      disabled={browserBusy}
                      onClick={() =>
                        void window.piBridge.selectDirectory().then((directory) => {
                          if (directory) void updateBrowser({ downloads: { directory } });
                        })
                      }
                    >
                      {t("browserChoose", "Choose…")}
                    </Button>
                  </GateRow>
                )}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <p style={hintStyle}>
                    {t(
                      "settings.toolPermissions.browserMoreSettings",
                      "Profiles, proxy, header rules, snippets, and diagnostics stay in Browser settings.",
                    )}
                  </p>
                  <Button
                    size="sm"
                    aria-label={t("settings.toolPermissions.openBrowserTab", "Open Browser settings")}
                    onClick={() => navigate("browser")}
                  >
                    {t("settings.toolPermissions.openBrowserTab", "Open Browser settings")}
                  </Button>
                </div>
              </>
            )}
          </div>

          <div style={{ display: "grid", gap: 10 }}>
            <h4 style={{ margin: "8px 0 0", fontSize: 13, color: "var(--text)" }}>
              {t("managedProcesses", "Managed processes")}
            </h4>
            <p style={hintStyle}>
              {t(
                "managedProcessesDescription",
                "Let Agents run development servers and watchers under app-owned lifecycle control. Processes have the same local access as Bash and are not a sandbox.",
              )}
            </p>
            <GateRow label={t("managedProcessesEnable", "Enable managed background processes")}>
              <Switch
                checked={managedEnabled}
                loading={managedSaving}
                disabled={managedLoading || managedSaving || !managedCapability?.ready}
                aria-label={t("managedProcessesEnable", "Enable managed background processes")}
                onChange={(next) => void saveManaged(next)}
              />
            </GateRow>
            {managedCapabilityMessage && <p style={hintStyle}>{managedCapabilityMessage}</p>}
            {managedCapability?.ready &&
              managedCapability.backend === "windows-job" &&
              managedCapability.helperProvenance === "windows-native-dev" && (
                <p style={hintStyle}>
                  {t("managedProcessesDeveloperBuild", "Developer build — not a release-validated Windows helper.")}
                </p>
              )}
            {managedError && (
              <p role="alert" style={errorStyle}>
                {managedError === "save"
                  ? t(
                      "managedProcessesSaveFailed",
                      "Managed process settings could not be saved. The previous setting was restored.",
                    )
                  : t(
                      "managedProcessesLoadFailed",
                      "Managed process settings could not be loaded. The feature remains disabled.",
                    )}
              </p>
            )}
          </div>

          <div style={{ display: "grid", gap: 10 }}>
            <h4 style={{ margin: "8px 0 0", fontSize: 13, color: "var(--text)" }}>
              {t("computerUseTitle", "Computer Use")}
            </h4>
            <p style={hintStyle}>
              {t(
                "computerUseDescription",
                "Let a local Agent session view the Windows desktop and operate the mouse, keyboard, windows, and apps. It is off by default, local-only, and screenshots may contain private information.",
              )}
            </p>
            <GateRow
              label={t("computerUseEnable", "Enable Computer Use")}
              hint={
                computerUseState?.capability.ready
                  ? t("computerUseReady", "Windows desktop control is ready.")
                  : t("computerUseNotReady", "Windows desktop control is not ready on this device.")
              }
            >
              <Switch
                checked={computerUseState?.settings.enabled === true}
                loading={computerUseSaving}
                disabled={computerUseLoading || computerUseSaving || !computerUseState?.capability.ready}
                aria-label={t("computerUseEnable", "Enable Computer Use")}
                onChange={(enabled) => void saveComputerUse({ enabled })}
              />
            </GateRow>
            <GateRow
              label={t("computerUseControlMode", "Control mode")}
              hint={
                computerUseState?.settings.mode === "auto"
                  ? t(
                      "computerUseControlModeAutoSummary",
                      "Local sessions are granted the requested desktop permission automatically. Destructive actions still rely on the tool permission switches and user takeover.",
                    )
                  : t(
                      "computerUseControlModeAskSummary",
                      "Ask before each new session uses the desktop. Moving the mouse or keyboard pauses Computer Use.",
                    )
              }
            >
              <Select
                value={computerUseState?.settings.mode ?? "ask"}
                disabled={computerUseLoading || computerUseSaving || !computerUseState?.settings.enabled}
                onChange={(value) => void saveComputerUse({ mode: value as ComputerUseControlMode })}
                options={[
                  { value: "ask", label: t("computerUseControlModeAsk", "Ask every time") },
                  { value: "auto", label: t("computerUseControlModeAuto", "Auto for local sessions") },
                ]}
                style={{ minWidth: 190 }}
              />
            </GateRow>
            <GateRow
              label={t("computerUseStop", "Stop Computer Use now")}
              hint={t(
                "computerUseStopHint",
                "Revokes every active desktop session grant and cancels pending authorization requests.",
              )}
            >
              <Button
                size="sm"
                disabled={computerUseSaving || !computerUseState?.settings.enabled}
                onClick={() => {
                  void window.piBridge
                    .computerUseStopAll()
                    .then(() => refreshComputerUse())
                    .catch(() => setComputerUseError("save"));
                }}
              >
                {t("computerUseStopAction", "Stop all")}
              </Button>
            </GateRow>
            {computerUseCapabilityMessage && <p style={hintStyle}>{computerUseCapabilityMessage}</p>}
            {computerUseError && (
              <p role="alert" style={errorStyle}>
                {computerUseError === "save"
                  ? t(
                      "computerUseSaveFailed",
                      "Computer Use settings could not be saved. The previous setting was restored.",
                    )
                  : t(
                      "computerUseLoadFailed",
                      "Computer Use settings could not be loaded. The feature remains disabled.",
                    )}
              </p>
            )}
          </div>

          <div style={{ display: "grid", gap: 10 }}>
            <h4 style={{ margin: "8px 0 0", fontSize: 13, color: "var(--text)" }}>
              {t("settings.toolPermissions.aiFeedbackGate", "AI feedback tool")}
            </h4>
            <GateRow
              label={t("aiFeedbackEnable", "Enable AI feedback mode")}
              hint={t(
                "aiFeedbackScope",
                "Applies on the next turn in tool-enabled sessions. Agents check for concrete issues before finishing each turn. Sessions with no tools stay unchanged. You can review or delete collected feedback at any time.",
              )}
            >
              <Switch
                checked={aiEnabled}
                loading={aiSaving}
                disabled={aiLoading || aiSaving}
                aria-label={t("aiFeedbackEnable", "Enable AI feedback mode")}
                onChange={(next) => void saveAiFeedback(next)}
              />
            </GateRow>
            {aiError && (
              <p role="alert" style={errorStyle}>
                {aiError === "load"
                  ? t("aiFeedbackLoadFailed", "AI feedback could not be loaded.")
                  : t(
                      "aiFeedbackSaveFailed",
                      "AI feedback settings could not be saved. The previous setting was restored.",
                    )}
              </p>
            )}
          </div>

          <div style={{ display: "grid", gap: 10 }}>
            <h4 style={{ margin: "8px 0 0", fontSize: 13, color: "var(--text)" }}>
              {t("settings.toolPermissions.webSearchGate", "Web search")}
            </h4>
            <GateRow
              label={t("webSearchEnable", "Enable web search tools")}
              hint={t(
                "webSearchBilling",
                "Search and fetch are billed per successful request; failed requests are not billed. Each call is recorded in the session execution history.",
              )}
            >
              <Switch
                checked={webSearchEnabled}
                loading={webSaving}
                disabled={webLoading || webSaving}
                aria-label={t("webSearchEnable", "Enable web search tools")}
                onChange={(next) => void saveWebSearch(next)}
              />
            </GateRow>
            <p style={hintStyle}>
              {t(
                "settings.toolPermissions.webSearchKeyHint",
                "Provider, API key, and billing are configured in Search settings. Enabling here only turns the feature gate on.",
              )}
            </p>
            {webError && (
              <p role="alert" style={errorStyle}>
                {webError === "load"
                  ? t("settings.toolPermissions.webSearchLoadFailed", "Web search settings could not be loaded.")
                  : t(
                      "settings.toolPermissions.webSearchSaveFailed",
                      "Web search settings could not be saved. The previous setting was restored.",
                    )}
              </p>
            )}
            <div>
              <Button
                size="sm"
                aria-label={t("settings.toolPermissions.openSearchTab", "Open Search settings")}
                onClick={() => navigate("search")}
              >
                {t("settings.toolPermissions.openSearchTab", "Open Search settings")}
              </Button>
            </div>
          </div>

          <div style={{ display: "grid", gap: 10 }}>
            <h4 style={{ margin: "8px 0 0", fontSize: 13, color: "var(--text)" }}>
              {t("settings.toolPermissions.mcpGate", "MCP tools")}
            </h4>
            <p style={hintStyle}>
              {t(
                "settings.toolPermissions.mcpPolicy",
                "MCP tools are not covered by the local toggles above. Servers from this project require first-use confirmation, and grants stay per session until you approve them again.",
              )}
            </p>
            <div>
              <Button
                size="sm"
                aria-label={t("settings.toolPermissions.openMcpTab", "Open MCP settings")}
                onClick={() => navigate("mcp")}
              >
                {t("settings.toolPermissions.openMcpTab", "Open MCP settings")}
              </Button>
            </div>
          </div>

          <div style={{ display: "grid", gap: 10 }}>
            <h4 style={{ margin: "8px 0 0", fontSize: 13, color: "var(--text)" }}>
              {t("settings.toolPermissions.herdrGate", "Herdr")}
            </h4>
            <p style={hintStyle}>
              {t(
                "settings.toolPermissions.herdrHint",
                "Connect and troubleshoot Herdr in its own tab. The Herdr group above only controls whether its tools are available to local sessions.",
              )}
            </p>
            <div>
              <Button
                size="sm"
                aria-label={t("settings.toolPermissions.openHerdrTab", "Open Herdr settings")}
                onClick={() => navigate("herdr")}
              >
                {t("settings.toolPermissions.openHerdrTab", "Open Herdr settings")}
              </Button>
            </div>
          </div>
        </Section>

        <section
          style={{
            ...sectionStyle,
            background: "var(--bg)",
            borderStyle: "dashed",
          }}
          aria-label={t("settings.toolPermissions.externalBoundaries", "External entry boundaries")}
        >
          <h3 style={{ margin: 0, fontSize: 13, color: "var(--text)" }}>
            {t("settings.toolPermissions.externalBoundaries", "External entry boundaries")}
          </h3>
          <p style={hintStyle}>
            {t(
              "settings.toolPermissions.externalBoundariesHint",
              "Read-only summary: these entry points keep their own defaults and are never turned into “allow all” by the switches above. Open each tab to manage its policy.",
            )}
          </p>

          <div style={{ display: "grid", gap: 10 }}>
            <GateRow
              label={t("settings.toolPermissions.externalChannels", "Messaging channels")}
              hint={t(
                "settings.toolPermissions.externalChannelsHint",
                "Channel sessions default to no tools. Each account keeps its own tool selection in Channels settings.",
              )}
            >
              <Button
                size="sm"
                aria-label={t("settings.toolPermissions.openChannelsTab", "Open Channels settings")}
                onClick={() => navigate("channels")}
              >
                {t("settings.toolPermissions.openChannelsTab", "Open Channels settings")}
              </Button>
            </GateRow>
            <GateRow
              label={t("settings.toolPermissions.externalDevices", "Peer devices")}
              hint={t(
                "settings.toolPermissions.externalDevicesHint",
                "Paired devices keep per-device and per-project write and shell policies. Synchronizing settings never grants shell access by itself.",
              )}
            >
              <Button
                size="sm"
                aria-label={t("settings.toolPermissions.openDevicesTab", "Open Devices settings")}
                onClick={() => navigate("devices")}
              >
                {t("settings.toolPermissions.openDevicesTab", "Open Devices settings")}
              </Button>
            </GateRow>
            <GateRow
              label={t("settings.toolPermissions.externalAgents", "External agents")}
              hint={t(
                "settings.toolPermissions.externalAgentsHint",
                "External agents are deny-by-default and must be explicitly allowlisted with a loopback MCP endpoint.",
              )}
            >
              <Button
                size="sm"
                aria-label={t("settings.toolPermissions.openExternalAgentTab", "Open External Agents settings")}
                onClick={() => navigate("externalAgent")}
              >
                {t("settings.toolPermissions.openExternalAgentTab", "Open External Agents settings")}
              </Button>
            </GateRow>
          </div>
        </section>
      </div>
    </div>
  );
}
