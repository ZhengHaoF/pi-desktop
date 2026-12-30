import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { renderToStaticMarkup } from "react-dom/server";

const { HandoffCard } = await importTestBundle("src/renderer/components/handoff-card", {
  packages: "external",
  stdin: {
    contents: 'export { HandoffCard } from "./HandoffCard.tsx";',
    resolveDir: import.meta.dirname,
    sourcefile: "handoff-card-test-entry.tsx",
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
});

const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
after(() => {
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const DONE = {
  status: "done",
  summary: "Implemented the handoff card",
  evidence: "src/shared/worker-handoff.ts:42 — parser",
  changedFiles: ["src/shared/worker-handoff.ts", "src/renderer/components/HandoffCard.tsx"],
  verification: "targeted node --test passed",
};

function render(props) {
  return renderToStaticMarkup(createElement(HandoffCard, props));
}

test("renders an always-expanded done card with summary, files, evidence, and verification", () => {
  const html = render({ handoff: DONE });
  assert.match(html, /Handoff summary/);
  assert.match(html, /Done/);
  assert.match(html, /var\(--success\)/);
  assert.match(html, /Implemented the handoff card/);
  assert.match(html, /Changed files/);
  assert.match(html, /src\/shared\/worker-handoff\.ts/);
  assert.match(html, /Evidence/);
  assert.match(html, /src\/shared\/worker-handoff\.ts:42/);
  assert.match(html, /Verification/);
  assert.match(html, /targeted node --test passed/);
  // Always expanded: no collapse toggle or <details> disclosure.
  assert.doesNotMatch(html, /<details/);
  assert.doesNotMatch(html, /aria-expanded/);
});

test("highlights the question for needs_input and uses the warning token", () => {
  const html = render({
    handoff: { ...DONE, status: "needs_input", question: "REST or RPC?" },
  });
  assert.match(html, /Needs input/);
  assert.match(html, /var\(--warning\)/);
  assert.match(html, /Question/);
  assert.match(html, /REST or RPC\?/);
});

test("uses the danger token for failed status", () => {
  const html = render({ handoff: { ...DONE, status: "failed" } });
  assert.match(html, /Failed/);
  assert.match(html, /var\(--danger\)/);
});

test("omits empty optional sections", () => {
  const html = render({
    handoff: { status: "done", summary: "Only a summary", evidence: "", changedFiles: [], verification: "" },
  });
  assert.match(html, /Only a summary/);
  assert.doesNotMatch(html, /Changed files/);
  assert.doesNotMatch(html, /Evidence/);
  assert.doesNotMatch(html, /Verification/);
  assert.doesNotMatch(html, /Question/);
});

test("renders the pending status line and nothing when idle", () => {
  const pending = render({ handoff: null, pendingHandoff: true });
  assert.match(pending, /Preparing handoff summary…/);
  assert.doesNotMatch(pending, /Handoff summary<\/span>/);

  assert.equal(render({ handoff: null }), "");
  assert.equal(render({ handoff: null, pendingHandoff: false }), "");
});

test("changed files are plain mono text without onOpenFile and clickable Buttons with it", () => {
  const plain = render({ handoff: DONE });
  assert.match(plain, /src\/renderer\/components\/HandoffCard\.tsx/);
  assert.doesNotMatch(plain, /<button/);

  const opened = [];
  let renderer;
  act(() => {
    renderer = create(createElement(HandoffCard, { handoff: DONE, onOpenFile: (file) => opened.push(file) }));
  });
  const hostButtons = renderer.root.findAll((node) => node.type === "button");
  assert.equal(hostButtons.length, DONE.changedFiles.length);
  for (const button of hostButtons) {
    assert.match(button.props.className ?? "", /pi-btn-link/);
  }
  act(() => hostButtons[1].props.onClick());
  assert.deepEqual(opened, ["src/renderer/components/HandoffCard.tsx"]);
  act(() => renderer.unmount());
});
