import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const { useChatViewport } = await importTestBundle("chat-viewport-hook", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "useChatViewport.ts")],
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
});

function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, listener) {
      const values = listeners.get(type) ?? new Set();
      values.add(listener);
      listeners.set(type, values);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(type, value) {
      for (const listener of listeners.get(type) ?? []) listener(value);
    },
    count() {
      return [...listeners.values()].reduce((total, values) => total + values.size, 0);
    },
  };
}

async function mount(t, { resetFollow = true, sessionId: sessionIdArg = null } = {}) {
  const originals = new Map();
  const install = (name, value) => {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const window = eventTarget();
  const observers = [];
  const frames = new Map();
  let sequence = 0,
    now = 10_000;
  t.mock.method(Date, "now", () => now);
  class Element {
    constructor(editable = false) {
      this.editable = editable;
    }
    closest() {
      return this.editable ? this : null;
    }
  }
  class KeyboardEvent {
    constructor(key, target = new Element()) {
      this.key = key;
      this.target = target;
    }
  }
  class WheelEvent {
    constructor(deltaY, ctrlKey = false) {
      this.deltaY = deltaY;
      this.ctrlKey = ctrlKey;
    }
  }
  class ResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }
  install("IS_REACT_ACT_ENVIRONMENT", true);
  install("window", window);
  install("Element", Element);
  install("KeyboardEvent", KeyboardEvent);
  install("WheelEvent", WheelEvent);
  install("ResizeObserver", ResizeObserver);
  install("requestAnimationFrame", (callback) => {
    frames.set(++sequence, callback);
    return sequence;
  });
  install("cancelAnimationFrame", (id) => frames.delete(id));
  const calls = [];
  const container = Object.assign(eventTarget(), {
    scrollTop: 1400,
    scrollHeight: 2000,
    clientHeight: 600,
    querySelector() {
      return null;
    },
    getBoundingClientRect() {
      return { top: 0 };
    },
    scrollTo(options) {
      calls.push({ target: "user", ...options });
      this.scrollTop = options.top;
    },
  });
  const anchor = (name) => ({
    scrollIntoView(options) {
      calls.push({ target: name, ...options });
      container.scrollTop = container.scrollHeight - container.clientHeight;
    },
  });
  const live = anchor("live"),
    end = anchor("end");
  const user = { getBoundingClientRect: () => ({ top: 80 }) };
  const runningRef = { current: false };
  let options = {
    agentRunning: false,
    agentRunningRef: runningRef,
    agentPhase: null,
    streamState: { isStreaming: false, streamingMessage: null },
    messageCount: 1,
    loading: false,
    sessionId: sessionIdArg,
  };
  let current,
    renderer,
    disposed = false;
  function Probe() {
    current = useChatViewport(options);
    return createElement(
      "div",
      { ref: current.scrollContainerRef },
      createElement("span", { kind: "live", ref: current.liveContentEndRef }),
      createElement("span", { kind: "end", ref: current.messagesEndRef }),
      createElement("span", { kind: "user", ref: current.lastUserMsgRef }),
    );
  }
  const unmount = async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
  };
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await unmount();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
  t.after(dispose);
  await act(async () => {
    renderer = create(createElement(Probe), {
      createNodeMock: (element) => (element.type === "div" ? container : { live, end, user }[element.props.kind]),
    });
  });
  if (resetFollow) window.emit("keydown", new KeyboardEvent("ArrowUp"));
  calls.length = 0;
  return {
    get current() {
      return current;
    },
    window,
    container,
    calls,
    frames,
    observers,
    Element,
    KeyboardEvent,
    WheelEvent,
    unmount,
    dispose,
    advance: (ms) => {
      now += ms;
    },
    async update(patch) {
      options = { ...options, ...patch };
      runningRef.current = options.agentRunning;
      await act(async () => renderer.update(createElement(Probe)));
    },
    async flush() {
      await act(async () => {
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach((callback) => callback());
      });
    },
  };
}

const stream = (text) => ({
  isStreaming: true,
  streamingMessage: { role: "assistant", content: [{ type: "text", text }] },
});

test("upward wheel intent releases streaming follow even inside the programmatic guard", async (t) => {
  const fixture = await mount(t);
  fixture.current.reattachAutoFollow();
  await fixture.update({ agentRunning: true, streamState: stream("one") });
  await fixture.flush();
  assert.ok(fixture.calls.some((call) => call.target === "live"));
  fixture.calls.length = 0;
  fixture.container.emit("wheel", new fixture.WheelEvent(-10));
  await fixture.update({ streamState: stream("two") });
  await fixture.flush();
  assert.deepEqual(fixture.calls, []);
  fixture.current.reattachAutoFollow();
  await fixture.update({ streamState: stream("three") });
  await fixture.flush();
  assert.ok(fixture.calls.some((call) => call.target === "live"));
});

