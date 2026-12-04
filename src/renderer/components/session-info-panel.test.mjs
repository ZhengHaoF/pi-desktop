import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { createDeferred } from "#test-timing";

const { SessionInfoPanel, SessionPresentationStore, clipboard } = await importTestBundle("session-info-panel", {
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
      cost: 0,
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

test("context usage renders as a ring whose arc encodes the used percentage", async (t) => {
  const fixture = await mount(t),
    circumference = 2 * Math.PI * 6;
  const spanText = (span) =>
    typeof span.props.children === "string"
      ? span.props.children
      : Array.isArray(span.props.children)
        ? span.props.children.filter((child) => typeof child === "string").join("")
        : "";
  const contextSpan = () =>
    fixture.root.findAllByType("span").find((span) => {
      const text = spanText(span);
      return text.includes(" / ") || text === "Context ?";
    });
  const arc = () => fixture.root.findByProps({ transform: "rotate(-90 8 8)" });

  await fixture.setContextUsage({ percent: 13, contextWindow: 1_000_000, tokens: 130_000 });
  assert.equal(spanText(contextSpan()), "130k / 1.0M · 13%");
  assert.equal(arc().props.strokeDasharray, circumference);
  assert.ok(Math.abs(arc().props.strokeDashoffset - circumference * 0.87) < 1e-9);
  assert.equal(contextSpan().props.style.color, "var(--text-muted)");

  // An unknown percentage keeps the question-mark text and leaves the ring empty.
  await fixture.setContextUsage({ percent: null, contextWindow: 1_000_000, tokens: null });
  assert.equal(spanText(contextSpan()), "? / 1.0M");
  assert.equal(arc().props.strokeDashoffset, circumference);

  // Out-of-range percentages clamp so the arc never overdraws the track.
  await fixture.setContextUsage({ percent: 150, contextWindow: 1_000_000, tokens: 150_000 });
  assert.equal(arc().props.strokeDashoffset, 0);

  // High usage switches the arc and the text to the shared danger color.
  await fixture.setContextUsage({ percent: 95, contextWindow: 1_000_000, tokens: 950_000 });
  assert.equal(contextSpan().props.style.color, "var(--danger)");
});

test("historical stats context usage fills in when the runtime reading is null", async (t) => {
  const fixture = await mount(t);
  const spanText = (span) =>
    typeof span.props.children === "string"
      ? span.props.children
      : Array.isArray(span.props.children)
        ? span.props.children.filter((child) => typeof child === "string").join("")
        : "";
  await fixture.setStatsContextUsage({ percent: 12.5, contextWindow: 1_000, tokens: 125 });
  const contextSpan = fixture.root.findAllByType("span").find((span) => spanText(span).includes(" / "));
  assert.equal(spanText(contextSpan), "125 / 1k · 13%");
});

test("without runtime context usage the ring stays visible and shows lifetime totals only in the panel", async (t) => {
  const fixture = await mount(t);
  const spanText = (span) =>
    typeof span.props.children === "string"
      ? span.props.children
      : Array.isArray(span.props.children)
        ? span.props.children.filter((child) => typeof child === "string").join("")
        : "";
  const contextSpan = () => fixture.root.findAllByType("span").find((span) => spanText(span).trim() === "Context ?");
  // The ring still renders (muted, empty) instead of disappearing with the label.
  assert.ok(contextSpan());
  assert.equal(fixture.root.findByProps({ transform: "rotate(-90 8 8)" }).props.strokeDashoffset, 2 * Math.PI * 6);

  // The header no longer prints the accumulated lifetime total ("3 tokens" in this fixture).
  const headerTexts = fixture.root.findAllByType("span").map(spanText);
  assert.equal(
    headerTexts.some((text) => text.includes("3 tokens")),
    false,
  );
  // The session panel keeps the cumulative figure and explains its scope.
  const panelText = fixture.root
    .findAll((node) => typeof node.type === "string")
    .map((node) => spanText(node))
    .join(" ");
  assert.ok(panelText.includes("Cumulative tokens"));
  assert.ok(panelText.includes("all branches"));
});
