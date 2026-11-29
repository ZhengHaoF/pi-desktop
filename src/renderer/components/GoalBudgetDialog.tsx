/**
 * Run-budget form for `/goal`: a turn cap and a token budget, at least one of
 * which must be supplied. Replaces the generic editor dialog that used to ask
 * for these in free text.
 *
 * The turn field is prefilled so the common path is one Enter; clearing it and
 * filling the token budget caps cost instead. Values travel back as absolute
 * tokens, so the host never has to reinterpret the millions unit.
 */
import { useState } from "react";
import { useI18n } from "@/i18n";
import type { ExtensionUiRequest } from "@/lib/types";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { Input } from "./ui/Input";

type GoalSetupRequest = Extract<ExtensionUiRequest, { method: "goal_setup" }>;
export type GoalSetupResponse = { turns: number | null; tokens: number | null } | { cancelled: true };

export interface GoalBudgetDialogProps {
  request: GoalSetupRequest;
  onRespond: (request: GoalSetupRequest, response: GoalSetupResponse) => void;
}

const fieldStyle = { display: "grid", gap: 4 } as const;
const labelStyle = { fontSize: 12, color: "var(--text-muted)" } as const;
const hintStyle = { fontSize: 11, color: "var(--text-dim)" } as const;
const errorStyle = { margin: 0, fontSize: 11, color: "var(--danger)" } as const;

export function GoalBudgetDialog({ request, onRespond }: GoalBudgetDialogProps) {
  const { t } = useI18n();
  const [turns, setTurns] = useState(String(request.defaultTurns));
  const [millions, setMillions] = useState("");

  const turnValue = turns.trim() ? Number(turns) : null;
  const millionValue = millions.trim() ? Number(millions) : null;
  const turnsInvalid =
    turnValue !== null && (!Number.isInteger(turnValue) || turnValue < 1 || turnValue > request.maxTurns);
  const millionsInvalid =
    millionValue !== null &&
    (!Number.isFinite(millionValue) || millionValue <= 0 || millionValue > request.maxBudgetMillions);
  const empty = turnValue === null && millionValue === null;
  const canSubmit = !turnsInvalid && !millionsInvalid && !empty;
  const tokens = millionValue !== null && !millionsInvalid ? Math.round(millionValue * 1_000_000) : null;

  const submit = () => {
    if (!canSubmit) return;
    onRespond(request, { turns: turnValue, tokens });
  };

  return (
    <Dialog
      open
      onClose={() => onRespond(request, { cancelled: true })}
      ariaLabel={t("goalSetupTitle", "Run budget")}
      width={400}
    >
      <div style={{ display: "grid", gap: 14, padding: 16 }}>
        <div style={{ display: "grid", gap: 4 }}>
          <div style={{ fontSize: 14, fontWeight: 650 }}>{t("goalSetupTitle", "Run budget")}</div>
          <div style={hintStyle}>
            {t("goalSetupDesc", "Set a turn cap, a token budget, or both. At least one is required.")}
          </div>
        </div>

        <div style={fieldStyle}>
          <label style={labelStyle} htmlFor="goal-setup-turns">
            {t("goalSetupTurns", "Turn cap")}
          </label>
          <Input
            id="goal-setup-turns"
            mono
            value={turns}
            inputMode="numeric"
            aria-invalid={turnsInvalid || undefined}
            invalid={turnsInvalid}
            onChange={(event) => setTurns(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              }
            }}
          />
          <span style={hintStyle}>
            {turnsInvalid
              ? t("goalSetupInvalidTurns", "Enter a whole number between 1 and {max}.").replace(
                  "{max}",
                  String(request.maxTurns),
                )
              : t("goalSetupTurnsHint", "Empty = no turn limit").replace("{max}", String(request.maxTurns))}
          </span>
        </div>

        <div style={fieldStyle}>
          <label style={labelStyle} htmlFor="goal-setup-tokens">
            {t("goalSetupTokens", "Token budget (millions)")}
          </label>
          <Input
            id="goal-setup-tokens"
            mono
            value={millions}
            inputMode="decimal"
            placeholder="0.5"
            aria-invalid={millionsInvalid || undefined}
            invalid={millionsInvalid}
            onChange={(event) => setMillions(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              }
            }}
          />
          <span style={hintStyle}>
            {millionsInvalid
              ? t("goalSetupInvalidTokens", "Enter a number up to {max} million.").replace(
                  "{max}",
                  String(request.maxBudgetMillions),
                )
              : tokens !== null
                ? t("goalSetupTokensResolved", "= {tokens} tokens").replace("{tokens}", tokens.toLocaleString())
                : t("goalSetupTokensHint", "Empty = no token limit")}
          </span>
        </div>

        {empty ? (
          <p style={errorStyle} role="alert">
            {t("goalSetupEmpty", "Set at least one cap to start.")}
          </p>
        ) : null}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <Button variant="ghost" onClick={() => onRespond(request, { cancelled: true })}>
            {t("cancel", "Cancel")}
          </Button>
          <Button variant="primary" disabled={!canSubmit} onClick={submit}>
            {t("goalSetupStart", "Start goal")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