test("editing cursor keys and pinch zoom do not permanently release follow", async (t) => {
  const fixture = await mount(t);
  fixture.current.reattachAutoFollow();
  await fixture.update({ agentRunning: true, streamState: stream("one") });
  await fixture.flush();
  fixture.calls.length = 0;
  fixture.window.emit("keydown", new fixture.KeyboardEvent("ArrowUp", new fixture.Element(true)));
  await fixture.update({ streamState: stream("two") });
  await fixture.flush();
  assert.ok(fixture.calls.some((call) => call.target === "live"));
  fixture.calls.length = 0;
  fixture.container.emit("wheel", new fixture.WheelEvent(-10, true));
  fixture.advance(2000);
  await fixture.update({ streamState: stream("three") });
  await fixture.flush();
  assert.ok(fixture.calls.some((call) => call.target === "live"));
});

test("external turns respect a reader away from the bottom and explicit touch gestures", async (t) => {
  const fixture = await mount(t);
  fixture.container.scrollTop = 100;
  fixture.current.beginExternalTurn();
  await fixture.update({ agentRunning: true, streamState: stream("one") });
  await fixture.flush();
  assert.deepEqual(fixture.calls, []);
  fixture.current.reattachAutoFollow();
  fixture.calls.length = 0;
  fixture.container.emit("touchstart", { touches: [{ clientY: 100 }] });
  fixture.container.emit("touchmove", { touches: [{ clientY: 130 }] });
  fixture.container.emit("touchend", { touches: [] });
  fixture.advance(2000);
  await fixture.update({ streamState: stream("two") });
  await fixture.flush();
  assert.deepEqual(fixture.calls, []);
});

test("scrolling back to the bottom during a run resumes streaming follow", async (t) => {
  const fixture = await mount(t);
  fixture.current.reattachAutoFollow();
  await fixture.update({ agentRunning: true, streamState: stream("one") });
  await fixture.flush();
  assert.ok(fixture.calls.some((call) => call.target === "live"));
  fixture.calls.length = 0;

  fixture.container.scrollTop = 1300;
  fixture.container.emit("wheel", new fixture.WheelEvent(-10));
  fixture.container.emit("scroll", {});
  await fixture.update({ streamState: stream("two") });
  await fixture.flush();
  assert.deepEqual(fixture.calls, [], "upward input stops follow");

  // Intent lands before the position moves, mirroring the browser event order.
  fixture.container.emit("wheel", new fixture.WheelEvent(10));
  fixture.container.scrollTop = 1400;
  fixture.container.emit("scroll", {});
  await fixture.update({ streamState: stream("three") });
  await fixture.flush();
  assert.ok(
    fixture.calls.some((call) => call.target === "live"),
    "arriving at the bottom resumes follow",
  );

  fixture.calls.length = 0;
  fixture.container.scrollTop = 1300;
  fixture.container.emit("wheel", new fixture.WheelEvent(-10));
  fixture.container.emit("scroll", {});
  await fixture.update({ streamState: stream("four") });
  await fixture.flush();
  assert.deepEqual(fixture.calls, [], "follow stops again after another scroll up");
});

test("returning to the bottom mid-run restores the completion scroll", async (t) => {
  const fixture = await mount(t);
  fixture.current.reattachAutoFollow();
  await fixture.update({ agentRunning: true, streamState: stream("one") });
  await fixture.flush();
  fixture.calls.length = 0;

  fixture.container.scrollTop = 1300;
  fixture.container.emit("wheel", new fixture.WheelEvent(-10));
  fixture.container.emit("scroll", {});
  fixture.container.emit("wheel", new fixture.WheelEvent(10));
  fixture.container.scrollTop = 1400;
  fixture.container.emit("scroll", {});

  fixture.calls.length = 0;
  await fixture.update({ agentRunning: false, messageCount: 2 });
  assert.ok(fixture.calls.some((call) => call.target === "end"));
});

