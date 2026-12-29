import { useCallback, useEffect, useMemo, useState } from "react";
import { call, subscribe } from "@/lib/api-client";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/i18n";
import type { ExternalAgentSnapshot, ExternalAgentState } from "@contract/external-agent";
import { buildBootstrapPrompt, DEFAULT_BOOTSTRAP_CLIENT, type BootstrapClient } from "@shared/external-agent-bootstrap";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { SecretTextInput } from "@/components/ui/SecretTextInput";
import { StatusDot } from "@/components/ui/StatusDot";
import { Switch } from "@/components/ui/Switch";
import { Textarea } from "@/components/ui/Textarea";
import { useConfirm } from "@/components/ui/ConfirmDialog";

const DEFAULT_PORT = 8789;
const MIN_PORT = 1024;
const MAX_PORT = 65535;

const DEFAULT_SNAPSHOT: ExternalAgentSnapshot = {
  state: "disabled",
  port: DEFAULT_PORT,
  url: "",
  enabled: false,
  token: "",
};

function parsePort(text: string): number | null {
  const value = Number(text);
  if (!Number.isInteger(value) || value < MIN_PORT || value > MAX_PORT) return null;
  return value;
}

function stateColor(state: ExternalAgentState): "success" | "warning" | "danger" | "muted" {
  switch (state) {
    case "running":
      return "success";
    case "starting":
      return "warning";
    case "port-conflict":
    case "error":
      return "danger";
    default:
      return "muted";
  }
}

/**
 * Settings → External Agents: external-agent (MCP) plane. The Host RPCs are the single
 * source of truth — nothing here is mirrored into uiState (the controller
 * persists `{ enabled, port }` plus the token in its own files on disk).
 */
