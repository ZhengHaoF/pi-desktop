import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

// installDomTestEnvironment toggles this per mount; a case that unmounts and
// mounts again must still have act() available, so pin it for the whole file.
const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let dom = null;
const ensureDom = () => (dom ??= installDomTestEnvironment());
after(() => {
  dom?.restore();
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const { ScheduledTasksDialog } = await importTestBundle("scheduled-tasks-dialog", {
  packages: "external",
  stdin: {
    contents: 'export { ScheduledTasksDialog } from "./ScheduledTasksDialog";',
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  external: ["react", "react-test-renderer", "react/jsx-runtime"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "scheduled-tasks-models",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({ path: "api-client", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `export async function listModels() {
            return {
              models: [
                { id: "gpt-5", name: "GPT-5", provider: "openai" },
                { id: "claude-sonnet", name: "Claude Sonnet", provider: "anthropic" },
                { id: "auto", name: "Auto", provider: "pi-desktop-router", virtual: true },
              ],
              defaultModel: { provider: "anthropic", modelId: "claude-sonnet" },
              nameMap: {},
              imageInputs: {},
              thinkingLevels: {},
              thinkingLevelMaps: {},
              catalog: { source: "cache", refreshed: false, aborted: false, warnings: [] },
            };
          }
          export async function listScheduledTasks(projectId, cwd) { return globalThis.__scheduledTasks.listScheduledTasks(projectId, cwd); }
          export async function upsertScheduledTask(payload) { return globalThis.__scheduledTasks.upsertScheduledTask(payload?.task ?? payload); }
          export async function deleteScheduledTask(projectId, cwd, taskId) { return globalThis.__scheduledTasks.deleteScheduledTask(projectId, cwd, taskId); }
          export async function setScheduledTaskEnabled(projectId, cwd, taskId, enabled) { return globalThis.__scheduledTasks.setScheduledTaskEnabled(projectId, cwd, taskId, enabled); }
          export async function runScheduledTaskNow(projectId, cwd, taskId) { return globalThis.__scheduledTasks.runScheduledTaskNow(projectId, cwd, taskId); }
          export async function subscribeScheduledTasksChanged(on) { return globalThis.__scheduledTasks.subscribeScheduledTasksChanged(on); }`,
        }));
      },
    },
  ],
  alias: { "@": path.resolve(import.meta.dirname, "../..") },
  loader: { ".css": "empty" },
  jsx: "automatic",
});

const makeNode = () => ({
  focus() {},
  querySelectorAll: () => [],
  contains: () => false,
  getClientRects: () => [],
});

function ensureScheduledTasksMock() {
  if (globalThis.__scheduledTasks) return globalThis.__scheduledTasks;
  const tasksByProject = new Map();
  const listeners = new Set();
  let counter = 0;
  const keyOf = (projectId, cwd) => `${projectId}\u0000${cwd}`;
  const seed = () => [
    {
      id: "seed-1",
      projectId: "project-a",
      cwd: "/code/alpha",
      name: "每天检查未提交改动",
      prompt: "看看工作区有没有未提交的改动，有的话总结一下改了什么，不要自动提交。",
      cadence: { kind: "daily", hour: 9, minute: 0 },
      model: null,
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextRunAt: Date.now() + 3_600_000,
      lastRun: { outcome: "ok", at: Date.now() - 86_400_000, sessionId: "seed-session-1" },
    },
    {
      id: "seed-2",
      projectId: "project-a",
      cwd: "/code/alpha",
      name: "每周一跑构建",
      prompt: "跑一次完整构建和类型检查，失败就把报错摘要写出来。",
      cadence: { kind: "weekly", weekday: 1, hour: 10, minute: 30 },
      model: { provider: "openai", modelId: "gpt-5" },
      enabled: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextRunAt: null,
      lastRun: { outcome: "failed", at: Date.now() - 172_800_000, error: "Build exited with code 2" },
    },
  ];
  const tasksFor = (projectId, cwd) => {
    const key = keyOf(projectId, cwd);
    if (!tasksByProject.has(key))
      tasksByProject.set(
        key,
        seed().map((task) => ({ ...task, projectId, cwd })),
      );
    return tasksByProject.get(key);
  };
  const snapshot = (projectId, cwd) => ({ tasks: structuredClone(tasksFor(projectId, cwd)) });
  const notify = (projectId, cwd) => {
    for (const listener of listeners) listener({ projectId, cwd });
  };
  globalThis.__scheduledTasks = {
    reset() {
      tasksByProject.clear();
      listeners.clear();
      counter = 0;
    },
    async listScheduledTasks(projectId, cwd) {
      return snapshot(projectId, cwd);
    },
    async upsertScheduledTask(task) {
      const list = tasksFor(task.projectId, task.cwd);
      const now = new Date().toISOString();
      if (task.id) {
        const index = list.findIndex((item) => item.id === task.id);
        list[index] = {
          ...list[index],
          ...task,
          updatedAt: now,
          nextRunAt: task.enabled ? Date.now() + 3_600_000 : null,
        };
      } else {
        list.push({
          ...task,
          id: `mock-task-${++counter}`,
          createdAt: now,
          updatedAt: now,
          nextRunAt: task.enabled ? Date.now() + 3_600_000 : null,
        });
      }
      notify(task.projectId, task.cwd);
      return snapshot(task.projectId, task.cwd);
    },
    async deleteScheduledTask(projectId, cwd, taskId) {
      const key = keyOf(projectId, cwd);
      tasksByProject.set(
        key,
        tasksFor(projectId, cwd).filter((task) => task.id !== taskId),
      );
      notify(projectId, cwd);
      return snapshot(projectId, cwd);
    },
    async setScheduledTaskEnabled(projectId, cwd, taskId, enabled) {
      const task = tasksFor(projectId, cwd).find((item) => item.id === taskId);
      if (task) {
        task.enabled = enabled;
        task.nextRunAt = enabled ? Date.now() + 3_600_000 : null;
      }
      notify(projectId, cwd);
      return snapshot(projectId, cwd);
    },
    async runScheduledTaskNow(projectId, cwd, taskId) {
      const task = tasksFor(projectId, cwd).find((item) => item.id === taskId);
      const result = {
        taskId,
        outcome: "ok",
        startedAt: Date.now(),
        finishedAt: Date.now(),
        sessionId: "mock-session",
      };
      if (task) task.lastRun = { outcome: result.outcome, at: result.finishedAt, sessionId: result.sessionId };
      notify(projectId, cwd);
      return { result };
    },
    async subscribeScheduledTasksChanged(on) {
      listeners.add(on);
      return () => listeners.delete(on);
    },
  };
  return globalThis.__scheduledTasks;
}

