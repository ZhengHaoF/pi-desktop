import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TObject, type TProperties } from "typebox";
import { Compile } from "typebox/compile";
import {
  BROWSER_HOST_METHOD_PERMISSION,
  BROWSER_INPUT_KEY_DESCRIPTION,
  BROWSER_PERMISSION_RANK,
} from "../contract/browser";
import type {
  BrowserHostMethod,
  BrowserHostParams,
  BrowserHostResult,
  BrowserPermissionLevel,
  BrowserCapabilitySnapshot,
} from "../contract/browser";
import { BROWSER_DEVICE_LIMITS, BROWSER_DEVICE_PRESETS } from "../contract/browser-device";
import { callMain } from "./parent-rpc";
import { BROWSER_CANONICAL_GUIDELINES, browserAgentRuntime } from "./browser-agent-runtime";
import { isFilePathAllowed } from "./file-access-core";
export { getBrowserSessionSource, setBrowserSessionSource } from "./session-source";
import { getBrowserSessionSource } from "./session-source";

export const BROWSER_TOOL_PERMISSIONS = {
  browser_tab: "read",
  browser_device: "interact",
  browser_inspect: "read",
  browser_read: "read",
  browser_screenshot: "read",
  browser_pointer: "interact",
  browser_input: "interact",
  browser_wait: "read",
  browser_request_user_help: "read",
  browser_upload: "interact",
  browser_downloads: "read",
  browser_batch: "read",
  browser_js: "advanced",
  browser_get_cookies: "advanced",
  browser_set_cookies: "advanced",
  browser_header_rules: "advanced",
  browser_send_cdp_command: "advanced",
  browser_network: "advanced",
  browser_console: "advanced",
  browser_clipboard: "advanced",
  browser_extra: "read",
} as const satisfies Record<string, BrowserPermissionLevel>;

export const BROWSER_TOOL_NAMES = Object.keys(BROWSER_TOOL_PERMISSIONS) as Array<keyof typeof BROWSER_TOOL_PERMISSIONS>;
const BROWSER_TOOL_NAME_SET = new Set<string>(BROWSER_TOOL_NAMES);

const CORE_EXPOSED_BROWSER_TOOLS = [
  "browser_tab",
  "browser_inspect",
  "browser_pointer",
  "browser_input",
  "browser_request_user_help",
  "browser_js",
  "browser_extra",
] as const satisfies ReadonlyArray<keyof typeof BROWSER_TOOL_PERMISSIONS>;

const BROWSER_EXTRA_SUBTOOLS = [
  "read",
  "screenshot",
  "wait",
  "batch",
  "device",
  "upload",
  "downloads",
  "get_cookies",
  "set_cookies",
  "header_rules",
  "send_cdp_command",
  "network",
  "console",
  "clipboard",
] as const;

type BrowserExtraSubtool = (typeof BROWSER_EXTRA_SUBTOOLS)[number];

const ADVANCED_EXTRA_SUBTOOLS = new Set<BrowserExtraSubtool>([
  "get_cookies",
  "set_cookies",
  "header_rules",
  "send_cdp_command",
  "network",
  "console",
  "clipboard",
]);

export function isBrowserToolName(name: string): boolean {
  return BROWSER_TOOL_NAME_SET.has(name);
}

export function browserToolNamesForSnapshot(snapshot: BrowserCapabilitySnapshot): string[] {
  if (!snapshot.browserEnabled || !snapshot.automationEnabled) return [];
  return CORE_EXPOSED_BROWSER_TOOLS.filter((name) => {
    // The merged JavaScript tool exposes execute/list/get; it stays hidden
    // until both Advanced Browser Mode and Agent-JavaScript are enabled.
    if (name === "browser_js") {
      return snapshot.advancedEnabled && snapshot.agentJavaScriptEnabled === true;
    }
    return true;
  });
}

type ToolContext = { sessionManager: { getSessionId(): string } };

async function browserCall<
  M extends Exclude<
    BrowserHostMethod,
    | "browser.capabilities"
    | "browser.requestAuthorization"
    | "browser.sessionEnded"
    | "browser.cancelSessionActions"
    | "browser.requestRouteBypass"
    | "browser.requestResumeAfterUserControl"
  >,
>(
  method: M,
  params: Omit<BrowserHostParams<M>, "sessionId" | "capabilityLeaseId" | "policyRevision" | "requestId">,
  ctx: ToolContext,
  runtimeParams?: Record<string, unknown>,
): Promise<BrowserHostResult<M>> {
  const sessionId = ctx.sessionManager.getSessionId();
  const requestId = randomUUID();
  const source = getBrowserSessionSource(ctx.sessionManager);
  if (source === "unknown") throw new Error("CAPABILITY_DISABLED: Session source is unavailable");
  let capabilities = await callMain<BrowserHostResult<"browser.capabilities">>("browser.capabilities", { sessionId });
  const required = BROWSER_HOST_METHOD_PERMISSION[method];
  if (
    !capabilities.lease ||
    BROWSER_PERMISSION_RANK[capabilities.lease.permission] < BROWSER_PERMISSION_RANK[required]
  ) {
    await callMain<BrowserHostResult<"browser.requestAuthorization">>(
      "browser.requestAuthorization",
      {
        sessionId,
        source,
        targetMethod: method,
        requestId,
      },
      130_000,
    );
    capabilities = await callMain<BrowserHostResult<"browser.capabilities">>("browser.capabilities", { sessionId });
  }
  if (!capabilities.lease) throw new Error("CAPABILITY_DISABLED: Browser authorization did not issue a lease");
  const request = {
    ...params,
    sessionId,
    capabilityLeaseId: capabilities.lease.id,
    policyRevision: capabilities.snapshot.revision,
    requestId,
  } as BrowserHostParams<M>;
  const policyRequest = {
    ...(request as unknown as Record<string, unknown>),
    ...(runtimeParams ?? {}),
  };
  for (;;) {
    const attempt = browserAgentRuntime.beforeCall(sessionId, method, policyRequest, capabilities.snapshot.revision);
    try {
      const result = await callMain<BrowserHostResult<M>>(method, request, callTimeoutMs(method, params));
      browserAgentRuntime.afterSuccess(sessionId, attempt.attemptKey, result, method, policyRequest);
      return result;
    } catch (error) {
      browserAgentRuntime.afterError(sessionId, attempt.attemptKey, policyRequest, error);
      if (!browserAgentRuntime.canAutoRetry(error, method, attempt.attemptNumber)) {
        throw browserAgentRuntime.exhaustedAutoRetryError(error, method, attempt.attemptNumber);
      }
      const delay = browserAgentRuntime.retryAfterMs(error);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function textResult(value: unknown, sessionId?: string) {
  const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "null");
  if (sessionId) browserAgentRuntime.recordResultText(sessionId, text.length);
  return {
    content: [
      {
        type: "text" as const,
        text,
      },
    ],
    details: undefined,
  };
}

const BACKGROUND_TAB_NOTE =
  'visible=false is normal for a background tab: it still loads and accepts all browser tools. visible only means the tab is currently shown in the desktop Browser panel, which requires the desktop app to display this conversation with its window visible (phone/remote sessions have no desktop Browser panel). Because document.visibilityState is "hidden" while visible=false, Chromium pauses requestAnimationFrame and CSS/Vue <Transition> animations (including out-in route transitions) until the tab is shown via browser_tab action="activate".';

/** Attach the background-tab explanation so an agent never reads visible=false as a failure. */
function tabResult(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { visible?: unknown }).visible === false
  ) {
    return { ...(value as Record<string, unknown>), visibilityNote: BACKGROUND_TAB_NOTE };
  }
  return value;
}