export function ExternalAgentCard() {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const [snapshot, setSnapshot] = useState<ExternalAgentSnapshot>(DEFAULT_SNAPSHOT);
  const [portText, setPortText] = useState(String(DEFAULT_PORT));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [snippetsRevealed, setSnippetsRevealed] = useState(false);
  const [snapshotError, setSnapshotError] = useState("");
  const [bootstrapVisible, setBootstrapVisible] = useState(true);
  const [bootstrapClient, setBootstrapClient] = useState<BootstrapClient>(DEFAULT_BOOTSTRAP_CLIENT);
  const [manualExpanded, setManualExpanded] = useState(false);

  const portError = useMemo(
    () => (parsePort(portText) === null ? t("externalAgentPortInvalid", "Port must be between 1024 and 65535.") : ""),
    [portText, t],
  );
  const port = parsePort(portText) ?? snapshot.port;

  const applySnapshot = useCallback((next: ExternalAgentSnapshot) => {
    setSnapshot(next);
    setSnapshotError("");
    setPortText(String(next.port));
  }, []);

  useEffect(() => {
    let disposed = false;
    void call("externalAgent.snapshot")
      .then((snap) => {
        if (!disposed) applySnapshot(snap);
      })
      .catch((err: unknown) => {
        if (!disposed) setSnapshotError(err instanceof Error ? err.message : String(err));
      });
    let unsubscribe: (() => void) | undefined;
    try {
      void subscribe("externalAgent.status", "*", (status) => {
        if (disposed) return;
        setSnapshot((current) => ({ ...current, ...status, enabled: status.state !== "disabled" }));
      }).then((off) => {
        if (disposed) off();
        else unsubscribe = off;
      });
    } catch {
      // Stream unavailable (older Host / test doubles without subscribe):
      // the initial snapshot above still renders the card correctly.
    }
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [applySnapshot]);

  const setConfig = useCallback(
    async (patch: { enabled?: boolean; port?: number }) => {
      setSaving(true);
      setError("");
      try {
        applySnapshot(await call("externalAgent.setConfig", patch));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [applySnapshot],
  );

  const copy = useCallback((text: string, key: string) => {
    void copyText(text)
      .then(() => {
        setCopied(key);
        window.setTimeout(() => setCopied(null), 1500);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const rotateToken = useCallback(async () => {
    const ok = await confirm({
      title: t("externalAgentRotateTitle", "Regenerate the access token?"),
      message: t(
        "externalAgentRotateMessage",
        "The old token stops working immediately, so every external-agent client config must be updated with the new token.",
      ),
      danger: true,
      confirmLabel: t("externalAgentRotateConfirm", "Regenerate"),
    });
    if (!ok) return;
    setSaving(true);
    setError("");
    try {
      setSnippetsRevealed(false);
      applySnapshot(await call("externalAgent.rotateToken"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [applySnapshot, confirm, t]);

  const effectiveUrl = snapshot.url || `http://127.0.0.1:${port}/mcp`;
  const antigravitySnippet = JSON.stringify(
    {
      mcpServers: {
        "pi-desktop": {
          serverUrl: effectiveUrl,
          headers: { Authorization: `Bearer ${snapshot.token}` },
          timeoutSeconds: -1,
        },
      },
    },
    null,
    2,
  );
  const geminiSnippet = JSON.stringify(
    {
      mcpServers: {
        "pi-desktop": {
          httpUrl: effectiveUrl,
          headers: { Authorization: `Bearer ${snapshot.token}` },
          timeout: 600000,
        },
      },
    },
    null,
    2,
  );

  const genericSnippet = JSON.stringify(
    {
      mcpServers: {
        "pi-desktop": {
          url: effectiveUrl,
          headers: { Authorization: `Bearer ${snapshot.token}` },
        },
      },
    },
    null,
    2,
  );

  const maskedSnippet = (snippet: string) =>
    snippetsRevealed || !snapshot.token ? snippet : snippet.split(snapshot.token).join("••••••••");

  const hasToken = Boolean(snapshot.token);

  const stateLabel =
    snapshot.state === "running"
      ? t("externalAgentStateRunning", "Running")
      : snapshot.state === "starting"
        ? t("externalAgentStateStarting", "Starting…")
        : snapshot.state === "port-conflict"
          ? t("externalAgentStatePortConflict", "Port in use")
          : snapshot.state === "error"
            ? t("externalAgentStateError", "Error")
            : t("externalAgentStateDisabled", "Disabled");

  const copyLabel = (key: string) =>
    copied === key ? t("externalAgentCopied", "Copied") : t("externalAgentCopy", "Copy");

  // The prompt embeds the finished MCP entry (URL + real token) and the
  // selected client's config path; the client selector switches both. Port
  // and token come from the live snapshot (the default snapshot already
  // carries the default port). Display masks the token until revealed
  // (same semantics as the manual snippets); Copy always copies the real
  // prompt.
  const bootstrapPrompt = useMemo(
    () => buildBootstrapPrompt({ port: snapshot.port, token: snapshot.token, client: bootstrapClient }),
    [snapshot.port, snapshot.token, bootstrapClient],
  );

  if (snapshotError) {
    return (
      <section style={{ marginBottom: 16 }}>
        <div
          style={{
            fontSize: 11,
            color: "var(--text-dim)",
            textTransform: "uppercase",
            letterSpacing: ".08em",
            marginBottom: 8,
          }}
        >
          {t("externalAgentSection", "External agent access (MCP)")}
        </div>
        <div style={{ border: "1px solid var(--border)", borderRadius: 9, padding: 14, display: "grid", gap: 10 }}>
          <div role="alert" style={{ display: "grid", gap: 6 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--danger)" }}>
              {t("externalAgentModuleNotLoadedTitle", "External agent module not loaded yet")}
            </div>
            <div style={{ fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)" }}>
              {t(
                "externalAgentModuleNotLoadedBody",
                "The Host process may have been started before the upgrade. Restart Pi Desktop, then return to this page.",
              )}
            </div>
            <div
              style={{
                fontSize: 11,
                color: "var(--text-dim)",
                fontFamily: "var(--font-mono, monospace)",
                overflowWrap: "anywhere",
              }}
            >
              {snapshotError}
            </div>
          </div>
        </div>
        {dialog}
      </section>
    );
  }

  return (
    <section style={{ marginBottom: 16 }}>
      <div
        style={{
          fontSize: 11,
          color: "var(--text-dim)",
          textTransform: "uppercase",
          letterSpacing: ".08em",
          marginBottom: 8,
        }}
      >
        {t("externalAgentSection", "External agent access (MCP)")}
      </div>
      <div style={{ border: "1px solid var(--border)", borderRadius: 9, padding: 14, display: "grid", gap: 10 }}>
        <div
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text)" }}>
            <StatusDot color={stateColor(snapshot.state)} size="sm" pulse={snapshot.state === "starting"} />
            <span>{stateLabel}</span>
            {(snapshot.state === "running" || snapshot.url) && (
              <span style={{ fontFamily: "var(--font-mono, monospace)", color: "var(--text-dim)" }}>
                {snapshot.url}
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("externalAgentEnable", "Enable")}</span>
            <Switch
              checked={snapshot.enabled}
              loading={saving}
              onChange={(enabled) => void setConfig({ enabled })}
              aria-label={t("externalAgentEnable", "Enable")}
            />
          </div>
        </div>

        {snapshot.detail && <div style={{ fontSize: 11.5, color: "var(--danger)" }}>{snapshot.detail}</div>}

        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("externalAgentPort", "Port")}</span>
          <Input
            type="number"
            min={MIN_PORT}
            max={MAX_PORT}
            value={portText}
            invalid={Boolean(portError)}
            disabled={saving}
            onChange={(e) => setPortText(e.target.value)}
            style={{ width: 110 }}
          />
          <Button
            type="button"
            size="lg"
            disabled={saving || Boolean(portError) || port === snapshot.port || portText === String(snapshot.port)}
            onClick={() => void setConfig({ port })}
          >
            {t("externalAgentApplyPort", "Apply port")}
          </Button>
        </div>
        {portError && (
          <div role="alert" style={{ fontSize: 11.5, color: "var(--danger)" }}>
            {portError}
          </div>
        )}

        <div style={{ display: "grid", gap: 6 }}>
          <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("externalAgentToken", "Access token")}</span>
          <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
            <SecretTextInput value={snapshot.token} onChange={() => undefined} mono style={{ flex: 1, minWidth: 0 }} />
            <Button type="button" size="lg" disabled={!snapshot.token} onClick={() => copy(snapshot.token, "token")}>
              {copyLabel("token")}
            </Button>
            <Button
              type="button"
              size="lg"
              variant="danger"
              disabled={saving || !snapshot.token}
              onClick={() => void rotateToken()}
            >
              {t("externalAgentRotate", "Regenerate")}
            </Button>
          </div>
        </div>

        <div style={{ display: "grid", gap: 6 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text)" }}>
              {t("externalAgentBootstrapTitle", "Let the agent configure itself (recommended)")}
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <Button type="button" size="sm" disabled={!hasToken} onClick={() => setSnippetsRevealed((v) => !v)}>
                {snippetsRevealed ? t("externalAgentHideSnippets", "Hide") : t("externalAgentShowSnippets", "Show")}
              </Button>
              <Button type="button" size="sm" onClick={() => setBootstrapVisible((v) => !v)}>
                {bootstrapVisible ? t("externalAgentBootstrapHide", "Hide") : t("externalAgentBootstrapShow", "Show")}
              </Button>
              <Button type="button" size="sm" disabled={!hasToken} onClick={() => copy(bootstrapPrompt, "bootstrap")}>
                {copyLabel("bootstrap")}
              </Button>
            </div>
          </div>
          <span style={{ fontSize: 11.5, lineHeight: 1.6, color: "var(--text-muted)" }}>
            {t(
              "externalAgentBootstrapIntro",
              "Copy this prompt into your external agent: it writes the MCP config below (with the real token embedded, masked here) directly into the client's config file, then explains how to use the tools.",
            )}
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {t("externalAgentBootstrapClient", "Client")}
            </span>
            <Select
              value={bootstrapClient}
              disabled={!hasToken}
              aria-label={t("externalAgentBootstrapClient", "Client")}
              onChange={(value) => setBootstrapClient(value as BootstrapClient)}
              options={[
                { value: "antigravity", label: t("externalAgentAntigravity", "Antigravity") },
                { value: "gemini-cli", label: t("externalAgentGeminiCli", "Gemini CLI") },
                { value: "generic", label: t("externalAgentBootstrapClientGeneric", "Generic MCP client") },
              ]}
              style={{ minWidth: 180 }}
            />
          </div>
          {hasToken ? (
            bootstrapVisible && <Textarea value={maskedSnippet(bootstrapPrompt)} readOnly rows={12} mono={false} />
          ) : (
            <div style={{ fontSize: 11.5, lineHeight: 1.6, color: "var(--text-dim)" }}>
              {t(
                "externalAgentBootstrapNoToken",
                "No access token yet — enable External Agents above and wait for the token to be generated, then this prompt will appear here.",
              )}
            </div>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text)" }}>
            {t("externalAgentManualConfig", "Manual setup (fallback)")}
          </span>
          <Button type="button" size="sm" onClick={() => setManualExpanded((v) => !v)}>
            {manualExpanded
              ? t("externalAgentManualHide", "Hide")
              : t("externalAgentManualConfig", "Manual setup (fallback)")}
          </Button>
        </div>

        {manualExpanded && (
          <div style={{ display: "grid", gap: 10 }}>
            <div style={{ display: "grid", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text)" }}>
                  {t("externalAgentAntigravity", "Antigravity")}
                </span>
                <div style={{ display: "flex", gap: 6 }}>
                  <Button type="button" size="sm" onClick={() => setSnippetsRevealed((v) => !v)}>
                    {snippetsRevealed ? t("externalAgentHideSnippets", "Hide") : t("externalAgentShowSnippets", "Show")}
                  </Button>
                  <Button type="button" size="sm" onClick={() => copy(antigravitySnippet, "antigravity")}>
                    {copyLabel("antigravity")}
                  </Button>
                </div>
              </div>
              <span style={{ fontSize: 11, color: "var(--text-dim)", fontFamily: "var(--font-mono, monospace)" }}>
                {t("externalAgentAntigravityFile", "File: %USERPROFILE%\\.gemini\\config\\mcp_config.json")}
              </span>
              <Textarea value={maskedSnippet(antigravitySnippet)} readOnly rows={9} />
            </div>

            <div style={{ display: "grid", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text)" }}>
                  {t("externalAgentGeminiCli", "Gemini CLI")}
                </span>
                <div style={{ display: "flex", gap: 6 }}>
                  <Button type="button" size="sm" onClick={() => setSnippetsRevealed((v) => !v)}>
                    {snippetsRevealed ? t("externalAgentHideSnippets", "Hide") : t("externalAgentShowSnippets", "Show")}
                  </Button>
                  <Button type="button" size="sm" onClick={() => copy(geminiSnippet, "gemini")}>
                    {copyLabel("gemini")}
                  </Button>
                </div>
              </div>
              <span style={{ fontSize: 11, color: "var(--text-dim)", fontFamily: "var(--font-mono, monospace)" }}>
                {t("externalAgentGeminiFile", "File: ~/.gemini/settings.json")}
              </span>
              <Textarea value={maskedSnippet(geminiSnippet)} readOnly rows={9} />
            </div>

            <div style={{ display: "grid", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text)" }}>
                  {t("externalAgentGenericClient", "Generic MCP client (Claude Code / Cursor / pi, etc.)")}
                </span>
                <div style={{ display: "flex", gap: 6 }}>
                  <Button type="button" size="sm" onClick={() => setSnippetsRevealed((v) => !v)}>
                    {snippetsRevealed ? t("externalAgentHideSnippets", "Hide") : t("externalAgentShowSnippets", "Show")}
                  </Button>
                  <Button type="button" size="sm" onClick={() => copy(genericSnippet, "generic")}>
                    {copyLabel("generic")}
                  </Button>
                </div>
              </div>
              <span style={{ fontSize: 11, color: "var(--text-dim)", fontFamily: "var(--font-mono, monospace)" }}>
                {t(
                  "externalAgentGenericFile",
                  "File: your MCP client config (e.g. ~/.claude.json or .cursor/mcp.json)",
                )}
              </span>
              <Textarea value={maskedSnippet(genericSnippet)} readOnly rows={9} />
            </div>
          </div>
        )}

        <div style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.7 }}>
          {t("externalAgentRestartClientHint", "Restart the client after saving the config for it to take effect.")}
        </div>

        <div style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.7 }}>
          {t(
            "externalAgentHint",
            "Treat the token like a password; only use the config snippets in trusted local clients.",
          )}
        </div>

        {error && (
          <div role="alert" style={{ fontSize: 12, color: "var(--danger)" }}>
            {error}
          </div>
        )}
      </div>
      {dialog}
    </section>
  );
}
