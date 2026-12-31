import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { AiFeedbackSettings, api, clipboard } = await importTestBundle("ai-feedback-settings-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents:
      'export {AiFeedbackSettings} from "./AiFeedbackSettings.tsx";export * as api from "@/lib/api-client";export * as clipboard from "@/lib/clipboard";',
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
        build.onResolve({ filter: /^@\/lib\/clipboard$/ }, () => ({
          path: "clipboard",
          namespace: "ai-feedback-clipboard",
        }));
        build.onLoad({ filter: /.*/, namespace: "ai-feedback-clipboard" }, () => ({
          contents: `
            export const state = {writes:[],fail:false};
            export async function copyText(text){state.writes.push(text);if(state.fail)throw new Error("failed");}
          `,
        }));
        build.onLoad({ filter: /.*/, namespace: "ai-feedback-test" }, ({ path }) => ({
          contents:
            path === "i18n"
              ? 'export function useI18n(){return {t:(_key,fallback)=>fallback,language:"en-US"};}'
              : `
                export const state = {snapshot:{settings:{enabled:false},records:[]},fail:false,calls:[]};
                export async function getAiFeedbackSnapshot(){state.calls.push({method:"get"});if(state.fail)throw new Error("failed");return structuredClone(state.snapshot);}
                export async function setAiFeedbackEnabled(enabled){state.calls.push({method:"set",enabled});if(state.fail)throw new Error("failed");state.snapshot.settings.enabled=enabled;return structuredClone(state.snapshot);}
                export async function deleteAiFeedback(id){state.calls.push({method:"delete",id});if(state.fail)throw new Error("failed");state.snapshot.records=state.snapshot.records.filter(record=>record.id!==id);return structuredClone(state.snapshot);}
                export async function replyAiFeedback(id,input){state.calls.push({method:"reply",id,...input});if(state.fail)throw new Error("failed");state.snapshot.records=state.snapshot.records.map(record=>record.id===id?{...record,status:input.status??record.status,updatedAt:"2026-12-30T01:00:00.000Z",replies:[...(record.replies??[]),{id:"reply-"+((record.replies?.length??0)+1),createdAt:"2026-12-30T01:00:00.000Z",...input}]}:record);return structuredClone(state.snapshot);}
              `,
        }));
      },
    },
  ],
});

const record = (id, content, overrides = {}) => ({
  id,
  createdAt: "2026-12-03T10:00:00.000Z",
  category: "workflow",
  content,
  projectName: "pi-desktop",
  ...overrides,
});

