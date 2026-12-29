import { useCallback, useEffect, useState, type ReactNode } from "react";
import { call } from "@/lib/api-client";
import { useI18n } from "@/i18n";
import type { ExternalAgentAuditEntry } from "@contract/external-agent";
import { Button } from "@/components/ui/Button";
import { ExternalAgentCard } from "./ExternalAgentCard";

const DESIGN_DOC_URL = "https://github.com/ZhengHaoF/pi-desktop/blob/main/docs/external-agent-mcp-design.md";

const DIRECT_TOOLS: { groupKey: string; fallback: string; tools: string[] }[] = [
  {
    groupKey: "externalAgentToolsSessions",
    fallback: "Sessions",
    tools: ["pi_sessions_list", "pi_session_create", "pi_session_get", "pi_session_rename", "pi_session_delete"],
  },
  {
    groupKey: "externalAgentToolsAgent",
    fallback: "Agent & delegation",
    tools: [
      "pi_agent_prompt",
      "pi_agent_state",
      "pi_agent_abort",
      "pi_wait",
      "pi_delegate_start",
      "pi_delegate_wait",
      "pi_delegate_resume",
      "pi_delegate_abort",
      "pi_delegate_list",
    ],
  },
  {
    groupKey: "externalAgentToolsFilesProjects",
    fallback: "Files & projects",
    tools: ["pi_files_list", "pi_files_read", "pi_projects_list", "pi_project_create"],
  },
  {
    groupKey: "externalAgentToolsApprovals",
    fallback: "Approvals",
    tools: ["pi_pending_requests", "pi_respond"],
  },
  {
    groupKey: "externalAgentToolsLongTail",
    fallback: "Discovery & long tail",
    tools: ["pi_capabilities", "pi_tools", "pi_call"],
  },
];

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

type Translate = ReturnType<typeof useI18n>["t"];

// Static t() branches per step/group so the i18n invariants hold (no dynamic keys).
function stepText(t: Translate, step: number): string {
  switch (step) {
    case 1:
      return t("externalAgentStep1", "Turn on the switch above and confirm the state is Running.");
    case 2:
      return t("externalAgentStep2", "Copy the snippet for your client into that client's config file.");
    case 3:
      return t("externalAgentStep3", "Restart the client so it reloads its MCP config.");
    case 4:
      return t(
        "externalAgentStep4",
        "In the client, call pi_capabilities first, then pi_delegate_start (delegate a task) or pi_session_create + pi_agent_prompt (drive a session directly) as needed.",
      );
    case 5:
      return t(
        "externalAgentStep5",
        "Watch Pi Desktop's sidebar for sessions titled with an [agent] prefix — you can take over or abort them at any time.",
      );
    default:
      return t(
        "externalAgentStep6",
        "On needs_input: answer with pi_delegate_resume({taskId, answer}) in the client, or in the desktop dialog — first answer wins.",
      );
  }
}

function toolGroupLabel(t: Translate, groupKey: string): string {
  switch (groupKey) {
    case "externalAgentToolsSessions":
      return t("externalAgentToolsSessions", "Sessions");
    case "externalAgentToolsAgent":
      return t("externalAgentToolsAgent", "Agent & delegation");
    case "externalAgentToolsFilesProjects":
      return t("externalAgentToolsFilesProjects", "Files & projects");
    case "externalAgentToolsApprovals":
      return t("externalAgentToolsApprovals", "Approvals");
    default:
      return t("externalAgentToolsLongTail", "Discovery & long tail");
  }
}

function shortSessionId(sessionId: string | undefined): string {
  return sessionId ? sessionId.slice(0, 8) : "";
}

