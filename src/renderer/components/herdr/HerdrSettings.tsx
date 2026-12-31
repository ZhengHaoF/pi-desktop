import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Input } from "@/components/ui/Input";
import { call, subscribe } from "@/lib/api-client";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/i18n";
import { isNewerHerdrSnapshot, type HerdrSnapshotOrder } from "@/hooks/herdr-snapshot-order";
import {
  DEFAULT_HERDR_SETTINGS,
  type HerdrDiagnostics,
  type HerdrRuntimeSnapshot,
  type HerdrRuntimeStatus,
  type HerdrSettings as HerdrSettingsValue,
} from "@contract/herdr";
import { herdrErrorLabel, herdrRuntimeStatusLabel, publicHerdrErrorLabel } from "./herdr-ui-copy";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Select";
import { StatusDot } from "@/components/ui/StatusDot";
import { Switch } from "@/components/ui/Switch";
import { HerdrNotificationSettings } from "./HerdrNotificationSettings";

export function HerdrSettings() {
  const { t } = useI18n();
  const [settings, setSettings] = useState<HerdrSettingsValue>(DEFAULT_HERDR_SETTINGS);
  const [savedSettings, setSavedSettings] = useState<HerdrSettingsValue | null>(null);
  const [runtime, setRuntime] = useState<HerdrRuntimeSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<HerdrDiagnostics | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false);
  const runtimeOrderRef = useRef<HerdrSnapshotOrder | null>(null);
  const modeId = useId();
  const sessionId = useId();

  const acceptRuntime = useCallback((snapshot: HerdrRuntimeSnapshot) => {
    if (!isNewerHerdrSnapshot(snapshot, runtimeOrderRef.current)) return false;
    runtimeOrderRef.current = snapshot;
    setRuntime(snapshot);
    return true;
  }, []);

  useEffect(() => {
    let disposed = false;
    void Promise.all([window.piBridge.getUiState(), call("herdr.runtime.get")])
      .then(([ui, snapshot]) => {
        if (disposed) return;
        const initialSettings = ui.herdrSettings ?? DEFAULT_HERDR_SETTINGS;
        setSettings(initialSettings);
        setSavedSettings(initialSettings);
        acceptRuntime(snapshot);
        setError(null);
      })
      .catch((nextError) => {
        if (!disposed) setError(herdrErrorLabel(nextError, t));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [acceptRuntime, t]);

  const refreshDiagnostics = useCallback(async () => {
    setDiagnosticsLoading(true);
    try {
      setDiagnostics(await call("herdr.diagnostics"));
    } catch (nextError) {
      setError(herdrErrorLabel(nextError, t));
    } finally {
      setDiagnosticsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (runtime) void refreshDiagnostics();
  }, [refreshDiagnostics, runtime]);

  const copyDiagnostics = async () => {
    if (!diagnostics) return;
    try {
      await copyText(JSON.stringify(diagnostics, null, 2));
      setDiagnosticsCopied(true);
      window.setTimeout(() => setDiagnosticsCopied(false), 1_400);
    } catch (nextError) {
      setError(herdrErrorLabel(nextError, t));
    }
  };

  useEffect(() => {
    let disposed = false;
    let release: (() => void) | undefined;
    void subscribe("herdr.runtime", "*", (snapshot) => {
      if (!disposed) acceptRuntime(snapshot);
    }).then((nextRelease) => {
      if (disposed) nextRelease();
      else release = nextRelease;
    });
    return () => {
      disposed = true;
      release?.();
    };
  }, [acceptRuntime]);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      acceptRuntime(await call("herdr.runtime.configure", { settings }));
      setSavedSettings(settings);
    } catch (nextError) {
      setError(herdrErrorLabel(nextError, t));
    } finally {
      setSaving(false);
    }
  };

  const action = async (kind: "probe" | "connect" | "disconnect" | "restart") => {
    setSaving(true);
    setError(null);
    try {
      if (kind === "probe") acceptRuntime(await call("herdr.runtime.probe"));
      else if (kind === "connect") acceptRuntime(await call("herdr.runtime.connect"));
      else if (kind === "restart") acceptRuntime(await call("herdr.runtime.restart"));
      else {
        await call("herdr.runtime.disconnect");
        acceptRuntime(await call("herdr.runtime.get"));
      }
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setSaving(false);
    }
  };

  const update = <K extends keyof HerdrSettingsValue>(key: K, value: HerdrSettingsValue[K]) =>
    setSettings((current) => ({ ...current, [key]: value }));
  const dirty = savedSettings !== null && JSON.stringify(settings) !== JSON.stringify(savedSettings);
  const runtimeError = publicHerdrErrorLabel(runtime?.error, t);
  const canDisconnect = Boolean(
    runtime && ["connecting", "ready", "degraded", "reconnecting"].includes(runtime.status),
  );
  const busy = loading || saving;
  const statusColor = runtimeStatusColor(runtime?.status);
  const statusPulse =
    runtime?.status === "probing" ||
    runtime?.status === "starting" ||
    runtime?.status === "connecting" ||
    runtime?.status === "reconnecting";

  return (
    <div style={{ width: "100%", overflowY: "auto", padding: "28px clamp(18px, 5vw, 52px)" }}>
      <div style={{ width: "100%", maxWidth: 720, margin: "0 auto", display: "grid", gap: 24 }}>
        <header>
          <h2 style={pageHeadingStyle}>{t("herdrIntegration", "Herdr integration")}</h2>
          <p style={pageDescriptionStyle}>
            {t(
              "herdrIntegrationDescription",
              "Configure how Pi Desktop connects to a local Herdr Session. Installations and updates are managed in Developer Tools.",
            )}
          </p>
        </header>

        <Section title={t("herdrConnectionSection", "Connection")}>
          <div style={cardStyle}>
            <ToggleRow
              title={t("enableHerdr", "Enable Herdr")}
              description={t(
                "enableHerdrDescription",
                "Attach leaves a user-started server untouched. Managed starts and stops Pi Desktop's private server automatically.",
              )}
              control={
                <Switch
                  checked={settings.enabled}
                  disabled={busy}
                  onChange={(checked) => update("enabled", checked)}
                  aria-label={t("enableHerdr", "Enable Herdr")}
                />
              }
            />
            <Divider />
            <FieldRow label={t("herdrMode", "Mode")} htmlFor={modeId}>
              <Select
                id={modeId}
                value={settings.mode}
                disabled={busy}
                onChange={(value) => update("mode", value as "attach" | "managed")}
                options={[
                  { value: "attach", label: t("herdrAttach", "Attach (user-started server)") },
                  { value: "managed", label: t("herdrManaged", "Managed (automatic server)") },
                ]}
                style={controlStyle}
              />
            </FieldRow>
            <Divider />
            <FieldRow label={t("herdrSession", "Session name")} htmlFor={sessionId}>
              <Input
                id={sessionId}
                style={controlStyle}
                value={settings.sessionName}
                maxLength={64}
                spellCheck={false}
                disabled={busy}
                onChange={(event) => update("sessionName", event.currentTarget.value)}
              />
            </FieldRow>
          </div>
        </Section>

        <Section title={t("herdrBehaviorSection", "Behavior")}>
          <div style={cardStyle}>
            <ToggleRow
              title={t("herdrAutoConnect", "Connect automatically")}
              description={t(
                "herdrAutoConnectDescription",
                "Reconnect after the Agent Host restarts or the socket returns.",
              )}
              control={
                <Switch
                  checked={settings.autoConnect}
                  disabled={busy}
                  onChange={(checked) => update("autoConnect", checked)}
                  aria-label={t("herdrAutoConnect", "Connect automatically")}
                />
              }
            />
            <Divider />
            <ToggleRow
              title={t("herdrReleaseControl", "Release terminal control when the view closes")}
              description={t(
                "herdrReleaseControlDescription",
                "Enabled: closing the view releases Pi Desktop's controller. Disabled: the local bridge closes, but Herdr may retain the controller. The pane keeps running.",
              )}
              control={
                <Switch
                  checked={settings.releaseControlOnViewClose}
                  disabled={busy}
                  onChange={(checked) => update("releaseControlOnViewClose", checked)}
                  aria-label={t("herdrReleaseControl", "Release terminal control when the view closes")}
                />
              }
            />
          </div>
        </Section>

        <HerdrNotificationSettings />

        <Section title={t("herdrRuntimeStatus", "Runtime status")}>
          <div style={cardStyle} aria-live="polite">
            <div style={{ ...rowStyle, alignItems: "center" }}>
              <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <StatusDot color={statusColor} pulse={statusPulse} />
                  <span
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      color: runtime?.status === "ready" ? "var(--success)" : "var(--text)",
                    }}
                  >
                    {herdrRuntimeStatusLabel(runtime?.status, t)}
                  </span>
                </div>
                {(runtime?.version || runtime?.protocol || runtime?.sessionName) && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {runtime.version && <MetaChip>v{runtime.version}</MetaChip>}
                    {runtime.protocol && <MetaChip>protocol {runtime.protocol}</MetaChip>}
                    {runtime.sessionName && <MetaChip>{runtime.sessionName}</MetaChip>}
                  </div>
                )}
              </div>
              <span style={ansiChipStyle}>{t("herdrAnsiOnly", "ANSI terminal · graphics unsupported")}</span>
            </div>
            {(runtimeError || error) && (
              <>
                <Divider />
                <div
                  role="alert"
                  style={{
                    padding: "10px 16px",
                    background: "var(--danger-soft)",
                    color: "var(--danger)",
                    fontSize: 12,
                    lineHeight: 1.5,
                  }}
                >
                  {error ?? runtimeError}
                </div>
              </>
            )}
          </div>
        </Section>

        <Section title={t("herdrDiagnostics", "Herdr diagnostics")}>
          <div style={cardStyle} aria-label={t("herdrDiagnostics", "Herdr diagnostics")}>
            <div style={{ ...rowStyle, alignItems: "center", flexWrap: "wrap" }}>
              <p style={{ ...rowDescriptionStyle, margin: 0, flex: "1 1 300px", maxWidth: 440 }}>
                {t(
                  "herdrDiagnosticsDescription",
                  "A redacted preview of runtime, Fleet, terminal stream, and Agent CLI availability. Paths and command output are excluded.",
                )}
              </p>
              <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                <Button type="button" disabled={diagnosticsLoading} onClick={() => void refreshDiagnostics()}>
                  {diagnosticsLoading ? t("loading", "Loading…") : t("refresh", "Refresh")}
                </Button>
                <Button type="button" disabled={!diagnostics} onClick={() => void copyDiagnostics()}>
                  {diagnosticsCopied ? t("copied", "Copied") : t("copyDiagnostics", "Copy diagnostics")}
                </Button>
              </div>
            </div>
            {diagnostics && (
              <>
                <Divider />
                <div style={{ padding: "14px 16px", display: "grid", gap: 14 }}>
                  <div style={statsGridStyle}>
                    <Stat label={t("workspaces", "Workspaces")} value={diagnostics.fleet.workspaces} />
                    <Stat label={t("panes", "Panes")} value={diagnostics.fleet.panes} />
                    <Stat label={t("terminalStreams", "Terminal streams")} value={diagnostics.terminal.streams} />
                    <Stat label={t("terminalControllers", "Controllers")} value={diagnostics.terminal.controllers} />
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {diagnostics.agentClis.map((cli) => {
                      const ambiguous = cli.available && cli.status === "ambiguous";
                      const available = cli.available && !ambiguous;
                      return (
                        <span
                          key={cli.kind}
                          title={cli.errorCode}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            padding: "4px 10px",
                            borderRadius: 999,
                            border: `1px solid ${ambiguous ? "var(--warning-border)" : available ? "var(--success-border)" : "var(--border)"}`,
                            background: ambiguous
                              ? "var(--warning-soft)"
                              : available
                                ? "var(--success-soft)"
                                : "var(--bg)",
                            color: ambiguous ? "var(--warning)" : available ? "var(--success)" : "var(--text-dim)",
                            fontSize: 11,
                            lineHeight: 1.45,
                          }}
                        >
                          <StatusDot size="sm" color={ambiguous ? "warning" : available ? "success" : "muted"} />
                          {cli.kind}:{" "}
                          {cli.available
                            ? cli.status === "ambiguous"
                              ? t("agentCliAmbiguous", "ambiguous")
                              : cli.version || t("agentCliDetected", "detected")
                            : t("missing", "missing")}
                          {cli.source ? ` · ${cli.source}` : ""}
                          {cli.restartRequired ? ` · ${t("agentCliRestartRequired", "restart Herdr to apply")}` : ""}
                        </span>
                      );
                    })}
                  </div>
                  <details>
                    <summary style={{ cursor: "pointer", color: "var(--text-muted)", fontSize: 12 }}>
                      {t("diagnosticPreview", "Redacted preview")}
                    </summary>
                    <pre
                      style={{
                        maxHeight: 260,
                        margin: "10px 0 0",
                        padding: 12,
                        overflow: "auto",
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        background: "var(--bg)",
                        color: "var(--text-muted)",
                        fontFamily: "var(--font-mono)",
                        fontSize: 10.5,
                        lineHeight: 1.5,
                        whiteSpace: "pre-wrap",
                        overflowWrap: "anywhere",
                      }}
                    >
                      {JSON.stringify(diagnostics, null, 2)}
                    </pre>
                  </details>
                </div>
              </>
            )}
          </div>
        </Section>

        <div style={footerStyle}>
          <Button type="button" disabled={busy} onClick={() => void save()} variant="primary" size="lg">
            {saving ? t("saving", "Saving…") : t("saveAndApply", "Save and apply")}
          </Button>
          <div style={{ width: 1, height: 20, background: "var(--border)", margin: "0 4px" }} />
          <Button type="button" size="lg" disabled={busy || dirty} onClick={() => void action("probe")}>
            {t("probe", "Probe")}
          </Button>
          <Button
            type="button"
            size="lg"
            disabled={busy || dirty || !settings.enabled}
            onClick={() => void action("connect")}
          >
            {t("connect", "Connect")}
          </Button>
          {settings.mode === "managed" && diagnostics?.agentClis.some((cli) => cli.restartRequired) && (
            <Button
              type="button"
              size="lg"
              disabled={busy || dirty || !settings.enabled}
              onClick={() => void action("restart")}
            >
              {t("restartManagedHerdr", "Restart managed Herdr")}
            </Button>
          )}
          <Button type="button" size="lg" disabled={busy || !canDisconnect} onClick={() => void action("disconnect")}>
            {t("disconnect", "Disconnect")}
          </Button>
          {dirty && (
            <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--text-dim)" }}>
              {t("herdrUnsavedChanges", "Unsaved changes")}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function runtimeStatusColor(status: HerdrRuntimeStatus | undefined) {
  if (status === "ready") return "success";
  if (status === "degraded") return "warning";
  if (status === "incompatible" || status === "error") return "danger";
  if (status === "probing" || status === "starting" || status === "connecting" || status === "reconnecting")
    return "accent";
  return "muted";
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ display: "grid", gap: 10 }}>
      <h3 style={sectionHeadingStyle}>{title}</h3>
      {children}
    </section>
  );
}

