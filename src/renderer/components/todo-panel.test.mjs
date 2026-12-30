import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "./ui/dom-test-env.mjs";

const { TodoPanel } = await importTestBundle("todo-panel-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: 'export { TodoPanel } from "./TodoPanel.tsx";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react"],
  plugins: [inlinePortalPlugin],
});

const items = [
  { content: "Read the projection", status: "completed" },
  { content: "Add the todo tool", status: "in_progress" },
  { content: "Render the panel", status: "pending" },
];

const plan = { items, completed: 1 };

/** Collect text from a react-test-renderer JSON tree (node.children, not props). */
function flatten(children) {
  if (children === null || children === undefined || children === false) return "";
  if (Array.isArray(children)) return children.map(flatten).join("");
  if (typeof children === "object") return flatten(children.children);
  return String(children);
}

function text(renderer) {
  return flatten(renderer.toJSON()).replace(/\s+/g, " ").trim();
}

async function mountPanel(component, props) {
  let renderer;
  await act(async () => {
    renderer = create(createElement(component, props), { createNodeMock: () => ({ focus() {}, style: {} }) });
  });
  return renderer;
}

test("shows the progress header and every item", async (t) => {
  const dom = installDomTestEnvironment();
  const renderer = await mountPanel(TodoPanel, { plan });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  const rendered = text(renderer);
  assert.match(rendered, /Plan 1\/3/);
  // The header shows the completion percentage next to the count.
  assert.match(rendered, /33%/);
  for (const item of items) assert.ok(rendered.includes(item.content), item.content);
  const rows = renderer.root.findAllByType("li");
  assert.equal(rows.length, items.length);
  rows.forEach((row, index) => {
    assert.equal(row.props["data-status"], items[index].status);
    assert.ok(row.props["aria-label"].endsWith(items[index].content));
    assert.ok(flatten(row.children).includes(items[index].content));
    assert.equal(row.findAllByType("svg").length, items[index].status === "completed" ? 1 : 0);
  });
  const toggle = renderer.root.findByProps({ "aria-expanded": true });
  assert.equal(renderer.root.findByProps({ id: toggle.props["aria-controls"] }).props.className, "todo-panel-content");
});

test("the header toggles expansion and remembers a manual collapse", async (t) => {
  const dom = installDomTestEnvironment();
  const renderer = await mountPanel(TodoPanel, { plan });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  const toggle = () => renderer.root.findByProps({ "aria-expanded": true });

  assert.equal(toggle().props["aria-expanded"], true);
  await act(async () => toggle().props.onClick());
  // Collapsed: only the current step survives as a summary line.
  const collapsed = text(renderer);
  assert.match(collapsed, /Plan 1\/3/);
  assert.match(collapsed, /Add the todo tool/);
  assert.equal(collapsed.includes("Render the panel"), false);
  assert.equal(renderer.root.findAll((node) => node.type === "ol").length, 0);

  await act(async () => renderer.root.findByProps({ "aria-expanded": false }).props.onClick());
  assert.equal(text(renderer).includes("Render the panel"), true);
});

test("a finished plan starts collapsed and expands when new items arrive", async (t) => {
  const dom = installDomTestEnvironment();
  const done = { items: items.map((item) => ({ ...item, status: "completed" })), completed: 3 };
  const renderer = await mountPanel(TodoPanel, { plan: done });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  assert.equal(renderer.root.findAll((node) => node.type === "ol").length, 0);
  assert.match(text(renderer), /Plan 3\/3/);

  // The user never collapsed it, so a plan that is no longer finished expands again.
  await act(async () => {
    renderer.update(createElement(TodoPanel, { plan }));
  });
  assert.equal(renderer.root.findAll((node) => node.type === "ol").length, 1);
});

test("a manually collapsed plan can reopen after completion", async (t) => {
  const dom = installDomTestEnvironment();
  const renderer = await mountPanel(TodoPanel, { plan });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  await act(async () => renderer.root.findByProps({ "aria-expanded": true }).props.onClick());
  const done = { items: items.map((item) => ({ ...item, status: "completed" })), completed: 3 };
  await act(async () => renderer.update(createElement(TodoPanel, { plan: done })));
  await act(async () => renderer.root.findByProps({ "aria-expanded": false }).props.onClick());
  assert.equal(renderer.root.findAll((node) => node.type === "ol").length, 1);
});

test("dismiss is offered and reports upward", async (t) => {
  const dom = installDomTestEnvironment();
  const dismissed = [];
  const renderer = await mountPanel(TodoPanel, { plan, onDismiss: () => dismissed.push(true) });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  const close = renderer.root.findByProps({ "aria-label": "Hide until the plan changes" });
  await act(async () => close.props.onClick());
  assert.deepEqual(dismissed, [true]);

  const withoutDismiss = await mountPanel(TodoPanel, { plan });
  assert.equal(
    withoutDismiss.root.findAll((node) => node.props["aria-label"] === "Hide until the plan changes").length,
    0,
  );
  await act(async () => withoutDismiss.unmount());
});

test("clear is offered and reports upward when provided", async (t) => {
  const dom = installDomTestEnvironment();
  const cleared = [];
  const renderer = await mountPanel(TodoPanel, { plan, onClear: () => cleared.push(true) });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  const clearBtn = renderer.root.findByProps({ "aria-label": "Clear plan" });
  await act(async () => clearBtn.props.onClick());
  assert.deepEqual(cleared, [true]);

  const withoutClear = await mountPanel(TodoPanel, { plan });
  assert.equal(withoutClear.root.findAll((node) => node.props["aria-label"] === "Clear plan").length, 0);
  await act(async () => withoutClear.unmount());
});
