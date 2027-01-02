import { useCallback, useEffect, useState, type ReactNode } from "react";
import { call } from "@/lib/api-client";
import { useI18n } from "@/i18n";
import type { ExternalAgentAuditEntry } from "@contract/external-agent";
import { Button } from "@/components/ui/Button";
import { ExternalAgentCard } from "./ExternalAgentCard";
import { ExternalAgentFallbackCard } from "./ExternalAgentFallbackCard";

function Section({
  title,
  desc,
  children,
  last,
}: {
  title: string;
  desc: string;
  children: ReactNode;
  last?: boolean;
}) {
  return (
    <section>
      <h2 style={{ margin: 0, fontSize: 14, color: "var(--text)" }}>{title}</h2>
      <p style={{ margin: "6px 0 12px", fontSize: 12, lineHeight: 1.6, color: "var(--text-dim)" }}>{desc}</p>
      {children}
      {!last && <div style={{ height: 1, background: "var(--border)", margin: "24px 0" }} />}
    </section>
  );
}

function shortSessionId(sessionId: string | undefined): string {
  return sessionId ? sessionId.slice(0, 8) : "";
}

/**
 * Settings → External Agents: plain-language controls for letting local MCP
 * clients drive Pi Desktop, plus the auto-approval audit log.
 */