function Divider() {
  return <div style={{ height: 1, background: "var(--border)" }} />;
}

function ToggleRow({ title, description, control }: { title: string; description: string; control: React.ReactNode }) {
  return (
    <div style={rowStyle}>
      <div style={{ minWidth: 0 }}>
        <span style={rowTitleStyle}>{title}</span>
        <span style={rowDescriptionStyle}>{description}</span>
      </div>
      <div style={{ flexShrink: 0 }}>{control}</div>
    </div>
  );
}

function FieldRow({ label, htmlFor, children }: { label: string; htmlFor: string; children: React.ReactNode }) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(120px, 180px) minmax(0, 1fr)",
        gap: 16,
        alignItems: "center",
        padding: "12px 16px",
      }}
    >
      <label htmlFor={htmlFor} style={{ fontSize: 13, color: "var(--text-muted)", cursor: "pointer" }}>
        {label}
      </label>
      <div style={{ display: "flex", justifyContent: "flex-end", minWidth: 0 }}>{children}</div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div style={{ padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg)" }}>
      <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{label}</div>
      <div
        style={{
          marginTop: 4,
          fontSize: 18,
          fontWeight: 600,
          color: "var(--text)",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {value}
      </div>
    </div>
  );
}

function MetaChip({ children }: { children: React.ReactNode }) {
  return <span style={metaChipStyle}>{children}</span>;
}

const cardStyle: React.CSSProperties = {
  border: "1px solid var(--border)",
  borderRadius: 10,
  background: "var(--bg-panel)",
  overflow: "hidden",
};

const rowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 20,
  flexWrap: "wrap",
  padding: "14px 16px",
};