async function mount(t, snapshot) {
  const dom = installDomTestEnvironment();
  api.state.fail = false;
  api.state.calls.length = 0;
  clipboard.state.fail = false;
  clipboard.state.writes.length = 0;
  api.state.snapshot = snapshot ?? {
    settings: { enabled: false },
    records: [
      record("one", "Too many steps", {
        context: "Additional context from the session",
        sessionId: "01a2881f-2f15-7340-844a-990615bc7ce8",
        sessionFile: "C:\\sessions\\01a2881f.jsonl",
      }),
      record("two", "Permission flow is tedious"),
    ],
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

test("each feedback record can be copied to the clipboard", async (t) => {
  const renderer = await mount(t);
  const viewButton = renderer.root
    .findAll((node) => host(node)?.type === "button")
    .find((node) => /View feedback/.test(text(node)));
  await act(async () => viewButton.props.onClick());

  const copyButton = (index) =>
    renderer.root
      .findAll((node) => host(node)?.type === "button")
      .find((node) => node.props["aria-label"] === `Copy feedback ${index}`);
  assert.ok(copyButton(1));
  assert.ok(copyButton(2));

  await act(async () => copyButton(1).props.onClick());
  assert.equal(clipboard.state.writes.length, 1);
  assert.match(clipboard.state.writes[0], /^Workflow\n\nToo many steps\n\nAdditional context from the session\n\n/);
  assert.match(clipboard.state.writes[0], /pi-desktop/);
  assert.match(clipboard.state.writes[0], /Record ID: one/);
  assert.match(clipboard.state.writes[0], /Session ID: 01a2881f-2f15-7340-844a-990615bc7ce8/);
  assert.equal(text(copyButton(1)), "Copied");

  await act(async () => copyButton(2).props.onClick());
  assert.equal(clipboard.state.writes.length, 2);
  assert.match(clipboard.state.writes[1], /^Workflow\n\nPermission flow is tedious\n\n/);
  assert.match(clipboard.state.writes[1], /pi-desktop/);
  assert.match(clipboard.state.writes[1], /Record ID: two/);
  assert.doesNotMatch(clipboard.state.writes[1], /Session ID:/);
  assert.equal(text(copyButton(2)), "Copied");
});

test("feedback cards show short session/record ids and can copy the session file path on demand", async (t) => {
  const renderer = await mount(t);
  const dialect = () =>
    renderer.root.findAll((node) => host(node)?.type === "button").find((node) => /View feedback/.test(text(node)));
  await act(async () => dialect().props.onClick());

  const dialogText = text(renderer.root.findByProps({ role: "dialog" }));
  assert.match(dialogText, /Session ID 01a2881f…/);
  assert.match(dialogText, /Record ID one/);
  assert.match(dialogText, /Record ID two/);

  const pathButton = (index) =>
    renderer.root
      .findAll((node) => host(node)?.type === "button")
      .find((node) => node.props["aria-label"] === `Copy session file path ${index}`);
  assert.ok(pathButton(1));
  assert.equal(pathButton(2), undefined);

  await act(async () => pathButton(1).props.onClick());
  assert.equal(clipboard.state.writes.at(-1), "C:\\sessions\\01a2881f.jsonl");
  assert.equal(text(pathButton(1)), "Copied");

  clipboard.state.fail = true;
  await act(async () => pathButton(1).props.onClick());
  assert.match(text(renderer.root.findByProps({ role: "alert" })), /Could not copy the session file path/);
});

test("copy failures clear after a successful retry and when the dialog is reopened", async (t) => {
  const renderer = await mount(t);
  const viewButton = () =>
    renderer.root.findAll((node) => host(node)?.type === "button").find((node) => /View feedback/.test(text(node)));
  await act(async () => viewButton().props.onClick());
  clipboard.state.fail = true;

  const copyButton = () =>
    renderer.root
      .findAll((node) => host(node)?.type === "button")
      .find((node) => node.props["aria-label"] === "Copy feedback 1");
  await act(async () => copyButton().props.onClick());

  assert.match(text(renderer.root.findByProps({ role: "alert" })), /Could not copy feedback/);
  assert.match(text(renderer.root.findByProps({ role: "dialog" })), /Too many steps/);
  assert.deepEqual(
    api.state.calls.filter((entry) => entry.method === "delete"),
    [],
  );

  clipboard.state.fail = false;
  await act(async () => copyButton().props.onClick());
  assert.equal(renderer.root.findAllByProps({ role: "alert" }).length, 0);
  assert.equal(text(copyButton()), "Copied");

  clipboard.state.fail = true;
  await act(async () => copyButton().props.onClick());
  assert.equal(renderer.root.findAllByProps({ role: "alert" }).length, 1);
  const closeButton = renderer.root
    .findAll((node) => host(node)?.type === "button")
    .find((node) => node.props["aria-label"] === "Close");
  await act(async () => closeButton.props.onClick());
  await act(async () => viewButton().props.onClick());
  assert.equal(renderer.root.findAllByProps({ role: "alert" }).length, 0);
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

test("feedback dialog filters open/resolved records, shows replies, and saves a manual reply", async (t) => {
  const renderer = await mount(t);
  api.state.snapshot.records.push(
    record("three", "Already fixed issue", {
      status: "fixed",
      replies: [
        {
          id: "r1",
          createdAt: "2026-12-29T12:00:00.000Z",
          author: "Antigravity",
          status: "fixed",
          commit: "e7927f8",
          message: "Resolved in the helper.",
        },
      ],
    }),
  );

  const viewButton = () =>
    renderer.root.findAll((node) => host(node)?.type === "button").find((node) => /View feedback/.test(text(node)));
  await act(async () => viewButton().props.onClick());

  // Default filter shows only open records.
  let dialogText = text(renderer.root.findByProps({ role: "dialog" }));
  assert.match(dialogText, /Too many steps/);
  assert.doesNotMatch(dialogText, /Already fixed issue/);

  // Switch to Resolved tab to inspect the reply.
  const resolvedTab = renderer.root
    .findAll((node) => host(node)?.type === "button")
    .find((node) => /Resolved \(1\)/.test(text(node)));
  await act(async () => resolvedTab.props.onClick());
  dialogText = text(renderer.root.findByProps({ role: "dialog" }));
  assert.match(dialogText, /#3/);
  assert.match(dialogText, /Already fixed issue/);
  assert.match(dialogText, /Antigravity/);
  assert.match(dialogText, /e7927f8/);
  assert.match(dialogText, /Resolved in the helper\./);

  // Switch back to Open and add a reply to record #1.
  const openTab = renderer.root
    .findAll((node) => host(node)?.type === "button")
    .find((node) => /Open \(2\)/.test(text(node)));
  await act(async () => openTab.props.onClick());

  const replyBtn = renderer.root
    .findAll((node) => host(node)?.type === "button")
    .find((node) => node.props["aria-label"] === "Reply to feedback 1");
  await act(async () => replyBtn.props.onClick());

  const textarea = renderer.root.findByProps({ "aria-label": "Reply message" });
  await act(async () => textarea.props.onChange({ target: { value: "Fixed in UI." } }));
  const commitInput = renderer.root.findByProps({ "aria-label": "Commit SHA" });
  await act(async () => commitInput.props.onChange({ target: { value: "1234567" } }));
  const saveBtn = renderer.root
    .findAll((node) => host(node)?.type === "button")
    .find((node) => text(node) === "Save reply");
  await act(async () => saveBtn.props.onClick());

  assert.deepEqual(api.state.calls.at(-1), {
    method: "reply",
    id: "one",
    message: "Fixed in UI.",
    status: "fixed",
    author: "user",
    commit: "1234567",
  });
  dialogText = text(renderer.root.findByProps({ role: "dialog" }));
  assert.match(dialogText, /Open \(1\)/);
  assert.match(dialogText, /Resolved \(2\)/);
  assert.doesNotMatch(dialogText, /Too many steps/);
});

test("view feedback button counts only unresolved records", async (t) => {
  const renderer = await mount(t, {
    settings: { enabled: false },
    records: [
      record("open", "Still open"),
      record("fixed", "Already fixed", { status: "fixed" }),
      record("wontfix", "Wontfix", { status: "wontfix" }),
      record("invalid", "Invalid", { status: "invalid" }),
    ],
  });
  const viewButton = renderer.root
    .findAll((node) => host(node)?.type === "button")
    .find((node) => /View feedback/.test(text(node)));
  assert.equal(text(viewButton), "View feedback (1)");
});
