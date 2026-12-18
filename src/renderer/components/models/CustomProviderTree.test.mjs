import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const { CustomProviderTree } = await importTestBundle("custom-provider-tree", {
  stdin: {
    contents: 'export { CustomProviderTree } from "./CustomProviderTree.tsx";',
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.resolve(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "react-dom"],
  plugins: [
    {
      name: "i18n-stub",
      setup(build) {
        build.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: "i18n", namespace: "custom-provider-tree-stub" }));
        build.onLoad({ filter: /.*/, namespace: "custom-provider-tree-stub" }, () => ({
          contents: "export const useI18n=()=>({t:(_key,fallback)=>fallback});",
        }));
      },
    },
  ],
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

async function mountTree(onSelect) {
  let renderer;
  const providers = [["loc-mode", { models: [{ id: "acme/alpha" }] }]];
  await act(async () => {
    renderer = create(
      createElement(CustomProviderTree, {
        providers,
        selection: null,
        onSelect,
        onAddModel: () => undefined,
      }),
    );
  });
  return renderer;
}

function textOf(node) {
  const parts = [];
  const walk = (child) => {
    if (typeof child === "string") parts.push(child);
    else if (Array.isArray(child)) child.forEach(walk);
    else if (child?.props?.children) walk(child.props.children);
  };
  walk(node.props.children);
  return parts.join("");
}

function buttons(renderer) {
  return renderer.root.findAll((node) => node.type === "button");
}

test("clicking the provider name selects it and expands its model list", async (t) => {
  const selected = [];
  const renderer = await mountTree((selection) => selected.push(selection));
  t.after(async () => {
    await act(async () => renderer.unmount());
  });
  // Collapsed initially: no model rows.
  assert.equal(
    buttons(renderer).some((b) => textOf(b).includes("alpha")),
    false,
  );
  const nameButton = buttons(renderer).find((b) => textOf(b).includes("loc-mode"));
  assert.ok(nameButton, "provider name button exists");
  await act(async () => nameButton.props.onClick());
  assert.deepEqual(selected, [{ type: "provider", name: "loc-mode" }]);
  assert.equal(
    buttons(renderer).some((b) => textOf(b).includes("alpha")),
    true,
    "model rows appear after clicking the provider name",
  );
  // Clicking again must not collapse the list it just opened.
  await act(async () => nameButton.props.onClick());
  assert.equal(
    buttons(renderer).some((b) => textOf(b).includes("alpha")),
    true,
    "re-clicking the selected provider keeps the list expanded",
  );
});

test("the chevron toggles expansion without changing the selection", async (t) => {
  const selected = [];
  const renderer = await mountTree((selection) => selected.push(selection));
  t.after(async () => {
    await act(async () => renderer.unmount());
  });
  const toggle = buttons(renderer).find((b) => /Expand models for/.test(b.props["aria-label"] ?? ""));
  assert.ok(toggle, "chevron toggle exists");
  await act(async () => toggle.props.onClick());
  assert.deepEqual(selected, [], "expanding via the chevron does not select the provider");
  assert.equal(
    buttons(renderer).some((b) => textOf(b).includes("alpha")),
    true,
  );
  const collapse = buttons(renderer).find((b) => /Collapse models for/.test(b.props["aria-label"] ?? ""));
  await act(async () => collapse.props.onClick());
  assert.equal(
    buttons(renderer).some((b) => textOf(b).includes("alpha")),
    false,
  );
});
