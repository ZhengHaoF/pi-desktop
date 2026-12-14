import type { ApiHandler } from "../../contract/rpc";
import type { StaticHostingService } from "../static-hosting/service";

type StaticHostingHandlers = {
  list: NonNullable<ApiHandler["staticHosting.list"]>;
  refresh: NonNullable<ApiHandler["staticHosting.refresh"]>;
  restart: NonNullable<ApiHandler["staticHosting.restart"]>;
  stop: NonNullable<ApiHandler["staticHosting.stop"]>;
  stopAll: NonNullable<ApiHandler["staticHosting.stopAll"]>;
};

export function createStaticHostingHandlers(
  staticHosting: Pick<StaticHostingService, "list" | "refresh" | "restart" | "stop" | "stopAll">,
  managedCall: <T>(operation: () => T | Promise<T>) => Promise<T>,
) {
  return {
    list: () => managedCall(() => staticHosting.list()),

    refresh: (params) => managedCall(() => staticHosting.refresh((params as { siteId?: string } | undefined)?.siteId)),

    restart: (params) => managedCall(() => staticHosting.restart((params as { siteId: string }).siteId)),

    stop: (params) =>
      managedCall(async () => {
        await staticHosting.stop((params as { siteId: string }).siteId);
        return { ok: true as const };
      }),

    stopAll: () =>
      managedCall(async () => ({
        ok: true as const,
        stopped: await staticHosting.stopAll(),
      })),
  } satisfies StaticHostingHandlers;
}
