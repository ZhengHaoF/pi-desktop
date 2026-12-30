import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const { useFileSuggestions, api } = await importTestBundle("use-file-suggestions", {
  packages: "external",
  stdin: {
    contents: 'export { useFileSuggestions } from "./useFileSuggestions.ts"; export * as api from "@/lib/api-client";',
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
  plugins: [
    {
      name: "file-suggestions-api",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({ path: "api", namespace: "suggestions-test" }));
        build.onLoad({ filter: /.*/, namespace: "suggestions-test" }, () => ({
          contents: `
          export const requests = [];
          let implementation;
          export function use(next) { implementation = next; requests.length = 0; }
          export function fileIndex(root, query, hostId) {
            requests.push(hostId ? { root, query, hostId } : { root, query });
            return implementation(root, query, hostId);
          }
        `,
        }));
      },
    },
  ],
});

async function mount(t, { cwd, roots, implementation, platform = "linux" }) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { piBridge: { platform } } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  api.use(implementation);
  let latest;
  function Probe({ query }) {
    latest = useFileSuggestions(cwd, { start: 0, query }, roots);
    return null;
  }
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
    if (previousAct === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  });
  await act(async () => {
    renderer = create(createElement(Probe, { query: "" }));
  });
  const settle = async () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  await settle();
  return {
    get latest() {
      return latest;
    },
    async query(query) {
      await act(async () => {
        renderer.update(createElement(Probe, { query }));
      });
      await settle();
    },
  };
}

test("multi-root suggestions keep references usable and drill into the selected root", async (t) => {
  const roots = [
    { id: "app", name: "Application", path: "/workspace/app" },
    { id: "assets", name: "Assets", path: "/workspace/assets" },
  ];
  const fixture = await mount(t, {
    cwd: roots[0].path,
    roots,
    implementation: async (_root, query) => ({
      files: query === "images/" ? ["images/logo.png"] : ["index.ts", "images/logo.png"],
      truncated: false,
    }),
  });
  assert.equal(fixture.latest.state.status, "ready");
  assert.deepEqual(fixture.latest.matches.map((entry) => entry.path).sort(), [
    "/workspace/app/images",
    "/workspace/app/images/logo.png",
    "/workspace/app/index.ts",
    "/workspace/assets/images",
    "/workspace/assets/images/logo.png",
    "/workspace/assets/index.ts",
  ]);
  assert.ok(fixture.latest.matches.some((entry) => entry.displayPath === "assets/index.ts"));
  api.requests.length = 0;
  await fixture.query("/workspace/assets/images/");
  assert.deepEqual(api.requests, [{ root: "/workspace/assets", query: "images/" }]);
  assert.deepEqual(
    fixture.latest.matches.map((entry) => entry.path),
    ["/workspace/assets/images/logo.png"],
  );
});

test("single-root legacy responses stay relative", async (t) => {
  const fixture = await mount(t, {
    cwd: "/workspace/app",
    roots: [{ id: "app", name: "App", path: "/workspace/app" }],
    implementation: async () => ({ files: ["index.ts"], truncated: false }),
  });
  assert.equal(fixture.latest.state.status, "ready");
  assert.deepEqual(
    fixture.latest.matches.map((entry) => entry.path),
    ["index.ts"],
  );
});

test("partial root failures preserve available matches and report degraded search", async (t) => {
  const fixture = await mount(t, {
    cwd: "/workspace/app",
    roots: [{ id: "assets", path: "/workspace/assets" }],
    implementation: async (root) => {
      if (root === "/workspace/assets") throw new Error("offline");
      return { matches: [{ path: "index.ts", isDir: false }], truncated: false };
    },
  });
  assert.equal(fixture.latest.state.status, "ready");
  assert.equal(fixture.latest.state.degradedReason, "search-failed");
  assert.deepEqual(
    fixture.latest.matches.map((entry) => entry.path),
    ["/workspace/app/index.ts"],
  );
});

test("Windows root routing accepts case and separator differences", async (t) => {
  const fixture = await mount(t, {
    cwd: "D:\\work\\app",
    roots: [{ id: "assets", path: "D:\\work\\assets" }],
    platform: "win32",
    implementation: async () => ({ matches: [{ path: "images/logo.png", isDir: false }], truncated: false }),
  });
  api.requests.length = 0;
  await fixture.query("d:/WORK/assets/images/");
  assert.deepEqual(api.requests, [{ root: "D:\\work\\assets", query: "images/" }]);
  assert.deepEqual(
    fixture.latest.matches.map((entry) => entry.path),
    ["D:/work/assets/images/logo.png"],
  );
});

test("failed roots preserve the error state when no directory can be searched", async (t) => {
  const fixture = await mount(t, {
    cwd: "/workspace/app",
    roots: [
      { id: "app", name: "App", path: "/workspace/app" },
      { id: "assets", name: "Assets", path: "/workspace/assets" },
    ],
    implementation: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(fixture.latest.state.status, "error");
  assert.deepEqual(fixture.latest.matches, []);
});

test("remote-only @ suggestions qualify paths with @[hostId] and support [hostId] drill-down", async (t) => {
  const roots = [{ id: "srv", name: "Server", path: "C:\\server", hostId: "host-b" }];
  const fixture = await mount(t, {
    cwd: "/anchor/remote-1",
    roots,
    platform: "win32",
    implementation: async (root, query, hostId) => {
      assert.equal(hostId, "host-b");
      assert.equal(root, "C:\\server");
      return {
        files: query === "src/" ? ["src/app.ts"] : ["src/app.ts", "package.json"],
        truncated: false,
      };
    },
  });
  assert.equal(fixture.latest.state.status, "ready");
  assert.deepEqual(fixture.latest.matches.map((entry) => entry.path).sort(), [
    "[host-b]C:/server/package.json",
    "[host-b]C:/server/src",
    "[host-b]C:/server/src/app.ts",
  ]);
  assert.ok(fixture.latest.matches.some((entry) => entry.displayPath === "[host-b] src/app.ts"));

  api.requests.length = 0;
  await fixture.query("[host-b]C:/server/src/");
  assert.deepEqual(api.requests, [{ root: "C:\\server", query: "src/", hostId: "host-b" }]);
  assert.deepEqual(
    fixture.latest.matches.map((entry) => entry.path),
    ["[host-b]C:/server/src/app.ts"],
  );
});
