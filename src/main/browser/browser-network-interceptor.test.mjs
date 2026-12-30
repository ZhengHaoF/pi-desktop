import assert from "node:assert/strict";
import test from "node:test";

import { createDefaultBrowserSettings } from "./browser-settings.ts";
import { createDisabledAdvancedRuntimePolicy } from "./browser-policy.ts";
import { BrowserNetworkInterceptor, approvalOrigin, isChromiumPdfViewerUrl } from "./browser-network-interceptor.ts";

function createFakeSession() {
  let onBeforeRequestHandler;
  return {
    resolveHost: async () => ({ endpoints: [{ address: "203.0.113.8" }] }),
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    webRequest: {
      onBeforeRequest(handler) {
        onBeforeRequestHandler = handler;
      },
      onBeforeSendHeaders() {},
      onHeadersReceived() {},
    },
    async request(url, resourceType) {
      assert.ok(onBeforeRequestHandler);
      return await new Promise((resolve) => {
        onBeforeRequestHandler({ url, resourceType }, resolve);
      });
    },
  };
}

test("isChromiumPdfViewerUrl allows only the built-in PDF viewer extension and chrome://resources", () => {
  assert.equal(isChromiumPdfViewerUrl("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html"), true);
  assert.equal(isChromiumPdfViewerUrl("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/pdf_embedder.css"), true);
  assert.equal(isChromiumPdfViewerUrl("chrome://resources/lit/v3_0/lit.rollup.js"), true);
  assert.equal(isChromiumPdfViewerUrl("chrome://resources/mojo/mojo/public/js/bindings.js"), true);
  assert.equal(isChromiumPdfViewerUrl("chrome://settings/"), false);
  assert.equal(isChromiumPdfViewerUrl("chrome-extension://otherextensionid/index.html"), false);
  assert.equal(isChromiumPdfViewerUrl("https://example.com/index.html"), false);
  assert.equal(isChromiumPdfViewerUrl("not a url"), false);
});

test("onBeforeRequest allows local file:// and PDF viewer resources while blocking remote file:// and other extensions", async () => {
  const session = createFakeSession();
  const blocked = [];
  const interceptor = new BrowserNetworkInterceptor({
    session,
    profileId: "default",
    getNavigationSettings: () => createDefaultBrowserSettings().navigation,
    getAdvancedRuntimePolicy: () => createDisabledAdvancedRuntimePolicy(),
    getTabForWebContents: () => undefined,
    getIdentityForWebContents: () => undefined,
    resolveSecret: () => undefined,
    emit: () => undefined,
    onBlockedRequest: (url, code) => blocked.push({ url, code }),
  });

  try {
    assert.deepEqual(await session.request("file:///C:/Users/demo/report.pdf"), { cancel: false });
    assert.deepEqual(await session.request("file://localhost/tmp/index.html"), { cancel: false });
    assert.deepEqual(
      await session.request("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/pdf_viewer_wrapper.js"),
      { cancel: false },
    );
    assert.deepEqual(await session.request("chrome://resources/js/load_time_data.js"), { cancel: false });
    assert.deepEqual(await session.request("file://attacker.example/share/a.pdf"), { cancel: true });
    assert.deepEqual(await session.request("chrome-extension://otherextensionid/index.html"), { cancel: true });
    assert.deepEqual(await session.request("chrome://settings/"), { cancel: true });
    assert.deepEqual(blocked, [
      { url: "file://attacker.example/share/a.pdf", code: "NAVIGATION_BLOCKED" },
      { url: "chrome-extension://otherextensionid/index.html", code: "UNSUPPORTED_PROTOCOL" },
      { url: "chrome://settings/", code: "UNSUPPORTED_PROTOCOL" },
    ]);
  } finally {
    interceptor.dispose();
  }
});

test("approvalOrigin maps ws:->http: and wss:->https: without crossing schemes", () => {
  assert.equal(approvalOrigin("ws://localhost:8090/socket?token=1"), "http://localhost:8090");
  assert.equal(approvalOrigin("wss://example.com:8443/socket"), "https://example.com:8443");
  assert.equal(approvalOrigin("http://localhost:8090/page"), "http://localhost:8090");
  assert.equal(approvalOrigin("https://example.com/page"), "https://example.com");
  // ws: never matches an https: approval and wss: never matches an http: one.
  assert.notEqual(approvalOrigin("ws://localhost:8090/socket"), approvalOrigin("https://localhost:8090/"));
  assert.notEqual(approvalOrigin("wss://localhost:8090/socket"), approvalOrigin("http://localhost:8090/"));
  // Default ports normalize the same way url.origin does.
  assert.equal(approvalOrigin("ws://localhost:80/socket"), approvalOrigin("http://localhost/"));
  assert.equal(approvalOrigin("file:///tmp/a.pdf"), undefined);
  assert.equal(approvalOrigin("chrome-extension://abc/index.html"), undefined);
  assert.equal(approvalOrigin("not a url"), undefined);
});

