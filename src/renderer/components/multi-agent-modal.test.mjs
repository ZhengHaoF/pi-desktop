import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "./ui/dom-test-env.mjs";

const { MultiAgentModal, ComposerToolbar, MessageView } = await importTestBundle("multi-agent-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: `
      export { MultiAgentModal } from "./MultiAgentModal.tsx";
      export { ComposerToolbar } from "./composer/ComposerToolbar.tsx";
      export { MessageView } from "./MessageView.tsx";
    `,
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "stub-markdown-body",
      setup(buildApi) {
        buildApi.onResolve({ filter: /^\.\/MarkdownBody$/ }, () => ({
          path: "markdown-body",
          namespace: "multi-agent-modal-test",
        }));
        buildApi.onLoad({ filter: /.*/, namespace: "multi-agent-modal-test" }, () => ({
          contents:
            'import { createElement } from "react"; export function MarkdownBody({ children }) { return createElement("div", null, children); }',
          loader: "js",
        }));
      },
    },
  ],
});

const createNodeMock = () => ({
  focus() {},
  contains: () => false,
  closest: () => null,
  style: {},
  getBoundingClientRect: () => ({ top: 0, left: 0, width: 120, height: 32, bottom: 32 }),
});

function textOf(node) {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node?.children) return node.children.map(textOf).join("");
  if (node?.props?.children !== undefined) return textOf(node.props.children);
  return "";
}

const MODELS = [
  { id: "jev-1.14", name: "Jev 1.14", provider: "opencode-go" },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", provider: "opencode-go" },
];

test("MultiAgentModal validates worker selection, edits rework rounds, and saves config", async (t) => {
  const dom = installDomTestEnvironment();
  const savedConfigs = [];
  let closedCount = 0;
  let managedCount = 0;
  let renderer;

  await act(async () => {
    renderer = create(
      createElement(MultiAgentModal, {
        open: true,
        onClose: () => {
          closedCount += 1;
        },
        config: {
          enabled: false,
          askPolicy: "relay",
          autoRework: true,
          maxReworkRounds: 2,
        },
        currentModel: { provider: "opencode-go", modelId: "jev-1.14" },
        models: MODELS,
        onSave: (next) => {
          savedConfigs.push(next);
        },
        onManageModels: () => {
          managedCount += 1;
        },
      }),
      { createNodeMock },
    );
  });

  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });

  // While disabled, bottom inspector controls and topology node buttons are all disabled
  const switchBtn = renderer.root.find((node) => node.type === "button" && node.props.role === "switch");
  assert.equal(switchBtn.props["aria-checked"], false);
  const leadSelect = renderer.root.find((node) => node.type === "button" && node.props["aria-label"] === "Lead AI");
  const workerSelect = renderer.root.find((node) => node.type === "button" && node.props["aria-label"] === "Worker AI");
  const policySelect = renderer.root.find(
    (node) => node.type === "button" && node.props["aria-label"] === "Blocked handoff",
  );
  const reworkCheckbox = renderer.root.find(
    (node) => node.type === "input" && node.props.type === "checkbox" && /Auto rework/.test(textOf(node.parent)),
  );
  const strictCheckbox = renderer.root.find(
    (node) =>
      node.type === "input" && node.props.type === "checkbox" && /Force subagent delegation/.test(textOf(node.parent)),
  );
  const roundsInputBefore = renderer.root.find(
    (node) => node.type === "input" && node.props["aria-label"] === "Maximum rework rounds",
  );
  assert.equal(leadSelect.props.disabled, true);
  assert.equal(workerSelect.props.disabled, true);
  assert.equal(policySelect.props.disabled, true);
  assert.equal(reworkCheckbox.props.disabled, true);
  assert.equal(strictCheckbox.props.disabled, true);
  assert.equal(roundsInputBefore.props.disabled, true);

  // Toggle Multi-Agent Mode ON via Switch
  await act(async () => {
    switchBtn.props.onClick();
  });
  assert.equal(switchBtn.props["aria-checked"], true);
  assert.equal(leadSelect.props.disabled, false);
  assert.equal(workerSelect.props.disabled, false);
  assert.equal(policySelect.props.disabled, false);
  assert.equal(reworkCheckbox.props.disabled, false);
  assert.equal(strictCheckbox.props.disabled, false);
  assert.equal(roundsInputBefore.props.disabled, false);

  // Open Lead AI Select and filter models using the embedded search box
  await act(async () => {
    leadSelect.props.onClick();
  });
  const searchBox = renderer.root.find((node) => node.type === "input" && node.props.placeholder === "Search models…");
  await act(async () => {
    searchBox.props.onChange({ target: { value: "kimi" } });
  });
  const filteredOptions = renderer.root.findAll((node) => node.type === "div" && node.props.role === "option");
  assert.equal(filteredOptions.length, 1);
  assert.match(textOf(filteredOptions[0]), /Kimi K3\.1 Pro/);
  await act(async () => {
    leadSelect.props.onClick();
  });

  // Edit max rework rounds input (1..10)
  const roundsInput = renderer.root.find(
    (node) => node.type === "input" && node.props["aria-label"] === "Maximum rework rounds",
  );
  await act(async () => {
    roundsInput.props.onChange({ target: { value: "5" } });
  });
  assert.equal(roundsInput.props.value, "5");

  // Click Manage Models directory link
  const manageBtn = renderer.root.find(
    (node) =>
      node.type === "button" && typeof node.props.onClick === "function" && textOf(node).includes("Manage Models"),
  );
  await act(async () => {
    manageBtn.props.onClick();
  });
  assert.equal(managedCount, 1);
  assert.equal(closedCount, 1);

  // Toggle strict delegation checkbox on Lead AI card
  await act(async () => {
    strictCheckbox.props.onChange({ target: { checked: true } });
  });
  assert.match(textOf(renderer.root), /Read-only/);
  assert.match(textOf(renderer.root), /Must delegate/);

  // Click Apply & Close
  const applyBtn = renderer.root.find(
    (node) =>
      node.type === "button" && typeof node.props.onClick === "function" && textOf(node).includes("Apply & Close"),
  );
  await act(async () => {
    await applyBtn.props.onClick();
  });
  assert.equal(closedCount, 2);
  assert.equal(savedConfigs.length, 1);
  assert.equal(savedConfigs[0].enabled, true);
  assert.equal(savedConfigs[0].strictDelegation, true);
  assert.equal(savedConfigs[0].maxReworkRounds, 5);
  assert.deepEqual(savedConfigs[0].lead, { provider: "opencode-go", modelId: "jev-1.14" });
  assert.deepEqual(savedConfigs[0].worker, { provider: "opencode-go", modelId: "kimi-k3.1-pro" });
});

test("ComposerToolbar hides standalone model selector in multi-agent mode and shows Lead → Worker", async (t) => {
  const dom = installDomTestEnvironment();
  let opened = 0;
  let renderer;

  const baseOptions = {
    isStreaming: false,
    onAbort: () => {},
    model: { provider: "opencode-go", modelId: "jev-1.14" },
    modelList: MODELS,
    onModelChange: () => {},
    onOpenMultiAgentModal: () => {
      opened += 1;
    },
  };

  await act(async () => {
    renderer = create(
      createElement(ComposerToolbar, {
        isMobile: false,
        hasAttachments: false,
        onAttach: () => {},
        options: {
          ...baseOptions,
          multiAgentState: {
            enabled: true,
            lead: { provider: "opencode-go", modelId: "jev-1.14" },
            worker: { provider: "opencode-go", modelId: "kimi-k3.1-pro" },
            askPolicy: "relay",
            autoRework: true,
            maxReworkRounds: 2,
          },
        },
      }),
      { createNodeMock },
    );
  });

  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });

  const btn = renderer.root.find((node) => node.type === "button" && node.props["aria-label"] === "Multi-agent mode");
  assert.equal(btn.props["aria-pressed"], true);
  assert.match(textOf(btn), /Jev 1\.14 → Kimi K3\.1 Pro/);

  // Standalone model selector button is hidden while Multi-agent mode owns the Lead model.
  const standaloneButtons = renderer.root.findAll(
    (node) =>
      node.type === "button" && node.props["aria-label"] !== "Multi-agent mode" && /Jev 1\.14/.test(textOf(node)),
  );
  assert.equal(standaloneButtons.length, 0);

  await act(async () => {
    btn.props.onClick();
  });
  assert.equal(opened, 1);

  // Disabling Multi-agent mode restores the standalone model selector.
  await act(async () => {
    renderer.update(
      createElement(ComposerToolbar, {
        isMobile: false,
        hasAttachments: false,
        onAttach: () => {},
        options: {
          ...baseOptions,
          multiAgentState: {
            enabled: false,
            askPolicy: "relay",
            autoRework: true,
            maxReworkRounds: 2,
          },
        },
      }),
    );
  });
  const restoredButtons = renderer.root.findAll(
    (node) =>
      node.type === "button" && node.props["aria-label"] !== "Multi-agent mode" && /Jev 1\.14/.test(textOf(node)),
  );
  assert.equal(restoredButtons.length, 1);
});

test("MessageView renders DelegationToolCard for live delegate_task calls and expands trace", async (t) => {
  const dom = installDomTestEnvironment();
  const report = {
    workerId: "worker-01",
    title: "Refactor auth helper",
    model: "opencode-go/kimi-k3.1-pro",
    status: "reworking",
    turn: 2,
    maxReworkRounds: 2,
    summary: "Updated auth middleware and ran unit tests.",
    evidence: "src/auth.ts:42 — token check",
    cwd: "D:\\work\\other-pi",
    changedFiles: ["src/auth.ts"],
    verification: "node --test auth.test.mjs passed",
    tokens: 1840,
    elapsedMs: 4200,
    brief: "Tighten token validation and rerun auth tests.",
    latestNote: "Checking auth edge cases.",
    steps: [
      { tool: "read", text: "read src/auth.ts", input: { path: "src/auth.ts" }, state: "ok", turn: 1 },
      {
        tool: "bash",
        text: "Run auth regression tests",
        input: { description: "Run auth regression tests", command: "npm test" },
        output: "EXIT:1",
        state: "run",
        turn: 2,
      },
    ],
  };

  let renderer;
  await act(async () => {
    renderer = create(
      createElement(MessageView, {
        isStreaming: true,
        runningToolCallIds: new Set(["tc-delegate"]),
        liveDelegations: new Map([["tc-delegate", report]]),
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "jev-1.14",
          content: [
            {
              type: "toolCall",
              toolCallId: "tc-delegate",
              toolName: "delegate_task",
              input: { title: "Refactor auth helper", task: "Tighten token validation." },
            },
          ],
        },
      }),
      { createNodeMock },
    );
  });

  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });

  const toggle = renderer.root.find(
    (node) => node.type === "button" && node.props.className?.includes("tool-action-toggle"),
  );
  const headerText = textOf(toggle);
  assert.match(headerText, /Refactor auth helper/);
  assert.match(headerText, /R2/);
  // Plan B: the Worker model lives on the meta line under the header,
  // not in the header row itself.
  assert.doesNotMatch(headerText, /opencode-go\/kimi-k3\.1-pro/);
  assert.match(textOf(renderer.root), /Worker AI · opencode-go\/kimi-k3\.1-pro/);
  // Running step displays human-readable action title rather than raw "bash: EXIT:1".
  assert.match(textOf(renderer.root), /Run auth regression tests/);
  assert.doesNotMatch(textOf(renderer.root), /bash: EXIT:1/);

  await act(async () => {
    toggle.props.onClick();
  });
  const expandedText = textOf(renderer.root);
  assert.match(expandedText, /Read file: src\/auth\.ts/);
  assert.match(expandedText, /EXIT:1/);

  const fullText = textOf(renderer.root);
  assert.match(fullText, /Evidence/);
  assert.match(fullText, /src\/auth\.ts:42/);
  assert.match(fullText, /Dir: D:\\work\\other-pi/);
  assert.match(fullText, /HANDOFF BRIEF/);
  assert.match(fullText, /Tighten token validation and rerun auth tests\./);
  assert.match(fullText, /Worker execution trace/);
  assert.match(fullText, /src\/auth\.ts/);
});

test("MessageView shows Worker latestNote when running between tool calls", async (t) => {
  const dom = installDomTestEnvironment();
  const report = {
    workerId: "worker-02",
    title: "Audit solver",
    model: "opencode-go/kimi-k3.1-pro",
    status: "running",
    turn: 1,
    maxReworkRounds: 2,
    summary: "",
    changedFiles: [],
    verification: "",
    tokens: 500,
    elapsedMs: 1200,
    latestNote: "Checking solver edge cases now.",
    steps: [{ tool: "read", text: "read src/solver.ts", input: { path: "src/solver.ts" }, state: "ok", turn: 1 }],
  };
  let renderer;
  await act(async () => {
    renderer = create(
      createElement(MessageView, {
        isStreaming: true,
        runningToolCallIds: new Set(["tc-note"]),
        liveDelegations: new Map([["tc-note", report]]),
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "jev-1.14",
          content: [
            {
              type: "toolCall",
              toolCallId: "tc-note",
              toolName: "delegate_task",
              input: { title: "Audit solver", task: "Check edge cases." },
            },
          ],
        },
      }),
      { createNodeMock },
    );
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  assert.match(textOf(renderer.root), /Checking solver edge cases now\./);
});

test("MessageView handles aborted details:{} without crashing and renders queued state cleanly", async (t) => {
  const dom = installDomTestEnvironment();
  let renderer;

  await act(async () => {
    renderer = create(
      createElement(MessageView, {
        isStreaming: false,
        liveDelegations: new Map([["tc-aborted", {}]]),
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "jev-1.14",
          content: [
            {
              type: "toolCall",
              toolCallId: "tc-aborted",
              toolName: "delegate_task",
              input: { title: "Aborted typecheck", task: "Run npm run typecheck" },
            },
            {
              type: "toolCall",
              toolCallId: "tc-queued",
              toolName: "delegate_task",
              input: { title: "Queued check", task: "Run lint" },
            },
          ],
        },
        toolResults: new Map([
          [
            "tc-aborted",
            {
              role: "toolResult",
              toolCallId: "tc-aborted",
              toolName: "delegate_task",
              isError: true,
              details: {},
              content: [{ type: "text", text: "Operation aborted" }],
            },
          ],
        ]),
      }),
      { createNodeMock },
    );
  });

  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });

  const text = textOf(renderer.root);
  assert.match(text, /Aborted typecheck/);
  assert.match(text, /Failed/);
  assert.match(text, /Operation aborted/);
  assert.match(text, /Queued check/);
  assert.match(text, /Queued…/);
  assert.doesNotMatch(text, /Done/);
});

test("MessageView running delegation badge keeps ticking when snapshots stop arriving", async (t) => {
  const dom = installDomTestEnvironment();
  const report = {
    workerId: "worker-03",
    title: "Long running check",
    model: "opencode-go/kimi-k3.1-pro",
    status: "running",
    turn: 1,
    maxReworkRounds: 2,
    summary: "",
    changedFiles: [],
    verification: "",
    tokens: 100,
    elapsedMs: 4200,
    steps: [],
  };
  let renderer;
  await act(async () => {
    renderer = create(
      createElement(MessageView, {
        isStreaming: true,
        runningToolCallIds: new Set(["tc-live-tick"]),
        liveDelegations: new Map([["tc-live-tick", report]]),
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "jev-1.14",
          content: [
            {
              type: "toolCall",
              toolCallId: "tc-live-tick",
              toolName: "delegate_task",
              input: { title: "Long running check", task: "Run a long command." },
            },
          ],
        },
      }),
      { createNodeMock },
    );
  });
  // Unmount clears the 1s interval so no timer leaks past this test.
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });

  const badgeSeconds = () => {
    const toggle = renderer.root.find(
      (node) => node.type === "button" && node.props.className?.includes("tool-action-toggle"),
    );
    const match = textOf(toggle).match(/·\s*(\d+)s/);
    assert.ok(match, `expected elapsed badge in header: ${textOf(toggle)}`);
    return Number(match[1]);
  };

  // Usable from the first render: 4200ms rounds to 4s, matching the old rounding.
  assert.equal(badgeSeconds(), 4);

  // No new snapshot ever arrives; the local tick alone must advance the badge.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1300));
  });
  assert.ok(badgeSeconds() >= 5, `expected badge to grow to at least 5s, got ${badgeSeconds()}s`);
});

test("MessageView delegation badge re-anchors on queued→running and on a larger snapshot", async (t) => {
  const dom = installDomTestEnvironment();
  const baseReport = {
    workerId: "worker-04",
    title: "Re-anchor check",
    model: "opencode-go/kimi-k3.1-pro",
    status: "running",
    turn: 1,
    maxReworkRounds: 2,
    summary: "",
    changedFiles: [],
    verification: "",
    tokens: 10,
    steps: [],
  };
  const elementFor = (running, report) =>
    createElement(
      MessageView,
      {
        isStreaming: true,
        runningToolCallIds: running ? new Set(["tc-reanchor"]) : new Set(),
        liveDelegations: report ? new Map([["tc-reanchor", report]]) : new Map(),
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "jev-1.14",
          content: [
            {
              type: "toolCall",
              toolCallId: "tc-reanchor",
              toolName: "delegate_task",
              input: { title: "Re-anchor check", task: "Wait then run." },
            },
          ],
        },
      },
      { createNodeMock },
    );
  const badgeSeconds = (renderer) => {
    const toggle = renderer.root.find(
      (node) => node.type === "button" && node.props.className?.includes("tool-action-toggle"),
    );
    const match = textOf(toggle).match(/·\s*(\d+)s/);
    assert.ok(match, `expected elapsed badge in header: ${textOf(toggle)}`);
    return Number(match[1]);
  };

  let renderer;
  // Mount queued: no running flag, no report.
  await act(async () => {
    renderer = create(elementFor(false, undefined), { createNodeMock });
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  assert.match(textOf(renderer.root), /Queued…/);

  // Queue wait (~1.2s) must not leak into the running badge.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
  });
  await act(async () => {
    renderer.update(elementFor(true, { ...baseReport, elapsedMs: 0 }));
  });
  assert.equal(badgeSeconds(renderer), 1);

  // ~1.3s running with base 0: floor rounding gives 1s (tick at ~1s), not 2-3s.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1300));
  });
  assert.equal(badgeSeconds(renderer), 1);

  // A much larger snapshot re-anchors immediately: badge reflects the new
  // base (12s) without the local wait stacked on top.
  await act(async () => {
    renderer.update(elementFor(true, { ...baseReport, elapsedMs: 12000 }));
  });
  assert.equal(badgeSeconds(renderer), 12);
});
