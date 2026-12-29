import { LatestRequestGate } from "@/lib/latest-request-gate";
import { JsonObjectField } from "./JsonObjectField";
import { Check as CheckIcon, Info } from "lucide-react";
import { Input } from "@/components/ui/Input";
import { ProviderModelDiscovery } from "./ProviderModelDiscovery";
import { THINKING_LEVELS, configuredThinkingLevels, type ThinkingLevel } from "@shared/thinking-levels";
import { useState, useEffect, useCallback, useRef } from "react";
import { Check, Field, NumInput, SecretTextInput, Select, SectionTitle, TextInput } from "../form-controls";
import { Select as UiSelect } from "@/components/ui/Select";
import { applyStrictOptionalPositiveInteger } from "@/lib/strict-integer";
import { useI18n } from "@/i18n";
import { type ModelEntry, type ProviderEntry } from "@/lib/models-config-state";
import { call } from "@/lib/api-client";
import type { ModelInfoFillResult } from "@contract/types";
import { Button } from "@/components/ui/Button";

/** Public database behind the "fill model info" action. */
const MODELS_DEV_URL = "https://models.dev";

type ModelFillState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "done"; result: ModelInfoFillResult }
  | { phase: "error"; message: string };

type ModelTestState =
  | { phase: "idle" }
  | { phase: "testing" }
  | { phase: "success"; latencyMs?: number; status?: number; responseText?: string }
  | { phase: "error"; message: string; latencyMs?: number; status?: number };

const API_OPTIONS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-vertex",
] as const;

export function ProviderDetail({
  builtinChat,
  typedWrite,
  name,
  provider,
  onChange,
  nameDraft,
  onNameChange,
  nameError,
  onDelete,
  onAddModel,
  onValidityChange,
}: {
  typedWrite?: boolean;
  builtinChat?: boolean;
  name: string;
  provider: ProviderEntry;
  onChange: (p: ProviderEntry) => void;
  nameDraft: string;
  onNameChange: (value: string) => void;
  nameError?: string;
  onDelete: () => void;
  onAddModel?: () => void;
  onValidityChange?: (valid: boolean) => void;
}) {
  const { t } = useI18n();
  const [section, setSection] = useState<"connection" | "advanced">("connection");
  const set = <K extends keyof ProviderEntry>(key: K, value: ProviderEntry[K]) =>
    onChange({ ...provider, [key]: value });
  return (
    <div className="custom-model-form">
      <div className="custom-model-heading">
        <div>
          <small>{t("modelCustomProvider", "Custom provider")}</small>
          <h3>{name}</h3>
        </div>
        <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
          {onAddModel && (
            <Button type="button" onClick={onAddModel} className="custom-model-secondary-action">
              {t("modelAddModelAction", "Add model")}
            </Button>
          )}
          <Button
            type="button"
            onClick={onDelete}
            variant="danger"
            style={{ minHeight: 32, padding: "0 10px", borderRadius: 5, fontSize: 12 }}
          >
            {t("delete", "Delete")}
          </Button>
        </div>
      </div>
      <div
        className="custom-model-tabs"
        role="group"
        aria-label={t("modelProviderSections", "Provider settings sections")}
      >
        <Button type="button" aria-pressed={section === "connection"} onClick={() => setSection("connection")}>
          {t("modelConnectionSection", "Connection & discovery")}
        </Button>
        <Button type="button" aria-pressed={section === "advanced"} onClick={() => setSection("advanced")}>
          {t("modelAdvancedSection", "Advanced")}
        </Button>
      </div>
      <div hidden={section !== "connection"}>
        <div className="custom-model-fields">
          <div className="custom-model-grid">
            <Field label={t("modelProviderName", "Provider name")}>
              <TextInput value={nameDraft} onChange={onNameChange} placeholder="provider-name" mono />
              {nameError && (
                <span role="alert" style={{ color: "var(--danger)", fontSize: 11 }}>
                  {nameError}
                </span>
              )}
            </Field>
            <Field label={t("modelApi", "API")}>
              <Select
                value={provider.api ?? ""}
                onChange={(value) => set("api", value || undefined)}
                options={[
                  {
                    value: "",
                    label: builtinChat
                      ? t("modelBuiltinApi", "Use built-in API")
                      : t("modelApiPerEntry", "Set API on each model"),
                  },
                  ...new Set([...API_OPTIONS, ...(provider.api ? [provider.api] : [])]),
                ]}
                required
              />
            </Field>
          </div>
          <Field label={t("modelBaseUrl", "Base URL")}>
            <TextInput
              value={provider.baseUrl ?? ""}
              onChange={(value) => set("baseUrl", value || undefined)}
              placeholder="https://api.example.com/v1"
              mono
            />
          </Field>
          <Field label={t("modelApiKey", "API Key")}>
            <SecretTextInput
              value={provider.apiKey ?? ""}
              onChange={(value) => set("apiKey", value || undefined)}
              placeholder={t("modelApiKeySourcePlaceholder", "$ENV_VAR_NAME, !shell-command, or literal key")}
              mono
            />
            <span className="custom-model-hint">
              {t(
                "modelApiKeySourceHint",
                "Use $ENV_VAR_NAME for an environment variable, or prefix a shell command with !.",
              )}
            </span>
          </Field>
          <ProviderModelDiscovery provider={provider} onChange={onChange} />
          <div className="custom-model-callout">
            {t("modelConnectionNextStep", "Save connection and model changes, then add the models you need.")}
          </div>
        </div>
      </div>
      <div hidden={section !== "advanced"}>
        <ProviderOverrides
          provider={provider}
          typedWrite={typedWrite}
          onValidityChange={onValidityChange}
          onChange={onChange}
        />
      </div>
    </div>
  );
}

