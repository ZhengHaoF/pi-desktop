import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const { CustomProviderTree } = await importTestBundle("custom-provider-tree", {
  packages: "external",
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

async function mountTree(onSelect, selection = null) {
  let renderer;
  const providers = [["loc-mode", { models: [{ id: "acme/alpha" }] }]];
  const element = (sel) =>
    createElement(CustomProviderTree, {
      providers,
      selection: sel,
      onSelect,
      onAddModel: () => undefined,
    });
  await act(async () => {
    renderer = create(element(selection));
  });
  return {
    renderer,
    async rerender(nextSelection) {
      await act(async () => renderer.update(element(nextSelection)));
    },
  };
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

test("clicking the provider name selects and expands; clicking it again collapses", async (t) => {
  const selected = [];
  const { renderer, rerender } = await mountTree((selection) => selected.push(selection));
  t.after(async () => {
    await act(async () => renderer.unmount());
  });
  const hasModelRows = () => buttons(renderer).some((b) => textOf(b).includes("alpha"));
  const nameButton = () => buttons(renderer).find((b) => textOf(b).includes("loc-mode"));
  // Collapsed initially: no model rows.
  assert.equal(hasModelRows(), false);
  assert.ok(nameButton(), "provider name button exists");
  // First click on an unselected provider: select + expand.
  await act(async () => nameButton().props.onClick());
  assert.deepEqual(selected, [{ type: "provider", name: "loc-mode" }]);
  assert.equal(hasModelRows(), true, "model rows appear after clicking the provider name");
  // Simulate the parent applying the selection, then click the same row
  // again: the row you opened is the row you can close.
  await rerender({ type: "provider", name: "loc-mode" });
  await act(async () => nameButton().props.onClick());
  assert.equal(hasModelRows(), false, "clicking the selected provider collapses its model list");
  assert.equal(selected.length, 1, "collapsing via the row does not re-select");
  await act(async () => nameButton().props.onClick());
  assert.equal(hasModelRows(), true, "clicking the selected provider again re-expands");
});

test("the chevron toggles expansion without changing the selection", async (t) => {
  const selected = [];
  const { renderer } = await mountTree((selection) => selected.push(selection));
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
