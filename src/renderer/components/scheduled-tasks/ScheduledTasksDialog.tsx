import { useEffect, useState } from "react";
import type { ModelInfo } from "@contract/types";
import { useI18n } from "@/i18n";
import { listModels } from "@/lib/api-client";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Dialog } from "@/components/ui/Dialog";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import {
  useScheduledTasks,
  type ScheduledTaskCadence,
  type ScheduledTaskDraft,
  type ScheduledTaskModelSelection,
  type ScheduledTaskView,
} from "./scheduled-tasks-store";

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0];
const DEFAULT_MODEL_VALUE = "";
const MODEL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

type ModelCatalogState = {
  status: "loading" | "ready" | "error";
  models: readonly ModelInfo[];
  defaultModel: ScheduledTaskModelSelection | null;
};

type CadenceKind = ScheduledTaskCadence["kind"];

function defaultCadence(): ScheduledTaskCadence {
  return { kind: "daily", hour: 9, minute: 0 };
}

function toTimeInput(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function fromTimeInput(value: string, fallbackHour: number, fallbackMinute: number): [number, number] {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return [fallbackHour, fallbackMinute];
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || hour > 23 || minute > 59) return [fallbackHour, fallbackMinute];
  return [hour, minute];
}

function formatTimestamp(value: number, language: string): string {
  try {
    return new Intl.DateTimeFormat(language, { dateStyle: "short", timeStyle: "short" }).format(new Date(value));
  } catch {
    return new Date(value).toISOString();
  }
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function catalogHasModel(models: readonly ModelInfo[], selection: ScheduledTaskModelSelection): boolean {
  return models.some((model) => model.provider === selection.provider && model.id === selection.modelId);
}

function formatModel(models: readonly ModelInfo[], selection: ScheduledTaskModelSelection): string {
  const entry = models.find((model) => model.provider === selection.provider && model.id === selection.modelId);
  return entry ? `${entry.name} · ${entry.provider}` : `${selection.provider}/${selection.modelId}`;
}

function encodeModelSelection(selection: ScheduledTaskModelSelection): string {
  return JSON.stringify([selection.provider, selection.modelId]);
}

function decodeModelSelection(value: string): ScheduledTaskModelSelection | null {
  if (value === DEFAULT_MODEL_VALUE) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return null;
    if (!parsed[0] || !parsed[1]) return null;
    return { provider: parsed[0], modelId: parsed[1] };
  } catch {
    return null;
  }
}

function useScheduledTaskModels(open: boolean, cwd: string): ModelCatalogState {
  const [catalog, setCatalog] = useState<ModelCatalogState>({
    status: "loading",
    models: [],
    defaultModel: null,
  });
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCatalog({ status: "loading", models: [], defaultModel: null });
    void listModels(cwd || undefined)
      .then((result) => {
        if (cancelled) return;
        const models = [...(result.models ?? [])].sort(
          (left, right) =>
            MODEL_COLLATOR.compare(left.provider, right.provider) ||
            MODEL_COLLATOR.compare(left.name || left.id, right.name || right.id) ||
            MODEL_COLLATOR.compare(left.id, right.id),
        );
        setCatalog({ status: "ready", models, defaultModel: result.defaultModel ?? null });
      })
      .catch(() => {
        if (!cancelled) setCatalog({ status: "error", models: [], defaultModel: null });
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, open]);
  return catalog;
}

