import { useEffect, useMemo, useState } from "react";
import {
  AUTO_ROUTING_PROVIDER,
  DEFAULT_MAX_REWORK_ROUNDS,
  MAX_REWORK_ROUNDS,
  MIN_REWORK_ROUNDS,
  type ModelReference,
  type MultiAgentAskPolicy,
  type MultiAgentConfig,
} from "@contract/model-settings";
import type { ModelInfo } from "@contract/types";
import { useI18n } from "@/i18n";
import { Button } from "./ui/Button";
import { Checkbox } from "./ui/Checkbox";
import { Dialog } from "./ui/Dialog";
import { Input } from "./ui/Input";
import { Select } from "./ui/Select";
import { StatusDot } from "./ui/StatusDot";
import { Switch } from "./ui/Switch";

type SelectedPart = "lead" | "worker" | "policy";

export interface MultiAgentModalProps {
  open: boolean;
  onClose: () => void;
  config: MultiAgentConfig;
  currentModel?: ModelReference | null;
  models: ModelInfo[];
  onSave: (next: MultiAgentConfig) => Promise<void> | void;
  onManageModels?: () => void;
}

function modelKey(ref: ModelReference): string {
  return JSON.stringify([ref.provider, ref.modelId]);
}

function parseModelKey(value: string): ModelReference | undefined {
  if (!value) return undefined;
  try {
    const [provider, modelId] = JSON.parse(value) as [string, string];
    return provider && modelId ? { provider, modelId } : undefined;
  } catch {
    return undefined;
  }
}

function shortModelName(ref: ModelReference | undefined, fallback: string): string {
  return ref ? ref.modelId : fallback;
}

