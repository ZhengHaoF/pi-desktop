import { useCallback, useEffect, useMemo, useState } from "react";
import { call } from "@/lib/api-client";
import { useI18n } from "@/i18n";
import { AUTO_ROUTING_PROVIDER } from "@contract/model-settings";
import type { ModelInfo } from "@contract/types";
import type { ExternalAgentModelTarget } from "@contract/external-agent";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Select";
import { Switch } from "@/components/ui/Switch";

const MODEL_SEPARATOR = "\u0000";

function encodeModel(model: ExternalAgentModelTarget): string {
  return `${model.provider}${MODEL_SEPARATOR}${model.modelId}`;
}

function decodeModel(value: string): ExternalAgentModelTarget | null {
  const index = value.indexOf(MODEL_SEPARATOR);
  if (index <= 0) return null;
  const provider = value.slice(0, index);
  const modelId = value.slice(index + MODEL_SEPARATOR.length);
  if (!provider || !modelId) return null;
  return { provider, modelId };
}

function modelLabel(model: ModelInfo): string {
  const name = model.name && model.name !== model.id ? model.name : model.id;
  return `${name} — ${model.provider}/${model.id}`;
}

/**
 * Settings → External Agents → model error fallback. External-agent only:
 * a `pi_delegate_*` task that exhausts Pi's auto-retries may continue in the
 * SAME session on a configured physical model. Saving this section never
 * restarts the loopback MCP server (the Host only reconciles enabled/port).
 */
export function ExternalAgentFallbackCard() {
  const { t } = useI18n();
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [modelValue, setModelValue] = useState("");
  const [savedEnabled, setSavedEnabled] = useState(false);
  const [savedModelValue, setSavedModelValue] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let disposed = false;
    setLoading(true);
    void Promise.all([call("externalAgent.snapshot"), call("models.list")])
      .then(([snapshot, catalog]) => {
        if (disposed) return;
        const fallbackEnabled = snapshot.fallbackEnabled === true;
        const configured = snapshot.fallbackModel ?? null;
        const configuredValue = configured ? encodeModel(configured) : "";
        setModels(
          [...(catalog.models ?? [])]
            .filter((model) => model.virtual !== true && model.provider !== AUTO_ROUTING_PROVIDER)
            .sort(
              (left, right) =>
                left.provider.localeCompare(right.provider) ||
                (left.name || left.id).localeCompare(right.name || right.id) ||
                left.id.localeCompare(right.id),
            ),
        );
        setEnabled(fallbackEnabled);
        setSavedEnabled(fallbackEnabled);
        setModelValue(configuredValue);
        setSavedModelValue(configuredValue);
        setError("");
      })
      .catch((err: unknown) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const options = useMemo(() => {
    const entries = models.map((model) => ({
      value: encodeModel({ provider: model.provider, modelId: model.id }),
      label: modelLabel(model),
    }));
    const configured = decodeModel(modelValue);
    if (configured && !entries.some((entry) => entry.value === modelValue)) {
      entries.unshift({
        value: modelValue,
        label: `${configured.provider}/${configured.modelId} (${t("externalAgentFallbackModelUnavailable", "unavailable")})`,
      });
    }
    return [{ value: "", label: t("externalAgentFallbackModelPlaceholder", "Select a fallback model") }, ...entries];
  }, [models, modelValue, t]);

  const dirty = enabled !== savedEnabled || modelValue !== savedModelValue;

  const save = useCallback(async () => {
    const target = decodeModel(modelValue);
    if (enabled && !target) {
      setError(t("externalAgentFallbackModelRequired", "Choose a fallback model before enabling fallback."));
      return;
    }
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      await call("externalAgent.setConfig", { fallbackEnabled: enabled, fallbackModel: target });
      setSavedEnabled(enabled);
      setSavedModelValue(modelValue);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [enabled, modelValue, t]);

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "grid", gap: 3, minWidth: 220 }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text)" }}>
            {t("externalAgentFallbackEnable", "Enable model fallback")}
          </span>
          <span style={{ fontSize: 11.5, lineHeight: 1.5, color: "var(--text-dim)" }}>
            {t(
              "externalAgentFallbackEnableDesc",
              "Only for External Agent pi_delegate tasks, after automatic retries fail.",
            )}
          </span>
        </div>
        <Switch
          checked={enabled}
          loading={loading || saving}
          disabled={loading}
          onChange={(next) => {
            setSaved(false);
            setError("");
            setEnabled(next);
          }}
          aria-label={
            enabled
              ? t("externalAgentFallbackDisableAria", "Disable automatic model fallback")
              : t("externalAgentFallbackEnableAria", "Enable automatic model fallback")
          }
        />
      </div>

      <label style={{ display: "grid", gap: 6, fontSize: 12, color: "var(--text-muted)" }}>
        <span>{t("externalAgentFallbackModel", "Fallback model")}</span>
        <Select
          value={modelValue}
          onChange={(value) => {
            setSaved(false);
            setError("");
            setModelValue(value);
          }}
          options={options}
          searchable
          searchPlaceholder={t("externalAgentFallbackModelSearch", "Search models…")}
          emptySearchText={t("externalAgentFallbackModelNoMatch", "No matching models")}
          disabled={loading}
        />
      </label>

      <p style={{ margin: 0, fontSize: 11.5, lineHeight: 1.6, color: "var(--text-dim)" }}>
        {t(
          "externalAgentFallbackHint",
          "The same session continues on the fallback model without redoing completed steps; at most one fallback per task. Auth, policy, loop-guard and non-retryable quota errors never fall back. Changing this setting never restarts the MCP server.",
        )}
      </p>

      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <Button
          type="button"
          variant="primary"
          size="lg"
          disabled={!dirty || saving || loading}
          onClick={() => void save()}
        >
          {t("externalAgentFallbackSave", "Save fallback settings")}
        </Button>
        {saved && !error && (
          <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{t("externalAgentFallbackSaved", "Saved")}</span>
        )}
      </div>

      {error ? (
        <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--danger)" }}>
          {error}
        </p>
      ) : null}
      {!loading && models.length === 0 && !error ? (
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-dim)" }}>
          {t("externalAgentFallbackModelsEmpty", "No physical chat models are configured.")}
        </p>
      ) : null}
    </div>
  );
}