export function ScheduledTasksDialog({
  projectId,
  projectName,
  projectPath,
  open,
  onClose,
}: {
  projectId: string;
  projectName: string;
  /** Where the task's conversations will run; shown so the scope is unambiguous. */
  projectPath: string;
  open: boolean;
  onClose: () => void;
}) {
  const { language, t } = useI18n();
  const { tasks, loading, error, upsert, remove, setEnabled, runNow } = useScheduledTasks(projectId, projectPath);
  const modelCatalog = useScheduledTaskModels(open, projectPath);
  const [editing, setEditing] = useState<ScheduledTaskDraft | null>(null);

  // Leaving the dialog must not carry a half-filled draft into the next project.
  useEffect(() => {
    if (!open) setEditing(null);
  }, [open]);

  const cadenceLabel = (cadence: ScheduledTaskCadence): string => {
    switch (cadence.kind) {
      case "daily":
        return t("scheduledCadenceDailyAt", "Every day at {time}").replace(
          "{time}",
          toTimeInput(cadence.hour, cadence.minute),
        );
      case "weekly":
        return t("scheduledCadenceWeeklyAt", "Every {weekday} at {time}")
          .replace("{weekday}", weekdayLabel(cadence.weekday, t))
          .replace("{time}", toTimeInput(cadence.hour, cadence.minute));
      case "every-hours":
        return t("scheduledCadenceEveryHours", "Every {count} hours").replace("{count}", String(cadence.hours));
    }
  };

  const formatCatalogModel = (selection: ScheduledTaskModelSelection) => formatModel(modelCatalog.models, selection);
  const defaultModelLabel = modelCatalog.defaultModel
    ? catalogHasModel(modelCatalog.models, modelCatalog.defaultModel)
      ? t("scheduledTaskModelDefaultNamed", "Default · {name}").replace(
          "{name}",
          formatCatalogModel(modelCatalog.defaultModel),
        )
      : t("scheduledTaskModelDefault", "Default model")
    : t("scheduledTaskModelDefault", "Default model");
  const taskModelLabel = (selection?: ScheduledTaskModelSelection | null) =>
    selection ? formatCatalogModel(selection) : defaultModelLabel;

  return (
    <Dialog open={open} onClose={onClose} ariaLabelledBy="scheduled-tasks-title" width={620} style={{ padding: 18 }}>
      <div style={{ display: "grid", gap: 14 }}>
        <div>
          <div id="scheduled-tasks-title" style={{ color: "var(--text)", fontSize: 14, fontWeight: 650 }}>
            {t("scheduledTasksTitle", "Scheduled tasks · {name}").replace("{name}", projectName)}
          </div>
          <div style={{ marginTop: 4, color: "var(--text-dim)", fontSize: 12, lineHeight: 1.6 }}>
            {t(
              "scheduledTasksDescription",
              "At the scheduled time the Agent starts a new conversation in {path} and works on the prompt. Tasks only run while Pi Desktop is open, and missed times are skipped rather than caught up.",
            ).replace("{path}", projectPath)}
          </div>
        </div>

        {error && (
          <div role="alert" style={errorStyle}>
            {error}
          </div>
        )}

        {loading ? (
          <div style={emptyStyle}>{t("scheduledTasksLoading", "Loading scheduled tasks…")}</div>
        ) : tasks.length === 0 ? (
          <div style={emptyStyle}>{t("scheduledTasksEmpty", "No scheduled tasks for this project yet.")}</div>
        ) : (
          <div style={{ display: "grid", gap: 8 }}>
            {tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                language={language}
                cadenceLabel={cadenceLabel(task.cadence)}
                modelLabel={taskModelLabel(task.model)}
                onToggle={() => void setEnabled(task.id, !task.enabled)}
                onRunNow={() => void runNow(task.id)}
                onEdit={() =>
                  setEditing({
                    id: task.id,
                    name: task.name,
                    prompt: task.prompt,
                    cadence: task.cadence,
                    model: task.model ?? null,
                    enabled: task.enabled,
                  })
                }
                onRemove={() => void remove(task.id)}
              />
            ))}
          </div>
        )}

        <div>
          <Button
            variant="primary"
            size="lg"
            onClick={() => setEditing({ name: "", prompt: "", cadence: defaultCadence(), model: null, enabled: true })}
          >
            {t("scheduledTasksAdd", "New scheduled task")}
          </Button>
        </div>
      </div>
      {editing && (
        <TaskFormDialog
          draft={editing}
          modelCatalog={modelCatalog}
          defaultModelLabel={defaultModelLabel}
          formatModel={formatCatalogModel}
          onChange={setEditing}
          onCancel={() => setEditing(null)}
          onSave={() => {
            void upsert(editing);
            setEditing(null);
          }}
        />
      )}
    </Dialog>
  );
}

