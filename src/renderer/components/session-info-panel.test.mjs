import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { createDeferred } from "#test-timing";

const { SessionInfoPanel, SessionPresentationStore, clipboard } = await importTestBundle("session-info-panel", {
  packages: "external",
  stdin: {
    contents:
      'export {SessionInfoPanel} from "./SessionInfoPanel.tsx"; export {SessionPresentationStore} from "@/lib/session-presentation-store"; export * as clipboard from "@/lib/clipboard";',
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
  plugins: [
    {
      name: "info-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/(i18n|lib\/clipboard)$/ }, ({ path }) => ({ path, namespace: "info-test" }));
        build.onLoad({ filter: /.*/, namespace: "info-test" }, ({ path }) => ({
          loader: "js",
          contents:
            path === "@/i18n"
              ? 'const t = (_key, fallback) => fallback; export const useI18n = () => ({t, language: "en-US"});'
              : "let result; export const setResult = next => {result = next;}; export const copyText = async () => await result;",
        }));
      },
    },
  ],
});

async function mount(t) {
  const original = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const store = new SessionPresentationStore(),
    publisher = store.createPublisher();
  const data = (id, contextUsage = null, statsContextUsage = null) => ({
    sessionId: id,
    info: { id, name: id },
    contextUsage,
    stats: {
      sessionId: id,
      sessionName: id,
      sessionFile: "/fixture/" + id,
      userMessages: 1,
      assistantMessages: 1,
      toolCalls: 0,
      toolResults: 0,
      totalMessages: 2,
      tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
      cost: 0.02,
      ...(statsContextUsage ? { contextUsage: statsContextUsage } : {}),
    },
  });
  publisher.activate();
  publisher.update(data("a"));
  let renderer;
  const unmount = async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
  };
  t.after(async () => {
    await unmount();
    publisher.release();
    clipboard.setResult(undefined);
    if (original === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = original;
  });
  await act(async () => {
    renderer = create(
      createElement(SessionInfoPanel, {
        store,
        showChat: true,
        activeTopPanel: "session",
        toggleTopPanel() {},
        rightPanelOpen: false,
        isMobile: false,
      }),
    );
  });
  return {
    get root() {
      return renderer.root;
    },
    unmount,
    async switchSession(id) {
      await act(async () => publisher.update(data(id)));
    },
    async setContextUsage(contextUsage) {
      await act(async () => publisher.update(data("a", contextUsage)));
    },
    async setStatsContextUsage(contextUsage) {
      await act(async () => publisher.update(data("a", null, contextUsage)));
    },
  };
}

test("copy feedback and a late clipboard failure cannot leak across session selection", async (t) => {
  const fixture = await mount(t),
    old = createDeferred();
  clipboard.setResult(old.promise);
  await act(async () => fixture.root.findByProps({ "aria-label": "Copy session ID" }).props.onClick());
  await fixture.switchSession("b");
  await act(async () => {
    old.reject(new Error("old clipboard failure"));
  });
  assert.equal(fixture.root.findAllByProps({ role: "alert" }).length, 0);
  const copyButtons = () =>
    fixture.root.findAll((node) => typeof node.type === "string" && node.props["aria-label"] === "Copy session ID");
  assert.equal(copyButtons().length, 1);
  const current = createDeferred();
  clipboard.setResult(current.promise);
  await act(async () => copyButtons()[0].props.onClick());
  await act(async () => {
    current.reject(new Error("current clipboard failure"));
  });
  assert.equal(fixture.root.findAllByProps({ role: "alert" }).length, 1);
});

test("copy buttons keep their icon from collapsing inside the tight box", async (t) => {
  const fixture = await mount(t);
  const copyButton = fixture.root.findAll(
    (node) => typeof node.type === "string" && node.props["aria-label"] === "Copy session ID",
  )[0];
  const icon = copyButton.findAllByType("svg")[0];
  assert.ok(icon, "copy icon renders");
  // The inherited md padding leaves a zero-width content box; without this the SVG
  // is flex-shrunk to 0×0 and the button renders empty.
  assert.equal(icon.props.style.flexShrink, 0);
  // The rendered box keeps its original dimensions.
  assert.equal(copyButton.props.style.width, 22);
  assert.equal(copyButton.props.style.height, 22);
});

test("a late clipboard success after panel unmount does not create a feedback timer", async (t) => {
  const fixture = await mount(t),
    pending = createDeferred();
  clipboard.setResult(pending.promise);
  await act(async () => fixture.root.findByProps({ "aria-label": "Copy session ID" }).props.onClick());
  await fixture.unmount();
  let timers = 0;
  t.mock.method(globalThis, "setTimeout", () => {
    timers++;
    return 1;
  });
  await act(async () => {
    pending.resolve();
  });
  assert.equal(timers, 0);
});

function textOf(node) {
  if (typeof node === "string") return node;
  if (!node) return "";
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node.props?.children === "string") return node.props.children;
  return textOf(node.props?.children);
}

function statsTrigger(fixture) {
  return fixture.root.find(
    (node) => node.type === "button" && node.props["aria-label"]?.includes("open session stats"),
  );
}

