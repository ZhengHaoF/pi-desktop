export const COMPUTER_USE_SETTINGS_VERSION = 1 as const;

export type ComputerUsePermission = "none" | "read" | "interact";
export type ComputerUseControlMode = "ask" | "auto";
export type ComputerUseSource = "local" | "channel";
export type ComputerUseAuthorizationDecision = "deny" | "allow-session";

export interface ComputerUseSettings {
  version: typeof COMPUTER_USE_SETTINGS_VERSION;
  enabled: boolean;
  mode: ComputerUseControlMode;
}

export interface ComputerUseCapability {
  ready: boolean;
  platform: string;
  arch: string;
  helperBuildId?: string;
  errorCode?: "UNSUPPORTED_PLATFORM" | "HELPER_MISSING" | "HELPER_INTEGRITY" | "HELPER_PROTOCOL";
}

export interface ComputerUseCapabilitySnapshot {
  revision: number;
  enabled: boolean;
  mode: ComputerUseControlMode;
  ready: boolean;
  sessionPermissions: Record<string, Exclude<ComputerUsePermission, "none">>;
  generatedAt: number;
}

export interface ComputerUseCapabilityLease {
  id: string;
  sessionId: string;
  permission: Exclude<ComputerUsePermission, "none">;
  policyRevision: number;
  expiresAt: number;
}

export interface ComputerUseHostRequestContext {
  sessionId: string;
  capabilityLeaseId: string;
  policyRevision: number;
  requestId: string;
}

export interface ComputerUseAuthorizationRequest {
  id: string;
  sessionId: string;
  source: ComputerUseSource;
  minimumPermission: Exclude<ComputerUsePermission, "none">;
  targetMethod?: string;
  createdAt: number;
  expiresAt: number;
}

export interface ComputerUseWindowInfo {
  handle: number;
  title: string;
  pid: number;
  foreground: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface ComputerUseObserveResult {
  windows: ComputerUseWindowInfo[];
  truncated: boolean;
  untrustedScreenContent: true;
}

export interface ComputerUseScreenshotResult {
  mime: "image/png";
  base64: string;
  width: number;
  height: number;
  untrustedScreenContent: true;
}

export interface ComputerUsePointerInput {
  action: "move" | "click" | "double_click" | "right_click" | "scroll" | "drag";
  x: number;
  y: number;
  toX?: number;
  toY?: number;
  deltaX?: number;
  deltaY?: number;
}

export interface ComputerUseKeyInput {
  action: "type" | "key";
  text?: string;
  key?: string;
  modifiers?: Array<"alt" | "control" | "meta" | "shift">;
}

export interface ComputerUseAppInput {
  action: "list" | "focus" | "launch";
  handle?: number;
  path?: string;
}

export type ComputerUseEvent =
  | { type: "authorization-request"; request: ComputerUseAuthorizationRequest }
  | {
      type: "authorization-resolved";
      requestId: string;
      outcome: "denied" | "allowed-session" | "timeout" | "cancelled";
    }
  | {
      type: "action";
      sessionId: string;
      method: string;
      state: "started" | "finished" | "failed";
    };

export interface ComputerUseRendererState {
  settings: ComputerUseSettings;
  capability: ComputerUseCapability;
  snapshot: ComputerUseCapabilitySnapshot;
}

export interface ComputerUseHostRpc {
  "computerUse.capabilities": {
    params: { sessionId: string };
    result: { snapshot: ComputerUseCapabilitySnapshot; lease?: ComputerUseCapabilityLease };
  };
  "computerUse.requestAuthorization": {
    params: {
      sessionId: string;
      source: ComputerUseSource;
      targetMethod: string;
      requestId: string;
    };
    result: { snapshot: ComputerUseCapabilitySnapshot; lease: ComputerUseCapabilityLease };
  };
  "computerUse.sessionEnded": {
    params: { sessionId: string };
    result: { ok: true };
  };
  "computerUse.observe": {
    params: ComputerUseHostRequestContext;
    result: ComputerUseObserveResult;
  };
  "computerUse.screenshot": {
    params: ComputerUseHostRequestContext & { maxWidth?: number; maxHeight?: number };
    result: ComputerUseScreenshotResult;
  };
  "computerUse.pointer": {
    params: ComputerUseHostRequestContext & ComputerUsePointerInput;
    result: { ok: true };
  };
  "computerUse.input": {
    params: ComputerUseHostRequestContext & ComputerUseKeyInput;
    result: { ok: true };
  };
  "computerUse.app": {
    params: ComputerUseHostRequestContext & ComputerUseAppInput;
    result: { ok: true; windows?: ComputerUseWindowInfo[] };
  };
}

export const COMPUTER_USE_HOST_METHOD_PERMISSION = {
  "computerUse.observe": "read",
  "computerUse.screenshot": "read",
  "computerUse.pointer": "interact",
  "computerUse.input": "interact",
  "computerUse.app": "interact",
} as const satisfies Record<string, Exclude<ComputerUsePermission, "none">>;

export type ComputerUseHostMethod = keyof typeof COMPUTER_USE_HOST_METHOD_PERMISSION;
export type ComputerUseHostParams<M extends ComputerUseHostMethod> = ComputerUseHostRpc[M]["params"];
export type ComputerUseHostResult<M extends ComputerUseHostMethod> = ComputerUseHostRpc[M]["result"];
