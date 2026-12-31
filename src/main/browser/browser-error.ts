import type { BrowserErrorCode, BrowserRecovery, BrowserStructuredError } from "../../contract/browser.ts";

export class BrowserError extends Error {
  readonly code: BrowserErrorCode;
  readonly retryable: boolean;
  readonly recovery: BrowserRecovery;
  readonly details?: Record<string, unknown>;

  constructor(
    code: BrowserErrorCode,
    message: string,
    options: {
      retryable?: boolean;
      recovery?: Partial<BrowserRecovery>;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "BrowserError";
    this.code = code;
    this.recovery = browserRecoveryForCode(code, options.retryable, options.recovery, options.details);
    this.retryable = this.recovery.retryable;
    this.details = options.details;
  }

  toJSON(): BrowserStructuredError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      recovery: structuredClone(this.recovery),
      ...(this.details ? { details: structuredClone(this.details) } : {}),
    };
  }
}

export function asBrowserError(
  error: unknown,
  fallbackCode: BrowserErrorCode = "INVALID_BROWSER_REQUEST",
): BrowserError {
  if (error instanceof BrowserError) return error;
  return new BrowserError(fallbackCode, error instanceof Error ? error.message : String(error), { cause: error });
}

function browserRecoveryForCode(
  code: BrowserErrorCode,
  retryableOverride?: boolean,
  override: Partial<BrowserRecovery> = {},
  details?: Record<string, unknown>,
): BrowserRecovery {
  let recovery: BrowserRecovery;
  switch (code) {
    case "STALE_ELEMENT_REF":
      recovery = { retryable: false, reason: "stale-state", remediation: "refresh-inspection" };
      break;
    case "INSPECTION_STALE":
      recovery =
        details?.reason === "generation-changed"
          ? { retryable: true, reason: "stale-state", remediation: "wait-and-retry-once", retryAfterMs: 200 }
          : { retryable: false, reason: "stale-state", remediation: "refresh-inspection" };
      break;
    case "USER_TOOK_CONTROL":
      recovery = { retryable: false, reason: "stale-state", remediation: "ask-user" };
      break;
    case "ACTION_CANCELLED":
      // The session stopped while the action was in flight; the page may have
      // moved on, so the next call must start from a fresh inspection.
      recovery = { retryable: false, reason: "stale-state", remediation: "refresh-inspection" };
      break;
    case "TAB_NOT_FOUND":
    case "TAB_NOT_OWNED":
    case "TAB_CRASHED":
      recovery = { retryable: false, reason: "target-closed", remediation: "list-owned-tabs" };
      break;
    case "NAVIGATION_FAILED":
    case "ACTION_TIMEOUT":
    case "PROFILE_DELETE_RETRY_REQUIRED":
      recovery = {
        retryable: true,
        reason: "transient-network",
        remediation: "wait-and-retry-once",
        retryAfterMs: 250,
      };
      break;
    case "BROWSER_DISABLED":
    case "CAPABILITY_DISABLED":
    case "ADVANCED_BROWSER_MODE_REQUIRED":
    case "ADVANCED_CONFIRMATION_REQUIRED":
    case "CAPABILITY_LEASE_EXPIRED":
    case "POLICY_REVISION_MISMATCH":
    case "USER_DENIED":
    case "PERMISSION_DENIED":
      recovery = { retryable: false, reason: "permission-required", remediation: "request-authorization" };
      break;
    case "AUTHORIZATION_TIMEOUT":
      // The dialog simply was not answered in time; a retry re-prompts (and a
      // user decision that arrived just after expiry is honored by the
      // coordinator's grace window), so an explicit retry is a valid path.
      recovery = { retryable: true, reason: "permission-required", remediation: "request-authorization" };
      break;
    case "PRIVATE_NETWORK_BLOCKED":
      recovery = {
        retryable: false,
        reason: "policy-denied",
        remediation: "ask-user",
      };
      break;
    case "NAVIGATION_BLOCKED":
    case "NETWORK_ISOLATION_UNAVAILABLE":
    case "UNSUPPORTED_PROTOCOL":
    case "BROWSER_ROUTE_BYPASS_BLOCKED":
      recovery = { retryable: false, reason: "policy-denied", remediation: "ask-user" };
      break;
    case "BROWSER_REPLAN_REQUIRED":
      recovery = { retryable: false, reason: "stale-state", remediation: "ask-user" };
      break;
    case "JAVASCRIPT_EXECUTION_FAILED":
      recovery = { retryable: false, reason: "invalid-input", remediation: "change-input" };
      break;
    default:
      recovery = { retryable: false, reason: "unsupported", remediation: "none" };
      break;
  }
  return {
    ...recovery,
    ...override,
    retryable: retryableOverride ?? override.retryable ?? recovery.retryable,
  };
}
