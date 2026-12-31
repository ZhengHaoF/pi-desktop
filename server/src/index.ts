/**
 * Relay entrypoint: HTTP health endpoint, official account API, WS upgrade.
 */
import { createServer } from "node:http";
import { loadConfig } from "./config.ts";
import { RelayHub } from "./hub.ts";
import { RelayTransferStore } from "./transfer.ts";
import { AccountStore } from "./account-store.ts";
import { Mailer } from "./mailer.ts";
import { AuthHttpHandler } from "./auth-http.ts";
import { AdminHttpHandler } from "./admin-http.ts";

const config = loadConfig();

/** Official account store — only opened when RELAY_AUTH_ENABLED=true. */
const accountStore = config.authEnabled
  ? new AccountStore(config.authDbPath ? { path: config.authDbPath } : {})
  : undefined;

const mailer = new Mailer({
  ...(config.smtp ? { smtp: config.smtp } : {}),
  ...(config.publicBaseUrl ? { publicBaseUrl: config.publicBaseUrl } : {}),
  ...(config.smtpMaxPerHour !== undefined ? { maxPerHour: config.smtpMaxPerHour } : {}),
  ...(config.smtpMaxPerDay !== undefined ? { maxPerDay: config.smtpMaxPerDay } : {}),
  onEvent: (event, detail) => console.log(`[relay] ${event} ${JSON.stringify(detail)}`),
});

const hub = new RelayHub(config, accountStore ? { store: accountStore } : {});
const transfers = new RelayTransferStore({
  config,
  audit: hub.audit,
  pairing: hub.pairing,
  registry: hub.registry,
});
hub.setTransferSlotCreator((actor, size) => transfers.createSlotForActor(actor, size));

const authHttp =
  accountStore !== undefined
    ? new AuthHttpHandler({
        config,
        store: accountStore,
        mailer,
        hooks: hub,
        onEvent: (event, detail) => console.log(`[relay] ${event} ${JSON.stringify(detail)}`),
      })
    : undefined;

/** Admin console (`/admin` + `/v1/admin/*`); inert unless RELAY_ADMIN_TOKEN is set. */
const adminHttp =
  accountStore !== undefined && config.adminToken
    ? new AdminHttpHandler({
        config,
        store: accountStore,
        mailer,
        hooks: {
          relayStats: () => ({
            onlineHosts: hub.registry.onlineHosts().length,
            onlineDevices: hub.registry.onlineDevices().length,
            activeTransfers: transfers.slotCount(),
          }),
          onlineDeviceIds: (userId) => hub.onlineDeviceIds(userId),
          closeUserPeers: (userId, code, reason) => hub.closeUserPeers(userId, code, reason),
          closeDevicePeers: (userId, deviceId, code, reason) => hub.closeDevicePeers(userId, deviceId, code, reason),
          broadcastAccountDevices: (userId) => hub.broadcastAccountDevices(userId),
        },
        onEvent: (event, detail) => console.log(`[relay] ${event} ${JSON.stringify(detail)}`),
      })
    : undefined;

const httpServer = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  void (async () => {
    // Admin console first: `/v1/admin/*` also matches the auth handler prefix.
    if (adminHttp && (await adminHttp.handle(req, res, url))) return;
    // Official account HTTP API (+ GET /verify-email HTML page).
    if (authHttp && (await authHttp.handle(req, res, url))) return;
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          hosts: hub.registry.onlineHosts().length,
          devices: hub.registry.onlineDevices().length,
          cipherRequired: config.cipherRequired,
          activeTransfers: transfers.slotCount(),
          authEnabled: config.authEnabled === true,
          authRequired: config.authRequired === true,
          mailerEnabled: mailer.enabled,
          adminEnabled: Boolean(config.adminToken),
        }),
      );
      return;
    }
    if (url.pathname === "/transfer" || url.pathname.startsWith("/transfer/")) {
      const handled = await transfers.handleRequest(req, res, url);
      if (!handled && !res.headersSent) {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  })().catch((error: unknown) => {
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "internal_error", message: String(error) } }));
      return;
    }
    res.end();
  });
});

httpServer.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/ws") {
    hub.handleUpgrade(req, socket, head);
    return;
  }
  socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
  socket.destroy();
});

/** Hourly housekeeping: expired email tokens / refresh sessions / access tokens. */
const pruner = setInterval(() => {
  try {
    accountStore?.pruneExpired();
  } catch (error) {
    console.error("[relay] account prune failed:", error instanceof Error ? error.message : error);
  }
}, 60 * 60_000);
if (typeof pruner.unref === "function") pruner.unref();

httpServer.listen(config.port, () => {
  console.log(
    `[relay] listening on :${config.port} cipherRequired=${config.cipherRequired} authEnabled=${config.authEnabled === true} mailerEnabled=${mailer.enabled}`,
  );
});

let shuttingDown = false;
const shutdown = (code = 0): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pruner);
  transfers.close();
  // Drop live sockets before the store disappears (their close handlers touch it).
  try {
    hub.registry.closePeers(
      [...hub.registry.onlineHosts(), ...hub.registry.onlineDevices()].map((peer) => peer.id),
      1001,
      "server shutting down",
    );
  } catch {
    // Shutdown is best-effort.
  }
  try {
    accountStore?.close();
  } catch (error) {
    console.error("[relay] account store close failed:", error instanceof Error ? error.message : error);
  }
  httpServer.close(() => process.exit(code));
  // Do not hang forever on half-open sockets.
  setTimeout(() => process.exit(code), 3_000).unref();
};

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => shutdown(0));
}