test("a long downward touch drag keeps the intent window alive to re-attach follow", async (t) => {
  const fixture = await mount(t);
  fixture.current.reattachAutoFollow();
  await fixture.update({ agentRunning: true, streamState: stream("one") });
  await fixture.flush();
  fixture.calls.length = 0;

  fixture.container.scrollTop = 1300;
  fixture.container.emit("touchstart", { touches: [{ clientY: 300 }] });
  fixture.container.emit("touchmove", { touches: [{ clientY: 340 }] });
  fixture.container.emit("touchend", { touches: [] });
  fixture.container.emit("scroll", {});
  await fixture.update({ streamState: stream("two") });
  await fixture.flush();
  assert.deepEqual(fixture.calls, [], "upward touch stops follow");

  fixture.advance(2000);
  fixture.container.emit("touchstart", { touches: [{ clientY: 400 }] });
  fixture.advance(2000);
  fixture.container.emit("touchmove", { touches: [{ clientY: 360 }] });
  fixture.container.scrollTop = 1400;
  fixture.container.emit("scroll", {});
  await fixture.update({ streamState: stream("three") });
  await fixture.flush();
  assert.ok(fixture.calls.some((call) => call.target === "live"));
});

test("prepend anchors yield to new local turns and cannot write after unmount", async (t) => {
  const fixture = await mount(t);
  fixture.container.scrollTop = 300;
  const restore = fixture.current.capturePrependAnchor();
  fixture.container.scrollHeight = 2400;
  restore();
  assert.equal(fixture.container.scrollTop, 700);
  const superseded = fixture.current.capturePrependAnchor();
  fixture.current.beginLocalTurn();
  fixture.container.scrollHeight = 2800;
  superseded();
  assert.equal(fixture.container.scrollTop, 700);
  await fixture.update({ messageCount: 2, agentRunning: true });
  assert.ok(fixture.calls.some((call) => call.target === "user"));
  const stopped = fixture.current.capturePrependAnchor();
  await fixture.unmount();
  fixture.container.scrollTop = 50;
  fixture.container.scrollHeight = 3200;
  stopped();
  assert.equal(fixture.container.scrollTop, 50);
});

test("explicit reattachment overrides a pending history anchor", async (t) => {
  const fixture = await mount(t);
  fixture.container.scrollTop = 300;
  const restore = fixture.current.capturePrependAnchor();
  fixture.current.reattachAutoFollow();
  fixture.calls.length = 0;
  fixture.container.scrollHeight = 2400;
  await fixture.update({ messageCount: 2 });
  assert.ok(fixture.calls.some((call) => call.target === "end"));
  const followedTop = fixture.container.scrollTop;
  restore();
  assert.equal(fixture.container.scrollTop, followedTop);
});

test("unmount removes listeners, observers and delayed restore callbacks", async (t) => {
  const fixture = await mount(t);
  fixture.current.reattachAutoFollow();
  fixture.calls.length = 0;
  fixture.current.restoreFollowAfterLoad();
  const queued = [...fixture.frames.values()];
  assert.ok(queued.length > 0);
  assert.ok(fixture.window.count() + fixture.container.count() > 0);
  await fixture.unmount();
  queued.forEach((callback) => callback());
  fixture.current.reattachAutoFollow();
  assert.deepEqual(fixture.calls, []);
  assert.equal(fixture.frames.size, 0);
  assert.equal(fixture.window.count() + fixture.container.count(), 0);
  assert.ok(fixture.observers.every((observer) => observer.disconnected));
});

test("an explicitly attached follow preference survives a view remount", async (t) => {
  const first = await mount(t);
  first.current.reattachAutoFollow();
  await first.dispose();
  const next = await mount(t, { resetFollow: false });
  next.calls.length = 0;
  next.current.prepareSessionChange();
  next.current.restoreFollowAfterLoad();
  await next.flush();
  await next.flush();
  assert.equal(next.calls.filter((call) => call.target === "end").length, 2);
});

test("a scroll-away preference in one session does not carry into the next", async (t) => {
  // Session A: the user scrolls up, disengaging the module-level magnet.
  const first = await mount(t, { sessionId: "a" });
  first.current.reattachAutoFollow();
  first.window.emit("keydown", new first.KeyboardEvent("ArrowUp"));
  await first.dispose();
  // Session B mounts fresh: follow must default to engaged, so loading it
  // restores the viewport to the newest content instead of staying wherever
  // the old scroll position happened to be.
  const next = await mount(t, { resetFollow: false, sessionId: "b" });
  next.calls.length = 0;
  next.current.prepareSessionChange();
  next.current.restoreFollowAfterLoad();
  await next.flush();
  await next.flush();
  assert.ok(
    next.calls.filter((call) => call.target === "end").length >= 2,
    "a new session follows its loaded transcript to the end",
  );
});

