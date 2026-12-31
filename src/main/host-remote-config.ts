import type { RemoteControlConfig } from "../contract/desktop";

/**
 * Config forwarded from main to the agent-host child. The gateway — and with
 * it the E2EE identity — lives in that child process, so the keys must ride
 * along. Dropping them silently disables E2EE: hello carries no e2eePub, and
 * cipher-required devices refuse to connect.
 *
 * The peer plane (paired hosts + exposed roots) rides the same copy. Dropping
 * it would leave the gateway in phone-only mode with no way to tell why.
 *
 * Official account fields ride along too. `accountDeviceToken` exists ONLY in
 * this host-bound copy: it is never written to uiState and never crosses the
 * preload bridge to the renderer.
 */
export function hostRemoteControlConfig(config: RemoteControlConfig): RemoteControlConfig {
  return {
    enabled: config.enabled,
    relayUrl: config.relayUrl,
    hostId: config.hostId,
    name: config.name,
    mode: config.mode ?? "lan",
    lanPort: config.lanPort,
    ...(config.e2eePublicKey ? { e2eePublicKey: config.e2eePublicKey } : {}),
    ...(config.e2eePrivateKey ? { e2eePrivateKey: config.e2eePrivateKey } : {}),
    ...(config.peer && config.peer.peers.length > 0 ? { peer: config.peer } : {}),
    ...(config.accountApiUrl ? { accountApiUrl: config.accountApiUrl } : {}),
    ...(config.accountUserId ? { accountUserId: config.accountUserId } : {}),
    ...(config.accountEmail ? { accountEmail: config.accountEmail } : {}),
    ...(config.accountDeviceToken ? { accountDeviceToken: config.accountDeviceToken } : {}),
  };
}
