import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
after(() => {
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
  else delete globalThis.window;
});

const { HerdrSettings, testApi } = await importTestBundle("herdr-settings-page", {
  packages: "external",
  stdin: {
    contents: 'export { HerdrSettings } from "./HerdrSettings.tsx"; export * as testApi from "@/lib/api-client";',
    resolveDir: import.meta.dirname,
    sourcefile: "herdr-settings-test-entry.ts",
    loader: "ts",
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
  plugins: [
    {
      name: "stub-herdr-settings",
      setup(build) {
        const modules = new Map([
          [
            "@/lib/api-client",
            `
            const calls = [];
            export function getCalls() { return calls; }
            const snapshot = {
              status: "disabled", mode: "attach", sessionName: "default",
              releaseControlOnViewClose: false,
              capabilities: { readOnly: false, agentControl: false, terminalObserve: false, terminalControl: false, ansiOnly: true, graphics: false },
              sourceGeneration: 1, descriptorRevision: 1, revision: 1, receivedAt: Date.now(),
            };
            export async function call(method, params) {
              calls.push({ method, params });
              if (method === "herdr.runtime.get") return snapshot;
              if (method === "herdr.diagnostics") return {
                runtime: { status: "disabled", mode: "attach" },
                fleet: { stale: false, workspaces: 0, tabs: 0, panes: 0, agents: 0 },
                terminal: { streams: 0, controllers: 0 },
                agentClis: [{ kind: "pi", available: true, status: "detected", version: "1.0.0", source: "path" }],
              };
              if (method === "herdr.runtime.configure") return { ...snapshot, ...params.settings };
              throw new Error("Unexpected RPC: " + method);
            }
            export async function subscribe() { return () => {}; }
          `,
          ],
          [
            "@/i18n",
            "const t = (_key, fallback) => fallback; export function useI18n() { return { t, language: 'en' }; }",
          ],
          ["@/lib/clipboard", "export async function copyText() {}"],
        ]);
        build.onResolve({ filter: /^@\// }, (args) =>
          modules.has(args.path) ? { path: args.path, namespace: "herdr-settings-stub" } : undefined,
        );
        build.onLoad({ filter: /.*/, namespace: "herdr-settings-stub" }, (args) => ({
          contents: modules.get(args.path),
          loader: "js",
        }));
      },
    },
  ],
});

const text = (node) => (typeof node === "string" ? node : (node.children?.map(text).join("") ?? ""));

test("Herdr settings page groups controls into sections and saves toggled settings", async () => {
  const uiState = {
    herdrSettings: {
      enabled: false,
      mode: "attach",
      sessionName: "default",
      autoConnect: false,
      releaseControlOnViewClose: false,
    },
  };
  globalThis.window = {
    piBridge: {
      getUiState: async () => uiState,
      setUiState: async () => undefined,
    },
    setTimeout: globalThis.setTimeout,
  };
  let renderer;
  await act(async () => {
    renderer = create(createElement(HerdrSettings), {
      createNodeMock: () => ({ getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }) }),
    });
  });
  await act(async () => {});
  const page = text(renderer.root);
  assert.match(page, /Connection/);
  assert.match(page, /Behavior/);
  assert.match(page, /Agent notifications/);
  assert.match(page, /Runtime status/);
  assert.match(page, /Herdr diagnostics/);
  assert.match(page, /Disabled/);
  assert.match(page, /pi: 1\.0\.0 · path/);

  const switches = renderer.root.findAll(
    (node) => node.type === "button" && node.props.role === "switch" && node.props["aria-label"] === "Enable Herdr",
  );
  assert.equal(switches.length, 1);
  await act(async () => switches[0].props.onClick());
  assert.match(text(renderer.root), /Unsaved changes/);

  const save = renderer.root.find((node) => node.type === "button" && text(node) === "Save and apply");
  await act(async () => save.props.onClick());
  await act(async () => {});
  const configure = testApi.getCalls().find((entry) => entry.method === "herdr.runtime.configure");
  assert.equal(configure.params.settings.enabled, true);
  assert.doesNotMatch(text(renderer.root), /Unsaved changes/);

  await act(async () => renderer.unmount());
});