export function ProviderOverrides({
  provider,
  typedWrite,
  onChange,
  onValidityChange,
}: {
  provider: ProviderEntry;
  typedWrite?: boolean;
  onChange: (provider: ProviderEntry) => void;
  onValidityChange?: (valid: boolean) => void;
}) {
  const { t } = useI18n();
  const [invalid, setInvalid] = useState<string[]>([]);
  useEffect(() => onValidityChange?.(invalid.length === 0), [invalid, onValidityChange]);
  function valid(key: string, ok: boolean) {
    setInvalid((previous) => (ok ? previous.filter((k) => k !== key) : [...new Set([...previous, key])]));
  }
  return (
    <>
      <ModelOverridesField
        value={provider.modelOverrides}
        onValidityChange={(ok) => valid("chat", ok)}
        onChange={(modelOverrides) => onChange({ ...provider, modelOverrides })}
      />
      {typedWrite && (
        <>
          <JsonObjectField
            label={t("modelImageOverrides", "Image model overrides by ID (JSON)")}
            value={provider.imageModelOverrides}
            onValidityChange={(ok) => valid("image", ok)}
            onChange={(imageModelOverrides) => onChange({ ...provider, imageModelOverrides })}
          />
          <JsonObjectField
            label={t("modelClassifierOverrides", "Decision model overrides by ID (JSON)")}
            value={provider.classifierModelOverrides}
            onValidityChange={(ok) => valid("classifier", ok)}
            onChange={(classifierModelOverrides) => onChange({ ...provider, classifierModelOverrides })}
          />
        </>
      )}
    </>
  );
}

const modelApis = {
  chat: API_OPTIONS,
  image: ["openrouter-images", "openrouter-chat-images", "pi-image"],
  classifier: [
    "typesafe-system-one",
    "cloudflare-workers-ai-system-one",
    "openai-decisions",
    "llama-cpp-classify",
    "pi-decision",
  ],
} as const;

export function ModelOverridesField(props: {
  value: ProviderEntry["modelOverrides"];
  onValidityChange?: (valid: boolean) => void;
  onChange: (value: ProviderEntry["modelOverrides"]) => void;
}) {
  const { t } = useI18n();
  return (
    <JsonObjectField
      {...props}
      label={t("modelProviderOverrides", "Chat model overrides by model ID (JSON)")}
      example={JSON.stringify({ "model-id": { samplingParams: { temperature: 0.2 } } }, null, 2)}
    />
  );
}

function thinkingLevelLabel(level: ThinkingLevel, t: (key: string, fallback: string) => string): string {
  switch (level) {
    case "off":
      return t("thinkingOff", "Off");
    case "minimal":
      return t("thinkingMinimal", "Minimal");
    case "low":
      return t("thinkingLow", "Low");
    case "medium":
      return t("thinkingMedium", "Medium");
    case "high":
      return t("thinkingHigh", "High");
    case "xhigh":
      return t("thinkingXHigh", "Extra high");
    case "max":
      return t("thinkingMax", "Maximum");
  }
}

function modelCostLabel(
  kind: "input" | "output" | "cacheRead" | "cacheWrite",
  t: (key: string, fallback: string) => string,
): string {
  switch (kind) {
    case "input":
      return t("modelCostInput", "input");
    case "output":
      return t("modelCostOutput", "output");
    case "cacheRead":
      return t("modelCostCacheRead", "cache read");
    case "cacheWrite":
      return t("modelCostCacheWrite", "cache write");
  }
}