test("every session mount lands on the newest content, even the same session", async (t) => {
  // Session A: the user scrolls up, then the view remounts (switching back to
  // the same conversation). Mount always snaps to the newest content now.
  const first = await mount(t, { sessionId: "a" });
  first.current.reattachAutoFollow();
  first.window.emit("keydown", new first.KeyboardEvent("ArrowUp"));
  await first.dispose();
  const next = await mount(t, { resetFollow: false, sessionId: "a" });
  next.calls.length = 0;
  next.current.prepareSessionChange();
  next.current.restoreFollowAfterLoad();
  await next.flush();
  await next.flush();
  assert.ok(
    next.calls.filter((call) => call.target === "end").length >= 2,
    "re-mounting a session snaps to its newest content",
  );
});

test("the mount snap window re-snaps when content grows after the load", async (t) => {
  const fixture = await mount(t, { resetFollow: false, sessionId: "a" });
  fixture.calls.length = 0;
  fixture.current.prepareSessionChange();
  fixture.current.restoreFollowAfterLoad();
  await fixture.flush();
  // Auto-loaded older history grows the container while the window is open.
  fixture.container.scrollHeight = 4000;
  await fixture.update({ messageCount: 2 });
  await fixture.flush();
  assert.ok(
    fixture.calls.filter((call) => call.target === "end").length >= 2,
    "content growth inside the window re-snaps to the bottom",
  );
});

test("load settle re-opens the mount snap window for later content growth", async (t) => {
  const fixture = await mount(t, { resetFollow: false, sessionId: "a" });
  fixture.current.prepareSessionChange();
  // The session RPC + first render outlast the window opened at switch time.
  fixture.advance(900);
  fixture.current.restoreFollowAfterLoad();
  await fixture.flush();
  fixture.calls.length = 0;
  // Content grows without a messageCount change (image/highlight layout).
  fixture.container.scrollHeight = 4000;
  fixture.observers.at(-1).callback();
  assert.ok(
    fixture.calls.some((call) => call.target === "end" && call.behavior === "auto"),
    "growth after load settle re-snaps inside the re-opened window",
  );
  assert.equal(fixture.container.scrollTop, 3400);
});

test("an automatic prepend during the mount snap window keeps the window open", async (t) => {
  const fixture = await mount(t, { resetFollow: false, sessionId: "a" });
  fixture.current.prepareSessionChange();
  fixture.current.restoreFollowAfterLoad();
  await fixture.flush();
  fixture.calls.length = 0;
  const restore = fixture.current.capturePrependAnchor();
  fixture.container.scrollHeight = 4000;
  restore(); // no-op inside the window: no anchor restore
  await fixture.update({ messageCount: 2 });
  assert.ok(
    fixture.calls.some((call) => call.target === "end" && call.behavior === "auto"),
    "auto-loaded older history must not cancel the mount snap or strand the view above the bottom",
  );
  assert.equal(fixture.container.scrollTop, 3400);
});

test("user scroll intent during the mount snap window hands over control", async (t) => {
  const fixture = await mount(t, { sessionId: "a" });
  fixture.calls.length = 0;
  fixture.current.prepareSessionChange();
  fixture.current.restoreFollowAfterLoad();
  await fixture.flush();
  // The user scrolls up while the window is still open.
  fixture.window.emit("keydown", new fixture.KeyboardEvent("ArrowUp"));
  fixture.calls.length = 0;
  fixture.container.scrollHeight = 4000;
  await fixture.update({ messageCount: 2 });
  await fixture.flush();
  assert.deepEqual(
    fixture.calls.filter((call) => call.target === "end"),
    [],
    "explicit user intent cancels the mount snap",
  );
});

test("a prepend inside the mount snap window does not restore its anchor", async (t) => {
  const fixture = await mount(t, { sessionId: "a" });
  fixture.current.prepareSessionChange();
  const restore = fixture.current.capturePrependAnchor();
  fixture.container.scrollHeight = 2400;
  restore();
  assert.equal(
    fixture.container.scrollTop,
    1400,
    "auto-loaded older history leaves the viewport on the newest content",
  );
});

test("compaction snaps the rewritten transcript end even after a scroll away", async (t) => {
  const fixture = await mount(t);
  fixture.container.scrollTop = 100;
  fixture.current.reattachAutoFollowAfterCommit();
  assert.equal(fixture.calls.filter((call) => call.target === "end").length, 1, "snaps when the reload resolves");
  await fixture.flush();
  assert.equal(
    fixture.calls.filter((call) => call.target === "end").length,
    2,
    "snaps again once the reloaded rows are laid out",
  );
  // Compaction re-attaches follow, so the next run keeps tracking the live tail.
  fixture.calls.length = 0;
  await fixture.update({ agentRunning: true, streamState: stream("one") });
  await fixture.flush();
  assert.ok(fixture.calls.some((call) => call.target === "live"));
});
