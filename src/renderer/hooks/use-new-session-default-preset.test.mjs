import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement, useState } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
const { useNewSessionDefaultPreset, api } = await importTestBundle("new-session-default-preset", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents:
      'export {useNewSessionDefaultPreset} from "./useNewSessionDefaultPreset.ts";export * as api from "@/lib/api-client";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react"],
  plugins: [
    {
      name: "default-preset-api",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({ path: "api", namespace: "default-preset-test" }));
        build.onLoad({ filter: /.*/, namespace: "default-preset-test" }, () => ({
          contents: `
      export const state={calls:[]};
      export async function call(method){state.calls.push(method);return {preset:"none"};}`,
        }));
      },
    },
  ],
});

test("new sessions default to the full preset without reading the removed default-preset setting", async (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  api.state.calls.length = 0;
  let latest = null;
  function Fixture({ isNew }) {
    const [preset, setPreset] = useState("default");
    const defaultPreset = useNewSessionDefaultPreset(isNew, setPreset);
    latest = { preset, ...defaultPreset };
    return null;
  }
  let renderer;
  await act(async () => {
    renderer = create(createElement(Fixture, { isNew: true }));
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    if (saved) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved);
    else delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  // DEFAULT_TOOL_PRESET ("full") applies to new sessions; no RPC read happens.
  assert.equal(latest.preset, "full");
  assert.equal(await latest.resolve("default"), "full");
  assert.deepEqual(api.state.calls, []);

  latest.markChosen();
  assert.equal(await latest.resolve("default"), "default", "an explicit internal choice bypasses the default");

  api.state.calls.length = 0;
  await act(async () => renderer.update(createElement(Fixture, { isNew: false })));
  assert.equal(await latest.resolve("full"), "full");
  assert.deepEqual(api.state.calls, [], "existing sessions keep their stored selection");
});