/**
 * Settings → External Agents: the dedicated page for the loopback external-
 * agent MCP plane. The enable/token/snippet card is mounted in the
 * Enable & connect section; this page adds the tutorial, capabilities and
 * limits, and the security/audit view (fed by `externalAgent.audit`).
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
            "Let same-machine MCP clients (Antigravity, Gemini CLI, etc.) drive Pi Desktop over a loopback-only endpoint: create/read/control sessions, delegate tasks, and read files.",
          )}
        >
          <div style={{ display: "grid", gap: 4, fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)" }}>
            <div>{t("externalAgentOverviewOff", "Off by default; enable it only when you need it.")}</div>
            <div>
              {t("externalAgentOverviewLocal", "Listens on 127.0.0.1 only — never exposed to the LAN or internet.")}
            </div>
            <div>
              {t(
                "externalAgentOverviewToken",
                "Treat the token like a password: anyone holding it can drive this app locally.",
              )}
            </div>
          </div>
        </Section>

        <Section
          title={t("externalAgentEnableTitle", "Enable & connect")}
          desc={t(
            "externalAgentEnableDesc",
            "Turn on the toggle, confirm the state is Running, then copy the token or a client snippet below.",
          )}
        >
          <ExternalAgentCard />
        </Section>

        <Section
          title={t("externalAgentClientsTitle", "Client configuration")}
          desc={t(
            "externalAgentClientsDesc",
            "Copy the snippet for your client into its config file, then restart the client.",
          )}
        >
          <div style={{ fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)" }}>
            {t("externalAgentRestartClientHint", "Restart the client after saving the config for it to take effect.")}
          </div>
        </Section>

        <Section
          title={t("externalAgentTutorialTitle", "Tutorial")}
          desc={t(
            "externalAgentTutorialDesc",
            "From enabling the switch to answering follow-up questions — the full flow in six steps.",
          )}
        >
          <ol
            style={{
              margin: 0,
              paddingLeft: 20,
              display: "grid",
              gap: 6,
              fontSize: 12,
              lineHeight: 1.6,
              color: "var(--text-muted)",
            }}
          >
            {[1, 2, 3, 4, 5, 6].map((step) => (
              <li key={step}>{stepText(t, step)}</li>
            ))}
          </ol>
          <div style={{ marginTop: 12, fontSize: 11.5, fontWeight: 600, color: "var(--text)" }}>
            {t("externalAgentExampleTitle", "Example sequence")}
          </div>
          <pre
            style={{
              margin: "6px 0 0",
              padding: "9px 10px",
              borderRadius: 6,
              background: "var(--bg-panel)",
              border: "1px solid var(--border)",
              color: "var(--text)",
              fontFamily: "var(--font-mono, monospace)",
              fontSize: 11.5,
              overflowWrap: "anywhere",
              whiteSpace: "pre-wrap",
            }}
          >
            {t(
              "externalAgentExampleCode",
              "pi_capabilities → pi_delegate_start → pi_delegate_wait → pi_delegate_resume",
            )}
          </pre>
        </Section>

        <Section
          title={t("externalAgentCapabilitiesTitle", "Capabilities & limits")}
          desc={t(
            "externalAgentCapabilitiesDesc",
            "What external clients can do, what they can never touch, and what still needs one click on the desktop.",
          )}
        >
          <div style={{ display: "grid", gap: 8, fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)" }}>
            <div style={{ fontWeight: 600, color: "var(--text)" }}>
              {t("externalAgentToolsDirect", "Direct tools (23)")}
            </div>
            {DIRECT_TOOLS.map((group) => (
              <div key={group.groupKey}>
                <span style={{ color: "var(--text-dim)" }}>{toolGroupLabel(t, group.groupKey)}: </span>
                <span style={{ fontFamily: "var(--font-mono, monospace)" }}>{group.tools.join(", ")}</span>
              </div>
            ))}
            <div>
              {t(
                "externalAgentToolsLongTailDesc",
                "pi_tools → pi_call reaches ~100 allowlisted work-surface methods (sessions, files, processes, hosting, skills, herdr, scheduled tasks, …).",
              )}
            </div>
            <div>
              <span style={{ fontWeight: 600, color: "var(--text)" }}>
                {t("externalAgentNeverExposeTitle", "Never exposed")}:{" "}
              </span>
              {t(
                "externalAgentNeverExpose",
                "Credentials & tokens, channel logins & pairing, settings writes, installs, and cross-host access.",
              )}
            </div>
            <div>
              {t(
                "externalAgentLimits",
                "Limits: results are summarized to ≤10 KiB with pointers to the full content; at most 4 delegated tasks run concurrently; ask dialogs time out after 5 minutes, then autonomy takes over.",
              )}
            </div>
            <div>
              <span style={{ fontWeight: 600, color: "var(--text)" }}>
                {t("externalAgentDesktopConfirmTitle", "Still needs one click on the desktop")}:{" "}
              </span>
              {t(
                "externalAgentDesktopConfirm",
                "Browser first authorization, managed-process LAN binding, and project trust are never auto-approved.",
              )}
            </div>
          </div>
        </Section>

        <Section
          title={t("externalAgentSecurityTitle", "Security & audit")}
          desc={t(
            "externalAgentSecurityDesc",
            "Token rotation invalidates old configs; every external call and auto-approval is audited below.",
          )}
          last
        >
          <div style={{ display: "grid", gap: 8, fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)" }}>
            <div>
              {t(
                "externalAgentRotateHint",
                "Regenerating the token immediately invalidates the old one — every client config must be updated with the new token.",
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
            <div>
              <Button
                type="button"
                variant="link"
                title={t("externalAgentOpenDesignDoc", "Open the external-agent design document")}
                onClick={() => void window.piBridge?.openExternal?.(DESIGN_DOC_URL)}
                style={{ padding: 0, fontSize: 12 }}
              >
                {t("externalAgentViewDesignDoc", "View the full design document")} ↗
              </Button>
            </div>
          </div>
        </Section>
      </div>
    </div>
  );
}
