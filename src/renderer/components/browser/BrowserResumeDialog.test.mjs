import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { BrowserResumeDialog } = await importTestBundle("browser-resume-dialog", {
  packages: "external",
  stdin: {
    contents: 'export { BrowserResumeDialog } from "./BrowserResumeDialog.tsx";',
    resolveDir: import.meta.dirname,
    sourcefile: "resume-dialog-test.tsx",
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  jsx: "automatic",
  external: ["react", "react/jsx-runtime"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "browser-resume-dialog-i18n",
      setup(build) {
        build.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: "i18n", namespace: "i18n-stub" }));
        build.onLoad({ filter: /.*/, namespace: "i18n-stub" }, () => ({
          contents: "export const useI18n = () => ({ t: (_key, fallback) => fallback });",
        }));
      },
    },
  ],
});

test("BrowserResumeDialog asks explicitly and returns the user's control decision", async () => {
  const env = installDomTestEnvironment();
  const responses = [];
  let renderer;
  try {
    await act(async () => {
      renderer = create(
        createElement(BrowserResumeDialog, {
          request: { id: "resume", sessionId: "session", source: "local", createdAt: 1, expiresAt: 2 },
          sessionTitle: "Test session",
          onRespond: (allowed) => responses.push(allowed),
        }),
      );
    });
    assert.match(JSON.stringify(renderer.toJSON()), /Allow AI to continue controlling Browser/);
    const keepManual = renderer.root.findAll(
      (node) => node.type === "button" && node.children.includes("Keep manual control"),
    )[0];
    const allow = renderer.root.findAll(
      (node) => node.type === "button" && node.children.includes("Allow AI to continue"),
    )[0];
    await act(async () => keepManual.props.onClick());
    await act(async () => allow.props.onClick());
    assert.deepEqual(responses, [false, true]);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    env.restore();
  }
});