export function MultiAgentModal({
  open,
  onClose,
  config,
  currentModel,
  models,
  onSave,
  onManageModels,
}: MultiAgentModalProps) {
  const { t } = useI18n();
  const physicalModels = useMemo(() => models.filter((model) => model.provider !== AUTO_ROUTING_PROVIDER), [models]);
  const [draft, setDraft] = useState<MultiAgentConfig>(config);
  const [selectedPart, setSelectedPart] = useState<SelectedPart>("lead");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const defaultLead =
      config.lead ??
      (currentModel && currentModel.provider !== AUTO_ROUTING_PROVIDER ? currentModel : undefined) ??
      (physicalModels[0] ? { provider: physicalModels[0].provider, modelId: physicalModels[0].id } : undefined);
    const defaultWorker =
      config.worker ??
      (physicalModels[1]
        ? { provider: physicalModels[1].provider, modelId: physicalModels[1].id }
        : physicalModels[0]
          ? { provider: physicalModels[0].provider, modelId: physicalModels[0].id }
          : undefined);
    setDraft({
      ...config,
      ...(defaultLead ? { lead: defaultLead } : {}),
      ...(defaultWorker ? { worker: defaultWorker } : {}),
    });
    setSelectedPart("lead");
    setError("");
    setSaving(false);
  }, [open, config, currentModel, physicalModels]);

  const modelOptions = (current: ModelReference | undefined, optional: boolean) => {
    const selectedValue = current ? modelKey(current) : "";
    const missing =
      current && !physicalModels.some((model) => model.provider === current.provider && model.id === current.modelId);
    return [
      {
        value: "",
        label: optional
          ? t("multiAgentInheritSessionModel", "Inherit session model")
          : t("modelChooseAvailable", "Select an available model"),
      },
      ...(missing
        ? [
            {
              value: selectedValue,
              label: `${current.provider}/${current.modelId} (${t("modelUnavailable", "Unavailable")})`,
            },
          ]
        : []),
      ...physicalModels.map((model) => ({
        value: modelKey({ provider: model.provider, modelId: model.id }),
        label: `${model.name} · ${model.provider}/${model.id}`,
      })),
    ];
  };

  const handleSave = async () => {
    if (draft.enabled && !draft.worker) {
      setError(t("multiAgentSelectWorkerRequired", "Select a Worker AI model before enabling Multi-Agent Mode."));
      setSelectedPart("worker");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSave({
        ...draft,
        maxReworkRounds: Math.min(
          MAX_REWORK_ROUNDS,
          Math.max(MIN_REWORK_ROUNDS, Math.round(draft.maxReworkRounds || DEFAULT_MAX_REWORK_ROUNDS)),
        ),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const enabled = draft.enabled;
  const strictDelegation = draft.strictDelegation === true;
  const leadLabel = shortModelName(draft.lead ?? currentModel ?? undefined, t("models", "Models"));
  const workerLabel = shortModelName(draft.worker, t("modelChooseAvailable", "Select an available model"));
  const reworkActive = enabled && draft.autoRework;
  const askActive = enabled && draft.askPolicy === "relay";

  const cardStyle = (part: SelectedPart) => {
    const selected = enabled && selectedPart === part;
    return {
      padding: 12,
      borderRadius: 9,
      background: "var(--bg-subtle)",
      border: selected ? "1.5px solid var(--accent)" : "1px solid var(--border)",
      boxShadow: selected ? "0 0 0 2px var(--accent-soft)" : "none",
      display: "flex",
      flexDirection: "column" as const,
      gap: 8,
      cursor: enabled ? "pointer" : "not-allowed",
    };
  };

  return (
    <Dialog open={open} onClose={onClose} ariaLabel={t("multiAgentMode", "Multi-agent mode")} width={800}>
      {/* Header */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "12px 16px",
          borderBottom: "1px solid var(--border)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ fontSize: 14, fontWeight: 700, color: "var(--text)" }}>
            {t("multiAgentMode", "Multi-agent mode")}
          </span>
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 11,
              padding: "2px 8px",
              borderRadius: 999,
              background: enabled ? "var(--accent-soft)" : "var(--bg-subtle)",
              border: `1px solid ${enabled ? "var(--accent-soft-border)" : "var(--border)"}`,
              color: enabled ? "var(--accent)" : "var(--text-muted)",
            }}
          >
            {enabled ? t("multiAgentEnabledBadge", "Enabled") : t("multiAgentDisabledBadge", "Disabled")}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "4px 10px",
              borderRadius: 999,
              background: "var(--bg-subtle)",
              border: "1px solid var(--border)",
            }}
          >
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {t("multiAgentEnableLabel", "Enable multi-agent collaboration")}
            </span>
            <Switch
              checked={enabled}
              onChange={(next) => setDraft((current) => ({ ...current, enabled: next }))}
              aria-label={t("multiAgentEnableAria", "Enable Multi-Agent Mode")}
            />
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label={t("close", "Close")}
            title={t("close", "Close")}
          >
            ×
          </Button>
        </div>
      </div>

      {/* Body */}
      <div style={{ overflowY: "auto", maxHeight: "74vh" }}>
        {/* Workflow Topology Canvas */}
        <div
          className="pi-dot-grid"
          style={{
            position: "relative",
            overflowX: "auto",
            borderBottom: "1px solid var(--border)",
          }}
        >
          <div
            aria-disabled={!enabled || undefined}
            style={{
              position: "relative",
              width: 740,
              height: 272,
              margin: "0 auto",
              opacity: enabled ? 1 : 0.42,
              filter: enabled ? "none" : "grayscale(1)",
              pointerEvents: enabled ? "auto" : "none",
              userSelect: enabled ? "auto" : "none",
              transition: "opacity 0.15s, filter 0.15s",
            }}
          >
            <div
              style={{
                position: "absolute",
                top: 10,
                left: 14,
                fontFamily: "var(--font-mono)",
                fontSize: 10,
                color: "var(--text-dim)",
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                pointerEvents: "none",
              }}
            >
              {t("multiAgentTopologyHeader", "IN-PROCESS WORKFLOW TOPOLOGY")}
            </div>
            <div
              style={{
                position: "absolute",
                top: 8,
                right: 14,
                fontFamily: "var(--font-mono)",
                fontSize: 10.5,
                padding: "2px 8px",
                borderRadius: 6,
                background: "var(--bg-panel)",
                border: "1px solid var(--border)",
                color: "var(--text-muted)",
                pointerEvents: "none",
              }}
            >
              {enabled ? `${leadLabel} ⇄ ${workerLabel}` : t("multiAgentDisabledBadge", "Disabled")}
            </div>

            <svg
              viewBox="0 0 740 272"
              aria-hidden="true"
              style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}
            >
              <defs>
                <marker id="pi-ma-arr-muted" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                  <path d="M0,0.5 L6.5,3.5 L0,6.5 Z" fill="var(--text-dim)" />
                </marker>
                <marker id="pi-ma-arr-accent" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                  <path d="M0,0.5 L6.5,3.5 L0,6.5 Z" fill="var(--accent)" />
                </marker>
                <marker id="pi-ma-arr-success" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                  <path d="M0,0.5 L6.5,3.5 L0,6.5 Z" fill="var(--success)" />
                </marker>
                <marker id="pi-ma-arr-warn" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                  <path d="M0,0.5 L6.5,3.5 L0,6.5 Z" fill="var(--warning)" />
                </marker>
              </defs>

              <path
                d="M 164 102 C 198 102, 212 94, 250 94"
                fill="none"
                stroke="var(--text-muted)"
                strokeWidth="1.8"
                markerEnd="url(#pi-ma-arr-muted)"
              />
              <text
                x="207"
                y="86"
                textAnchor="middle"
                fill="var(--text-dim)"
                fontSize="10.5"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {t("multiAgentEdgePrompt", "Ask / Confirm")}
              </text>

              <path
                d="M 250 132 C 212 132, 198 138, 164 138"
                fill="none"
                stroke={enabled ? "var(--success)" : "var(--text-dim)"}
                strokeWidth="1.8"
                className={enabled ? "pi-flow-edge" : undefined}
                markerEnd="url(#pi-ma-arr-success)"
              />
              <text
                x="207"
                y="153"
                textAnchor="middle"
                fill="var(--text-dim)"
                fontSize="10.5"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {t("multiAgentEdgeReply", "Direct / Report")}
              </text>

              <path
                d="M 444 94 C 470 94, 482 94, 512 94"
                fill="none"
                stroke="var(--accent)"
                strokeWidth="2.2"
                strokeDasharray={enabled ? undefined : "4 4"}
                className={enabled ? "pi-flow-edge" : undefined}
                opacity={enabled ? 1 : 0.22}
                markerEnd="url(#pi-ma-arr-accent)"
              />
              <rect
                x={strictDelegation && enabled ? 444 : 449}
                y="69"
                width={strictDelegation && enabled ? 68 : 58}
                height="17"
                rx="4"
                fill="var(--bg-panel)"
                stroke="var(--border)"
              />
              <text
                x="478"
                y="81"
                textAnchor="middle"
                fill={enabled ? "var(--accent)" : "var(--text-dim)"}
                fontSize="10"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {enabled
                  ? strictDelegation
                    ? t("multiAgentEdgeDelegateStrict", "Must delegate")
                    : t("multiAgentEdgeDelegate", "Delegate")
                  : t("multiAgentEdgeInactive", "Off")}
              </text>

              <path
                d="M 512 134 C 482 134, 470 134, 444 134"
                fill="none"
                stroke="var(--success)"
                strokeWidth="2"
                strokeDasharray={enabled ? undefined : "4 4"}
                className={enabled ? "pi-flow-edge" : undefined}
                opacity={enabled ? 1 : 0.22}
                markerEnd="url(#pi-ma-arr-success)"
              />
              <text
                x="478"
                y="152"
                textAnchor="middle"
                fill="var(--text-dim)"
                fontSize="10"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {t("multiAgentEdgeDeliver", "Deliver evidence")}
              </text>

              <path
                d="M 642 166 C 662 218, 554 218, 574 166"
                fill="none"
                stroke="var(--accent)"
                strokeWidth="1.8"
                className={reworkActive ? "pi-flow-edge" : undefined}
                opacity={reworkActive ? 0.95 : 0.16}
                markerEnd="url(#pi-ma-arr-accent)"
              />
              <rect x="542" y="214" width="132" height="19" rx="9" fill="var(--bg-panel)" stroke="var(--border)" />
              <text
                x="608"
                y="227"
                textAnchor="middle"
                fill="var(--text-muted)"
                fontSize="10"
                opacity={reworkActive ? 1 : 0.38}
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {t("multiAgentEdgeRework", "Failed · Rework ≤{count}").replace(
                  "{count}",
                  String(draft.maxReworkRounds),
                )}
              </text>

              <path
                d="M 347 166 C 308 234, 152 234, 96 166"
                fill="none"
                stroke="var(--warning)"
                strokeWidth="1.8"
                className={askActive ? "pi-flow-edge" : undefined}
                opacity={askActive ? 0.95 : 0.18}
                markerEnd="url(#pi-ma-arr-warn)"
              />
              <rect x="174" y="214" width="124" height="19" rx="9" fill="var(--bg-panel)" stroke="var(--border)" />
              <text
                x="236"
                y="227"
                textAnchor="middle"
                fill={askActive ? "var(--warning)" : "var(--text-dim)"}
                fontSize="10"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {!enabled
                  ? t("multiAgentEdgeBlocked", "Blocked branch")
                  : draft.askPolicy === "relay"
                    ? t("multiAgentEdgeAsk", "Blocked → Ask me")
                    : t("multiAgentEdgeDecide", "Lead AI decides")}
              </text>
            </svg>

            {/* Node 1: User */}
            <Button
              variant="ghost"
              disabled={!enabled}
              onClick={() => enabled && setSelectedPart("policy")}
              style={{
                position: "absolute",
                left: 26,
                top: 72,
                width: 138,
                padding: 10,
                borderRadius: 11,
                background: "var(--bg-panel)",
                border: `1px solid ${enabled && selectedPart === "policy" ? "var(--accent)" : "var(--border)"}`,
                boxShadow: "var(--shadow-panel)",
                display: "flex",
                flexDirection: "column",
                alignItems: "stretch",
                gap: 6,
                textAlign: "left",
                height: "auto",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
                <span style={{ fontSize: 12, fontWeight: 650, color: "var(--text)" }}>
                  {t("multiAgentRoleUser", "User")}
                </span>
                <span
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: 10,
                    padding: "1px 5px",
                    borderRadius: 4,
                    background: "var(--bg-subtle)",
                    color: "var(--text-dim)",
                  }}
                >
                  UI
                </span>
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", whiteSpace: "normal" }}>
                {t("multiAgentRoleUserSub", "Prompt & confirm")}
              </div>
              <div
                style={{
                  fontFamily: "var(--font-mono)",
                  fontSize: 10,
                  padding: "2px 6px",
                  borderRadius: 4,
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border)",
                  color: "var(--text-dim)",
                }}
              >
                {t("multiAgentRoleUserChip", "Chat & Confirm")}
              </div>
            </Button>

            {/* Node 2: Lead AI */}
            <Button
              variant="ghost"
              disabled={!enabled}
              onClick={() => enabled && setSelectedPart("lead")}
              style={{
                position: "absolute",
                left: 250,
                top: 60,
                width: 194,
                padding: 12,
                borderRadius: 11,
                background: "var(--bg-panel)",
                border: `1.5px solid ${enabled && selectedPart === "lead" ? "var(--accent)" : "var(--border-strong)"}`,
                boxShadow:
                  enabled && selectedPart === "lead"
                    ? "0 0 0 3px var(--accent-soft), var(--shadow-panel)"
                    : "var(--shadow-panel)",
                display: "flex",
                flexDirection: "column",
                alignItems: "stretch",
                gap: 7,
                textAlign: "left",
                height: "auto",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: "var(--text)" }}>
                  {t("multiAgentRoleLead", "Lead AI")}
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {enabled && strictDelegation && (
                    <span
                      style={{
                        fontFamily: "var(--font-mono)",
                        fontSize: 10,
                        padding: "1px 6px",
                        borderRadius: 999,
                        background: "var(--warning-soft)",
                        color: "var(--warning)",
                        border: "1px solid var(--warning-border)",
                      }}
                    >
                      {t("multiAgentRoleLeadStrictBadge", "Read-only")}
                    </span>
                  )}
                  <StatusDot color={enabled ? "accent" : "muted"} size="sm" />
                </div>
              </div>
              <div
                style={{
                  fontFamily: "var(--font-mono)",
                  fontSize: 11,
                  fontWeight: 600,
                  padding: "4px 8px",
                  borderRadius: 6,
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border)",
                  color: "var(--text)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {leadLabel}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {enabled
                  ? strictDelegation
                    ? t("multiAgentRoleLeadStrictSub", "Read-only · Plan · Delegate")
                    : t("multiAgentRoleLeadSub", "Plan · Review · Report")
                  : t("multiAgentRoleLeadSingleSub", "Handles everything")}
              </div>
            </Button>

            {/* Node 3: Worker AI */}
            <Button
              variant="ghost"
              disabled={!enabled}
              onClick={() => enabled && setSelectedPart("worker")}
              style={{
                position: "absolute",
                left: 512,
                top: 60,
                width: 194,
                padding: 12,
                borderRadius: 11,
                background: "var(--bg-panel)",
                border: `1.5px ${enabled ? "solid" : "dashed"} ${
                  !enabled ? "var(--border)" : selectedPart === "worker" ? "var(--accent)" : "var(--border-strong)"
                }`,
                boxShadow:
                  enabled && selectedPart === "worker"
                    ? "0 0 0 3px var(--accent-soft), var(--shadow-panel)"
                    : "var(--shadow-panel)",
                opacity: enabled ? 1 : 0.72,
                display: "flex",
                flexDirection: "column",
                alignItems: "stretch",
                gap: 7,
                textAlign: "left",
                height: "auto",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: "var(--text)" }}>
                  {t("multiAgentRoleWorker", "Worker AI")}
                </span>
                <span
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: 10,
                    padding: "1px 6px",
                    borderRadius: 999,
                    background: enabled ? "var(--accent-soft)" : "var(--bg-subtle)",
                    color: enabled ? "var(--accent)" : "var(--text-muted)",
                  }}
                >
                  {enabled
                    ? t("multiAgentRoleWorkerActive", "Available")
                    : t("multiAgentRoleWorkerInactive", "Disabled")}
                </span>
              </div>
              <div
                style={{
                  fontFamily: "var(--font-mono)",
                  fontSize: 11,
                  fontWeight: 600,
                  padding: "4px 8px",
                  borderRadius: 6,
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border)",
                  color: "var(--text)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {workerLabel}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {t("multiAgentRoleWorkerSub", "Read / Edit / Shell")}
              </div>
            </Button>
          </div>
        </div>

        {/* Linked Inspector Cards */}
        <div
          aria-disabled={!enabled || undefined}
          style={{
            padding: 16,
            background: "var(--bg-panel)",
            opacity: enabled ? 1 : 0.45,
            filter: enabled ? "none" : "grayscale(1)",
            pointerEvents: enabled ? "auto" : "none",
            userSelect: enabled ? "auto" : "none",
            transition: "opacity 0.15s, filter 0.15s",
          }}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
              gap: 12,
            }}
          >
            {/* Card 1: Lead AI */}
            <div style={cardStyle("lead")} onClick={() => enabled && setSelectedPart("lead")}>
              <span style={{ fontSize: 12, fontWeight: 650, color: "var(--text)" }}>
                {t("multiAgentRoleLead", "Lead AI")}
              </span>
              <Select
                size="sm"
                searchable
                searchPlaceholder={t("multiAgentSearchModels", "Search models…")}
                emptySearchText={t("multiAgentNoMatchingModels", "No matching models")}
                disabled={!enabled}
                aria-label={t("multiAgentRoleLead", "Lead AI")}
                value={draft.lead ? modelKey(draft.lead) : ""}
                onChange={(val) => setDraft((current) => ({ ...current, lead: parseModelKey(val) }))}
                options={modelOptions(draft.lead, true)}
              />
              <p style={{ margin: 0, fontSize: 11, lineHeight: 1.45, color: "var(--text-dim)" }}>
                {strictDelegation
                  ? t(
                      "multiAgentStrictHint",
                      "Lead AI stays read-only (read/grep/find/ls/web) and must delegate all edits and commands.",
                    )
                  : t(
                      "multiAgentRoleLeadDesc",
                      "Answers simple questions directly; breaks down complex coding tasks for Worker AI.",
                    )}
              </p>
              <div onClick={(event) => event.stopPropagation()} style={{ paddingTop: 2 }}>
                <Checkbox
                  size="sm"
                  disabled={!enabled}
                  checked={strictDelegation}
                  onChange={(next) => setDraft((current) => ({ ...current, strictDelegation: next }))}
                  label={t("multiAgentStrictToggle", "Force subagent delegation")}
                />
              </div>
            </div>

            {/* Card 2: Worker AI */}
            <div style={cardStyle("worker")} onClick={() => enabled && setSelectedPart("worker")}>
              <span style={{ fontSize: 12, fontWeight: 650, color: "var(--text)" }}>
                {t("multiAgentRoleWorker", "Worker AI")}
              </span>
              <Select
                size="sm"
                searchable
                searchPlaceholder={t("multiAgentSearchModels", "Search models…")}
                emptySearchText={t("multiAgentNoMatchingModels", "No matching models")}
                disabled={!enabled}
                aria-label={t("multiAgentRoleWorker", "Worker AI")}
                value={draft.worker ? modelKey(draft.worker) : ""}
                onChange={(val) => setDraft((current) => ({ ...current, worker: parseModelKey(val) }))}
                options={modelOptions(draft.worker, false)}
              />
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingTop: 2,
                }}
                onClick={(event) => event.stopPropagation()}
              >
                <Checkbox
                  size="sm"
                  disabled={!enabled}
                  checked={draft.autoRework}
                  onChange={(autoRework) => setDraft((current) => ({ ...current, autoRework }))}
                  label={t("multiAgentReworkToggle", "Auto rework")}
                />
                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                    {t("multiAgentReworkMaxPrefix", "Max")}
                  </span>
                  <Input
                    type="number"
                    size="sm"
                    mono
                    min={MIN_REWORK_ROUNDS}
                    max={MAX_REWORK_ROUNDS}
                    disabled={!enabled || !draft.autoRework}
                    value={String(draft.maxReworkRounds)}
                    aria-label={t("multiAgentReworkMaxAria", "Maximum rework rounds")}
                    onChange={(event) => {
                      const next = Number(event.target.value);
                      if (!Number.isFinite(next)) return;
                      setDraft((current) => ({
                        ...current,
                        maxReworkRounds: Math.min(MAX_REWORK_ROUNDS, Math.max(MIN_REWORK_ROUNDS, Math.round(next))),
                      }));
                    }}
                    style={{ width: 52, textAlign: "center" }}
                  />
                  <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                    {t("multiAgentReworkMaxSuffix", "rounds")}
                  </span>
                </div>
              </div>
            </div>

            {/* Card 3: Blocked handoff */}
            <div style={cardStyle("policy")} onClick={() => enabled && setSelectedPart("policy")}>
              <span style={{ fontSize: 12, fontWeight: 650, color: "var(--text)" }}>
                {t("multiAgentAskBranchTitle", "Blocked handoff")}
              </span>
              <Select
                size="sm"
                disabled={!enabled}
                aria-label={t("multiAgentAskBranchTitle", "Blocked handoff")}
                value={draft.askPolicy}
                onChange={(askPolicy) =>
                  setDraft((current) => ({ ...current, askPolicy: askPolicy as MultiAgentAskPolicy }))
                }
                options={[
                  { value: "relay", label: t("multiAgentAskRelay", "Ask me via dialog") },
                  { value: "lead-decide", label: t("multiAgentAskLeadDecide", "Let Lead AI decide") },
                ]}
              />
              <p style={{ margin: 0, fontSize: 11, lineHeight: 1.45, color: "var(--text-dim)" }}>
                {t("multiAgentAskBranchHint", "Shows options right above the composer when Worker needs input.")}
              </p>
            </div>
          </div>

          {error && (
            <div role="alert" style={{ marginTop: 10, fontSize: 12, color: "var(--danger)" }}>
              {error}
            </div>
          )}
        </div>
      </div>

      {/* Footer */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "10px 16px",
          borderTop: "1px solid var(--border)",
          background: "var(--bg-subtle)",
        }}
      >
        {onManageModels ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              onClose();
              onManageModels();
            }}
          >
            {t("multiAgentManageModels", "Manage Models directory")} ↗
          </Button>
        ) : (
          <span />
        )}
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Button onClick={onClose} disabled={saving}>
            {t("cancel", "Cancel")}
          </Button>
          <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
            {t("multiAgentApplyAndClose", "Apply & Close")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
