import { useEffect, useRef } from "react";
import { useI18n } from "@/i18n";
import type { BrowserResumeRequest } from "../../../contract/browser";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";

export function BrowserResumeDialog({
  request,
  sessionTitle,
  onRespond,
}: {
  request: BrowserResumeRequest;
  sessionTitle: string;
  onRespond: (allowed: boolean) => void;
}) {
  const { t } = useI18n();
  const denyRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(
    typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );

  useEffect(() => {
    denyRef.current?.focus();
    const returnFocus = returnFocusRef.current;
    return () => returnFocus?.focus();
  }, []);

  return (
    <Dialog
      open
      onClose={() => onRespond(false)}
      closeOnEscape={false}
      width={480}
      ariaLabelledBy="browser-resume-title"
      ariaDescribedBy="browser-resume-description"
      style={{ padding: 20, gap: 14 }}
    >
      <div>
        <h2 id="browser-resume-title" style={{ margin: 0, fontSize: 17 }}>
          {t("browserResumeTitle", "Allow AI to continue controlling Browser?")}
        </h2>
        <p
          id="browser-resume-description"
          style={{ margin: "8px 0 0", color: "var(--text-muted)", fontSize: 13, lineHeight: 1.55 }}
        >
          {t(
            "browserResumeDescription",
            "You took control of Browser, so AI paused. If you allow it to continue, AI can operate Browser tabs owned by this session.",
          )}
        </p>
      </div>
      <div style={{ color: "var(--text-dim)", fontSize: 12, lineHeight: 1.5 }}>
        <div style={{ overflowWrap: "anywhere" }}>{sessionTitle}</div>
        <div>
          {request.source === "channel"
            ? t("browserAuthorizationSourceChannel", "Approved messaging channel")
            : t("browserAuthorizationSourceLocal", "Local desktop session")}
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
        <Button ref={denyRef} type="button" onClick={() => onRespond(false)}>
          {t("browserResumeKeepManual", "Keep manual control")}
        </Button>
        <Button type="button" variant="primary" onClick={() => onRespond(true)}>
          {t("browserResumeAllow", "Allow AI to continue")}
        </Button>
      </div>
    </Dialog>
  );
}