function tool<P extends TProperties>(
  name: keyof typeof BROWSER_TOOL_PERMISSIONS,
  description: string,
  parameters: TObject<P>,
  execute: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ReturnType<typeof textResult>>,
): ToolDefinition {
  return defineTool({
    name,
    label: name.replaceAll("_", " "),
    description,
    promptSnippet: `${name}: ${description}`,
    promptGuidelines: [...BROWSER_CANONICAL_GUIDELINES],
    parameters,
    executionMode: "sequential",
    async execute(_toolCallId, input, signal, _onUpdate, ctx) {
      if (signal?.aborted) throw new Error("ACTION_CANCELLED: Browser action was cancelled before it started");
      const running = execute(input as Record<string, unknown>, ctx);
      if (!signal) return running;
      const sessionId = ctx.sessionManager.getSessionId();
      // A click can wait out a slow navigation far longer than the stop grace.
      // Aborting must therefore cancel the action in Main and answer now, so the
      // execution settles as cancelled instead of finishing with an unknown
      // outcome after the turn already ended.
      let removeAbortListener: (() => void) | undefined;
      const stopped = new Promise<never>((_resolve, reject) => {
        const onAbort = () => {
          void callMain("browser.cancelSessionActions", { sessionId }, 5_000).catch(() => undefined);
          reject(new Error("ACTION_CANCELLED: Browser action was cancelled because the session stopped"));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", onAbort);
      });
      // The race may answer first; the abandoned call rejecting later is expected.
      running.catch(() => undefined);
      try {
        return await Promise.race([running, stopped]);
      } finally {
        removeAbortListener?.();
      }
    },
  });
}

// Navigation can be configured up to 300 seconds; leave time for tab setup and the RPC response.
const BROWSER_OPEN_TIMEOUT_MS = 315_000;

function callTimeoutMs(
  method: Exclude<
    BrowserHostMethod,
    | "browser.capabilities"
    | "browser.requestAuthorization"
    | "browser.sessionEnded"
    | "browser.cancelSessionActions"
    | "browser.requestRouteBypass"
    | "browser.requestResumeAfterUserControl"
  >,
  params: Record<string, unknown>,
): number {
  if (method === "browser.open") return BROWSER_OPEN_TIMEOUT_MS;
  if (method === "browser.requestUserHelp") {
    const requested = typeof params.timeoutMs === "number" ? params.timeoutMs : 5 * 60_000;
    return Math.min(30 * 60_000 + 15_000, requested + 15_000);
  }
  if (
    method === "browser.wait" ||
    method === "browser.networkWait" ||
    method === "browser.consoleWait" ||
    method === "browser.executeJavaScript" ||
    method === "browser.downloadWait" ||
    method === "browser.uploadFiles" ||
    method === "browser.batch"
  ) {
    return 125_000;
  }
  return 35_000;
}
const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const tabId = Type.String({
  minLength: 36,
  maxLength: 36,
  pattern: uuidPattern,
  description: "Full Browser tab UUID; copy it exactly and never abbreviate it",
});
const snapshotId = Type.String({
  minLength: 36,
  maxLength: 36,
  pattern: uuidPattern,
  description: "Full snapshot UUID from the most recent browser_inspect result",
});
const elementRef = Type.String({
  minLength: 2,
  maxLength: 32,
  pattern: "^e[1-9][0-9]*$",
  description: "Element ref from the most recent browser_inspect result",
});
const snapshotGeneration = Type.Integer({
  minimum: 0,
  description: "Generation from the same browser_inspect result as snapshotId and ref",
});
const url = Type.String({
  minLength: 1,
  maxLength: 8192,
  description: "Absolute http(s) or local file:// URL; browser_tab open also accepts a bare host or local file path",
});

const SNAPSHOT_CONTEXT_FIELDS = new Set(["ref", "fromRef", "toRef", "snapshotId", "generation"]);

function requireActionFields(input: Record<string, unknown>, action: string, fields: readonly string[]): void {
  const missing = fields.filter(
    (field) => input[field] === undefined || (field === "tabId" && typeof input[field] !== "string"),
  );
  if (missing.length === 0) return;
  const needsSnapshot = missing.some((field) => SNAPSHOT_CONTEXT_FIELDS.has(field));
  const needsTab = missing.includes("tabId");
  const hint = needsSnapshot ? " (obtain ref, snapshotId, and generation from the latest browser_inspect result)" : "";
  const tabHint = needsTab ? ' (if no Browser tab is open yet, create one with browser_tab action="open")' : "";
  throw new Error(
    `INVALID_BROWSER_REQUEST: Missing required parameter(s) for action "${action}": ${missing.join(", ")}${hint}${tabHint}`,
  );
}

function requireTab(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("INVALID_BROWSER_REQUEST: tabId is required for this action");
  }
  return value;
}

function deviceModeSchema() {
  const { minSize, maxSize, minDpr, maxDpr } = BROWSER_DEVICE_LIMITS;
  const orientation = Type.Optional(Type.Union([Type.Literal("portrait"), Type.Literal("landscape")]));
  const touch = Type.Optional(Type.Boolean());
  return Type.Union([
    Type.Object({
      mode: Type.Literal("desktop"),
      width: Type.Optional(Type.Integer({ minimum: minSize, maximum: maxSize })),
      height: Type.Optional(Type.Integer({ minimum: minSize, maximum: maxSize })),
      dpr: Type.Optional(Type.Number({ minimum: minDpr, maximum: maxDpr })),
    }),
    Type.Object({ mode: Type.Literal("rotate") }),
    Type.Object({
      mode: Type.Literal("preset"),
      presetId: Type.Union(Object.keys(BROWSER_DEVICE_PRESETS).map((id) => Type.Literal(id))),
      orientation,
      touch,
    }),
    Type.Object({
      mode: Type.Literal("custom"),
      width: Type.Integer({ minimum: minSize, maximum: maxSize }),
      height: Type.Integer({ minimum: minSize, maximum: maxSize }),
      dpr: Type.Number({ minimum: minDpr, maximum: maxDpr }),
      orientation,
      touch,
    }),
  ]);
}

function inputModifiers() {
  return Type.Optional(
    Type.Array(
      Type.Union([Type.Literal("alt"), Type.Literal("control"), Type.Literal("meta"), Type.Literal("shift")]),
      { maxItems: 4, uniqueItems: true },
    ),
  );
}

function visualCompareTarget() {
  return Type.Object({
    tabId,
    snapshotId: Type.Optional(snapshotId),
    ref: Type.Optional(elementRef),
    generation: Type.Optional(snapshotGeneration),
  });
}

function consoleLevels() {
  return Type.Array(
    Type.Union([Type.Literal("error"), Type.Literal("warning"), Type.Literal("info"), Type.Literal("debug")]),
    { maxItems: 4, uniqueItems: true },
  );
}

export interface BrowserToolDefinitionsOptions {
  /** Base working directory for relative screenshot output paths. */
  cwd?: string;
  /** Allowed local roots where screenshots may be saved (defaults to [cwd]). */
  allowedRoots?: readonly string[];
  /** Whether saving captured screenshots to disk is permitted by session policy. */
  canWriteFiles?: () => boolean;
  /** True when the session targets only remote folders without a local workspace. */
  remoteOnly?: boolean;
}

function inferScreenshotFormatFromPath(targetPath: string): "jpeg" | undefined {
  const ext = path.extname(targetPath).toLowerCase();
  return ext === ".jpg" || ext === ".jpeg" ? "jpeg" : undefined;
}

