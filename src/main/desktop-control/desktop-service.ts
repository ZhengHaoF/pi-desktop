import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { shell } from "electron";
import type {
  ComputerUseAuthorizationDecision,
  ComputerUseAuthorizationRequest,
  ComputerUseCapability,
  ComputerUseCapabilitySnapshot,
  ComputerUseEvent,
  ComputerUseHostMethod,
  ComputerUseHostParams,
  ComputerUseHostResult,
  ComputerUseHostRpc,
  ComputerUseRendererState,
  ComputerUseSettings,
  ComputerUseSource,
  ComputerUseWindowInfo,
} from "../../contract/computer-use.ts";
import { COMPUTER_USE_HOST_METHOD_PERMISSION } from "../../contract/computer-use.ts";
import type { WindowsManagedProcessHelperDescriptor } from "../../shared/windows-managed-process-helper.ts";
import { normalizeComputerUseSettings } from "../../shared/computer-use.ts";
import { appendMainLog, getMainLogPath } from "../logger.ts";
import { DesktopControlError } from "./desktop-error.ts";
import { DesktopPolicyEngine } from "./desktop-policy.ts";
import { invokeWindowsDesktopHelper, type WindowsDesktopRequest } from "./windows-helper.ts";

/** Every Computer Use helper call carries the main log path so failures can point at it. */
function invokeHelper(helper: WindowsManagedProcessHelperDescriptor, request: WindowsDesktopRequest) {
  return invokeWindowsDesktopHelper(helper, request, { logPath: getMainLogPath() });
}

