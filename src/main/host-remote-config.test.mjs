import assert from "node:assert/strict";
import test from "node:test";
import { hostRemoteControlConfig } from "./host-remote-config.ts";

const base = {
  enabled: true,
  mode: "custom",
  relayUrl: "ws://relay.example/ws",
  lanPort: 8788,
  hostId: "host-1234",
  name: "WORKSTATION",
};

test("keeps the E2EE identity in the config forwarded to the host child", () => {
  const forwarded = hostRemoteControlConfig({
    ...base,
    e2eePublicKey: "public-key",
    e2eePrivateKey: "private-key",
  });

  assert.equal(forwarded.e2eePublicKey, "public-key");
  assert.equal(forwarded.e2eePrivateKey, "private-key");
  assert.equal(forwarded.enabled, true);
  assert.equal(forwarded.relayUrl, base.relayUrl);
  assert.equal(forwarded.hostId, base.hostId);
  assert.equal(forwarded.name, base.name);
  assert.equal(forwarded.mode, "custom");
  assert.equal(forwarded.lanPort, 8788);
});

test("defaults mode to lan and omits absent E2EE keys", () => {
  const forwarded = hostRemoteControlConfig({ ...base, mode: undefined });

  assert.equal(forwarded.mode, "lan");
  assert.equal("e2eePublicKey" in forwarded, false);
  assert.equal("e2eePrivateKey" in forwarded, false);
  assert.equal("peer" in forwarded, false);
});

test("forwards the peer plane verbatim so hosts can reach each other", () => {
  const peer = {
    label: "WORKSTATION",
    peers: [{ hostId: "host-5678", e2eePublicKey: "peer-public", label: "HOME" }],
    roots: ["D:\\work\\pi-desktop"],
  };
  const forwarded = hostRemoteControlConfig({ ...base, peer });

  assert.deepEqual(forwarded.peer, peer);
});

test("omits an empty peer plane instead of forwarding a hollow object", () => {
  const forwarded = hostRemoteControlConfig({ ...base, peer: { peers: [], roots: [] } });

  assert.equal("peer" in forwarded, false);
});

test("forwards official account fields, including the device token, to the host child", () => {
  const forwarded = hostRemoteControlConfig({
    ...base,
    mode: "official",
    accountApiUrl: "https://relay.infocloud.top",
    accountUserId: "user-1",
    accountEmail: "user@example.com",
    accountDeviceToken: "device-token",
  });

  assert.equal(forwarded.mode, "official");
  assert.equal(forwarded.accountApiUrl, "https://relay.infocloud.top");
  assert.equal(forwarded.accountUserId, "user-1");
  assert.equal(forwarded.accountEmail, "user@example.com");
  assert.equal(forwarded.accountDeviceToken, "device-token");
});

test("omits absent account fields instead of forwarding empty strings", () => {
  const forwarded = hostRemoteControlConfig({ ...base, mode: "official" });
  assert.equal("accountApiUrl" in forwarded, false);
  assert.equal("accountUserId" in forwarded, false);
  assert.equal("accountEmail" in forwarded, false);
  assert.equal("accountDeviceToken" in forwarded, false);
});