function resolveAllowedWriteTarget(
  requestedPath: string,
  options: BrowserToolDefinitionsOptions,
  labels: { noun: string; pathField: string; remoteHint?: string },
): { resolvedPath: string; displayPath: string } {
  const trimmed = requestedPath.trim();
  if (!trimmed) throw new Error(`INVALID_BROWSER_REQUEST: ${labels.pathField} must not be empty`);
  if (options.remoteOnly) {
    throw new Error(
      `INVALID_BROWSER_REQUEST: Saving ${labels.noun.toLowerCase()}s to disk is unavailable in remote-only sessions${labels.remoteHint ? `; ${labels.remoteHint}` : ""}`,
    );
  }
  if (options.canWriteFiles && !options.canWriteFiles()) {
    throw new Error(
      `TOOL_PERMISSION_DENIED: write permission is required to save ${labels.noun.toLowerCase()}s to disk`,
    );
  }
  if (!options.cwd) {
    throw new Error(
      `INVALID_BROWSER_REQUEST: Saving ${labels.noun.toLowerCase()}s requires an active local workspace directory`,
    );
  }
  const baseCwd = path.resolve(options.cwd);
  const allowedRoots = new Set<string>([baseCwd, ...(options.allowedRoots ?? []).map((root) => path.resolve(root))]);
  const resolvedPath = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseCwd, trimmed);
  if (!isFilePathAllowed(resolvedPath, allowedRoots)) {
    throw new Error(
      `TOOL_PERMISSION_DENIED: ${labels.noun} path is outside allowed project directories: ${requestedPath}`,
    );
  }
  const relative = path.relative(baseCwd, resolvedPath);
  const displayPath =
    relative && !relative.startsWith("..") && !path.isAbsolute(relative)
      ? relative.replaceAll("\\", "/")
      : resolvedPath;
  return { resolvedPath, displayPath };
}

function resolveScreenshotSaveTarget(
  requestedPath: string,
  options: BrowserToolDefinitionsOptions,
): { resolvedPath: string; displayPath: string } {
  return resolveAllowedWriteTarget(requestedPath, options, {
    noun: "Screenshot",
    pathField: "path",
    remoteHint: "omit path for an inline image",
  });
}

async function writeScreenshotFile(resolvedPath: string, base64: string): Promise<number> {
  await mkdir(path.dirname(resolvedPath), { recursive: true });
  const bytes = Buffer.from(base64, "base64");
  await writeFile(resolvedPath, bytes);
  return bytes.length;
}

function describePropertySchema(key: string, prop: unknown, isRequired: boolean): string {
  const anyOf =
    prop && typeof prop === "object" && "anyOf" in prop && Array.isArray((prop as { anyOf?: unknown }).anyOf)
      ? (prop as { anyOf: Array<{ const?: unknown }> }).anyOf
      : undefined;
  const literals =
    anyOf && anyOf.length > 0 && anyOf.every((entry) => entry && typeof entry === "object" && "const" in entry)
      ? anyOf.map((entry) => JSON.stringify(entry.const)).join("|")
      : undefined;
  if (literals) {
    return isRequired ? `${key} (required: ${literals})` : `${key}?: ${literals}`;
  }
  return `${key}${isRequired ? " (required)" : "?"}`;
}

function describeSubtoolSchema(schema: TObject<TProperties>): string {
  const props = schema.properties ?? {};
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(props)
    .map(([key, prop]) => describePropertySchema(key, prop, required.has(key)))
    .join(", ");
}

