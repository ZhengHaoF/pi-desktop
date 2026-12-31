import { useEffect, useId, useState, type CSSProperties } from "react";
import { useI18n } from "@/i18n";
import { HERDR_NOTIFICATION_LEVELS, isHerdrNotificationLevel, type HerdrNotificationLevel } from "@contract/herdr";
import { Select } from "@/components/ui/Select";

const sectionStyle: CSSProperties = {
  display: "grid",
  gap: 10,
};

const sectionHeadingStyle: CSSProperties = {
  margin: 0,
  fontSize: 13,
  fontWeight: 600,
  color: "var(--text)",
};

const cardStyle: CSSProperties = {
  border: "1px solid var(--border)",
  borderRadius: 10,
  background: "var(--bg-panel)",
  overflow: "hidden",
};

const rowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 20,
  flexWrap: "wrap",
  padding: "14px 16px",
};

const descriptionStyle: CSSProperties = {
  margin: 0,
  flex: "1 1 300px",
  maxWidth: 440,
  fontSize: 12,
  lineHeight: 1.55,
  color: "var(--text-dim)",
};

const errorStyle: CSSProperties = {
  margin: 0,
  padding: "10px 16px",
  borderTop: "1px solid var(--border)",
  background: "var(--danger-soft)",
  fontSize: 12,
  color: "var(--danger)",
};

/** Saved on its own: changing it must not reconnect Herdr. */
export function HerdrNotificationSettings() {
  const { t } = useI18n();
  const controlId = useId();
  const [level, setLevel] = useState<HerdrNotificationLevel | null>(null);
  const [failed, setFailed] = useState(false);
  const labels: Record<HerdrNotificationLevel, string> = {
    off: t("herdrNotifyOff", "Off"),
    blocked: t("herdrNotifyBlocked", "When an Agent needs input"),
    all: t("herdrNotifyAll", "When an Agent needs input or finishes"),
  };

  useEffect(() => {
    let disposed = false;
    window.piBridge?.getUiState().then(
      (state) => {
        if (!disposed)
          setLevel(isHerdrNotificationLevel(state.herdrNotifications) ? state.herdrNotifications : "blocked");
      },
      () => undefined,
    );
    return () => {
      disposed = true;
    };
  }, []);

  const save = async (next: HerdrNotificationLevel) => {
    const previous = level;
    setLevel(next);
    setFailed(false);
    try {
      await window.piBridge.setUiState({ herdrNotifications: next });
    } catch {
      setLevel(previous);
      setFailed(true);
    }
  };

  return (
    <section style={sectionStyle} aria-label={t("herdrNotifications", "Agent notifications")}>
      <h3 style={sectionHeadingStyle}>{t("herdrNotifications", "Agent notifications")}</h3>
      <div style={cardStyle}>
        <div style={rowStyle}>
          <p style={descriptionStyle}>
            {t(
              "herdrNotificationsDescription",
              "Sent only while Pi Desktop is in the background. Herdr reads the Agent's screen to detect this, so it can miss or misjudge a prompt. Herdr has its own notifications; with both on you may be notified twice.",
            )}
          </p>
          <Select
            id={controlId}
            aria-label={t("herdrNotifications", "Agent notifications")}
            value={level ?? "blocked"}
            disabled={level === null}
            onChange={(next) => {
              if (isHerdrNotificationLevel(next)) void save(next);
            }}
            options={HERDR_NOTIFICATION_LEVELS.map((value) => ({ value, label: labels[value] }))}
            style={{ width: 240, maxWidth: "100%" }}
          />
        </div>
        {failed && (
          <p role="alert" style={errorStyle}>
            {t("herdrNotificationsFailed", "The notification setting could not be saved.")}
          </p>
        )}
      </div>
    </section>
  );
}