type PendingAuthorization = {
  request: ComputerUseAuthorizationRequest;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface DesktopControlServiceOptions {
  getSettings: () => unknown;
  getCapability: () => ComputerUseCapability;
  getHelper: () => WindowsManagedProcessHelperDescriptor | null;
  emit: (event: ComputerUseEvent) => void;
  isRendererAvailable: () => boolean;
  now?: () => number;
  createId?: () => string;
  authorizationTimeoutMs?: number;
}

export class DesktopControlService {
  private readonly options: DesktopControlServiceOptions;
  private readonly policy: DesktopPolicyEngine;
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly syntheticInputTicks = new Map<string, number>();
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly authorizationTimeoutMs: number;
  private refreshSignature = "";

  constructor(options: DesktopControlServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
    this.authorizationTimeoutMs = options.authorizationTimeoutMs ?? 120_000;
    this.policy = new DesktopPolicyEngine(this.settings(), options.getCapability().ready, {
      now: this.now,
      createId: this.createId,
    });
    this.refreshSignature = this.signature();
  }

  subscribe(listener: (snapshot: ComputerUseCapabilitySnapshot) => void): () => void {
    return this.policy.subscribe(listener);
  }

  refresh(): ComputerUseCapabilitySnapshot {
    const signature = this.signature();
    if (signature !== this.refreshSignature) {
      this.refreshSignature = signature;
      return this.policy.update(this.settings(), this.options.getCapability().ready);
    }
    return this.policy.getSnapshot();
  }

  getState(): ComputerUseRendererState {
    this.refresh();
    return {
      settings: this.settings(),
      capability: this.options.getCapability(),
      snapshot: this.policy.getSnapshot(),
    };
  }

  async handleHostRequest<M extends keyof ComputerUseHostRpc>(
    method: M,
    params: ComputerUseHostRpc[M]["params"],
  ): Promise<ComputerUseHostRpc[M]["result"]> {
    this.refresh();
    if (method === "computerUse.capabilities") {
      const body = params as ComputerUseHostRpc["computerUse.capabilities"]["params"];
      const lease = this.policy.getLeaseForSession(body.sessionId);
      return { snapshot: this.policy.getSnapshot(), ...(lease ? { lease } : {}) } as ComputerUseHostRpc[M]["result"];
    }
    if (method === "computerUse.requestAuthorization") {
      const body = params as ComputerUseHostRpc["computerUse.requestAuthorization"]["params"];
      const lease = await this.requestAuthorization(body.sessionId, body.source, body.targetMethod);
      return { snapshot: this.policy.getSnapshot(), lease } as ComputerUseHostRpc[M]["result"];
    }
    if (method === "computerUse.sessionEnded") {
      const body = params as ComputerUseHostRpc["computerUse.sessionEnded"]["params"];
      this.policy.revokeSession(body.sessionId);
      this.syntheticInputTicks.delete(body.sessionId);
      this.cancelSession(body.sessionId);
      return { ok: true } as ComputerUseHostRpc[M]["result"];
    }
    return (await this.execute(method as ComputerUseHostMethod, params as never)) as ComputerUseHostRpc[M]["result"];
  }

  respondAuthorization(requestId: string, decision: ComputerUseAuthorizationDecision): void {
    const pending = this.pending.get(requestId);
    if (!pending) throw new DesktopControlError("INVALID_REQUEST", "Computer Use authorization request is stale");
    if (decision !== "deny" && decision !== "allow-session") {
      throw new DesktopControlError("INVALID_REQUEST", "Computer Use authorization decision is invalid");
    }
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    if (decision === "deny") {
      this.options.emit({ type: "authorization-resolved", requestId, outcome: "denied" });
      pending.reject(new DesktopControlError("USER_DENIED", "The user denied Computer Use access"));
      return;
    }
    try {
      this.policy.grantSession(pending.request.sessionId, pending.request.minimumPermission, pending.request.source);
      void this.captureInputBaseline(pending.request.sessionId);
      this.options.emit({ type: "authorization-resolved", requestId, outcome: "allowed-session" });
      pending.resolve();
    } catch (error) {
      pending.reject(
        error instanceof Error ? error : new DesktopControlError("CAPABILITY_DISABLED", "Authorization failed"),
      );
    }
  }

  stopAll(): void {
    for (const pending of [...this.pending.values()]) {
      clearTimeout(pending.timer);
      this.options.emit({ type: "authorization-resolved", requestId: pending.request.id, outcome: "cancelled" });
      pending.reject(new DesktopControlError("USER_DENIED", "Computer Use was stopped by the user"));
    }
    this.pending.clear();
    this.syntheticInputTicks.clear();
    this.policy.revokeAll();
  }

  private settings(): ComputerUseSettings {
    return normalizeComputerUseSettings(this.options.getSettings());
  }

  private signature(): string {
    const settings = this.settings();
    return JSON.stringify([settings.enabled, settings.mode, this.options.getCapability().ready]);
  }

  private async requestAuthorization(
    sessionId: string,
    source: ComputerUseSource,
    targetMethod: string,
  ): Promise<{
    id: string;
    sessionId: string;
    permission: "read" | "interact";
    policyRevision: number;
    expiresAt: number;
  }> {
    if (source !== "local") throw new DesktopControlError("CAPABILITY_DISABLED", "Computer Use is local-only");
    if (!this.policy.getSnapshot().enabled)
      throw new DesktopControlError("COMPUTER_USE_DISABLED", "Computer Use is disabled");
    if (!this.policy.getSnapshot().ready)
      throw new DesktopControlError("CAPABILITY_DISABLED", "Computer Use is not ready");
    if (!(targetMethod in COMPUTER_USE_HOST_METHOD_PERMISSION)) {
      throw new DesktopControlError("INVALID_REQUEST", "Computer Use target method is invalid");
    }
    const minimumPermission = COMPUTER_USE_HOST_METHOD_PERMISSION[targetMethod as ComputerUseHostMethod];
    if (this.policy.getSnapshot().mode === "auto") {
      const lease = this.policy.grantSession(sessionId, minimumPermission, source);
      void this.captureInputBaseline(sessionId);
      return lease;
    }
    if (!this.options.isRendererAvailable()) {
      throw new DesktopControlError("CAPABILITY_DISABLED", "The local authorization UI is unavailable");
    }
    const existing = [...this.pending.values()].find((pending) => pending.request.sessionId === sessionId);
    if (existing) {
      if (existing.request.minimumPermission === minimumPermission) {
        await existing.promise;
        return this.policy.issueLease(sessionId);
      }
      try {
        await existing.promise;
      } catch {
        // A higher-tier request is independently evaluated after the current dialog resolves.
      }
      return this.requestAuthorization(sessionId, source, targetMethod);
    }
    const createdAt = this.now();
    const request: ComputerUseAuthorizationRequest = {
      id: this.createId(),
      sessionId,
      source,
      minimumPermission,
      targetMethod,
      createdAt,
      expiresAt: createdAt + this.authorizationTimeoutMs,
    };
    let resolvePromise!: () => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const pending: PendingAuthorization = {
      request,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      timer: setTimeout(() => {
        this.pending.delete(request.id);
        this.options.emit({ type: "authorization-resolved", requestId: request.id, outcome: "timeout" });
        rejectPromise(new DesktopControlError("AUTHORIZATION_TIMEOUT", "Computer Use authorization timed out"));
      }, this.authorizationTimeoutMs),
    };
    this.pending.set(request.id, pending);
    this.options.emit({ type: "authorization-request", request: structuredClone(request) });
    await promise;
    return this.policy.issueLease(sessionId);
  }

  private cancelSession(sessionId: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.request.sessionId !== sessionId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      this.options.emit({ type: "authorization-resolved", requestId: id, outcome: "cancelled" });
      pending.reject(new DesktopControlError("CAPABILITY_DISABLED", "Computer Use authorization was cancelled"));
    }
  }

  private async execute<M extends ComputerUseHostMethod>(
    method: M,
    params: ComputerUseHostParams<M>,
  ): Promise<ComputerUseHostResult<M>> {
    const context = params as ComputerUseHostParams<M> & {
      sessionId: string;
      capabilityLeaseId: string;
      policyRevision: number;
      requestId: string;
    };
    const required = COMPUTER_USE_HOST_METHOD_PERMISSION[method];
    this.policy.assertRequest(context, required);
    const helper = this.requireHelper();
    await this.assertNoUserInput(context.sessionId, helper);
    this.options.emit({ type: "action", sessionId: context.sessionId, method, state: "started" });
    try {
      const result = await this.dispatch(method, params, helper);
      if (method === "computerUse.pointer" || method === "computerUse.input") {
        await this.captureSyntheticInput(context.sessionId, helper);
      }
      this.options.emit({ type: "action", sessionId: context.sessionId, method, state: "finished" });
      appendMainLog(`computer-use ${method} session=${context.sessionId}`);
      return result as ComputerUseHostResult<M>;
    } catch (error) {
      this.options.emit({ type: "action", sessionId: context.sessionId, method, state: "failed" });
      appendMainLog(
        `computer-use ${method} failed session=${context.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  private async dispatch<M extends ComputerUseHostMethod>(
    method: M,
    params: ComputerUseHostParams<M>,
    helper: WindowsManagedProcessHelperDescriptor,
  ): Promise<ComputerUseHostResult<M>> {
    if (method === "computerUse.observe") {
      return {
        ...parseWindows(await invokeHelper(helper, { action: "list_windows" })),
        untrustedScreenContent: true,
      } as ComputerUseHostResult<M>;
    }
    if (method === "computerUse.screenshot") {
      const body = params as ComputerUseHostParams<"computerUse.screenshot">;
      const result = await invokeHelper(helper, {
        action: "screenshot",
        ...(body.maxWidth === undefined ? {} : { maxWidth: body.maxWidth }),
        ...(body.maxHeight === undefined ? {} : { maxHeight: body.maxHeight }),
      });
      if (result.mime !== "image/png" || typeof result.base64 !== "string" || !result.base64) {
        throw new DesktopControlError("HELPER_PROTOCOL", "Computer Use helper returned an invalid screenshot");
      }
      return {
        mime: "image/png",
        base64: result.base64,
        width: numberValue(result.width, 1, 8_192),
        height: numberValue(result.height, 1, 8_192),
        untrustedScreenContent: true,
      } as ComputerUseHostResult<M>;
    }
    if (method === "computerUse.pointer") {
      const body = params as ComputerUseHostParams<"computerUse.pointer">;
      await invokeHelper(helper, {
        action: "pointer",
        pointer: body as unknown as Record<string, unknown>,
      });
      return { ok: true } as ComputerUseHostResult<M>;
    }
    if (method === "computerUse.input") {
      const body = params as ComputerUseHostParams<"computerUse.input">;
      await invokeHelper(helper, { action: "input", input: body as unknown as Record<string, unknown> });
      return { ok: true } as ComputerUseHostResult<M>;
    }
    if (method === "computerUse.app") {
      const body = params as ComputerUseHostParams<"computerUse.app">;
      if (body.action === "list") {
        return {
          ok: true,
          ...parseWindows(await invokeHelper(helper, { action: "list_windows" })),
        } as ComputerUseHostResult<M>;
      }
      if (body.action === "focus") {
        if (!Number.isSafeInteger(body.handle) || (body.handle ?? 0) <= 0) {
          throw new DesktopControlError("INVALID_REQUEST", "A valid window handle is required");
        }
        await invokeHelper(helper, { action: "focus_window", handle: body.handle! });
        return { ok: true } as ComputerUseHostResult<M>;
      }
      if (body.action === "launch") {
        await this.launchPath(body.path);
        return { ok: true } as ComputerUseHostResult<M>;
      }
    }
    throw new DesktopControlError("INVALID_REQUEST", "Computer Use method is invalid");
  }

  private requireHelper(): WindowsManagedProcessHelperDescriptor {
    const helper = this.options.getHelper();
    if (!helper) throw new DesktopControlError("HELPER_MISSING", "The verified Windows helper is unavailable");
    return helper;
  }

  private async launchPath(value: string | undefined): Promise<void> {
    if (!value || !path.isAbsolute(value) || value.includes("\0")) {
      throw new DesktopControlError("INVALID_REQUEST", "A valid absolute application path is required");
    }
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(value);
    } catch {
      throw new DesktopControlError("INVALID_REQUEST", "The application path does not exist");
    }
    if (!stat.isFile()) throw new DesktopControlError("INVALID_REQUEST", "The application path is not a file");
    const error = await shell.openPath(value);
    if (error) throw new DesktopControlError("ACTION_FAILED", `Windows could not open the application: ${error}`);
  }

  private async captureInputBaseline(sessionId: string): Promise<void> {
    try {
      const helper = this.options.getHelper();
      if (!helper) return;
      const status = await invokeHelper(helper, { action: "input_status" });
      this.syntheticInputTicks.set(sessionId, numberValue(status.lastInputTick, 0, 0xffff_ffff));
    } catch {
      // A missing baseline fails open for observation only; input actions still require a fresh status below.
    }
  }

  private async assertNoUserInput(sessionId: string, helper: WindowsManagedProcessHelperDescriptor): Promise<void> {
    const status = await invokeHelper(helper, { action: "input_status" });
    const lastInputTick = numberValue(status.lastInputTick, 0, 0xffff_ffff);
    const nowTick = numberValue(status.nowTick, 0, 0xffff_ffff);
    const prior = this.syntheticInputTicks.get(sessionId);
    const age = (nowTick - lastInputTick) >>> 0;
    if (prior !== undefined && lastInputTick !== prior && age < 750) {
      throw new DesktopControlError("USER_TOOK_CONTROL", "The user is active; Computer Use paused", {
        retryable: true,
      });
    }
  }

  private async captureSyntheticInput(sessionId: string, helper: WindowsManagedProcessHelperDescriptor): Promise<void> {
    try {
      const status = await invokeHelper(helper, { action: "input_status" });
      this.syntheticInputTicks.set(sessionId, numberValue(status.lastInputTick, 0, 0xffff_ffff));
    } catch {
      // The action already succeeded; a status failure must not rewrite its result.
    }
  }
}

function parseWindows(value: Record<string, unknown>): { windows: ComputerUseWindowInfo[]; truncated: boolean } {
  if (!Array.isArray(value.windows))
    throw new DesktopControlError("HELPER_PROTOCOL", "Computer Use helper returned invalid windows");
  const windows = value.windows.slice(0, 128).map((entry): ComputerUseWindowInfo => {
    if (!entry || typeof entry !== "object") throw new DesktopControlError("HELPER_PROTOCOL", "Invalid window record");
    const record = entry as Record<string, unknown>;
    const bounds = record.bounds as Record<string, unknown> | undefined;
    if (!bounds) throw new DesktopControlError("HELPER_PROTOCOL", "Invalid window bounds");
    return {
      handle: numberValue(record.handle, 1, Number.MAX_SAFE_INTEGER),
      title: typeof record.title === "string" ? record.title.slice(0, 4_096) : "",
      pid: numberValue(record.pid, 0, 0xffff_ffff),
      foreground: record.foreground === true,
      bounds: {
        x: numberValue(bounds.x, -32_768, 32_767),
        y: numberValue(bounds.y, -32_768, 32_767),
        width: numberValue(bounds.width, 0, 65_535),
        height: numberValue(bounds.height, 0, 65_535),
      },
    };
  });
  return { windows, truncated: value.windows.length > windows.length };
}

function numberValue(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new DesktopControlError("HELPER_PROTOCOL", "Computer Use helper returned an invalid number");
  }
  return value;
}