function weekdayLabel(weekday: number, t: (key: string, fallback: string) => string): string {
  switch (weekday) {
    case 1:
      return t("scheduledWeekdayMon", "Monday");
    case 2:
      return t("scheduledWeekdayTue", "Tuesday");
    case 3:
      return t("scheduledWeekdayWed", "Wednesday");
    case 4:
      return t("scheduledWeekdayThu", "Thursday");
    case 5:
      return t("scheduledWeekdayFri", "Friday");
    case 6:
      return t("scheduledWeekdaySat", "Saturday");
    default:
      return t("scheduledWeekdaySun", "Sunday");
  }
}

function TaskRow({
  task,
  language,
  cadenceLabel,
  modelLabel,
  onToggle,
  onRunNow,
  onEdit,
  onRemove,
}: {
  task: ScheduledTaskView;
  language: string;
  cadenceLabel: string;
  modelLabel: string;
  onToggle: () => void;
  onRunNow: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const lastRun = task.lastRun;
  return (
    <div
      style={{
        display: "grid",
        gap: 8,
        padding: "10px 12px",
        border: "1px solid var(--border)",
        borderRadius: 8,
        background: "var(--bg)",
        opacity: task.enabled ? 1 : 0.72,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
        <Checkbox
          checked={task.enabled}
          onChange={onToggle}
          aria-label={t("scheduledTaskToggle", "Enable {name}").replace("{name}", task.name)}
        />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: "var(--text)", fontSize: 12, fontWeight: 600 }}>{task.name}</div>
          <div style={{ marginTop: 2, color: "var(--text-dim)", fontSize: 11 }}>
            {cadenceLabel} · {modelLabel}
          </div>
        </div>
        <div style={nextRunStyle}>
          {task.enabled && task.nextRunAt !== null
            ? t("scheduledTaskNextRun", "Next {time}").replace("{time}", formatTimestamp(task.nextRunAt, language))
            : t("scheduledTaskPaused", "Paused")}
        </div>
      </div>

      <div style={{ color: "var(--text-muted)", fontSize: 11, lineHeight: 1.55 }}>{truncate(task.prompt, 160)}</div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <RunBadge lastRun={lastRun} language={language} />
        <div style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
          <Button size="sm" onClick={onRunNow} disabled={!task.enabled}>
            {t("scheduledTaskRunNow", "Run now")}
          </Button>
          <Button size="sm" onClick={onEdit}>
            {t("scheduledTaskEdit", "Edit")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onRemove}>
            {t("delete", "Delete")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function RunBadge({ lastRun, language }: { lastRun?: ScheduledTaskView["lastRun"]; language: string }) {
  const { t } = useI18n();
  if (!lastRun) {
    return (
      <span style={{ ...badgeStyle, color: "var(--text-dim)" }}>{t("scheduledTaskNeverRun", "Has not run yet")}</span>
    );
  }
  const failed = lastRun.outcome === "failed";
  return (
    <span
      style={{
        ...badgeStyle,
        color: failed ? "var(--danger)" : lastRun.outcome === "skipped" ? "var(--warning)" : "var(--text-muted)",
        borderColor: failed
          ? "color-mix(in srgb, var(--danger) 45%, transparent)"
          : "color-mix(in srgb, var(--border) 100%, transparent)",
      }}
      title={lastRun.error}
    >
      {failed
        ? t("scheduledTaskLastFailed", "Last run failed · {time}").replace(
            "{time}",
            formatTimestamp(lastRun.at, language),
          )
        : lastRun.outcome === "skipped"
          ? t("scheduledTaskLastSkipped", "Previous run was still busy · {time}").replace(
              "{time}",
              formatTimestamp(lastRun.at, language),
            )
          : t("scheduledTaskLastOk", "Last run succeeded · {time}").replace(
              "{time}",
              formatTimestamp(lastRun.at, language),
            )}
    </span>
  );
}

function TaskFormDialog({
  draft,
  modelCatalog,
  defaultModelLabel,
  formatModel,
  onChange,
  onCancel,
  onSave,
}: {
  draft: ScheduledTaskDraft;
  modelCatalog: ModelCatalogState;
  defaultModelLabel: string;
  formatModel: (model: ScheduledTaskModelSelection) => string;
  onChange: (draft: ScheduledTaskDraft) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const { t } = useI18n();
  const cadence = draft.cadence;
  const patch = (next: Partial<ScheduledTaskDraft>) => onChange({ ...draft, ...next });
  const selectedModel = draft.model ?? null;
  const selectedModelAvailable = selectedModel === null || catalogHasModel(modelCatalog.models, selectedModel);
  const modelUnavailable =
    selectedModel !== null &&
    (modelCatalog.status === "error" || (modelCatalog.status === "ready" && !selectedModelAvailable));
  const canSave = draft.name.trim().length > 0 && draft.prompt.trim().length > 0 && !modelUnavailable;
  const clock = cadence.kind === "every-hours" ? null : toTimeInput(cadence.hour, cadence.minute);

  const setCadenceKind = (kind: CadenceKind) => {
    const [hour, minute] = clock ? fromTimeInput(clock, 9, 0) : [9, 0];
    if (kind === "daily") patch({ cadence: { kind, hour, minute } });
    else if (kind === "weekly") patch({ cadence: { kind, weekday: 1, hour, minute } });
    else patch({ cadence: { kind, hours: 2 } });
  };

  const modelOptions = [
    { value: DEFAULT_MODEL_VALUE, label: defaultModelLabel },
    ...modelCatalog.models.map((model) => ({
      value: encodeModelSelection({ provider: model.provider, modelId: model.id }),
      label: formatModel({ provider: model.provider, modelId: model.id }),
    })),
    ...(selectedModel && !selectedModelAvailable
      ? [
          {
            value: encodeModelSelection(selectedModel),
            label: formatModel(selectedModel),
            disabled: true,
          },
        ]
      : []),
  ];

  return (
    <Dialog open onClose={onCancel} width={520} ariaLabelledBy="scheduled-task-form-title" style={{ padding: 18 }}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave) onSave();
        }}
        style={{ display: "grid", gap: 12 }}
      >
        <div id="scheduled-task-form-title" style={{ color: "var(--text)", fontSize: 14, fontWeight: 650 }}>
          {draft.id
            ? t("scheduledTaskEditTitle", "Edit scheduled task")
            : t("scheduledTaskNewTitle", "New scheduled task")}
        </div>

        <Field label={t("scheduledTaskName", "Name")}>
          <Input
            value={draft.name}
            onChange={(event) => patch({ name: event.target.value })}
            placeholder={t("scheduledTaskNamePlaceholder", "Morning check")}
          />
        </Field>

        <Field label={t("scheduledTaskPrompt", "What the Agent should do")}>
          <Textarea
            mono={false}
            rows={4}
            value={draft.prompt}
            onChange={(event) => patch({ prompt: event.target.value })}
            placeholder={t(
              "scheduledTaskPromptPlaceholder",
              "Review the uncommitted changes and summarise them. Do not commit.",
            )}
          />
        </Field>

        <Field label={t("scheduledTaskModel", "Model")}>
          <Select
            aria-label={t("scheduledTaskModel", "Model")}
            value={selectedModel ? encodeModelSelection(selectedModel) : DEFAULT_MODEL_VALUE}
            onChange={(value) => patch({ model: decodeModelSelection(value) })}
            options={modelOptions}
          />
        </Field>
        {modelCatalog.status === "error" && (
          <div role="alert" style={{ color: "var(--warning)", fontSize: 11, lineHeight: 1.55 }}>
            {t(
              "scheduledTaskModelLoadFailed",
              "Couldn't load models. The default model can still be used, but a chosen model cannot be verified.",
            )}
          </div>
        )}
        {modelUnavailable && modelCatalog.status !== "error" && (
          <div role="alert" style={{ color: "var(--warning)", fontSize: 11, lineHeight: 1.55 }}>
            {t(
              "scheduledTaskModelUnavailable",
              "The selected model is no longer available. Choose another model or the default.",
            )}
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
          <Field label={t("scheduledTaskCadence", "Frequency")}>
            <Select
              value={cadence.kind}
              onChange={(value) => setCadenceKind(value as CadenceKind)}
              options={[
                { value: "daily", label: t("scheduledCadenceDaily", "Every day") },
                { value: "weekly", label: t("scheduledCadenceWeekly", "Every week") },
                { value: "every-hours", label: t("scheduledCadenceInterval", "Every N hours") },
              ]}
            />
          </Field>

          {cadence.kind === "weekly" && (
            <Field label={t("scheduledTaskWeekday", "Day of week")}>
              <Select
                value={String(cadence.weekday)}
                onChange={(value) => patch({ cadence: { ...cadence, weekday: Number(value) } as ScheduledTaskCadence })}
                options={WEEKDAYS.map((weekday) => ({
                  value: String(weekday),
                  label: weekdayLabel(weekday, t),
                }))}
              />
            </Field>
          )}

          {clock !== null ? (
            <Field label={t("scheduledTaskTime", "Time")}>
              <Input
                type="time"
                value={clock}
                onChange={(event) => {
                  const [hour, minute] = fromTimeInput(
                    event.target.value,
                    cadence.kind === "every-hours" ? 9 : cadence.hour,
                    cadence.kind === "every-hours" ? 0 : cadence.minute,
                  );
                  if (cadence.kind === "daily") patch({ cadence: { kind: "daily", hour, minute } });
                  else if (cadence.kind === "weekly")
                    patch({ cadence: { kind: "weekly", weekday: cadence.weekday, hour, minute } });
                }}
              />
            </Field>
          ) : (
            <Field label={t("scheduledTaskHours", "Interval (hours)")}>
              <Input
                type="number"
                min={1}
                max={23}
                value={String(cadence.kind === "every-hours" ? cadence.hours : 2)}
                onChange={(event) => {
                  const hours = Math.min(23, Math.max(1, Number(event.target.value) || 1));
                  patch({ cadence: { kind: "every-hours", hours } });
                }}
              />
            </Field>
          )}
        </div>

        <label style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 12 }}>
          <Checkbox checked={draft.enabled} onChange={(enabled) => patch({ enabled })} />
          {t("scheduledTaskEnabled", "Enabled")}
        </label>

        <div style={{ color: "var(--text-dim)", fontSize: 11, lineHeight: 1.55 }}>
          {t(
            "scheduledTaskUnattendedHint",
            "Nobody is watching when this runs: actions that need a confirmation (for example sensitive Browser actions) will not go through.",
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <Button type="button" onClick={onCancel}>
            {t("cancel", "Cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!canSave}>
            {t("save", "Save")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "grid", gap: 6, color: "var(--text-muted)", fontSize: 11 }}>
      <span>{label}</span>
      {children}
    </label>
  );
}

const emptyStyle = {
  padding: 14,
  border: "1px dashed var(--border)",
  borderRadius: 8,
  color: "var(--text-dim)",
  fontSize: 12,
  textAlign: "center" as const,
};

const errorStyle = {
  padding: "9px 11px",
  border: "1px solid color-mix(in srgb, var(--danger) 45%, transparent)",
  borderRadius: 7,
  color: "var(--danger)",
  fontSize: 12,
  lineHeight: 1.5,
};

const badgeStyle = {
  padding: "3px 7px",
  borderRadius: 5,
  border: "1px solid var(--border)",
  fontSize: 11,
  lineHeight: 1.4,
};

const nextRunStyle = {
  flexShrink: 0,
  color: "var(--text-dim)",
  fontSize: 11,
  textAlign: "right" as const,
};