async function mount(t, overrides = {}, { resetMock = true } = {}) {
  const dom = ensureDom();
  const scheduledMock = ensureScheduledTasksMock();
  if (resetMock) scheduledMock.reset();
  let closes = 0;
  const props = {
    projectId: "project-a",
    projectName: "Alpha",
    projectPath: "/code/alpha",
    open: true,
    onClose: () => {
      closes += 1;
    },
    ...overrides,
  };
  let renderer;
  await act(async () => {
    renderer = create(createElement(ScheduledTasksDialog, props), { createNodeMock: makeNode });
  });
  // The mocked model catalog resolves after mount; flush it inside act().
  await act(async () => {
    await new Promise((resolve) => setImmediate(resolve));
  });
  let unmounted = false;
  // Idempotent: a case may unmount explicitly, and the cleanup hook must not
  // unmount a second time.
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => renderer.unmount());
  };
  t.after(unmount);
  return {
    renderer,
    closes: () => closes,
    unmount,
    pressEscape: () => {
      const escape = { key: "Escape", preventDefault() {}, stopPropagation() {} };
      for (const listener of dom.documentListeners.get("keydown") ?? []) listener(escape);
    },
  };
}

/** All rendered text, so assertions read as "what the user sees". */
function textOf(renderer) {
  return JSON.stringify(renderer.toJSON());
}

/**
 * Text content of a test instance. Walks `children` directly instead of
 * stringifying them: instance children form a cycle through FiberNode.
 */
function nodeText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) return node.map(nodeText).join("");
  return node.children ? node.children.map(nodeText).join("") : "";
}

function buttonsWithText(renderer, label) {
  return renderer.root
    .findAll((node) => typeof node.type === "string" && node.type === "button")
    .filter((node) => nodeText(node).includes(label));
}

function modelSelect(renderer) {
  return renderer.root
    .findAll((node) => Array.isArray(node.props?.options))
    .find((node) => node.props.options.some((option) => option?.value === ""));
}

test("the dialog scopes itself to the project and explains when tasks run", async (t) => {
  const { renderer } = await mount(t);
  const text = textOf(renderer);
  assert.match(text, /Scheduled tasks · Alpha/);
  assert.match(text, /new conversation in \/code\/alpha/);
  assert.match(text, /missed times are skipped rather than caught up/);
});

test("existing tasks show cadence, next run and the previous outcome", async (t) => {
  const { renderer } = await mount(t);
  const text = textOf(renderer);
  assert.match(text, /每天检查未提交改动/);
  assert.match(text, /Every day at 09:00/);
  assert.match(text, /Default · Claude Sonnet · anthropic/);
  assert.match(text, /Last run succeeded/);
  // A disabled task has no next run and says so.
  assert.match(text, /Every Monday at 10:30/);
  assert.match(text, /GPT-5 · openai/);
  assert.match(text, /Paused/);
  assert.match(text, /Last run failed/);
});

