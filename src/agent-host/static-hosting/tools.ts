import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getBrowserSessionSource } from "../browser-tools.ts";
import { STATIC_HOSTING_LIMITS, StaticHostingError, type StaticHostingService } from "./service.ts";
export { isStaticHostingToolName, STATIC_HOSTING_TOOL_NAMES } from "./tool-names.ts";

type ToolContext = {
  sessionManager: {
    getSessionId(): string;
    getSessionName?(): string | undefined;
  };
};

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], details: undefined };
}

function toolError(error: unknown): never {
  if (error instanceof StaticHostingError) throw new Error(`${error.code}: ${error.message}`);
  throw error;
}

function assertLocalTurn(ctx: ToolContext): void {
  if (getBrowserSessionSource(ctx.sessionManager) !== "local") {
    throw new StaticHostingError(
      "STATIC_HOSTING_INVALID_PATH",
      "Static hosting tools are unavailable for messaging-channel turns",
    );
  }
}

export function createStaticHostingToolDefinitions(
  ownerCwd: string,
  allowedRoots: readonly string[],
  service: StaticHostingService,
): ToolDefinition[] {
  const allowedRootSet = new Set(allowedRoots);

  return [
    defineTool({
      name: "static_serve_start",
      label: "start static preview server",
      description:
        "Serve a local HTML file or static directory (such as standalone HTML demos, built dist/ sites, or generated HTML reports) over a read-only 127.0.0.1 loopback server with automatic Live Reload enabled by default. Returns a ready URL and discovered HTML entries that can be opened directly in the built-in Browser or managed from the Static Hosting tab. Prefer this over starting `python -m http.server` or ad-hoc static servers via Bash or process_start.",
      promptSnippet:
        "static_serve_start: host a local HTML file or directory over read-only 127.0.0.1 with default Live Reload",
      parameters: Type.Object({
        path: Type.String({
          minLength: 1,
          maxLength: 4_096,
          description: "Path to a static directory or HTML file, relative to project cwd or within project roots",
        }),
        entry: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 512,
            description: "Optional default HTML file path relative to directory when serving a directory",
          }),
        ),
        label: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 160,
            description: "Optional display name shown in the Static Hosting tab",
          }),
        ),
        liveReload: Type.Optional(
          Type.Boolean({
            description: "Enable automatic browser Live Reload on file changes (defaults to true)",
          }),
        ),
        activateUi: Type.Optional(
          Type.Boolean({
            description: "Bring the Static Hosting tab forward in the right panel",
          }),
        ),
      }),
      executionMode: "sequential",
      async execute(_id, params, _signal, _onUpdate, ctx) {
        try {
          assertLocalTurn(ctx);
          const site = await service.start(params, {
            ownerSessionId: ctx.sessionManager.getSessionId(),
            ownerCwd,
            ownerLabel: ctx.sessionManager.getSessionName?.(),
            allowedRoots: allowedRootSet,
          });
          return text(site);
        } catch (error) {
          toolError(error);
        }
      },
    }),

    defineTool({
      name: "static_serve_list",
      label: "list static preview servers",
      description: `List active static preview servers across sessions (up to ${STATIC_HOSTING_LIMITS.maxActiveSites} active sites), marking which belong to the current conversation.`,
      promptSnippet: "static_serve_list: list active static preview servers and URLs",
      parameters: Type.Object({}),
      executionMode: "sequential",
      async execute(_id, _params, _signal, _onUpdate, ctx) {
        try {
          assertLocalTurn(ctx);
          const sessionId = ctx.sessionManager.getSessionId();
          const snapshot = service.list();
          return text({
            revision: snapshot.revision,
            sites: snapshot.sites.map((site) => ({
              ...site,
              currentSession: site.ownerSessionId === sessionId,
            })),
          });
        } catch (error) {
          toolError(error);
        }
      },
    }),

    defineTool({
      name: "static_serve_stop",
      label: "stop static preview server",
      description:
        "Stop and remove an active static preview server by siteId, or stop all static sites owned by the current conversation.",
      promptSnippet: "static_serve_stop: stop a static preview server",
      parameters: Type.Object({
        siteId: Type.Optional(
          Type.String({ minLength: 1, maxLength: 128, description: "Static site id from static_serve_start/list" }),
        ),
        allForSession: Type.Optional(
          Type.Boolean({ description: "Stop all static preview servers started by the current conversation" }),
        ),
      }),
      executionMode: "sequential",
      async execute(_id, params, _signal, _onUpdate, ctx) {
        try {
          assertLocalTurn(ctx);
          if (params.allForSession) {
            const stopped = await service.stopForSession(ctx.sessionManager.getSessionId());
            return text({ ok: true, stopped });
          }
          if (!params.siteId) {
            throw new StaticHostingError("STATIC_HOSTING_NOT_FOUND", "siteId or allForSession=true is required");
          }
          const stopped = await service.stop(params.siteId);
          if (!stopped) {
            throw new StaticHostingError("STATIC_HOSTING_NOT_FOUND", `Static site not found: ${params.siteId}`);
          }
          return text({ ok: true, siteId: params.siteId });
        } catch (error) {
          toolError(error);
        }
      },
    }),
  ];
}