test("onBeforeRequest only allows ws:/wss: for webSocket resourceType and honors the full policy", async () => {
  const session = createFakeSession();
  const blocked = [];
  let navigationSettings = createDefaultBrowserSettings().navigation;
  const interceptor = new BrowserNetworkInterceptor({
    session,
    profileId: "default",
    getNavigationSettings: () => navigationSettings,
    getAdvancedRuntimePolicy: () => createDisabledAdvancedRuntimePolicy(),
    getTabForWebContents: () => undefined,
    getIdentityForWebContents: () => undefined,
    resolveSecret: () => undefined,
    emit: () => undefined,
    onBlockedRequest: (url, code) => blocked.push({ url, code }),
  });

  try {
    // Public wss: mirrors https: and is allowed for genuine WebSocket requests.
    assert.deepEqual(await session.request("wss://example.com/socket", "webSocket"), { cancel: false });
    // Credentials are rejected for WebSockets too.
    assert.deepEqual(await session.request("wss://user:pass@example.com/socket", "webSocket"), {
      cancel: true,
    });
    assert.deepEqual(blocked.at(-1), {
      url: "wss://user:pass@example.com/socket",
      code: "NAVIGATION_BLOCKED",
    });

    // Plain ws: requires allowHttp, exactly like http:.
    assert.deepEqual(await session.request("ws://example.com/socket", "webSocket"), { cancel: true });
    assert.deepEqual(blocked.at(-1), { url: "ws://example.com/socket", code: "NAVIGATION_BLOCKED" });

    // Non-webSocket resourceTypes keep the strict protocol block, even when
    // every other setting would allow the connection.
    navigationSettings = { ...navigationSettings, allowHttp: true, allowPrivateNetwork: true };
    assert.deepEqual(await session.request("ws://example.com/socket", "xhr"), { cancel: true });
    assert.deepEqual(blocked.at(-1), { url: "ws://example.com/socket", code: "UNSUPPORTED_PROTOCOL" });
    assert.deepEqual(await session.request("wss://example.com/socket"), { cancel: true });
    assert.deepEqual(blocked.at(-1), { url: "wss://example.com/socket", code: "UNSUPPORTED_PROTOCOL" });
    assert.deepEqual(await session.request("ws://example.com/socket", "webSocket"), { cancel: false });

    // Private WebSocket targets need allowPrivateNetwork or a matching approval.
    navigationSettings = { ...navigationSettings, allowPrivateNetwork: false };
    assert.deepEqual(await session.request("ws://localhost:8090/socket", "webSocket"), { cancel: true });
    assert.deepEqual(blocked.at(-1), {
      url: "ws://localhost:8090/socket",
      code: "PRIVATE_NETWORK_BLOCKED",
    });
    // An approved http:// origin covers its ws:// companion socket...
    interceptor.approvePrivateOrigin("http://localhost:8090");
    assert.deepEqual(await session.request("ws://localhost:8090/socket", "webSocket"), { cancel: false });
    // ...but does not cross over to wss:// (the https: companion).
    assert.deepEqual(await session.request("wss://localhost:8090/socket", "webSocket"), { cancel: true });
    assert.deepEqual(blocked.at(-1), {
      url: "wss://localhost:8090/socket",
      code: "PRIVATE_NETWORK_BLOCKED",
    });
    // An approved https:// origin covers its wss:// companion socket.
    interceptor.approvePrivateOrigin("https://localhost:8443");
    assert.deepEqual(await session.request("wss://localhost:8443/socket", "webSocket"), { cancel: false });

    // allowPrivateNetwork also allows the WebSocket directly.
    navigationSettings = { ...navigationSettings, allowPrivateNetwork: true };
    assert.deepEqual(await session.request("ws://localhost:9999/socket", "webSocket"), { cancel: false });
  } finally {
    interceptor.dispose();
  }
});
