import { useEffect, useId, useState, type CSSProperties } from "react";
import { useI18n } from "@/i18n";
import { HERDR_NOTIFICATION_LEVELS, isHerdrNotificationLevel, type HerdrNotificationLevel } from "@contract/herdr";
import { Select } from "@/components/ui/Select";
import { SettingRow } from "../settings/settings-controls";

const cardStyle: CSSProperties = {
  display: "grid",
  gap: 16,
  padding: 18,
  borderRadius: 9,
  background: "var(--bg-panel)",
};

const descriptionStyle: CSSProperties = {
  margin: "8px 2px 0",
  fontSize: 12,
  lineHeight: 1.6,
  color: "var(--text-dim)",
};

const errorStyle: CSSProperties = {
  margin: "8px 2px 0",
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
    <section style={cardStyle} aria-label={t("herdrNotifications", "Agent notifications")}>
      <div>
        <SettingRow label={t("herdrNotifications", "Agent notifications")} controlId={controlId}>
          <Select
            id={controlId}
            value={level ?? "blocked"}
            disabled={level === null}
            onChange={(next) => {
              if (isHerdrNotificationLevel(next)) void save(next);
            }}
            options={HERDR_NOTIFICATION_LEVELS.map((value) => ({ value, label: labels[value] }))}
            style={{ minWidth: 200, maxWidth: 300 }}
          />
        </SettingRow>
        <p style={descriptionStyle}>
          {t(
            "herdrNotificationsDescription",
            "Sent only while Pi Desktop is in the background. Herdr reads the Agent's screen to detect this, so it can miss or misjudge a prompt. Herdr has its own notifications; with both on you may be notified twice.",
          )}
        </p>
      </div>
      {failed && (
        <p role="alert" style={errorStyle}>
          {t("herdrNotificationsFailed", "The notification setting could not be saved.")}
        </p>
      )}
    </section>
  );
}