test("creating a task adds a row with the chosen cadence", async (t) => {
  const { renderer } = await mount(t);
  const addButton = buttonsWithText(renderer, "New scheduled task")[0];
  await act(async () => addButton.props.onClick());

  const nameInput = renderer.root.findAll(
    (node) => typeof node.type === "string" && node.type === "input" && node.props.placeholder === "Morning check",
  )[0];
  const promptInput = renderer.root.findAll((node) => typeof node.type === "string" && node.type === "textarea")[0];
  await act(async () => nameInput.props.onChange({ target: { value: "每日汇总" } }));
  await act(async () => promptInput.props.onChange({ target: { value: "总结今天的改动" } }));

  // The row form owns the submit handler; a submit button has no onClick.
  const form = renderer.root.findAll((node) => node.type === "form").at(-1);
  await act(async () => form.props.onSubmit({ preventDefault() {} }));
  await act(async () => {
    await new Promise((resolve) => setImmediate(resolve));
  });

  const text = textOf(renderer);
  assert.match(text, /每日汇总/);
  assert.match(text, /总结今天的改动/);
  const toggle = renderer.root.findAll(
    (node) => typeof node.type === "string" && node.type === "input" && node.props["aria-label"] === "Enable 每日汇总",
  );
  assert.equal(toggle.length, 1, "the new row is toggleable");
});

test("a task can pin a model instead of following the default", async (t) => {
  const { renderer } = await mount(t);
  await act(async () => buttonsWithText(renderer, "New scheduled task")[0].props.onClick());

  const nameInput = renderer.root.findAll(
    (node) => typeof node.type === "string" && node.type === "input" && node.props.placeholder === "Morning check",
  )[0];
  const promptInput = renderer.root.findAll((node) => typeof node.type === "string" && node.type === "textarea")[0];
  await act(async () => nameInput.props.onChange({ target: { value: "自动模型任务" } }));
  await act(async () => promptInput.props.onChange({ target: { value: "做点什么" } }));
  await act(async () => modelSelect(renderer).props.onChange(JSON.stringify(["pi-desktop-router", "auto"])));

  const form = renderer.root.findAll((node) => node.type === "form").at(-1);
  await act(async () => form.props.onSubmit({ preventDefault() {} }));
  await act(async () => {
    await new Promise((resolve) => setImmediate(resolve));
  });

  const text = textOf(renderer);
  assert.match(text, /自动模型任务/);
  assert.match(text, /Auto · pi-desktop-router/);
  assert.equal(renderer.root.findAll((node) => node.type === "form").length, 0, "saving closes the form dialog");
});

test("editing a pinned model can return it to the default", async (t) => {
  const { renderer } = await mount(t);
  await act(async () => buttonsWithText(renderer, "Edit")[1].props.onClick());
  await act(async () => modelSelect(renderer).props.onChange(""));

  const form = renderer.root.findAll((node) => node.type === "form").at(-1);
  await act(async () => form.props.onSubmit({ preventDefault() {} }));
  await act(async () => {
    await new Promise((resolve) => setImmediate(resolve));
  });

  assert.doesNotMatch(textOf(renderer), /GPT-5 · openai/);
  assert.match(textOf(renderer), /Default · Claude Sonnet · anthropic/);
});

test("editing opens as its own dialog, and Escape leaves the list open", async (t) => {
  const fixture = await mount(t);
  const cards = () => fixture.renderer.root.findAll((node) => node.props?.role === "dialog");
  assert.equal(cards().length, 1, "only the list dialog is open");

  await act(async () => buttonsWithText(fixture.renderer, "New scheduled task")[0].props.onClick());
  assert.equal(cards().length, 2, "the form stacks above the list");
  assert.match(textOf(fixture.renderer), /New scheduled task/, "the form has its own title");

  await act(async () => fixture.pressEscape());
  assert.equal(cards().length, 1, "Escape closes only the form");
  assert.match(textOf(fixture.renderer), /Scheduled tasks · Alpha/, "the list is still there");
  assert.equal(fixture.closes(), 0, "the list dialog itself was not dismissed");
});

test("saving is blocked until both the name and the prompt are filled", async (t) => {
  const { renderer } = await mount(t);
  const addButton = buttonsWithText(renderer, "New scheduled task")[0];
  await act(async () => addButton.props.onClick());

  const save = () => buttonsWithText(renderer, "Save")[0];

  assert.equal(save().props.disabled, true, "an empty draft cannot be saved");

  const nameInput = renderer.root.findAll(
    (node) => typeof node.type === "string" && node.type === "input" && node.props.placeholder === "Morning check",
  )[0];
  await act(async () => nameInput.props.onChange({ target: { value: "只有名字" } }));
  assert.equal(save().props.disabled, true, "a name without a prompt is not runnable");
});

test("a task can be deleted from its row", async (t) => {
  const { renderer } = await mount(t);
  const deleteButtons = buttonsWithText(renderer, "Delete");
  await act(async () => deleteButtons[0].props.onClick());
  const text = textOf(renderer);
  assert.doesNotMatch(text, /每天检查未提交改动/);
  assert.match(text, /每周一跑构建/, "other tasks are untouched");
});

test("every project gets its own task list", async (t) => {
  const first = await mount(t);
  const deleteButtons = first.renderer.root.findAll(
    (node) =>
      typeof node.type === "string" && node.type === "button" && JSON.stringify(node.children).includes("Delete"),
  );
  await act(async () => deleteButtons[0].props.onClick());

  await first.unmount();
  const second = await mount(t, { projectId: "project-b", projectName: "Beta" }, { resetMock: false });
  assert.match(textOf(second.renderer), /每天检查未提交改动/, "a different project keeps its own rows");
});
