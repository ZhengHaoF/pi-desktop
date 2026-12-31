export type ComputerUseErrorCode =
  | "COMPUTER_USE_DISABLED"
  | "CAPABILITY_DISABLED"
  | "UNSUPPORTED_PLATFORM"
  | "HELPER_MISSING"
  | "HELPER_INTEGRITY"
  | "HELPER_PROTOCOL"
  | "USER_DENIED"
  | "AUTHORIZATION_TIMEOUT"
  | "POLICY_REVISION_MISMATCH"
  | "CAPABILITY_LEASE_EXPIRED"
  | "USER_TOOK_CONTROL"
  | "ACTION_TIMEOUT"
  | "INVALID_REQUEST"
  | "ACTION_FAILED";

export class DesktopControlError extends Error {
  readonly code: ComputerUseErrorCode;
  readonly retryable: boolean;

  constructor(code: ComputerUseErrorCode, message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "DesktopControlError";
    this.code = code;
    this.retryable = options.retryable ?? false;
  }
}
