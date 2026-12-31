import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/i18n";
import type { ComputerUseAuthorizationDecision, ComputerUseAuthorizationRequest } from "../../../contract/computer-use";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";

export function ComputerUseAuthorizationDialog({
  request,
  sessionTitle,
  onRespond,
}: {
  request: ComputerUseAuthorizationRequest;
  sessionTitle: string;
  onRespond: (decision: ComputerUseAuthorizationDecision) => void;
}) {
  const { t } = useI18n();
  const denyRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const [now, setNow] = useState(() => Date.now());
  const remainingSeconds = Math.max(0, Math.ceil((request.expiresAt - now) / 1_000));

  useEffect(() => {
    denyRef.current?.focus();
    const returnFocus = returnFocusRef.current;
    return () => returnFocus?.focus();
  }, []);

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [request.id, request.expiresAt]);

  const permissionLabel =
    request.minimumPermission === "read"
      ? t("computerUseAuthorizationRead", "View the desktop")
      : t("computerUseAuthorizationInteract", "Operate the desktop");
  const capability =
    request.minimumPermission === "read"
      ? t(
          "computerUseAuthorizationReadSummary",
          "The Agent can list windows and capture screenshots. It cannot click or type with read permission.",
        )
      : t(
          "computerUseAuthorizationInteractSummary",
          "The Agent can click, type, press keys, scroll, focus windows, and launch approved local apps in this session.",
        );

  return (
    <Dialog
      open
      onClose={() => onRespond("deny")}
      closeOnEscape={false}
      width={540}
      ariaLabelledBy="computer-use-authorization-title"
      ariaDescribedBy="computer-use-authorization-description"
      style={{
        maxHeight: "min(680px, calc(100dvh - 40px))",
        overflowY: "auto",
        gap: 16,
        padding: "22px",
        borderRadius: 12,
        boxShadow: "0 24px 80px rgba(0,0,0,0.35)",
      }}
    >
      <div>
        <h2 id="computer-use-authorization-title" style={{ margin: 0, fontSize: 18 }}>
          {t("computerUseAuthorizationTitle", "Allow Agent Computer Use?")}
        </h2>
        <p
          id="computer-use-authorization-description"
          style={{ margin: "8px 0 0", color: "var(--text-muted)", fontSize: 13, lineHeight: 1.55 }}
        >
          {t(
            "computerUseAuthorizationDescription",
            "Pi Desktop paused the desktop tool before it viewed the screen or sent any mouse or keyboard input.",
          )}
        </p>
      </div>
      <dl
        style={{
          margin: 0,
          display: "grid",
          gridTemplateColumns: "minmax(90px, auto) minmax(0, 1fr)",
          gap: "8px 14px",
          fontSize: 13,
        }}
      >
        <dt style={{ color: "var(--text-muted)" }}>{t("computerUseAuthorizationSession", "Session")}</dt>
        <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{sessionTitle}</dd>
        <dt style={{ color: "var(--text-muted)" }}>{t("computerUseAuthorizationSource", "Source")}</dt>
        <dd style={{ margin: 0 }}>{t("computerUseAuthorizationSourceLocal", "Local desktop session")}</dd>
        <dt style={{ color: "var(--text-muted)" }}>{t("computerUseAuthorizationPermission", "Permission")}</dt>
        <dd style={{ margin: 0 }}>{permissionLabel}</dd>
        {request.targetMethod ? (
          <>
            <dt style={{ color: "var(--text-muted)" }}>{t("computerUseAuthorizationTool", "Requested action")}</dt>
            <dd style={{ margin: 0, fontFamily: "var(--font-mono)" }}>{request.targetMethod}</dd>
          </>
        ) : null}
      </dl>
      <div
        style={{
          padding: 12,
          borderRadius: 8,
          background: "color-mix(in srgb, var(--accent) 8%, var(--bg))",
          fontSize: 13,
          lineHeight: 1.55,
        }}
      >
        {capability}
      </div>
      <div style={{ color: "var(--text-muted)", fontSize: 12, lineHeight: 1.55 }}>
        {t(
          "computerUseAuthorizationSessionOnly",
          "Allowing here lasts only for this running Agent session. Permanent tool switches stay in Permissions settings.",
        )}{" "}
        {t("computerUseAuthorizationExpiresIn", "Request expires in {seconds}s.").replace(
          "{seconds}",
          String(remainingSeconds),
        )}
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
        <Button ref={denyRef} type="button" onClick={() => onRespond("deny")} style={buttonStyle}>
          {t("browserDeny", "Deny")}
        </Button>
        <Button type="button" onClick={() => onRespond("allow-session")} variant="primary" style={buttonStyle}>
          {t("browserAllowCurrentAgentSession", "Allow current Agent session")}
        </Button>
      </div>
    </Dialog>
  );
}

export function ComputerUseActiveBanner({ onStop }: { onStop: () => void }) {
  const { t } = useI18n();
  return (
    <div
      role="status"
      style={{
        position: "fixed",
        right: 16,
        bottom: 16,
        zIndex: 80,
        display: "flex",
        alignItems: "center",
        gap: 10,
        maxWidth: "calc(100vw - 32px)",
        padding: "10px 12px",
        border: "1px solid var(--border)",
        borderRadius: 8,
        background: "var(--bg-panel)",
        boxShadow: "0 12px 32px rgba(0,0,0,0.28)",
        color: "var(--text)",
        fontSize: 13,
      }}
    >
      <span>{t("computerUseActiveTitle", "AI is controlling this computer")}</span>
      <Button size="sm" type="button" onClick={onStop}>
        {t("computerUseActiveStop", "Stop")}
      </Button>
    </div>
  );
}

const buttonStyle = {
  minHeight: 34,
  padding: "0 12px",
  borderRadius: 6,
} as const;
