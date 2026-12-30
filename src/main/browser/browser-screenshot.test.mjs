import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { captureBrowserScreenshot } = await importTestBundle("browser-screenshot", {
  packages: "external",
  entryPoints: ["src/main/browser/browser-screenshot.ts"],
  plugins: [
    {
      name: "mock-electron",
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "mock-electron" }));
        build.onLoad({ filter: /.*/, namespace: "mock-electron" }, () => ({
          contents: `export const nativeImage = {
            createFromBuffer() {
              return { getSize: () => ({ width: 800, height: 600 }) };
            },
          };`,
        }));
      },
    },
  ],
});

function image(width, height) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toPNG: () => Buffer.from("png"),
    toJPEG: () => Buffer.from("jpeg"),
  };
}

test("viewport screenshot rejects a 1x1 native image and falls back to CDP", async () => {
  let nativeCalls = 0;
  const contents = {
    capturePage: async () => {
      nativeCalls += 1;
      return image(1, 1);
    },
    beginFrameSubscription() {
      throw new Error("No presented frame");
    },
    invalidate() {},
    endFrameSubscription() {},
    isDestroyed: () => false,
    executeJavaScriptInIsolatedWorld: async () => ({ width: 800, height: 600, x: 0, y: 0 }),
  };
  const cdpCalls = [];
  const cdp = {
    acquire: () => () => {},
    sendCommand: async (_tabId, method, params) => {
      cdpCalls.push({ method, params });
      return { data: Buffer.from("cdp-image").toString("base64") };
    },
  };

  const result = await captureBrowserScreenshot({ contents, tabId: "tab", generation: () => 0 }, cdp, {
    mode: "viewport",
  });

  assert.equal(nativeCalls, 3);
  assert.equal(cdpCalls.length, 1);
  assert.equal(cdpCalls[0].method, "Page.captureScreenshot");
  assert.deepEqual({ width: result.width, height: result.height }, { width: 800, height: 600 });
});

test("element screenshots may still be legitimately 1x1", async () => {
  let cdpCalls = 0;
  const contents = {
    capturePage: async () => image(1, 1),
    isDestroyed: () => false,
  };
  const cdp = {
    acquire: () => () => {},
    sendCommand: async () => {
      cdpCalls += 1;
      return { data: "" };
    },
  };

  const result = await captureBrowserScreenshot(
    {
      contents,
      tabId: "tab",
      generation: () => 0,
      element: { bounds: { x: 0, y: 0, width: 1, height: 1 } },
    },
    cdp,
    { mode: "element" },
  );

  assert.equal(cdpCalls, 0);
  assert.deepEqual({ width: result.width, height: result.height }, { width: 1, height: 1 });
});