function ThinkingLevelMapEditor({
  value,
  onChange,
  onValidityChange,
}: {
  value: Record<string, string | null> | undefined;
  onChange: (value: Record<string, string | null> | undefined) => void;
  onValidityChange: (valid: boolean) => void;
}) {
  const { t } = useI18n();
  const map = value ?? {};
  const setLevel = (level: ThinkingLevel, entry: string | null | "omit") => {
    const next = { ...map };
    if (entry === "omit") delete next[level];
    else next[level] = entry;
    onValidityChange(
      Object.values(next).every((value) => value === null || (typeof value === "string" && Boolean(value.trim()))),
    );
    onChange(Object.keys(next).length ? next : undefined);
  };
  return (
    <div>
      <div className="custom-thinking-preview" role="status">
        {t("modelThinkingAvailable", "Available with this mapping: {levels}").replace(
          "{levels}",
          configuredThinkingLevels(true, map)
            .map((level) => thinkingLevelLabel(level, t))
            .join(" · ") || t("modelThinkingNone", "No levels enabled"),
        )}
      </div>
      <details className="custom-thinking-help">
        <summary>{t("modelThinkingHelp", "How level mapping works")}</summary>
        <p>
          {t(
            "modelThinkingMapHint",
            "Maps a Pi reasoning level to the value sent to the provider. Mapping Minimal to max does not enable the Maximum option.",
          )}
        </p>
        <p>
          {t(
            "modelThinkingExtendedHint",
            "Extra high (xhigh) and Maximum (max) need an explicit custom value to appear in chat. Use only values supported by your provider; disabling a level hides it.",
          )}
        </p>
      </details>
      <table className="custom-thinking-table">
        <thead>
          <tr>
            <th scope="col">{t("modelThinkingLevelColumn", "Pi level")}</th>
            <th scope="col">{t("modelThinkingModeColumn", "Availability")}</th>
            <th scope="col">{t("modelThinkingValueColumn", "Provider value")}</th>
          </tr>
        </thead>
        <tbody>
          {THINKING_LEVELS.map((level) => {
            const raw = map[level];
            const mode = raw === undefined ? "default" : raw === null ? "disabled" : "custom";
            const extended = level === "xhigh" || level === "max";
            const label = thinkingLevelLabel(level, t);
            return (
              <tr key={level}>
                <td>{label}</td>
                <td>
                  <UiSelect
                    aria-label={t("modelThinkingModeLabel", "{level}: availability").replace("{level}", label)}
                    value={mode}
                    onChange={(value) =>
                      setLevel(
                        level,
                        value === "default"
                          ? "omit"
                          : value === "disabled"
                            ? null
                            : typeof raw === "string" && raw
                              ? raw
                              : level,
                      )
                    }
                    options={[
                      {
                        value: "default",
                        label: extended ? t("modelThinkingNotEnabled", "Not enabled") : t("modelDefault", "Default"),
                      },
                      { value: "disabled", label: t("modelDisabled", "Disabled") },
                      { value: "custom", label: t("modelCustom", "Custom") },
                    ]}
                  />
                </td>
                <td>
                  <Input
                    aria-label={t("modelThinkingProviderValue", "{level}: provider value").replace("{level}", label)}
                    value={
                      typeof raw === "string"
                        ? raw
                        : mode === "default" && !extended
                          ? t("modelDefaultProviderValue", "Provider default")
                          : ""
                    }
                    placeholder={mode === "custom" ? level : "—"}
                    disabled={mode !== "custom"}
                    aria-invalid={mode === "custom" && (typeof raw !== "string" || !raw.trim())}
                    onChange={(event) => setLevel(level, event.target.value)}
                    onBlur={(event) => setLevel(level, event.target.value.trim() || "omit")}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * DeepSeek reasoning-model compatibility profile, mirroring the core of Pi's
 * built-in deepseek provider entries (deepseek-flash / deepseek-v4-pro):
 * the thinking switch protocol, mandatory reasoning_content on replayed
 * assistant messages, the system (not developer) instruction role, and
 * DeepSeek's request shape. Pi only auto-detects these from a deepseek.com
 * base URL, so relays and custom endpoints need them applied explicitly.
 */
const DEEPSEEK_COMPAT = {
  thinkingFormat: "deepseek",
  requiresReasoningContentOnAssistantMessages: true,
  supportsDeveloperRole: false,
  supportsStore: false,
  maxTokensField: "max_tokens",
  supportsStrictMode: true,
} as const;

function hasDeepseekCompat(model: ModelEntry): boolean {
  return model.compat?.thinkingFormat === "deepseek";
}

function setDeepseekCompat(model: ModelEntry, enabled: boolean): ModelEntry {
  if (enabled) {
    return { ...model, compat: { ...(model.compat ?? {}), ...DEEPSEEK_COMPAT } };
  }
  if (!model.compat) return model;
  const rest = { ...model.compat };
  for (const key of Object.keys(DEEPSEEK_COMPAT)) delete rest[key];
  return { ...model, compat: Object.keys(rest).length ? rest : undefined };
}

export function ModelDetail({
  builtinChat,
  typedWrite,
  typedTest,
  providerName,
  provider,
  model,
  onChange,
  onDelete,
  isDefault = false,
  settingDefault = false,
  onSetDefault,
  defaultThinkingLevel = null,
  onDefaultThinkingLevelChange,
  onValidityChange,
}: {
  providerName: string;
  provider: ProviderEntry;
  model: ModelEntry;
  typedWrite?: boolean;
  typedTest?: boolean;
  builtinChat?: boolean;
  onChange: (m: ModelEntry) => void;
  onDelete: () => void;
  isDefault?: boolean;
  settingDefault?: boolean;
  onSetDefault?: () => void | Promise<void>;
  /** Persisted per-model default thinking level (Pi global settings), null when unset. */
  defaultThinkingLevel?: string | null;
  onDefaultThinkingLevelChange?: (level: string | null) => void | Promise<void>;
  onValidityChange?: (valid: boolean) => void;
}) {
  const { t } = useI18n();
  const kind = model.type === "image" || model.type === "classifier" ? model.type : "chat";
  const chat = kind === "chat";
  const [invalidFields, setInvalidFields] = useState<string[]>(() =>
    Object.values(model.thinkingLevelMap ?? {}).some(
      (value) => value !== null && (typeof value !== "string" || !value.trim()),
    )
      ? ["thinkingLevelMap"]
      : [],
  );
  useEffect(() => {
    onValidityChange?.(invalidFields.length === 0);
  }, [invalidFields, onValidityChange]);
  const validField = (key: string, valid: boolean) => {
    const next = valid ? invalidFields.filter((field) => field !== key) : [...new Set([...invalidFields, key])];
    setInvalidFields(next);
  };
  const [testGate] = useState(() => new LatestRequestGate());
  const [testState, setTestState] = useState<ModelTestState>({ phase: "idle" });
  const [fillState, setFillState] = useState<ModelFillState>({ phase: "idle" });
  const [defaultState, setDefaultState] = useState<{ phase: "idle" | "saving" | "error"; message?: string }>({
    phase: "idle",
  });
  const [thinkingLevelState, setThinkingLevelState] = useState<{
    phase: "idle" | "saving" | "error";
    message?: string;
  }>({ phase: "idle" });
  const fillSnapshot = useRef<ModelEntry | null>(null);
  const set = <K extends keyof ModelEntry>(k: K, v: ModelEntry[K]) => onChange({ ...model, [k]: v });
  const costVal = (k: keyof NonNullable<ModelEntry["cost"]>) =>
    model.cost?.[k] !== undefined ? String(model.cost[k]) : "";
  const setCost = (k: keyof NonNullable<ModelEntry["cost"]>, v: string) => {
    const n = parseFloat(v);
    // models.json requires all four cost keys whenever a cost object exists, so
    // editing one field materializes the complete object; a cleared field is 0.
    const previous = model.cost;
    const cost = {
      input: previous?.input ?? 0,
      output: previous?.output ?? 0,
      cacheRead: previous?.cacheRead ?? 0,
      cacheWrite: previous?.cacheWrite ?? 0,
      [k]: isNaN(n) ? 0 : n,
    };
    onChange({ ...model, cost });
  };
  const testSummary = (() => {
    if (testState.phase === "idle") return null;
    if (testState.phase === "testing") return t("modelTestingConnection", "Testing model connection…");
    const meta = [
      testState.latencyMs !== undefined ? `${testState.latencyMs}ms` : null,
      testState.status !== undefined ? `HTTP ${testState.status}` : null,
    ].filter(Boolean);
    if (testState.phase === "success") {
      return [t("modelConnectionConnected", "Connected"), ...meta, testState.responseText || null]
        .filter(Boolean)
        .join(" · ");
    }
    return [t("modelConnectionFailed", "Failed"), ...meta, testState.message].filter(Boolean).join(" · ");
  })();

  useEffect(() => {
    setTestState({ phase: "idle" });
    return () => {
      testGate.invalidate();
    };
  }, [providerName, provider, model, testGate]);

  useEffect(() => {
    setFillState({ phase: "idle" });
    setDefaultState({ phase: "idle" });
    setThinkingLevelState({ phase: "idle" });
    fillSnapshot.current = null;
  }, [providerName, provider.baseUrl, provider.api, provider.apiKey, model.id, model.api]);

  const handleTest = useCallback(async () => {
    if (!model.id.trim() || testState.phase === "testing") return;
    const generation = testGate.begin();
    setTestState({ phase: "testing" });
    try {
      const d = await call("modelsConfig.test", { providerName, provider, model });
      if (!testGate.isCurrent(generation)) return;
      if (!d.ok) {
        setTestState({
          phase: "error",
          message: d.error ?? t("modelConnectionFailed", "Failed"),
          latencyMs: d.latencyMs,
          status: d.status,
        });
        return;
      }
      setTestState({
        phase: "success",
        latencyMs: d.latencyMs,
        status: d.status,
        responseText: d.responseText,
      });
    } catch (e) {
      if (testGate.isCurrent(generation))
        setTestState({ phase: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [model, provider, providerName, t, testState.phase, testGate]);

  const savingDefault = defaultState.phase === "saving" || settingDefault;
  const handleSetDefault = useCallback(async () => {
    if (!model.id.trim() || isDefault || savingDefault) return;
    setDefaultState({ phase: "saving" });
    try {
      await onSetDefault?.();
      setDefaultState({ phase: "idle" });
    } catch (e) {
      setDefaultState({ phase: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [isDefault, model.id, onSetDefault, savingDefault]);

  const savingThinkingLevel = thinkingLevelState.phase === "saving";
  const handleThinkingLevelDefaultChange = useCallback(
    async (level: string | null) => {
      if (!model.id.trim() || savingThinkingLevel) return;
      setThinkingLevelState({ phase: "saving" });
      try {
        await onDefaultThinkingLevelChange?.(level);
        setThinkingLevelState({ phase: "idle" });
      } catch (e) {
        setThinkingLevelState({ phase: "error", message: e instanceof Error ? e.message : String(e) });
      }
    },
    [model.id, onDefaultThinkingLevelChange, savingThinkingLevel],
  );

  const handleFillInfo = useCallback(async () => {
    if (!model.id.trim() || fillState.phase === "loading") return;
    setFillState({ phase: "loading" });
    try {
      const result = await call("modelsConfig.fillModelInfo", { modelId: model.id, providerName, provider, model });
      if (!result.ok) {
        setFillState({
          phase: "error",
          message: result.error ?? t("modelFillInfoFailed", "Failed to fetch model info."),
        });
        return;
      }
      const filled = result.filled ?? [];
      if (filled.length > 0 && result.fields) {
        fillSnapshot.current = model;
        onChange({ ...model, ...result.fields });
      }
      setFillState({ phase: "done", result });
    } catch (e) {
      setFillState({ phase: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [fillState.phase, model, onChange, provider, providerName, t]);

  const handleUndoFill = useCallback(() => {
    if (fillSnapshot.current) onChange(fillSnapshot.current);
    fillSnapshot.current = null;
    setFillState({ phase: "idle" });
  }, [onChange]);

  const fillStatus = (() => {
    if (fillState.phase !== "done") return null;
    const result = fillState.result;
    const filledCount = result.filled?.length ?? 0;
    const source = result.source;
    const sourceLabel = source?.kind === "builtin" ? t("modelFillInfoSourceBuiltin", "Built-in catalog") : "models.dev";
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
          fontSize: 11,
          color: "var(--text-muted)",
        }}
      >
        <span>
          {filledCount > 0
            ? t("modelFillInfoFilledCount", "Filled {count} fields").replace("{count}", String(filledCount))
            : t("modelFillInfoUpToDate", "Model info already matches the source")}
        </span>
        {source?.priceProviderName && (
          <span>
            ·{" "}
            {t("modelFillInfoPriceFrom", "pricing matched by Base URL: {provider}").replace(
              "{provider}",
              source.priceProviderName,
            )}
          </span>
        )}
        {source && source.matchedBy === "global" && !source.priceProviderName && (
          <span>
            ·{" "}
            {t("modelFillInfoGlobalMatch", "matched by model ID: {provider}").replace(
              "{provider}",
              source.providerName,
            )}
          </span>
        )}
        <span style={{ color: "var(--text-dim)" }}>
          {t("modelFillInfoSourceLabel", "Source: {source}").replace("{source}", sourceLabel)}
          {result.stale ? ` ${t("modelFillInfoStaleCache", "(offline cache)")}` : ""}
        </span>
        {source?.kind === "models-dev" && (
          <Button
            type="button"
            onClick={() => void window.piBridge?.openExternal(MODELS_DEV_URL)}
            title={t("modelFillInfoOpenSource", "Open models.dev")}
            aria-label={t("modelFillInfoOpenSource", "Open models.dev")}
            variant="link"
            style={{ padding: 0, fontSize: 11, textDecoration: "underline" }}
          >
            ↗
          </Button>
        )}
        {filledCount > 0 && fillSnapshot.current && (
          <Button
            type="button"
            onClick={handleUndoFill}
            variant="ghost"
            style={{ padding: "0 2px", fontSize: 11, textDecoration: "underline", borderRadius: 3 }}
          >
            {t("modelFillInfoUndo", "Undo")}
          </Button>
        )}
      </div>
    );
  })();

  return (
    <div className="custom-model-form">
      <div className="custom-model-heading">
        <div>
          <small>{providerName}</small>
          <h3>{model.name || model.id || t("modelNewModel", "new model")}</h3>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {testSummary && (
            <span
              title={testSummary}
              style={{
                maxWidth: 260,
                height: 24,
                padding: "0 8px",
                border: `1px solid ${testState.phase === "error" ? "var(--danger-border)" : testState.phase === "success" ? "var(--success-border)" : "var(--border)"}`,
                borderRadius: 4,
                background:
                  testState.phase === "error"
                    ? "var(--danger-soft)"
                    : testState.phase === "success"
                      ? "var(--success-soft)"
                      : "var(--bg-hover)",
                color:
                  testState.phase === "error"
                    ? "var(--danger)"
                    : testState.phase === "success"
                      ? "var(--success)"
                      : "var(--text-muted)",
                fontSize: 11,
                display: "inline-flex",
                alignItems: "center",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                boxSizing: "border-box",
              }}
            >
              {testSummary}
            </span>
          )}
          <Button
            type="button"
            onClick={handleTest}
            disabled={
              !model.id.trim() ||
              testState.phase === "testing" ||
              (!chat && (!typedTest || (kind === "classifier" && !model.contextWindow)))
            }
            title={t("modelTestConnection", "Test model connection")}
            style={{
              height: 32,
              padding: "0 10px",
              borderRadius: 4,
              fontSize: 12,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              boxSizing: "border-box",
              gap: 5,
              ...(testState.phase === "success"
                ? { background: "var(--success)", borderColor: "var(--success)", color: "var(--on-accent)" }
                : {}),
            }}
          >
            {testState.phase === "success" && <CheckIcon size={11} strokeWidth={3} />}
            {testState.phase === "testing"
              ? t("testingConnection", "Testing…")
              : testState.phase === "success"
                ? "OK"
                : t("modelTest", "Test")}
          </Button>
          {defaultState.phase === "error" && (
            <span
              title={defaultState.message}
              style={{
                maxWidth: 260,
                height: 24,
                padding: "0 8px",
                border: "1px solid var(--danger-border)",
                borderRadius: 4,
                background: "var(--danger-soft)",
                color: "var(--danger)",
                fontSize: 11,
                display: "inline-flex",
                alignItems: "center",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                boxSizing: "border-box",
              }}
            >
              {defaultState.message || t("modelSetDefaultFailed", "Failed to set the default model.")}
            </span>
          )}
          <Button
            type="button"
            onClick={handleSetDefault}
            disabled={isDefault || !model.id.trim() || savingDefault}
            title={t("modelSetAsDefaultHint", "New conversations start with this model")}
            style={{
              height: 32,
              padding: "0 10px",
              borderRadius: 4,
              fontSize: 12,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 5,
              boxSizing: "border-box",
            }}
          >
            {savingDefault
              ? t("modelSetDefaultSaving", "Setting…")
              : isDefault
                ? t("modelCurrentDefault", "Default")
                : t("modelSetAsDefault", "Set as default")}
          </Button>
          <Button
            type="button"
            onClick={onDelete}
            variant="danger"
            style={{ height: 32, padding: "0 10px", borderRadius: 4, fontSize: 12, boxSizing: "border-box" }}
          >
            {t("modelRemove", "Remove")}
          </Button>
        </div>
      </div>

      <div className="custom-model-fields">
        {typedWrite && (
          <Field label={t("modelKind", "Model type")}>
            <Select
              required
              value={kind}
              options={[
                { value: "chat", label: t("modelChatKind", "Chat") },
                { value: "classifier", label: t("modelDecision", "Decision") },
                { value: "image", label: t("modelImageGeneration", "Image generation") },
              ]}
              onChange={(next) => {
                const type = next as keyof typeof modelApis;
                if (type === kind) return;
                onChange({ ...model, type, api: type === "chat" ? undefined : modelApis[type][0] });
              }}
            />
          </Field>
        )}
        {!chat && (
          <p className="custom-model-hint">
            {t("modelTypedUsage", "Testing makes a billable request. Shared CLI profiles require Pi 1.11.0 or newer.")}
          </p>
        )}
        <Field label={t("modelId", "ID *")}>
          <TextInput value={model.id} onChange={(v) => set("id", v)} placeholder="model-id" mono />
        </Field>
        <div className="custom-model-grid">
          <Field label={t("modelName", "Name")}>
            <TextInput
              value={model.name ?? ""}
              onChange={(v) => set("name", v || undefined)}
              placeholder={t("modelDisplayName", "Display name")}
            />
          </Field>
          <Field label={t("modelApiOverride", "API override")}>
            <Select
              value={model.api ?? ""}
              onChange={(v) => set("api", v || undefined)}
              required
              options={[
                {
                  value: "",
                  label:
                    chat && provider.api
                      ? t("modelInheritApi", "Use provider API ({api})").replace("{api}", provider.api)
                      : chat
                        ? builtinChat
                          ? t("modelBuiltinApi", "Use built-in API")
                          : t("modelApiRequired", "Specify an API for this model.")
                        : t("modelApiReplace", "Inherit only when replacing a model of the same type and ID"),
                },
                ...new Set([...modelApis[kind], ...(model.api ? [model.api] : [])]),
              ]}
            />
          </Field>
        </div>
      </div>

      {!chat && (
        <Field label={t("modelEndpointOverride", "Model endpoint override")}>
          <TextInput
            value={model.baseUrl ?? ""}
            placeholder={provider.baseUrl ?? "https://…"}
            onChange={(v) => set("baseUrl", v || undefined)}
            mono
          />
        </Field>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <Button
          type="button"
          onClick={() => void handleFillInfo()}
          disabled={!model.id.trim() || fillState.phase === "loading"}
          title={t(
            "modelFillInfoHint",
            "Fills context window, max output tokens, and pricing from the models.dev database.",
          )}
          style={{
            display: "inline-flex",
            alignItems: "center",
            alignSelf: "flex-start",
            gap: 6,
            minHeight: 30,
            padding: "0 12px",
            borderRadius: 4,
            fontSize: 12,
          }}
        >
          <Info size={12} />
          {fillState.phase === "loading"
            ? t("modelFillInfoLoading", "Querying models.dev…")
            : t("modelFillInfo", "Fill model info")}
        </Button>
        {fillStatus}
        {fillState.phase === "error" && (
          <span style={{ fontSize: 11, color: "var(--danger)", lineHeight: 1.5, overflowWrap: "anywhere" }}>
            {fillState.message}
          </span>
        )}
      </div>

      <div style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
        {chat && (
          <Check
            label={t("modelReasoning", "Reasoning / thinking")}
            checked={model.reasoning ?? false}
            onChange={(v) => set("reasoning", v || undefined)}
          />
        )}
        <Check
          label={t("modelImageInput", "Image input")}
          checked={model.input?.includes("image") ?? false}
          onChange={(v) => set("input", v ? ["text", "image"] : undefined)}
        />
      </div>

      {chat && model.reasoning && (
        <>
          {((model.api ?? provider.api ?? "openai-completions") === "openai-completions" ||
            hasDeepseekCompat(model)) && (
            <div>
              <Check
                label={t("modelDeepSeekCompat", "DeepSeek compatibility")}
                checked={hasDeepseekCompat(model)}
                onChange={(v) => onChange(setDeepseekCompat(model, v))}
              />
              <div
                style={{
                  fontSize: 11,
                  lineHeight: 1.5,
                  color: "var(--text-dim)",
                  marginTop: 2,
                  maxWidth: 520,
                }}
              >
                {t(
                  "modelDeepSeekCompatHint",
                  "Sends DeepSeek's request protocol: the thinking switch, the system (not developer) role, and reasoning_content on replayed assistant messages. Enable for DeepSeek models behind a relay or custom endpoint.",
                )}
              </div>
            </div>
          )}
          <div>
            <Field label={t("modelDefaultThinkingLevel", "Default thinking level")}>
              <Select
                value={defaultThinkingLevel ?? ""}
                onChange={(v) => void handleThinkingLevelDefaultChange(v || null)}
                options={THINKING_LEVELS}
                labels={Object.fromEntries(THINKING_LEVELS.map((level) => [level, thinkingLevelLabel(level, t)]))}
                emptyLabel={t("modelDefaultThinkingLevelAuto", "Auto (global default)")}
                disabled={!model.id.trim() || savingThinkingLevel}
              />
            </Field>
            <div
              style={{
                fontSize: 11,
                lineHeight: 1.5,
                color: "var(--text-dim)",
                marginTop: 2,
                maxWidth: 520,
              }}
            >
              {t(
                "modelDefaultThinkingLevelHint",
                "New conversations on this model resolve the composer's Auto level to this value, and switching to this model mid-session applies it too.",
              )}
            </div>
            {thinkingLevelState.phase === "error" && (
              <span style={{ fontSize: 11, color: "var(--danger)", lineHeight: 1.5, overflowWrap: "anywhere" }}>
                {thinkingLevelState.message ||
                  t("modelDefaultThinkingLevelFailed", "Failed to set the default thinking level.")}
              </span>
            )}
          </div>
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
              <SectionTitle>{t("modelThinkingLevelMap", "Thinking level map")}</SectionTitle>
              {model.thinkingLevelMap && (
                <Button
                  type="button"
                  onClick={() => {
                    set("thinkingLevelMap", undefined);
                    validField("thinkingLevelMap", true);
                  }}
                  style={{ minHeight: 32, fontSize: 12, padding: "0 9px", borderRadius: 4 }}
                >
                  {t("modelClearAll", "Clear all")}
                </Button>
              )}
            </div>
            <ThinkingLevelMapEditor
              value={model.thinkingLevelMap}
              onChange={(v) => set("thinkingLevelMap", v)}
              onValidityChange={(valid) => validField("thinkingLevelMap", valid)}
            />
          </div>
        </>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        {kind !== "image" && (
          <Field label={t("modelContextWindow", "Context window (tokens)") + (kind === "classifier" ? " *" : "")}>
            <NumInput
              value={model.contextWindow !== undefined ? String(model.contextWindow) : ""}
              onChange={(value) => set("contextWindow", applyStrictOptionalPositiveInteger(model.contextWindow, value))}
              placeholder="128000"
            />
          </Field>
        )}
        {chat && (
          <Field label={t("modelMaxOutputTokens", "Max output tokens")}>
            <NumInput
              value={model.maxTokens !== undefined ? String(model.maxTokens) : ""}
              onChange={(value) => set("maxTokens", applyStrictOptionalPositiveInteger(model.maxTokens, value))}
              placeholder="16384"
            />
          </Field>
        )}
        {kind === "image" && (
          <Check
            label={t("modelTextOutput", "Also return text")}
            checked={model.output?.includes("text") ?? false}
            onChange={(v) => set("output", v ? ["image", "text"] : ["image"])}
          />
        )}
      </div>

      <details className="custom-model-disclosure">
        <summary>{t("modelCostAndAdvanced", "Pricing & advanced parameters")}</summary>
        <div>
          <div>
            <SectionTitle>{t("modelCostPerMillion", "Cost (per million tokens)")}</SectionTitle>
            <div style={{ marginTop: 8, display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 8 }}>
              {(["input", "output", "cacheRead", "cacheWrite"] as const).map((k) => (
                <Field key={k} label={modelCostLabel(k, t)}>
                  <NumInput value={costVal(k)} onChange={(v) => setCost(k, v)} placeholder="0" />
                </Field>
              ))}
            </div>
          </div>
          <SectionTitle>{t("modelAdvancedParameters", "Advanced model parameters")}</SectionTitle>
          {chat && (
            <>
              <JsonObjectField
                label={t("modelSamplingParams", "Sampling parameters (JSON)")}
                example={JSON.stringify({ temperature: 0.2, top_p: 0.9 }, null, 2)}
                value={model.samplingParams}
                onValidityChange={(valid) => validField("samplingParams", valid)}
                onChange={(value) => set("samplingParams", value)}
              />
              <JsonObjectField
                label={t("modelSamplingByThinking", "Sampling parameters by thinking level (JSON)")}
                example={JSON.stringify({ high: { temperature: 0.2 }, low: { temperature: 0.7 } }, null, 2)}
                value={model.samplingParamsByThinkingLevel as Record<string, unknown> | undefined}
                onValidityChange={(valid) => validField("samplingParamsByThinkingLevel", valid)}
                onChange={(value) => set("samplingParamsByThinkingLevel", value)}
              />
            </>
          )}
          <JsonObjectField
            label={t("modelInputLimits", "Image and request input limits (JSON)")}
            example={JSON.stringify({ images: { resize: { maxWidth: 2000, maxHeight: 2000 } } }, null, 2)}
            value={model.inputLimits as Record<string, unknown> | undefined}
            onValidityChange={(valid) => validField("inputLimits", valid)}
            onChange={(value) => set("inputLimits", value)}
          />
        </div>
      </details>
    </div>
  );
}