export function ExternalAgentSettings() {
  const { t } = useI18n();
  const [auditEntries, setAuditEntries] = useState<ExternalAgentAuditEntry[]>([]);
  const [auditError, setAuditError] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);

  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    try {
      const result = await call("externalAgent.audit", { limit: 50 });
      setAuditEntries(result.entries ?? []);
      setAuditError(false);
    } catch {
      setAuditError(true);
    } finally {
      setAuditLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  const autoApprovals = auditEntries.filter((entry) => entry.kind === "autoApproval");
  const fallbackEvents = auditEntries.filter((entry) => entry.kind === "modelFallback");
  return (
    <div
      style={{
        width: "100%",
        overflowY: "auto",
        padding: "28px clamp(18px, 5vw, 52px)",
        display: "flex",
        justifyContent: "center",
      }}
    >
      <div style={{ width: "100%", maxWidth: 720, display: "grid", gap: 0 }}>
        <Section
          title={t("externalAgentOverviewTitle", "Overview")}
          desc={t(
            "externalAgentOverviewDesc",
            "Let other AI tools on this computer (like Antigravity, Claude Code, or Cursor) open sessions, assign tasks, and read project files in Pi Desktop.",
          )}
        >
          <div style={{ display: "grid", gap: 4, fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)" }}>
            <div>{t("externalAgentOverviewOff", "Off by default; turn it on only when you need it.")}</div>
            <div>
              {t(
                "externalAgentOverviewLocal",
                "Only accessible from this computer — never exposed to the LAN or internet.",
              )}
            </div>
            <div>
              {t(
                "externalAgentOverviewToken",
                "Keep the access token private — anyone with it can control this app on your computer.",
              )}
            </div>
          </div>
        </Section>

        <Section
          title={t("externalAgentEnableTitle", "Enable & connect")}
          desc={t(
            "externalAgentEnableDesc",
            "Turn on the switch, copy the config into your client, then restart the client to connect.",
          )}
        >
          <ExternalAgentCard />
          <div style={{ marginTop: 10, fontSize: 12, lineHeight: 1.6, color: "var(--text-dim)" }}>
            {t("externalAgentRestartClientHint", "Restart the client after saving the config for it to take effect.")}
          </div>
        </Section>

        <Section
          title={t("externalAgentFallbackTitle", "Model error fallback")}
          desc={t(
            "externalAgentFallbackDesc",
            "When a delegated task exhausts Pi's automatic retries and the model returns a transient error, the same session continues once on the model you choose here.",
          )}
        >
          <ExternalAgentFallbackCard />
        </Section>

        <Section
          title={t("externalAgentSecurityTitle", "Security & audit")}
          desc={t(
            "externalAgentSecurityDesc",
            "Review confirmations that were automatically approved for external clients.",
          )}
          last
        >
          <div style={{ display: "grid", gap: 8, fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)" }}>
            <div>
              {t(
                "externalAgentRotateHint",
                "Regenerating the token immediately invalidates the old one — update your client configs with the new token.",
              )}
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <div>
                <span style={{ fontWeight: 600, color: "var(--text)" }}>
                  {t("externalAgentAuditTitle", "Recent auto-approvals")}
                </span>{" "}
                <span style={{ color: "var(--text-dim)", fontSize: 11 }}>
                  {t("externalAgentAuditDesc", "Newest first (max 50). Entries never contain the token.")}
                </span>
              </div>
              <Button type="button" size="sm" disabled={auditLoading} onClick={() => void loadAudit()}>
                {t("externalAgentAuditRefresh", "Refresh")}
              </Button>
            </div>
            {auditError ? (
              <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--danger)" }}>
                {t("externalAgentAuditLoadFailed", "Could not load the audit log.")}
              </p>
            ) : autoApprovals.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                {t("externalAgentAuditEmpty", "No auto-approvals yet.")}
              </div>
            ) : (
              <div style={{ display: "grid", gap: 6 }}>
                {autoApprovals.slice(0, 50).map((entry, index) => (
                  <div
                    key={`${entry.ts}-${entry.method ?? ""}-${index}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      flexWrap: "wrap",
                      padding: "8px 10px",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      background: "var(--bg-panel)",
                      fontSize: 11.5,
                    }}
                  >
                    <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono, monospace)" }}>
                      {new Date(entry.ts).toLocaleString()}
                    </span>
                    <span style={{ fontFamily: "var(--font-mono, monospace)", color: "var(--text)" }}>
                      {entry.method}
                    </span>
                    {entry.title && <span style={{ color: "var(--text-muted)" }}>{entry.title}</span>}
                    {entry.sessionId && (
                      <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono, monospace)" }}>
                        {shortSessionId(entry.sessionId)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
            {fallbackEvents.length > 0 && (
              <div style={{ display: "grid", gap: 6, marginTop: 4 }}>
                <div>
                  <span style={{ fontWeight: 600, color: "var(--text)" }}>
                    {t("externalAgentAuditFallbackTitle", "Model fallbacks")}
                  </span>{" "}
                  <span style={{ color: "var(--text-dim)", fontSize: 11 }}>
                    {t(
                      "externalAgentAuditFallbackDesc",
                      "Delegated tasks that switched models after retries were exhausted.",
                    )}
                  </span>
                </div>
                {fallbackEvents.slice(0, 50).map((entry, index) => (
                  <div
                    key={`fallback-${entry.ts}-${index}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      flexWrap: "wrap",
                      padding: "8px 10px",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      background: "var(--bg-panel)",
                      fontSize: 11.5,
                    }}
                  >
                    <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono, monospace)" }}>
                      {new Date(entry.ts).toLocaleString()}
                    </span>
                    <span
                      style={{
                        padding: "1px 6px",
                        borderRadius: 4,
                        background: "var(--bg-hover, var(--bg-panel))",
                        border: "1px solid var(--border)",
                        color: "var(--text-muted)",
                      }}
                    >
                      {t("externalAgentAuditFallbackKind", "Model fallback")}
                    </span>
                    <span style={{ fontFamily: "var(--font-mono, monospace)", color: "var(--text)" }}>
                      {entry.fromModel ?? "?"} → {entry.toModel ?? "?"}
                    </span>
                    {entry.title && <span style={{ color: "var(--text-muted)" }}>{entry.title}</span>}
                    {entry.ok === false ? (
                      <span style={{ color: "var(--danger)" }}>
                        {entry.error ?? t("externalAgentAuditFallbackFailed", "failed")}
                      </span>
                    ) : (
                      entry.error && <span style={{ color: "var(--text-dim)" }}>{entry.error}</span>
                    )}
                    {entry.sessionId && (
                      <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono, monospace)" }}>
                        {shortSessionId(entry.sessionId)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </Section>
      </div>
    </div>
  );
}
