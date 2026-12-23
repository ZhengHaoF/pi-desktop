import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "@/i18n";
import { deleteAiFeedback, getAiFeedbackSnapshot, setAiFeedbackEnabled } from "@/lib/api-client";
import { copyText } from "@/lib/clipboard";
import { CopyFeedbackTimer } from "@/lib/copy-feedback";
import type { AiFeedbackCategory, AiFeedbackSnapshot, AiFeedbackSnapshotRecord } from "@shared/ai-feedback";
import { Button } from "../ui/Button";
import { useConfirm } from "../ui/ConfirmDialog";
import { Dialog } from "../ui/Dialog";
import { Switch } from "../ui/Switch";

const hintStyle = { margin: "6px 0 16px", fontSize: 12, lineHeight: 1.6, color: "var(--text-dim)" } as const;

const shortId = (value: string) => (value.length > 8 ? `${value.slice(0, 8)}…` : value);

export function AiFeedbackSettings() {
  const { t, language } = useI18n();
  const headingId = useId();
  const [snapshot, setSnapshot] = useState<AiFeedbackSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{
    id: string;
    kind: "feedback" | "path";
    status: "copied" | "failed";
  } | null>(null);
  const [copyTimer] = useState(() => new CopyFeedbackTimer());
  const copyRequestRef = useRef(0);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<"load" | "save" | "delete" | null>(null);
  const { confirm, dialog: confirmDialog } = useConfirm();

  useEffect(
    () => () => {
      copyRequestRef.current += 1;
      copyTimer.dispose();
    },
    [copyTimer],
  );

  useEffect(() => {
    let disposed = false;
    void getAiFeedbackSnapshot()
      .then((result) => {
        if (!disposed) setSnapshot(result);
      })
      .catch(() => {
        if (!disposed) setError("load");
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const save = async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    try {
      setSnapshot(await setAiFeedbackEnabled(enabled));
    } catch {
      try {
        setSnapshot(await getAiFeedbackSnapshot());
      } catch {
        // Keep the last known snapshot when the host is unavailable.
      }
      setError("save");
    } finally {
      setSaving(false);
    }
  };

  const resetCopyFeedback = () => {
    copyRequestRef.current += 1;
    copyTimer.dispose();
    setCopyFeedback(null);
  };

  const closeFeedback = () => {
    resetCopyFeedback();
    setOpen(false);
  };

  const openFeedback = async () => {
    resetCopyFeedback();
    setOpen(true);
    setRefreshing(true);
    setError(null);
    try {
      setSnapshot(await getAiFeedbackSnapshot());
    } catch {
      setError("load");
    } finally {
      setRefreshing(false);
    }
  };

  const remove = async (record: AiFeedbackSnapshotRecord) => {
    const confirmed = await confirm({
      title: t("aiFeedbackDeleteConfirm", "Delete this feedback?"),
      message: record.content,
      confirmLabel: t("delete", "Delete"),
      danger: true,
    });
    if (!confirmed) return;
    setDeletingId(record.id);
    setError(null);
    try {
      setSnapshot(await deleteAiFeedback(record.id));
    } catch {
      setError("delete");
    } finally {
      setDeletingId(null);
    }
  };

  const categoryLabels: Record<AiFeedbackCategory, string> = {
    tool_gap: t("aiFeedbackCategoryToolGap", "Tool capability"),
    workflow: t("aiFeedbackCategoryWorkflow", "Workflow"),
    permission: t("aiFeedbackCategoryPermission", "Permissions"),
    reliability: t("aiFeedbackCategoryReliability", "Reliability"),
    other: t("aiFeedbackCategoryOther", "Other"),
  };
  const formatTime = (value: string) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? value
      : new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" }).format(date);
  };

  const copy = async (record: AiFeedbackSnapshotRecord) => {
    const request = ++copyRequestRef.current;
    copyTimer.dispose();
    setCopyFeedback(null);
    const metadata = [formatTime(record.createdAt), record.projectName].filter(Boolean).join(" · ");
    const reference = [
      `${t("aiFeedbackRecordId", "Record ID")}: ${record.id}`,
      ...(record.sessionId ? [`${t("aiFeedbackSession", "Session ID")}: ${record.sessionId}`] : []),
    ].join("\n");
    const text = [categoryLabels[record.category], record.content, record.context, metadata, reference]
      .filter(Boolean)
      .join("\n\n");
    try {
      await copyText(text);
      if (request !== copyRequestRef.current) return;
      setCopyFeedback({ id: record.id, kind: "feedback", status: "copied" });
      copyTimer.restart(() => setCopyFeedback(null), 1_500);
    } catch {
      if (request !== copyRequestRef.current) return;
      setCopyFeedback({ id: record.id, kind: "feedback", status: "failed" });
      copyTimer.restart(() => setCopyFeedback(null), 3_000);
    }
  };

  const copyPath = async (record: AiFeedbackSnapshotRecord) => {
    if (!record.sessionFile) return;
    const request = ++copyRequestRef.current;
    copyTimer.dispose();
    setCopyFeedback(null);
    try {
      await copyText(record.sessionFile);
      if (request !== copyRequestRef.current) return;
      setCopyFeedback({ id: record.id, kind: "path", status: "copied" });
      copyTimer.restart(() => setCopyFeedback(null), 1_500);
    } catch {
      if (request !== copyRequestRef.current) return;
      setCopyFeedback({ id: record.id, kind: "path", status: "failed" });
      copyTimer.restart(() => setCopyFeedback(null), 3_000);
    }
  };

  const records = snapshot?.records ?? [];
  const busy = loading || saving;

  return (
    <>
      <section
        aria-labelledby={headingId}
        style={{ maxWidth: 620, paddingBottom: 28, marginBottom: 28, borderBottom: "1px solid var(--border)" }}
      >
        <h2 id={headingId} style={{ margin: 0, fontSize: 14, color: "var(--text)" }}>
          {t("aiFeedback", "AI feedback mode")}
        </h2>
        <p style={hintStyle}>
          {t(
            "aiFeedbackDescription",
            "Let Agents record concrete development-build problems locally, such as missing tools, cumbersome workflows, permission friction, or unreliable behavior. Feedback is never uploaded automatically.",
          )}
        </p>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 20,
            minHeight: 52,
            padding: "10px 12px",
            border: "1px solid var(--border)",
            borderRadius: 8,
            background: "var(--bg-panel)",
          }}
        >
          <span style={{ fontSize: 13, color: "var(--text-muted)" }}>
            {t("aiFeedbackEnable", "Enable AI feedback mode")}
          </span>
          <Switch
            checked={snapshot?.settings.enabled === true}
            loading={busy}
            aria-label={t("aiFeedbackEnable", "Enable AI feedback mode")}
            onChange={(checked) => void save(checked)}
          />
        </div>
        <p style={hintStyle}>
          {t(
            "aiFeedbackScope",
            "Applies on the next turn in tool-enabled sessions. Agents check for concrete issues before finishing each turn. Sessions with no tools stay unchanged. You can review or delete collected feedback at any time.",
          )}
        </p>
        <Button type="button" size="lg" disabled={loading} onClick={() => void openFeedback()}>
          {t("aiFeedbackView", "View feedback")} ({records.length})
        </Button>
        {error && (
          <p role="alert" style={{ ...hintStyle, color: "var(--danger)", marginTop: 12 }}>
            {error === "load"
              ? t("aiFeedbackLoadFailed", "AI feedback could not be loaded.")
              : error === "save"
                ? t(
                    "aiFeedbackSaveFailed",
                    "AI feedback settings could not be saved. The previous setting was restored.",
                  )
                : t("aiFeedbackDeleteFailed", "AI feedback could not be deleted.")}
          </p>
        )}
      </section>

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        ariaLabelledBy={`${headingId}-dialog`}
        width={720}
        style={{
          padding: 18,
          gap: 12,
          maxHeight: "min(760px, 85vh)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexShrink: 0,
          }}
        >
          <h2 id={`${headingId}-dialog`} style={{ margin: 0, fontSize: 14, color: "var(--text)" }}>
            {t("aiFeedbackRecords", "Collected feedback")} ({records.length})
          </h2>
          <Button type="button" variant="ghost" size="icon" aria-label={t("close", "Close")} onClick={closeFeedback}>
            ×
          </Button>
        </div>
        <p style={{ ...hintStyle, margin: 0, flexShrink: 0 }}>
          {t(
            "aiFeedbackLocalOnly",
            "Stored only on this device. Deleting a record does not change the source session.",
          )}
        </p>
        <div
          style={{
            overflowY: "auto",
            overscrollBehavior: "contain",
            minHeight: 0,
            flex: "1 1 auto",
            display: "grid",
            gap: 10,
            paddingRight: 4,
          }}
        >
          {refreshing && records.length === 0 ? (
            <p style={hintStyle}>{t("loading", "Loading…")}</p>
          ) : records.length === 0 ? (
            <p style={hintStyle}>{t("aiFeedbackEmpty", "No feedback has been collected yet.")}</p>
          ) : (
            records.map((record, index) => (
              <article
                key={record.id}
                style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12, background: "var(--bg)" }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <strong style={{ fontSize: 12, color: "var(--text)" }}>{categoryLabels[record.category]}</strong>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={deletingId !== null}
                      aria-label={`${t("aiFeedbackCopy", "Copy feedback")} ${index + 1}`}
                      onClick={() => void copy(record)}
                    >
                      {copyFeedback?.id === record.id &&
                      copyFeedback.kind === "feedback" &&
                      copyFeedback.status === "copied"
                        ? t("copied", "Copied")
                        : t("chatCopy", "Copy")}
                    </Button>
                    {record.sessionFile && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={deletingId !== null}
                        title={record.sessionFile}
                        aria-label={`${t("aiFeedbackCopySessionPath", "Copy session file path")} ${index + 1}`}
                        onClick={() => void copyPath(record)}
                      >
                        {copyFeedback?.id === record.id &&
                        copyFeedback.kind === "path" &&
                        copyFeedback.status === "copied"
                          ? t("copied", "Copied")
                          : t("aiFeedbackCopyPath", "Copy path")}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="danger"
                      size="sm"
                      disabled={deletingId !== null}
                      aria-label={`${t("aiFeedbackDelete", "Delete feedback")} ${index + 1}`}
                      onClick={() => void remove(record)}
                    >
                      {t("delete", "Delete")}
                    </Button>
                  </div>
                </div>
                {copyFeedback?.id === record.id && copyFeedback.status === "failed" && (
                  <p role="alert" style={{ ...hintStyle, margin: "8px 0 0", color: "var(--danger)" }}>
                    {copyFeedback.kind === "path"
                      ? t("aiFeedbackCopyPathFailed", "Could not copy the session file path.")
                      : t("aiFeedbackCopyFailed", "Could not copy feedback.")}
                  </p>
                )}
                <p
                  style={{
                    margin: "8px 0",
                    fontSize: 13,
                    lineHeight: 1.6,
                    color: "var(--text)",
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                  }}
                >
                  {record.content}
                </p>
                {record.context && (
                  <p style={{ ...hintStyle, margin: "0 0 8px", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {record.context}
                  </p>
                )}
                <p style={{ ...hintStyle, margin: 0 }}>
                  {formatTime(record.createdAt)}
                  {record.projectName ? ` · ${record.projectName}` : ""}
                  {record.sessionId ? ` · ${t("aiFeedbackSession", "Session ID")} ${shortId(record.sessionId)}` : ""}
                  {` · ${t("aiFeedbackRecordId", "Record ID")} ${shortId(record.id)}`}
                </p>
              </article>
            ))
          )}
        </div>
      </Dialog>
      {confirmDialog}
    </>
  );
}
