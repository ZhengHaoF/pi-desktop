import type { RpcServer } from "../../contract/rpc.ts";
import { StaticHostingService } from "./service.ts";

let service: StaticHostingService | null = null;

export function initializeStaticHostingService(server: Pick<RpcServer, "emit">): StaticHostingService {
  service ??= new StaticHostingService(server);
  return service;
}

export function peekStaticHostingService(): StaticHostingService | null {
  return service;
}
