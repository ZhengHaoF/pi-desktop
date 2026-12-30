import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { beginBrowserOcclusion, subscribeBrowserOcclusion, isBrowserOccluded } = await importTestBundle(
  "src/renderer/lib/browser-occlusion",
  {
    packages: "external",
    stdin: {
      contents: 'export * from "./browser-occlusion.ts";',
      resolveDir: import.meta.dirname,
    },
    tsconfig: path.resolve(import.meta.dirname, "../../../tsconfig.renderer.json"),
    external: ["react"],
  },
);

test("occlusion ref-counts overlapping overlays", () => {
  assert.equal(isBrowserOccluded(), false);
  const releaseA = beginBrowserOcclusion();
  assert.equal(isBrowserOccluded(), true);
  const releaseB = beginBrowserOcclusion();
  assert.equal(isBrowserOccluded(), true, "still occluded while another overlay is open");
  releaseA();
  assert.equal(isBrowserOccluded(), true, "only the last release may unhide the surface");
  releaseB();
  assert.equal(isBrowserOccluded(), false);
});

test("a release function is idempotent and stray releases clamp at zero", () => {
  const release = beginBrowserOcclusion();
  release();
  release();
  assert.equal(isBrowserOccluded(), false, "double release must not go negative");
  beginBrowserOcclusion()();
  beginBrowserOcclusion()();
  assert.equal(isBrowserOccluded(), false);
});

test("subscribers are notified while there is at least one open overlay", () => {
  const states = [];
  const unsubscribe = subscribeBrowserOcclusion(() => states.push(isBrowserOccluded()));
  const release = beginBrowserOcclusion();
  const releaseInner = beginBrowserOcclusion();
  releaseInner();
  release();
  unsubscribe();
  beginBrowserOcclusion()();
  assert.deepEqual(states, [true, true, true, false], "no notification after unsubscribing");
});
