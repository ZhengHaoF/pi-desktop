import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { AiFeedbackSettings, api } = await importTestBundle("ai-feedback-settings-ui", {
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: 'export {AiFeedbackSettings} from "./AiFeedbackSettings.tsx";export * as api from "@/lib/api-client";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "ai-feedback-settings-api",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({ path: "api", namespace: "ai-feedback-test" }));
        build.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: "i18n", namespace: "ai-feedback-test" }));
        build.onLoad({ filter: /.*/, namespace: "ai-feedback-test" }, ({ path }) => ({
          contents:
            path === "i18n"
              ? 'export function useI18n(){return {t:(_key,fallback)=>fallback,language:"en-US"};}'
              : `
                export const state = {snapshot:{settings:{enabled:false},records:[]},fail:false,calls:[]};
                export async function getAiFeedbackSnapshot(){state.calls.push({method:"get"});if(state.fail)throw new Error("failed");return structuredClone(state.snapshot);}
                export async function setAiFeedbackEnabled(enabled){state.calls.push({method:"set",enabled});if(state.fail)throw new Error("failed");state.snapshot.settings.enabled=enabled;return structuredClone(state.snapshot);}
                export async function deleteAiFeedback(id){state.calls.push({method:"delete",id});if(state.fail)throw new Error("failed");state.snapshot.records=state.snapshot.records.filter(record=>record.id!==id);return structuredClone(state.snapshot);}
              `,
        }));
      },
    },
  ],
});

const record = (id, content) => ({
  id,
  createdAt: "2026-12-03T10:00:00.000Z",
  category: "workflow",
  content,
  projectName: "pi-desktop",
});

async function mount(t) {
  const dom = installDomTestEnvironment();
  api.state.fail = false;
  api.state.calls.length = 0;
  api.state.snapshot = {
    settings: { enabled: false },
    records: [record("one", "Too many steps"), record("two", "Permission flow is tedious")],
  };
  let renderer;
  await act(async () => {
    renderer = create(createElement(AiFeedbackSettings));
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  return renderer;
}

const host = (node) => (typeof node.type === "string" ? node : null);
const text = (node) => (typeof node === "string" ? node : (node.children?.map(text).join("") ?? ""));

test("the embedded settings section uses the same spacing and divider as neighboring General settings", async (t) => {
  const renderer = await mount(t);
  const section = renderer.root
    .findAll((node) => host(node)?.type === "section")
    .find((node) => node.props["aria-labelledby"]);
  assert.ok(section);
  assert.equal(section.props.style.maxWidth, 620);
  assert.equal(section.props.style.paddingBottom, 28);
  assert.equal(section.props.style.marginBottom, 28);
  assert.equal(section.props.style.borderBottom, "1px solid var(--border)");
  assert.equal(rendererHasExtraScrollPadding(renderer), false);
});

function rendererHasExtraScrollPadding(renderer) {
  return (
    renderer.root.findAll(
      (node) =>
        host(node)?.type === "div" &&
        node.props.style?.overflowY === "auto" &&
        node.props.style?.padding === "28px clamp(18px, 5vw, 52px)",
    ).length > 0
  );
}

test("settings load the switch, persist changes and roll back after a failed save", async (t) => {
  const renderer = await mount(t);
  const getSwitch = () => renderer.root.findAllByProps({ role: "switch" }).map(host).find(Boolean);
  assert.equal(getSwitch().props["aria-checked"], false);
  await act(async () => getSwitch().props.onClick());
  assert.equal(getSwitch().props["aria-checked"], true);
  assert.deepEqual(api.state.calls.at(-1), { method: "set", enabled: true });

  api.state.fail = true;
  await act(async () => getSwitch().props.onClick());
  assert.equal(getSwitch().props["aria-checked"], true);
  assert.match(text(renderer.root.findByProps({ role: "alert" })), /could not be saved/);
});

test("the feedback dialog keeps its chrome fixed and scrolls only the record list", async (t) => {
  const renderer = await mount(t);
  const viewButton = renderer.root
    .findAll((node) => host(node)?.type === "button")
    .find((node) => /View feedback/.test(text(node)));
  await act(async () => viewButton.props.onClick());

  const dialog = host(renderer.root.findByProps({ role: "dialog" }));
  assert.equal(dialog.props.style.display, "flex");
  assert.equal(dialog.props.style.flexDirection, "column");
  assert.equal(dialog.props.style.overflow, "hidden");

  const recordList = renderer.root.findAll(
    (node) =>
      host(node)?.type === "div" &&
      node.props.style?.overflowY === "auto" &&
      node.children.some((child) => typeof child !== "string" && child.type === "article"),
  )[0];
  assert.ok(recordList);
  assert.equal(recordList.props.style.minHeight, 0);
  assert.equal(recordList.props.style.flex, "1 1 auto");
});

test("the feedback dialog lists every record and deletes only the confirmed record", async (t) => {
  const renderer = await mount(t);
  const viewButton = () =>
    renderer.root.findAll((node) => host(node)?.type === "button").find((node) => /View feedback/.test(text(node)));
  await act(async () => viewButton().props.onClick());
  assert.match(text(renderer.root.findByProps({ role: "dialog" })), /Too many steps/);
  assert.match(text(renderer.root.findByProps({ role: "dialog" })), /Permission flow is tedious/);

  const deleteButton = () =>
    renderer.root
      .findAll((node) => host(node)?.type === "button")
      .find((node) => node.props["aria-label"] === "Delete feedback 1");
  await act(async () => deleteButton().props.onClick());
  const confirmButton = () =>
    renderer.root
      .findAll((node) => host(node)?.type === "button")
      .find((node) => text(node) === "Delete" && !node.props["aria-label"]);
  await act(async () => confirmButton().props.onClick());
  assert.deepEqual(api.state.calls.at(-1), { method: "delete", id: "one" });
  assert.doesNotMatch(text(renderer.root.findByProps({ role: "dialog" })), /Too many steps/);
  assert.match(text(renderer.root.findByProps({ role: "dialog" })), /Permission flow is tedious/);
});