export function createBrowserToolDefinitions(options: BrowserToolDefinitionsOptions = {}): ToolDefinition[] {
  const definitions: ToolDefinition[] = [
    tool(
      "browser_tab",
      'Manage this session\'s tabs plus tabs the user opened manually in the Browser panel (shared tabs, included by list). Actions: open, activate, list, navigate, back, forward, reload, close, resume. Close only works on tabs this session opened; manually opened tabs stay open for the user. Tabs run silently in the background by default and still load and accept all browser tools. Use activate (or pass activate: true on open) when the user should watch or control the tab in the desktop Browser panel. In tab results, visible only says whether the tab is currently shown in the desktop Browser panel: false is normal for background tabs and is not a failure, and visible=true requires the desktop app to be displaying this conversation with its window visible (phone/remote sessions have no desktop Browser panel). While visible=false, document.visibilityState is "hidden", so Chromium pauses requestAnimationFrame and CSS/Vue <Transition> animations until the tab is activated. Use resume after USER_TOOK_CONTROL to ask the user for approval to continue.',
      Type.Object({
        action: Type.Union([
          Type.Literal("open"),
          Type.Literal("activate"),
          Type.Literal("list"),
          Type.Literal("navigate"),
          Type.Literal("back"),
          Type.Literal("forward"),
          Type.Literal("reload"),
          Type.Literal("close"),
          Type.Literal("resume"),
        ]),
        tabId: Type.Optional(tabId),
        url: Type.Optional(url),
        profileId: Type.Optional(Type.String({ maxLength: 128 })),
        activate: Type.Optional(
          Type.Boolean({
            description:
              "On open: ask for the tab to be presented in the desktop Browser panel. Best-effort; visible=false is normal for background tabs.",
          }),
        ),
      }),
      async (input, ctx) => {
        const sessionId = ctx.sessionManager.getSessionId();
        const action = input.action;
        if (action === "resume") {
          const source = getBrowserSessionSource(ctx.sessionManager);
          if (source === "unknown") throw new Error("CAPABILITY_DISABLED: Session source is unavailable");
          const capabilities = await callMain<BrowserHostResult<"browser.capabilities">>("browser.capabilities", {
            sessionId,
          });
          if (!capabilities.lease) {
            throw new Error("CAPABILITY_DISABLED: Browser authorization is required before resuming");
          }
          const result = await callMain<BrowserHostResult<"browser.requestResumeAfterUserControl">>(
            "browser.requestResumeAfterUserControl",
            {
              sessionId,
              capabilityLeaseId: capabilities.lease.id,
              policyRevision: capabilities.snapshot.revision,
              requestId: randomUUID(),
              source,
            },
            70_000,
          );
          if (result.allowed) browserAgentRuntime.resumeAfterUserControl(sessionId);
          return textResult({ ok: true, resumed: result.allowed }, sessionId);
        }
        if (action === "open") {
          requireActionFields(input, "open", ["url"]);
          const result = await browserCall(
            "browser.open",
            {
              url: input.url as string,
              ...(input.profileId === undefined ? {} : { profileId: input.profileId as string }),
              ...(input.activate === undefined ? {} : { activate: input.activate as boolean }),
            },
            ctx,
          );
          return textResult(tabResult(result), sessionId);
        }
        if (action === "activate") {
          return textResult(
            tabResult(await browserCall("browser.activateTab", { tabId: requireTab(input.tabId) }, ctx)),
            sessionId,
          );
        }
        if (action === "list") return textResult(await browserCall("browser.listTabs", {}, ctx), sessionId);
        if (action === "navigate") {
          requireActionFields(input, "navigate", ["tabId", "url"]);
          return textResult(
            await browserCall("browser.navigate", { tabId: input.tabId as string, url: input.url as string }, ctx),
            sessionId,
          );
        }
        if (action === "back" || action === "forward" || action === "reload") {
          const method =
            action === "back" ? "browser.back" : action === "forward" ? "browser.forward" : "browser.reload";
          return textResult(await browserCall(method, { tabId: requireTab(input.tabId) }, ctx), sessionId);
        }
        if (action === "close") {
          return textResult(await browserCall("browser.close", { tabId: requireTab(input.tabId) }, ctx), sessionId);
        }
        throw new Error("INVALID_BROWSER_REQUEST: tab action is invalid");
      },
    ),
    tool(
      "browser_device",
      "Change a tab's device preview without reloading: desktop (fit panel, or pass width and height for a desktop viewport without mobile UA/touch), phone preset, custom mobile CSS size/DPR, rotate, or touch.",
      Type.Object({ tabId, device: deviceModeSchema() }),
      async (input, ctx) =>
        textResult(
          await browserCall(
            "browser.setDeviceMode",
            { tabId: requireTab(input.tabId), device: input.device as never },
            ctx,
          ),
          ctx.sessionManager.getSessionId(),
        ),
    ),
    defineTool({
      name: "browser_inspect",
      label: "browser inspect",
      description:
        "Atomically inspect this session's tabs (including manually opened shared tabs) with compact page text, live viewport metrics (innerWidth, innerHeight, clientWidth, scrollWidth, devicePixelRatio, horizontalOverflow), and element refs. Every result includes both snapshotId and generation required by pointer/input/upload calls. Deltas stay compact when refs are stable; structural ref drift returns a full snapshot. The default has no screenshot; enable one only for visual evidence.",
      promptSnippet: "browser_inspect: compact page state first, then reuse sinceInspectionId for deltas",
      promptGuidelines: [...BROWSER_CANONICAL_GUIDELINES],
      parameters: Type.Object({
        tabId: Type.Optional(tabId),
        sinceInspectionId: Type.Optional(
          Type.String({
            minLength: 36,
            maxLength: 36,
            pattern: uuidPattern,
            description: "Full inspection UUID from the previous browser_inspect result",
          }),
        ),
        maxNodes: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 1000, description: "Visible interactive nodes; defaults to 100" }),
        ),
        maxTextChars: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 60000,
            description: "Visible page text; defaults to 8000 characters; smaller values are clamped to 250",
          }),
        ),
        screenshot: Type.Optional(
          Type.Object(
            {
              enabled: Type.Boolean(),
              format: Type.Optional(Type.Union([Type.Literal("png"), Type.Literal("jpeg")])),
              quality: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
            },
            { description: "Disabled by default; enable only when the task needs visual evidence" },
          ),
        ),
      }),
      executionMode: "sequential",
      async execute(_toolCallId, input, _signal, _onUpdate, ctx) {
        const result = await browserCall("browser.inspect", input as never, ctx);
        const { screenshot, ...metadata } = result;
        const payload = screenshot
          ? {
              ...metadata,
              screenshotDimensions: { width: screenshot.width, height: screenshot.height, mode: screenshot.mode },
            }
          : metadata;
        const text = JSON.stringify(payload);
        browserAgentRuntime.recordResultText(ctx.sessionManager.getSessionId(), text.length);
        return {
          content: [
            { type: "text", text },
            ...(screenshot ? [{ type: "image" as const, data: screenshot.base64, mimeType: screenshot.mime }] : []),
          ],
          details: undefined,
        };
      },
    }),
    tool(
      "browser_read",
      "Read a page as structured content: article text, tables, links, or form fields. Prefer this over parsing flattened body text.",
      Type.Object({
        tabId,
        mode: Type.Union([
          Type.Literal("article"),
          Type.Literal("tables"),
          Type.Literal("links"),
          Type.Literal("forms"),
        ]),
        maxChars: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 60_000, description: "Smaller values are clamped to 500" }),
        ),
        maxRows: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
      }),
      async (input, ctx) =>
        textResult(
          await browserCall(
            "browser.read",
            {
              tabId: requireTab(input.tabId),
              mode: input.mode as "article" | "tables" | "links" | "forms",
              ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars as number }),
              ...(input.maxRows === undefined ? {} : { maxRows: input.maxRows as number }),
            },
            ctx,
          ),
          ctx.sessionManager.getSessionId(),
        ),
    ),
    defineTool({
      name: "browser_screenshot",
      label: "browser screenshot",
      description:
        "Capture a tab (viewport, bounded full page, or element) or compare two captures. Optionally pass path to save the captured image (or diff image for compare) directly to disk within the project. Prefer inspect deltas unless a dedicated image is necessary.",
      promptSnippet: "browser_screenshot: capture a tab or compare two captures",
      promptGuidelines: [...BROWSER_CANONICAL_GUIDELINES],
      parameters: Type.Object({
        action: Type.Union([Type.Literal("capture"), Type.Literal("compare")]),
        tabId: Type.Optional(tabId),
        mode: Type.Optional(Type.Union([Type.Literal("viewport"), Type.Literal("full-page"), Type.Literal("element")])),
        format: Type.Optional(Type.Union([Type.Literal("png"), Type.Literal("jpeg")])),
        quality: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        path: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4096,
            description:
              "Optional local file path (relative to cwd or inside an allowed project directory) to save the image to disk.",
          }),
        ),
        snapshotId: Type.Optional(snapshotId),
        ref: Type.Optional(elementRef),
        generation: Type.Optional(snapshotGeneration),
        left: Type.Optional(visualCompareTarget()),
        right: Type.Optional(visualCompareTarget()),
        threshold: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })),
        includeDiff: Type.Optional(Type.Boolean()),
      }),
      executionMode: "sequential",
      async execute(_toolCallId, input, _signal, _onUpdate, ctx) {
        const sessionId = ctx.sessionManager.getSessionId();
        const requestedPath = typeof input.path === "string" ? input.path : undefined;
        if (input.action === "compare" && requestedPath !== undefined && input.includeDiff !== true) {
          throw new Error('INVALID_BROWSER_REQUEST: path requires includeDiff=true when action="compare"');
        }
        const saveTarget =
          requestedPath === undefined ? undefined : resolveScreenshotSaveTarget(requestedPath, options);
        if (input.action === "compare") {
          requireActionFields(input, "compare", ["left", "right"]);
          const result = await browserCall(
            "browser.visualCompare",
            {
              left: input.left as never,
              right: input.right as never,
              ...(input.mode === undefined ? {} : { mode: input.mode }),
              ...(input.threshold === undefined ? {} : { threshold: input.threshold }),
              ...(input.includeDiff === undefined ? {} : { includeDiff: input.includeDiff }),
            } as never,
            ctx,
          );
          const { diff, ...metadata } = result;
          const savedBytes =
            saveTarget && diff ? await writeScreenshotFile(saveTarget.resolvedPath, diff.base64) : undefined;
          const payload =
            saveTarget && savedBytes !== undefined
              ? { ...metadata, savedPath: saveTarget.displayPath, resolvedPath: saveTarget.resolvedPath, savedBytes }
              : metadata;
          const text = JSON.stringify(payload, null, 2);
          browserAgentRuntime.recordResultText(sessionId, text.length);
          return {
            content: [
              { type: "text" as const, text },
              ...(diff ? [{ type: "image" as const, data: diff.base64, mimeType: diff.mime }] : []),
            ],
            details: undefined,
          };
        }
        const format =
          input.format === undefined && saveTarget
            ? inferScreenshotFormatFromPath(saveTarget.resolvedPath)
            : input.format;
        const result = await browserCall(
          "browser.screenshot",
          {
            tabId: requireTab(input.tabId),
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            ...(format === undefined ? {} : { format }),
            ...(input.quality === undefined ? {} : { quality: input.quality }),
            ...(input.snapshotId === undefined ? {} : { snapshotId: input.snapshotId }),
            ...(input.ref === undefined ? {} : { ref: input.ref }),
            ...(input.generation === undefined ? {} : { generation: input.generation }),
          } as never,
          ctx,
        );
        const savedBytes = saveTarget ? await writeScreenshotFile(saveTarget.resolvedPath, result.base64) : undefined;
        const savedNote =
          saveTarget && savedBytes !== undefined ? `; saved to ${saveTarget.displayPath} (${savedBytes} bytes)` : "";
        const viewportNote = result.viewport
          ? `; viewport ${result.viewport.innerWidth}×${result.viewport.innerHeight} CSS px @ ${result.viewport.devicePixelRatio}x${
              result.viewport.horizontalOverflow
                ? ` (horizontal overflow scrollWidth=${result.viewport.scrollWidth})`
                : ""
            }`
          : "";
        const text = `Screenshot of Browser tab ${result.tabId} (${result.width}×${result.height}, ${result.mode}, generation ${result.generation}${viewportNote})${savedNote}`;
        browserAgentRuntime.recordResultText(sessionId, text.length);
        return {
          content: [
            { type: "text" as const, text },
            { type: "image" as const, data: result.base64, mimeType: result.mime },
          ],
          details: undefined,
        };
      },
    }),
    tool(
      "browser_pointer",
      "Pointer and wheel actions on a tab. Actions and required fields: click (tabId, ref, snapshotId, generation), clickLocator (tabId, text and/or selector; optional exact, nearText, index), clickAt (tabId, x, y), hover (tabId, ref, snapshotId, generation), drag (tabId, fromRef, toRef, snapshotId, generation), dragAt (tabId, fromX, fromY, toX, toY; optional steps), scroll (tabId, deltaY).",
      Type.Object({
        action: Type.Union([
          Type.Literal("click"),
          Type.Literal("clickLocator"),
          Type.Literal("clickAt"),
          Type.Literal("hover"),
          Type.Literal("drag"),
          Type.Literal("dragAt"),
          Type.Literal("scroll"),
        ]),
        tabId,
        ref: Type.Optional(elementRef),
        snapshotId: Type.Optional(snapshotId),
        generation: Type.Optional(snapshotGeneration),
        text: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
        exact: Type.Optional(Type.Boolean()),
        selector: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
        nearText: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
        index: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
        fromRef: Type.Optional(elementRef),
        toRef: Type.Optional(elementRef),
        fromX: Type.Optional(Type.Number({ minimum: 0 })),
        fromY: Type.Optional(Type.Number({ minimum: 0 })),
        toX: Type.Optional(Type.Number({ minimum: 0 })),
        toY: Type.Optional(Type.Number({ minimum: 0 })),
        x: Type.Optional(Type.Number({ minimum: 0 })),
        y: Type.Optional(Type.Number({ minimum: 0 })),
        deltaX: Type.Optional(Type.Integer({ minimum: -100000, maximum: 100000 })),
        deltaY: Type.Optional(Type.Integer({ minimum: -100000, maximum: 100000 })),
        button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("middle"), Type.Literal("right")])),
        clickCount: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)])),
        modifiers: inputModifiers(),
        steps: Type.Optional(Type.Integer({ minimum: 2, maximum: 50 })),
      }),
      async (input, ctx) => {
        let result: unknown;
        if (input.action === "click") {
          requireActionFields(input, "click", ["tabId", "ref", "snapshotId", "generation"]);
          result = await browserCall(
            "browser.click",
            {
              tabId: input.tabId as string,
              ref: input.ref as string,
              snapshotId: input.snapshotId as string,
              generation: input.generation as number,
              ...(input.button === undefined ? {} : { button: input.button }),
              ...(input.clickCount === undefined ? {} : { clickCount: input.clickCount }),
              ...(input.modifiers === undefined ? {} : { modifiers: input.modifiers }),
            } as never,
            ctx,
          );
        } else if (input.action === "clickLocator") {
          requireActionFields(input, "clickLocator", ["tabId"]);
          const text = typeof input.text === "string" ? input.text.trim() : "";
          const selector = typeof input.selector === "string" ? input.selector.trim() : "";
          if (!text && !selector) {
            throw new Error('INVALID_BROWSER_REQUEST: Action "clickLocator" requires a non-empty text or selector');
          }
          result = await browserCall(
            "browser.clickLocator",
            {
              tabId: input.tabId as string,
              ...(text ? { text } : {}),
              ...(input.exact === undefined ? {} : { exact: input.exact }),
              ...(selector ? { selector } : {}),
              ...(typeof input.nearText === "string" && input.nearText.trim()
                ? { nearText: input.nearText.trim() }
                : {}),
              ...(input.index === undefined ? {} : { index: input.index }),
              ...(input.button === undefined ? {} : { button: input.button }),
              ...(input.clickCount === undefined ? {} : { clickCount: input.clickCount }),
              ...(input.modifiers === undefined ? {} : { modifiers: input.modifiers }),
            } as never,
            ctx,
          );
        } else if (input.action === "clickAt") {
          requireActionFields(input, "clickAt", ["tabId", "x", "y"]);
          result = await browserCall(
            "browser.clickAt",
            {
              tabId: input.tabId as string,
              x: input.x as number,
              y: input.y as number,
              ...(input.button === undefined ? {} : { button: input.button }),
              ...(input.clickCount === undefined ? {} : { clickCount: input.clickCount }),
              ...(input.modifiers === undefined ? {} : { modifiers: input.modifiers }),
            } as never,
            ctx,
          );
        } else if (input.action === "hover") {
          requireActionFields(input, "hover", ["tabId", "ref", "snapshotId", "generation"]);
          result = await browserCall(
            "browser.hover",
            {
              tabId: input.tabId as string,
              ref: input.ref as string,
              snapshotId: input.snapshotId as string,
              generation: input.generation as number,
            } as never,
            ctx,
          );
        } else if (input.action === "drag") {
          requireActionFields(input, "drag", ["tabId", "fromRef", "toRef", "snapshotId", "generation"]);
          result = await browserCall(
            "browser.drag",
            {
              tabId: input.tabId as string,
              fromRef: input.fromRef as string,
              toRef: input.toRef as string,
              snapshotId: input.snapshotId as string,
              generation: input.generation as number,
              ...(input.steps === undefined ? {} : { steps: input.steps }),
            } as never,
            ctx,
          );
        } else if (input.action === "dragAt") {
          requireActionFields(input, "dragAt", ["tabId", "fromX", "fromY", "toX", "toY"]);
          result = await browserCall(
            "browser.dragAt",
            {
              tabId: input.tabId as string,
              fromX: input.fromX as number,
              fromY: input.fromY as number,
              toX: input.toX as number,
              toY: input.toY as number,
              ...(input.steps === undefined ? {} : { steps: input.steps }),
            } as never,
            ctx,
          );
        } else {
          requireActionFields(input, "scroll", ["tabId", "deltaY"]);
          result = await browserCall(
            "browser.scroll",
            {
              tabId: input.tabId as string,
              deltaY: input.deltaY as number,
              ...(input.deltaX === undefined ? {} : { deltaX: input.deltaX }),
              ...(input.x === undefined ? {} : { x: Math.round(input.x as number) }),
              ...(input.y === undefined ? {} : { y: Math.round(input.y as number) }),
            } as never,
            ctx,
          );
        }
        return textResult(result, ctx.sessionManager.getSessionId());
      },
    ),
    tool(
      "browser_input",
      "Text and keyboard actions on a tab. Actions and required fields: type (tabId, ref, snapshotId, generation, text), press (tabId, key), select (tabId, ref, snapshotId, generation, plus value/label/index).",
      Type.Object({
        action: Type.Union([Type.Literal("type"), Type.Literal("press"), Type.Literal("select")]),
        tabId,
        ref: Type.Optional(elementRef),
        snapshotId: Type.Optional(snapshotId),
        generation: Type.Optional(snapshotGeneration),
        text: Type.Optional(Type.String({ maxLength: 65536 })),
        submit: Type.Optional(Type.Boolean()),
        key: Type.Optional(Type.String({ maxLength: 16, description: BROWSER_INPUT_KEY_DESCRIPTION })),
        modifiers: inputModifiers(),
        value: Type.Optional(Type.String({ maxLength: 4096 })),
        label: Type.Optional(Type.String({ maxLength: 4096 })),
        index: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000 })),
      }),
      async (input, ctx) => {
        let result: unknown;
        if (input.action === "type") {
          requireActionFields(input, "type", ["tabId", "ref", "snapshotId", "generation", "text"]);
          result = await browserCall(
            "browser.type",
            {
              tabId: input.tabId as string,
              ref: input.ref as string,
              snapshotId: input.snapshotId as string,
              generation: input.generation as number,
              text: input.text as string,
              ...(input.submit === undefined ? {} : { submit: input.submit }),
            } as never,
            ctx,
          );
        } else if (input.action === "press") {
          requireActionFields(input, "press", ["tabId", "key"]);
          result = await browserCall(
            "browser.press",
            {
              tabId: input.tabId as string,
              key: input.key as string,
              ...(input.modifiers === undefined ? {} : { modifiers: input.modifiers }),
            } as never,
            ctx,
          );
        } else {
          requireActionFields(input, "select", ["tabId", "ref", "snapshotId", "generation"]);
          result = await browserCall(
            "browser.select",
            {
              tabId: input.tabId as string,
              ref: input.ref as string,
              snapshotId: input.snapshotId as string,
              generation: input.generation as number,
              ...(input.value === undefined ? {} : { value: input.value }),
              ...(input.label === undefined ? {} : { label: input.label }),
              ...(input.index === undefined ? {} : { index: input.index }),
            } as never,
            ctx,
          );
        }
        return textResult(result, ctx.sessionManager.getSessionId());
      },
    ),
    tool(
      "browser_wait",
      "Wait for page load, network quiet, DOM stability, an actionable element, a selector, or visible text.",
      Type.Object({
        tabId,
        timeoutMs: Type.Optional(Type.Integer({ minimum: 50, maximum: 120000 })),
        condition: Type.Optional(
          Type.Union([
            Type.Literal("load"),
            Type.Literal("network-idle"),
            Type.Literal("dom-stable"),
            Type.Literal("selector"),
            Type.Literal("text"),
            Type.Literal("actionable"),
          ]),
        ),
        value: Type.Optional(Type.String({ maxLength: 4096 })),
        ref: Type.Optional(elementRef),
        snapshotId: Type.Optional(snapshotId),
        generation: Type.Optional(snapshotGeneration),
      }),
      async (input, ctx) =>
        textResult(await browserCall("browser.wait", input as never, ctx), ctx.sessionManager.getSessionId()),
    ),
    defineTool({
      name: "browser_request_user_help",
      label: "browser request user help",
      description:
        "Pause and ask the local user to complete a step only a human can do: login, captcha, two-factor code, or consent. Use after browser_inspect reports a blocker. The result includes a fresh inspection when the user finishes.",
      promptSnippet:
        "browser_request_user_help: pause for a human on login, captcha, 2FA, or consent; re-inspect after the user finishes",
      promptGuidelines: [...BROWSER_CANONICAL_GUIDELINES],
      parameters: Type.Object({
        tabId,
        kind: Type.Union([
          Type.Literal("login"),
          Type.Literal("captcha"),
          Type.Literal("two-factor"),
          Type.Literal("consent"),
          Type.Literal("agent-request"),
        ]),
        message: Type.String({ minLength: 1, maxLength: 2_000 }),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 1_800_000 })),
      }),
      executionMode: "sequential",
      async execute(_toolCallId, input, _signal, _onUpdate, ctx) {
        const result = await browserCall("browser.requestUserHelp", input as never, ctx);
        const { inspection, ...metadata } = result;
        const text = JSON.stringify(metadata);
        browserAgentRuntime.recordResultText(ctx.sessionManager.getSessionId(), text.length);
        return {
          content: [
            { type: "text" as const, text },
            ...(inspection ? [{ type: "text" as const, text: JSON.stringify(inspection) }] : []),
            ...(inspection?.screenshot
              ? [
                  {
                    type: "image" as const,
                    data: inspection.screenshot.base64,
                    mimeType: inspection.screenshot.mime,
                  },
                ]
              : []),
          ],
          details: undefined,
        };
      },
    }),
    tool(
      "browser_upload",
      "Upload local files to a file input from the latest snapshot after the user approves the file list. Paths must be absolute regular files.",
      Type.Object({
        tabId,
        ref: elementRef,
        snapshotId,
        generation: snapshotGeneration,
        paths: Type.Array(Type.String({ minLength: 1, maxLength: 4_096 }), { minItems: 1, maxItems: 20 }),
      }),
      async (input, ctx) =>
        textResult(
          await browserCall(
            "browser.uploadFiles",
            {
              tabId: requireTab(input.tabId),
              ref: input.ref as string,
              snapshotId: input.snapshotId as string,
              generation: input.generation as number,
              paths: input.paths as string[],
            },
            ctx,
          ),
          ctx.sessionManager.getSessionId(),
        ),
    ),
    tool(
      "browser_downloads",
      "Manage Browser downloads owned by this Agent session. Actions: list (returns downloads, global mode, and active sessionDirectory), wait, set_directory (save this session's downloads silently into an allowed project directory without save dialogs; auto-creates the directory and avoids overwriting existing files), clear_directory (revert this session to the global download policy). Do not use CDP Browser/Page.setDownloadBehavior (unsupported in Electron).",
      Type.Object({
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("wait"),
          Type.Literal("set_directory"),
          Type.Literal("clear_directory"),
        ]),
        tabId: Type.Optional(tabId),
        downloadId: Type.Optional(Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern })),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 120_000 })),
        directory: Type.Optional(Type.String({ minLength: 1, maxLength: 4_096 })),
      }),
      async (input, ctx) => {
        if (input.action === "set_directory") {
          requireActionFields(input, "set_directory", ["directory"]);
          const target = resolveAllowedWriteTarget(input.directory as string, options, {
            noun: "Download",
            pathField: "directory",
          });
          const result = await browserCall(
            "browser.downloadSetDirectory",
            { directory: target.resolvedPath } as never,
            ctx,
          );
          return textResult({ ...result, displayPath: target.displayPath }, ctx.sessionManager.getSessionId());
        }
        if (input.action === "clear_directory") {
          return textResult(
            await browserCall("browser.downloadClearDirectory", {} as never, ctx),
            ctx.sessionManager.getSessionId(),
          );
        }
        const params = {
          ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
          ...(input.downloadId === undefined ? {} : { downloadId: input.downloadId }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        };
        const result =
          input.action === "list"
            ? await browserCall("browser.downloadList", params as never, ctx)
            : await browserCall("browser.downloadWait", params as never, ctx);
        return textResult(result, ctx.sessionManager.getSessionId());
      },
    ),
    tool(
      "browser_batch",
      "Run up to 8 read-only observations (inspect, snapshot, screenshot, read) across tabs in parallel. Use for comparing several pages without serial round trips.",
      Type.Object({
        operations: Type.Array(
          Type.Object({
            tabId,
            method: Type.Union([
              Type.Literal("inspect"),
              Type.Literal("snapshot"),
              Type.Literal("screenshot"),
              Type.Literal("read"),
            ]),
            params: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
          }),
          { minItems: 1, maxItems: 8 },
        ),
      }),
      async (input, ctx) =>
        textResult(
          await browserCall("browser.batch", { operations: input.operations } as never, ctx),
          ctx.sessionManager.getSessionId(),
        ),
    ),
    tool(
      "browser_js",
      "Advanced Browser Mode JavaScript. Actions: execute (intent=explore|verify; accepts a JS expression, an IIFE like (() => { ... })(), or a bare function body using return/await — do not pass an uncalled function like () => { ... }), list saved experiences, get one saved experience chunk.",
      Type.Object({
        action: Type.Union([Type.Literal("execute"), Type.Literal("list"), Type.Literal("get")]),
        tabId,
        source: Type.Optional(Type.String({ maxLength: 262144 })),
        intent: Type.Optional(Type.Union([Type.Literal("explore"), Type.Literal("verify")])),
        expected: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 50, maximum: 120000 })),
        world: Type.Optional(Type.Union([Type.Literal("main"), Type.Literal("isolated")])),
        awaitPromise: Type.Optional(Type.Boolean()),
        returnByValue: Type.Optional(Type.Boolean()),
        purpose: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        remember: Type.Optional(Type.Boolean()),
        snippetId: Type.Optional(Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 4000 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      }),
      async (input, ctx) => {
        let result: unknown;
        if (input.action === "execute") {
          requireActionFields(input, "execute", ["tabId", "intent", "source"]);
          const runtimeInput = input;
          result = await browserCall(
            "browser.executeJavaScript",
            {
              tabId: input.tabId as string,
              source: input.source as string,
              intent: input.intent as "explore" | "verify",
              ...(input.expected === undefined ? {} : { expected: input.expected }),
              ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
              ...(input.world === undefined ? {} : { world: input.world }),
              ...(input.awaitPromise === undefined ? {} : { awaitPromise: input.awaitPromise }),
              ...(input.returnByValue === undefined ? {} : { returnByValue: input.returnByValue }),
              ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
              ...(input.remember === undefined ? {} : { remember: input.remember }),
            } as never,
            ctx,
            runtimeInput,
          );
        } else if (input.action === "list") {
          result = await browserCall(
            "browser.pageCodeList",
            { tabId: requireTab(input.tabId), ...(input.limit === undefined ? {} : { limit: input.limit }) } as never,
            ctx,
          );
        } else {
          requireActionFields(input, "get", ["tabId", "snippetId"]);
          result = await browserCall(
            "browser.pageCodeGet",
            {
              tabId: input.tabId as string,
              snippetId: input.snippetId as string,
              ...(input.offset === undefined ? {} : { offset: input.offset }),
              ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }),
            } as never,
            ctx,
          );
        }
        return textResult(result, ctx.sessionManager.getSessionId());
      },
    ),
    tool(
      "browser_get_cookies",
      "Full Trust / Advanced Browser Mode: read cookies for the current site or profile.",
      Type.Object({
        profileId: Type.String({ maxLength: 128 }),
        scope: Type.Union([Type.Literal("current-site"), Type.Literal("all-profile")]),
        tabId: Type.Optional(tabId),
        cursor: Type.Optional(Type.String()),
        pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      }),
      async (input, ctx) =>
        textResult(await browserCall("browser.getCookies", input as never, ctx), ctx.sessionManager.getSessionId()),
    ),
    tool(
      "browser_set_cookies",
      "Full Trust Browser Mode: set one or more cookies on a Browser profile.",
      Type.Object({
        profileId: Type.String({ maxLength: 128 }),
        cookies: Type.Array(
          Type.Object({
            name: Type.String({ minLength: 1, maxLength: 512 }),
            value: Type.String({ maxLength: 16384 }),
            domain: Type.String({ minLength: 1, maxLength: 256 }),
            path: Type.Optional(Type.String({ maxLength: 1024 })),
            expires: Type.Optional(Type.Number({ minimum: 0 })),
            httpOnly: Type.Optional(Type.Boolean()),
            secure: Type.Optional(Type.Boolean()),
            sameSite: Type.Optional(
              Type.Union([
                Type.Literal("unspecified"),
                Type.Literal("no_restriction"),
                Type.Literal("lax"),
                Type.Literal("strict"),
              ]),
            ),
            session: Type.Optional(Type.Boolean()),
          }),
          { minItems: 1, maxItems: 100 },
        ),
      }),
      async (input, ctx) =>
        textResult(await browserCall("browser.setCookies", input as never, ctx), ctx.sessionManager.getSessionId()),
    ),
    tool(
      "browser_header_rules",
      "Advanced Browser Mode: replace Profile-scoped URL-matched request or response header rules.",
      Type.Object({
        direction: Type.Union([Type.Literal("request"), Type.Literal("response")]),
        profileId: Type.String({ maxLength: 128 }),
        rules: Type.Array(
          Type.Object({
            id: Type.String(),
            enabled: Type.Boolean(),
            profileId: Type.String(),
            urlPattern: Type.String({ maxLength: 1024 }),
            resourceTypes: Type.Optional(Type.Array(Type.String())),
            header: Type.String(),
            operation: Type.Union([Type.Literal("set"), Type.Literal("remove"), Type.Literal("append")]),
            value: Type.Optional(Type.String({ maxLength: 16384 })),
            secretRef: Type.Optional(Type.String()),
          }),
          { maxItems: 100 },
        ),
      }),
      async (input, ctx) => {
        const method =
          input.direction === "request" ? "browser.setRequestHeaderRules" : "browser.setResponseHeaderRules";
        return textResult(
          await browserCall(method as never, { profileId: input.profileId, rules: input.rules } as never, ctx),
          ctx.sessionManager.getSessionId(),
        );
      },
    ),
    tool(
      "browser_send_cdp_command",
      "Advanced Browser Mode: send a Chrome DevTools Protocol command (Browser/Page.setDownloadBehavior are unsupported in Electron; use browser_extra downloads set_directory instead).",
      Type.Object({
        tabId,
        method: Type.String({ maxLength: 128 }),
        commandParams: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      }),
      async (input, ctx) =>
        textResult(
          await browserCall(
            "browser.sendCdpCommand",
            {
              tabId: requireTab(input.tabId),
              method: input.method as string,
              ...(input.commandParams === undefined ? {} : { commandParams: input.commandParams }),
            } as never,
            ctx,
          ),
          ctx.sessionManager.getSessionId(),
        ),
    ),
    tool(
      "browser_network",
      'Advanced Browser Mode network evidence. Actions: summary, list, wait, body, replay. Use summary or list directly on a tab (including across SPA navigations); call summary or list after the latest navigation or interaction before body. For action="body", set direction="request" to read the request payload or omit/set direction="response" (default) for the response payload.',
      Type.Object({
        action: Type.Union([
          Type.Literal("summary"),
          Type.Literal("list"),
          Type.Literal("wait"),
          Type.Literal("body"),
          Type.Literal("replay"),
        ]),
        tabId,
        failureLimit: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
        recentLimit: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
        after: Type.Optional(Type.String({ maxLength: 64 })),
        resourceTypes: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 32 })),
        urlPattern: Type.Optional(Type.String({ maxLength: 2048 })),
        resourceType: Type.Optional(Type.String({ maxLength: 64 })),
        status: Type.Optional(Type.Integer({ minimum: 0, maximum: 999 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        networkRequestId: Type.Optional(Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern })),
        direction: Type.Optional(Type.Union([Type.Literal("response"), Type.Literal("request")])),
        full: Type.Optional(Type.Boolean()),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 4194304 })),
        overrides: Type.Optional(
          Type.Object({
            url: Type.Optional(url),
            headers: Type.Optional(Type.Record(Type.String({ maxLength: 256 }), Type.String({ maxLength: 16384 }))),
            body: Type.Optional(Type.String({ maxLength: 8388608 })),
          }),
        ),
        reason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
      }),
      async (input, ctx) => {
        let result: unknown;
        if (input.action === "summary") {
          result = await browserCall(
            "browser.networkSummary",
            {
              tabId: requireTab(input.tabId),
              ...(input.failureLimit === undefined ? {} : { failureLimit: input.failureLimit }),
              ...(input.recentLimit === undefined ? {} : { recentLimit: input.recentLimit }),
            } as never,
            ctx,
          );
        } else if (input.action === "list") {
          result = await browserCall(
            "browser.networkList",
            {
              tabId: requireTab(input.tabId),
              limit: input.limit ?? 20,
              ...(input.after === undefined ? {} : { after: input.after }),
              ...(input.resourceTypes === undefined ? {} : { resourceTypes: input.resourceTypes }),
              ...(input.urlPattern === undefined ? {} : { urlPattern: input.urlPattern }),
              ...(input.status === undefined ? {} : { status: input.status }),
            } as never,
            ctx,
          );
        } else if (input.action === "wait") {
          result = await browserCall(
            "browser.networkWait",
            {
              tabId: requireTab(input.tabId),
              ...(input.urlPattern === undefined ? {} : { urlPattern: input.urlPattern }),
              ...(input.resourceType === undefined ? {} : { resourceType: input.resourceType }),
              ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            } as never,
            ctx,
          );
        } else if (input.action === "body") {
          requireActionFields(input, "body", ["tabId", "networkRequestId"]);
          result = await browserCall(
            "browser.networkBody",
            {
              tabId: input.tabId as string,
              networkRequestId: input.networkRequestId as string,
              ...(input.direction === undefined ? {} : { direction: input.direction }),
              ...(input.full === undefined ? {} : { full: input.full }),
              ...(input.offset === undefined ? {} : { offset: input.offset }),
              ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
            } as never,
            ctx,
          );
        } else {
          requireActionFields(input, "replay", ["tabId", "networkRequestId", "reason"]);
          result = await browserCall(
            "browser.networkReplay",
            {
              tabId: input.tabId as string,
              networkRequestId: input.networkRequestId as string,
              ...(input.overrides === undefined ? {} : { overrides: input.overrides }),
              reason: input.reason as string,
            } as never,
            ctx,
          );
        }
        return textResult(result, ctx.sessionManager.getSessionId());
      },
    ),
    tool(
      "browser_console",
      "Advanced Browser Mode Console evidence. Actions: list, wait.",
      Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("wait")]),
        tabId,
        after: Type.Optional(Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern })),
        levels: Type.Optional(consoleLevels()),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 50, maximum: 120000 })),
      }),
      async (input, ctx) => {
        const tab = requireTab(input.tabId);
        const result =
          input.action === "list"
            ? await browserCall(
                "browser.consoleList",
                {
                  tabId: tab,
                  ...(input.after === undefined ? {} : { after: input.after }),
                  ...(input.levels === undefined ? {} : { levels: input.levels }),
                  ...(input.limit === undefined ? {} : { limit: input.limit }),
                } as never,
                ctx,
              )
            : await browserCall(
                "browser.consoleWait",
                {
                  tabId: tab,
                  ...(input.after === undefined ? {} : { after: input.after }),
                  ...(input.levels === undefined ? {} : { levels: input.levels }),
                  ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                } as never,
                ctx,
              );
        return textResult(result, ctx.sessionManager.getSessionId());
      },
    ),
    tool(
      "browser_clipboard",
      "Advanced Browser Mode: read or write the local system clipboard.",
      Type.Object({
        action: Type.Union([Type.Literal("read"), Type.Literal("write")]),
        text: Type.Optional(Type.String({ maxLength: 100000 })),
      }),
      async (input, ctx) =>
        textResult(
          await browserCall(
            "browser.clipboard",
            {
              action: input.action,
              ...(input.text === undefined ? {} : { text: input.text }),
            } as never,
            ctx,
          ),
          ctx.sessionManager.getSessionId(),
        ),
    ),
  ];

  const definitionMap = new Map(definitions.map((entry) => [entry.name, entry]));
  const validators = new Map<BrowserExtraSubtool, ReturnType<typeof Compile>>();

  const extraTool = defineTool({
    name: "browser_extra",
    label: "browser extra",
    description: [
      "Run secondary browser tools via { tool, params }:",
      "read ({ tabId, mode: 'article'|'tables'|'links'|'forms', maxChars?, maxRows? }),",
      "screenshot ({ action: 'capture'|'compare', tabId?, mode?: 'viewport'|'full-page'|'element', format?, quality?, path?, snapshotId?, ref?, generation? }),",
      "wait ({ tabId, condition?: 'load'|'network-idle'|'dom-stable'|'selector'|'text'|'actionable', value?, timeoutMs?, ref?, snapshotId?, generation? }),",
      "batch ({ operations: [{ tabId, method: 'inspect'|'snapshot'|'screenshot'|'read', params? }] }),",
      "device ({ tabId, device: { mode: 'desktop'|'mobile'|'tablet'|'preset'|'custom', ... } }),",
      "upload ({ tabId, ref, snapshotId, generation, paths }),",
      "downloads ({ action: 'list'|'wait'|'set_directory'|'clear_directory', tabId?, downloadId?, timeoutMs?, directory? }),",
      "and Advanced Mode tools:",
      "get_cookies ({ profileId, scope: 'current-site'|'all-profile', tabId?, cursor?, pageSize? }),",
      "set_cookies ({ profileId, cookies }) (Full Trust only),",
      "header_rules ({ direction: 'request'|'response', profileId, rules }),",
      "send_cdp_command ({ tabId, method, commandParams? }),",
      "network ({ action: 'summary'|'list'|'wait'|'body'|'replay', tabId?, urlPattern?, status?, limit?, networkRequestId?, direction?: 'response'|'request', overrides?, reason? }),",
      "console ({ action: 'list'|'wait', tabId, after?, levels?, limit?, timeoutMs? }),",
      "clipboard ({ action: 'read'|'write', text? }).",
    ].join(" "),
    promptSnippet:
      "browser_extra: run secondary browser tools (read, screenshot, wait, batch, device, upload, downloads, get_cookies, set_cookies, header_rules, send_cdp_command, network, console, clipboard) via { tool, params }",
    promptGuidelines: [...BROWSER_CANONICAL_GUIDELINES],
    parameters: Type.Object({
      tool: Type.Union(BROWSER_EXTRA_SUBTOOLS.map((name) => Type.Literal(name))),
      params: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    }),
    executionMode: "sequential",
    async execute(toolCallId, input, signal, onUpdate, ctx) {
      const subtool = input.tool as BrowserExtraSubtool;
      const target = definitionMap.get(`browser_${subtool}`);
      if (!target) {
        throw new Error(`INVALID_BROWSER_REQUEST: Unsupported browser_extra tool: ${String(input.tool)}`);
      }
      if (ADVANCED_EXTRA_SUBTOOLS.has(subtool)) {
        const sessionId = ctx.sessionManager.getSessionId();
        const capabilities = await callMain<BrowserHostResult<"browser.capabilities">>("browser.capabilities", {
          sessionId,
        });
        if (!capabilities.snapshot.advancedEnabled) {
          throw new Error(`CAPABILITY_DISABLED: browser_extra tool "${subtool}" requires Advanced Browser Mode`);
        }
        // Cookie mutation is only exposed when local Full Trust mode is explicitly active.
        if (subtool === "set_cookies" && capabilities.snapshot.fullTrustEnabled !== true) {
          throw new Error('CAPABILITY_DISABLED: browser_extra tool "set_cookies" requires local Full Trust mode');
        }
      }
      if (
        input.params !== undefined &&
        (typeof input.params !== "object" || input.params === null || Array.isArray(input.params))
      ) {
        throw new Error(`INVALID_BROWSER_REQUEST: browser_extra params for "${subtool}" must be an object`);
      }
      const rawParams = input.params ?? {};
      let validator = validators.get(subtool);
      if (!validator) {
        validator = Compile(target.parameters);
        validators.set(subtool, validator);
      }
      if (!validator.Check(rawParams)) {
        const errors = [...validator.Errors(rawParams)]
          .slice(0, 4)
          .map((err) => {
            const at =
              (err as { instancePath?: string; path?: string }).instancePath ?? (err as { path?: string }).path;
            return at ? `${at}: ${err.message}` : err.message;
          })
          .join("; ");
        throw new Error(
          `INVALID_BROWSER_REQUEST: Invalid params for browser_extra tool "${subtool}": ${errors}. Expected fields: ${describeSubtoolSchema(target.parameters as TObject<TProperties>)}`,
        );
      }
      return target.execute(toolCallId, rawParams as never, signal, onUpdate, ctx);
    },
  });

  return [...definitions, extraTool];
}
