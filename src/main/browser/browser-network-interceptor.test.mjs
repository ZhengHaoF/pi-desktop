import assert from "node:assert/strict";
import test from "node:test";

import { createDefaultBrowserSettings } from "./browser-settings.ts";
import { createDisabledAdvancedRuntimePolicy } from "./browser-policy.ts";
import { BrowserNetworkInterceptor, isChromiumPdfViewerUrl } from "./browser-network-interceptor.ts";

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
    async request(url) {
      assert.ok(onBeforeRequestHandler);
      return await new Promise((resolve) => {
        onBeforeRequestHandler({ url }, resolve);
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
