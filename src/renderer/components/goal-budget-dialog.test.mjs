import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "./ui/dom-test-env.mjs";

const { GoalBudgetDialog } = await importTestBundle("goal-budget-dialog-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: 'export { GoalBudgetDialog } from "./GoalBudgetDialog.tsx";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react"],
  plugins: [inlinePortalPlugin],
});

const createNodeMock = () => ({
  focus() {},
  contains: () => false,
  style: {},
  getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0 }),
});

const request = {
  type: "extension_ui_request",
  id: "setup-1",
  method: "goal_setup",
  defaultTurns: 100,
  maxTurns: 10_000,
  maxBudgetMillions: 1_000,
};

function flatten(children) {
  if (children === null || children === undefined || children === false) return "";
  if (Array.isArray(children)) return children.map(flatten).join("");
  if (typeof children === "object" && children.props) return flatten(children.props.children);
  return String(children);
}

async function mount(t) {
  const dom = installDomTestEnvironment();
  const responses = [];
  let renderer;
  await act(async () => {
    renderer = create(
      createElement(GoalBudgetDialog, {
        request,
        onRespond: (_request, response) => responses.push(response),
      }),
      { createNodeMock },
    );
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  const inputs = () => renderer.root.findAll((node) => node.type === "input");
  const button = (label) =>
    renderer.root.findAll(
      (node) =>
        node.type === "button" &&
        typeof node.props.onClick === "function" &&
        flatten([node.props.children]).includes(label),
    )[0];
  return { renderer, responses, inputs, button };
}

test("the turn cap is prefilled and submitting sends it alone", async (t) => {
  const { responses, inputs, button } = await mount(t);
  assert.equal(inputs()[0].props.value, "100");
  assert.equal(inputs()[1].props.value, "");
  await act(async () => button("Start goal").props.onClick());
  assert.deepEqual(responses, [{ turns: 100, tokens: null }]);
});

test("clearing turns and filling a token budget sends absolute tokens", async (t) => {
  const { responses, inputs, button } = await mount(t);
  await act(async () => inputs()[0].props.onChange({ target: { value: "" } }));
  await act(async () => inputs()[1].props.onChange({ target: { value: "0.5" } }));
  await act(async () => button("Start goal").props.onClick());
  assert.deepEqual(responses, [{ turns: null, tokens: 500_000 }]);
});

test("both caps empty keeps the goal from starting", async (t) => {
  const { renderer, responses, inputs, button } = await mount(t);
  await act(async () => inputs()[0].props.onChange({ target: { value: "" } }));
  assert.equal(button("Start goal").props.disabled, true);
  await act(async () => button("Start goal").props.onClick());
  assert.deepEqual(responses, []);
  assert.match(JSON.stringify(renderer.toJSON()), /Set at least one cap/);
});

test("an out-of-range turn count blocks submit and explains the bound", async (t) => {
  const { renderer, responses, inputs, button } = await mount(t);
  await act(async () => inputs()[0].props.onChange({ target: { value: "0" } }));
  assert.equal(button("Start goal").props.disabled, true);
  await act(async () => button("Start goal").props.onClick());
  assert.deepEqual(responses, []);
  assert.match(JSON.stringify(renderer.toJSON()), /whole number between 1 and 10000/);
});

test("cancelling closes without a budget", async (t) => {
  const { responses, button } = await mount(t);
  await act(async () => button("Cancel").props.onClick());
  assert.deepEqual(responses, [{ cancelled: true }]);
});