const rowTitleStyle: React.CSSProperties = {
  display: "block",
  fontSize: 13,
  fontWeight: 500,
  color: "var(--text)",
};

const rowDescriptionStyle: React.CSSProperties = {
  display: "block",
  marginTop: 4,
  fontSize: 12,
  lineHeight: 1.55,
  color: "var(--text-dim)",
};

const sectionHeadingStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 13,
  fontWeight: 600,
  color: "var(--text)",
};

const pageHeadingStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 18,
  fontWeight: 600,
  color: "var(--text)",
};

const pageDescriptionStyle: React.CSSProperties = {
  margin: "6px 0 0",
  maxWidth: 600,
  color: "var(--text-dim)",
  fontSize: 12,
  lineHeight: 1.6,
};

const controlStyle: React.CSSProperties = {
  width: 280,
  maxWidth: "100%",
};

const statsGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))",
  gap: 8,
};

const metaChipStyle: React.CSSProperties = {
  padding: "2px 8px",
  borderRadius: 999,
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--text-muted)",
  fontSize: 11,
  lineHeight: 1.5,
};

const ansiChipStyle: React.CSSProperties = {
  flexShrink: 0,
  padding: "3px 9px",
  borderRadius: 999,
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--text-dim)",
  fontSize: 11,
  lineHeight: 1.5,
};

const footerStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
  paddingTop: 2,
};