test("context usage renders a compact trigger and a detailed context ring", async (t) => {
  const fixture = await mount(t);
  const smallCircumference = 2 * Math.PI * 7.5;
  const largeCircumference = 2 * Math.PI * 22;
  const smallArc = () => fixture.root.findByProps({ transform: "rotate(-90 10 10)" });
  const largeArc = () => fixture.root.findByProps({ transform: "rotate(-90 27 27)" });

  await fixture.setContextUsage({ percent: 13, contextWindow: 1_000_000, tokens: 130_000 });
  assert.equal(textOf(statsTrigger(fixture)), "13%");
  assert.equal(statsTrigger(fixture).props["aria-label"], "Context 13% used, open session stats");
  assert.equal(smallArc().props.strokeDasharray, smallCircumference);
  assert.ok(Math.abs(smallArc().props.strokeDashoffset - smallCircumference * 0.87) < 1e-9);
  assert.equal(largeArc().props.strokeDasharray, largeCircumference);
  assert.ok(Math.abs(largeArc().props.strokeDashoffset - largeCircumference * 0.87) < 1e-9);
  assert.equal(textOf(fixture.root.findByProps({ className: "session-info-context-value" })), "130k/ 1.0M");
  assert.equal(textOf(fixture.root.findByProps({ className: "session-info-context-meta" })), "870k leftPlenty of room");
  assert.equal(fixture.root.findByProps({ className: "session-info-trigger-wrap" }).props["data-state"], "healthy");
  assert.equal(fixture.root.findByProps({ className: "session-info-popover" }).props["data-state"], "healthy");

  await fixture.setContextUsage({ percent: 76, contextWindow: 1_000_000, tokens: 760_000 });
  assert.equal(fixture.root.findByProps({ className: "session-info-trigger-wrap" }).props["data-state"], "warning");
  assert.equal(fixture.root.findByProps({ className: "session-info-popover" }).props["data-state"], "warning");
  assert.ok(textOf(fixture.root.findByProps({ className: "session-info-context-meta" })).includes("Running low"));

  await fixture.setContextUsage({ percent: 95, contextWindow: 1_000_000, tokens: 950_000 });
  assert.equal(fixture.root.findByProps({ className: "session-info-trigger-wrap" }).props["data-state"], "danger");
  assert.ok(textOf(fixture.root.findByProps({ className: "session-info-context-meta" })).includes("Near limit"));
});

test("unknown and out-of-range context readings render safely", async (t) => {
  const fixture = await mount(t);
  const smallCircumference = 2 * Math.PI * 7.5;
  const largeCircumference = 2 * Math.PI * 22;

  await fixture.setContextUsage({ percent: null, contextWindow: 1_000_000, tokens: null });
  assert.equal(textOf(statsTrigger(fixture)), "—");
  assert.equal(statsTrigger(fixture).props["aria-label"], "Context usage is unavailable, open session stats");
  assert.equal(fixture.root.findByProps({ className: "session-info-trigger-wrap" }).props["data-state"], "unknown");
  assert.equal(fixture.root.findByProps({ transform: "rotate(-90 10 10)" }).props.strokeDashoffset, smallCircumference);
  assert.equal(fixture.root.findByProps({ transform: "rotate(-90 27 27)" }).props.strokeDashoffset, largeCircumference);
  assert.equal(textOf(fixture.root.findByProps({ className: "session-info-context-value" })), "—/ 1.0M");
  assert.ok(textOf(fixture.root.findByProps({ className: "session-info-context-meta" })).includes("No data"));

  await fixture.setContextUsage({ percent: 150, contextWindow: 1_000_000, tokens: 1_500_000 });
  assert.equal(textOf(statsTrigger(fixture)), "100%");
  assert.equal(fixture.root.findByProps({ transform: "rotate(-90 10 10)" }).props.strokeDashoffset, 0);
  assert.equal(fixture.root.findByProps({ transform: "rotate(-90 27 27)" }).props.strokeDashoffset, 0);
});

test("historical stats context usage fills in when the runtime reading is null", async (t) => {
  const fixture = await mount(t);
  await fixture.setStatsContextUsage({ percent: 12.5, contextWindow: 1_000, tokens: 125 });
  assert.equal(textOf(statsTrigger(fixture)), "13%");
  assert.equal(textOf(fixture.root.findByProps({ className: "session-info-context-value" })), "125/ 1k");
});

test("the panel keeps cumulative scope and exact cost while the header stays compact", async (t) => {
  const fixture = await mount(t);
  assert.equal(textOf(statsTrigger(fixture)), "—");
  assert.ok(statsTrigger(fixture).props.title.includes("$0.0200"));

  const panelText = fixture.root
    .findAll((node) => typeof node.type === "string")
    .map((node) => textOf(node))
    .join(" ");
  assert.ok(panelText.includes("Cumulative tokens"));
  assert.ok(panelText.includes("all branches"));
  assert.ok(panelText.includes("$0.0200"));
  assert.ok(panelText.includes("Session details"));
  assert.equal(panelText.includes("3 tokens"), false);
});
