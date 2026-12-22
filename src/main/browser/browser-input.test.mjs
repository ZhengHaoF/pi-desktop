import assert from "node:assert/strict";
import test from "node:test";
import {
  pressBrowserKey,
  scrollBrowserPage,
  sendBrowserMouseClick,
  typeBrowserText,
  validateBrowserKey,
} from "./browser-input.ts";

function harness() {
  const calls = [];
  const state = { inputs: 0, debuggerUsers: 0 };
  const target = {
    tabId: "tab",
    humanized: () => false,
    async withSyntheticInput(task) {
      state.inputs++;
      try {
        return await task();
      } finally {
        state.inputs--;
      }
    },
    cdp: {
      acquire() {
        state.debuggerUsers++;
        return () => {
          state.debuggerUsers--;
        };
      },
      async sendCommand(_id, method, params) {
        calls.push({ method, params });
      },
    },
    contents: {
      focus() {
        calls.push({ method: "focus" });
      },
      sendInputEvent(event) {
        assert.equal(state.inputs, 1);
        calls.push({ method: "input", params: event });
      },
      async executeJavaScriptInIsolatedWorld() {
        return { width: 100, height: 80 };
      },
    },
  };
  return { target, calls, state };
}

test("editing key aliases normalize before dispatch", async () => {
  for (const [input, expected] of [
    ["Backspace", "Backspace"],
    ["BackSpace", "Backspace"],
    ["backspace", "Backspace"],
    ["Delete", "Delete"],
    ["delete", "Delete"],
    ["Del", "Delete"],
    ["Esc", "Escape"],
  ]) {
    const h = harness();
    await pressBrowserKey(h.target, input, []);
    const events = h.calls.filter(({ method }) => method === "input");
    assert.deepEqual(
      events.map(({ params }) => [params.type, params.keyCode]),
      [
        ["keyDown", expected],
        ["keyUp", expected],
      ],
    );
  }
});

test("invalid key errors identify the key and request corrected input", () => {
  for (const input of ["Control", "F13"]) {
    assert.throws(
      () => validateBrowserKey(input),
      (error) => {
        assert.equal(error.code, "INVALID_BROWSER_REQUEST");
        assert.equal(error.recovery.reason, "invalid-input");
        assert.equal(error.recovery.remediation, "change-input");
        assert.equal(error.details?.key, input);
        assert.match(error.message, /Backspace/);
        return true;
      },
    );
  }
});

test("control-a followed by backspace dispatches the canonical editing key", async () => {
  const h = harness();
  await pressBrowserKey(h.target, "a", ["control"]);
  await pressBrowserKey(h.target, "backspace", []);
  const events = h.calls.filter(({ method }) => method === "input");
  assert.deepEqual(
    events.slice(-2).map(({ params }) => [params.type, params.keyCode]),
    [
      ["keyDown", "Backspace"],
      ["keyUp", "Backspace"],
    ],
  );
});

test("typing keeps focus through frame selection and sends ASCII, Unicode and submit through the input scope", async () => {
  const h = harness();
  let frameReads = 0;
  const frame = {
    async executeJavaScript() {
      frameReads++;
      return { x: 4, y: 5 };
    },
  };
  const mode = await typeBrowserText(
    h.target,
    { frame, offsetX: 10, offsetY: 20 },
    "snapshot",
    "e0",
    "A字",
    true,
    new globalThis.AbortController().signal,
  );
  assert.equal(mode, "mixed-insert-text");
  assert.equal(frameReads, 3);
  const click = h.calls.find(
    ({ method, params }) => method === "Input.dispatchMouseEvent" && params.type === "mousePressed",
  );
  assert.deepEqual([click.params.x, click.params.y], [14, 25]);
  const ascii = h.calls.filter(({ method, params }) => method === "input" && params.keyCode === "A");
  assert.deepEqual(
    ascii.map(({ params }) => params.type),
    ["keyDown", "char", "keyUp"],
  );
  assert.ok(h.calls.some(({ method, params }) => method === "Input.dispatchKeyEvent" && params.text === "字"));
  const submit = h.calls.filter(({ method, params }) => method === "input" && params.keyCode === "Enter");
  assert.deepEqual(
    submit.map(({ params }) => params.type),
    ["keyDown", "char", "keyUp"],
  );
  const focusOff = h.calls.findIndex(
    ({ method, params }) => method === "Emulation.setFocusEmulationEnabled" && params.enabled === false,
  );
  assert.equal(focusOff, h.calls.length - 1);
  assert.deepEqual(h.state, { inputs: 0, debuggerUsers: 0 });
});

test("key shortcuts omit character events and always release the input scope after a native failure", async () => {
  const h = harness();
  await pressBrowserKey(h.target, "a", ["control"]);
  assert.deepEqual(
    h.calls.filter(({ method }) => method === "input").map(({ params }) => params.type),
    ["keyDown", "keyUp"],
  );
  h.target.contents.sendInputEvent = () => {
    throw new Error("Renderer closed");
  };
  await assert.rejects(pressBrowserKey(h.target, "a", []), /Renderer closed/);
  assert.equal(h.state.inputs, 0);
});

test("mouse dispatch failure restores focus emulation and releases the CDP lease", async () => {
  const h = harness();
  const send = h.target.cdp.sendCommand;
  h.target.cdp.sendCommand = async (id, method, params) => {
    await send(id, method, params);
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") throw new Error("Renderer failed");
  };
  await assert.rejects(
    sendBrowserMouseClick(h.target, 10, 20, "right", 2, new globalThis.AbortController().signal, ["alt", "shift"]),
    /Renderer failed/,
  );
  const down = h.calls.find(({ params }) => params?.type === "mousePressed").params;
  assert.equal(down.buttons, 2);
  assert.equal(down.modifiers, 9);
  assert.equal(down.clickCount, 2);
  assert.deepEqual(h.calls.at(-1), { method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } });
  assert.equal(h.state.debuggerUsers, 0);
});

test("scaled mobile taps release the pointer even when cancelled after pressing", async () => {
  const h = harness();
  h.target.device = { touch: true, scale: 0.5 };
  const controller = new globalThis.AbortController();
  const send = h.target.cdp.sendCommand;
  h.target.cdp.sendCommand = async (id, method, params) => {
    await send(id, method, params);
    if (method === "Input.emulateTouchFromMouseEvent" && params.type === "mousePressed") controller.abort();
  };
  await assert.rejects(
    sendBrowserMouseClick(h.target, 120, 140, "left", 1, controller.signal),
    (error) => error.code === "USER_TOOK_CONTROL",
  );
  const events = h.calls.filter(({ method }) => method === "Input.emulateTouchFromMouseEvent");
  assert.deepEqual(
    events.map(({ params }) => [params.type, params.x, params.y]),
    [
      ["mousePressed", 60, 70],
      ["mouseReleased", 60, 70],
    ],
  );
  assert.equal(h.state.debuggerUsers, 0);
});

test("scroll clamps to the viewport and releases both input and debugger resources after cancellation", async () => {
  const h = harness();
  const controller = new globalThis.AbortController();
  const send = h.target.contents.sendInputEvent;
  h.target.contents.sendInputEvent = (event) => {
    send(event);
    controller.abort();
  };
  await assert.rejects(
    scrollBrowserPage(h.target, { x: 200, y: -10 }, 12, 45, controller.signal),
    (error) => error.code === "USER_TOOK_CONTROL",
  );
  const wheel = h.calls.find(({ method }) => method === "input").params;
  assert.deepEqual([wheel.x, wheel.y, wheel.deltaX, wheel.deltaY], [99, 0, 12, 45]);
  assert.deepEqual(h.state, { inputs: 0, debuggerUsers: 0 });
  assert.deepEqual(h.calls.at(-1), { method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } });
});

test("mobile touch click uses actionTimeoutMs and reports stale-state instead of transient-network on timeout", async (t) => {
  const h = harness();
  h.target.device = { touch: true, scale: 1 };
  h.target.actionTimeoutMs = () => 6_000;
  const scheduled = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (cb, ms) => {
    if (ms === 6_000) {
      scheduled.push({ cb, ms });
      return 999_001;
    }
    return origSetTimeout(cb, ms);
  });
  t.mock.method(globalThis, "clearTimeout", (id) => {
    if (id === 999_001) return;
    return origClearTimeout(id);
  });

  const send = h.target.cdp.sendCommand;
  h.target.cdp.sendCommand = async (id, method, params) => {
    if (method === "Input.emulateTouchFromMouseEvent" && params.type === "mousePressed") {
      return new Promise(() => {});
    }
    return send(id, method, params);
  };

  const pending = sendBrowserMouseClick(h.target, 50, 60, "left", 1, new globalThis.AbortController().signal);
  await new Promise((resolve) => origSetTimeout(resolve, 10));
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 6_000);
  scheduled[0].cb();

  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "ACTION_TIMEOUT");
    assert.equal(error.recovery.reason, "stale-state");
    assert.equal(error.recovery.remediation, "wait-and-retry-once");
    assert.match(error.message, /touch input timed out/i);
    return true;
  });
  assert.equal(h.state.debuggerUsers, 0);
});

test("mobile touch click preserves primary USER_TOOK_CONTROL error even if mouseReleased fails", async () => {
  const h = harness();
  h.target.device = { touch: true, scale: 1 };
  const controller = new globalThis.AbortController();
  const send = h.target.cdp.sendCommand;
  h.target.cdp.sendCommand = async (id, method, params) => {
    await send(id, method, params);
    if (method === "Input.emulateTouchFromMouseEvent" && params.type === "mousePressed") controller.abort();
    if (method === "Input.emulateTouchFromMouseEvent" && params.type === "mouseReleased") {
      throw new Error("release failed");
    }
  };

  await assert.rejects(
    sendBrowserMouseClick(h.target, 10, 20, "left", 1, controller.signal),
    (error) => error.code === "USER_TOOK_CONTROL",
  );
  assert.equal(h.state.debuggerUsers, 0);
});

function createProbeHarness(onDispatch) {
  const h = harness();
  h.target.device = { touch: true, scale: 1 };
  const listeners = new Map();
  const doc = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn({ type, isTrusted: true });
    },
  };
  const worldGlobal = {};
  h.target.contents.executeJavaScriptInIsolatedWorld = async (_worldId, scripts) => {
    const fn = new Function("document", "globalThis", "innerWidth", "innerHeight", `return (${scripts[0].code});`);
    return fn(doc, worldGlobal, 800, 600);
  };
  const send = h.target.cdp.sendCommand;
  h.target.cdp.sendCommand = async (id, method, params) => {
    await send(id, method, params);
    onDispatch?.(method, params, doc);
  };
  return { ...h, doc, worldGlobal };
}

test("mobile touch click falls back to pure mouse dispatch when touchcancel aborts the tap", async () => {
  const h = createProbeHarness((method, params, doc) => {
    if (method === "Input.emulateTouchFromMouseEvent" && params.type === "mousePressed") {
      doc.emit("pointerdown");
      doc.emit("touchstart");
    }
    if (method === "Input.emulateTouchFromMouseEvent" && params.type === "mouseReleased") {
      doc.emit("touchcancel");
    }
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      doc.emit("pointerup");
      doc.emit("mouseup");
      doc.emit("click");
    }
  });

  await sendBrowserMouseClick(h.target, 134, 449, "left", 1, new globalThis.AbortController().signal);
  assert.ok(h.calls.some((c) => c.method === "Input.emulateTouchFromMouseEvent"));
  assert.ok(h.calls.some((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed"));
  assert.ok(h.calls.some((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased"));
  // Touch emulation is restored after pure mouse fallback.
  const lastTouchEnable = h.calls.filter((c) => c.method === "Emulation.setTouchEmulationEnabled").at(-1);
  assert.equal(lastTouchEnable.params.enabled, true);
  assert.equal(h.worldGlobal.__piClickProbe, undefined);
});

test("mobile touch click avoids double-clicking if resetting TouchEmulator flushes the queued tap", async () => {
  const h = createProbeHarness((method, params, doc) => {
    if (method === "Emulation.setTouchEmulationEnabled" && params.enabled === false) {
      doc.emit("pointerup");
      doc.emit("mouseup");
      doc.emit("click");
    }
  });

  await sendBrowserMouseClick(h.target, 27, 449, "left", 1, new globalThis.AbortController().signal);
  assert.equal(
    h.calls.some((c) => c.method === "Input.dispatchMouseEvent"),
    false,
  );
  assert.equal(h.worldGlobal.__piClickProbe, undefined);
});

test("mobile touch click throws retryable ELEMENT_NOT_ACTIONABLE when neither touch nor mouse fallback reaches DOM", async () => {
  const h = createProbeHarness(() => {});
  await assert.rejects(
    sendBrowserMouseClick(h.target, 27, 449, "left", 1, new globalThis.AbortController().signal),
    (error) =>
      error.code === "ELEMENT_NOT_ACTIONABLE" &&
      error.retryable === true &&
      error.details?.reason === "no-events-dispatched",
  );
  assert.equal(h.worldGlobal.__piClickProbe, undefined);
});

test("desktop click fails closed with tab-hidden reason when visible() is false and no events reach DOM", async () => {
  const h = createProbeHarness(() => {});
  h.target.device = undefined;
  h.target.visible = () => false;
  await assert.rejects(
    sendBrowserMouseClick(h.target, 40, 50, "left", 1, new globalThis.AbortController().signal),
    (error) =>
      error.code === "ELEMENT_NOT_ACTIONABLE" &&
      error.retryable === true &&
      error.details?.reason === "tab-hidden" &&
      error.details?.tabVisible === false,
  );
  assert.equal(h.worldGlobal.__piClickProbe, undefined);
});

test("pressBrowserKey falls back to CDP Input.dispatchKeyEvent when sendInputEvent drops keys on a hidden view", async () => {
  const h = createProbeHarness((method, params, doc) => {
    if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "Tab") {
      doc.emit("keydown");
    }
    if (method === "Input.dispatchKeyEvent" && params.type === "keyUp" && params.key === "Tab") {
      doc.emit("keyup");
    }
  });
  h.target.device = undefined;
  h.target.visible = () => false;
  // Simulate native sendInputEvent dropping keys silently.
  h.target.contents.sendInputEvent = () => {};

  await pressBrowserKey(h.target, "Tab", []);
  assert.ok(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Tab"));
  assert.equal(h.worldGlobal.__piKeyProbe, undefined);
});

test("pressBrowserKey fails closed with tab-hidden when neither native nor CDP key events reach DOM", async () => {
  const h = createProbeHarness(() => {});
  h.target.device = undefined;
  h.target.visible = () => false;
  h.target.contents.sendInputEvent = () => {};

  await assert.rejects(
    pressBrowserKey(h.target, "Tab", []),
    (error) =>
      error.code === "ELEMENT_NOT_ACTIONABLE" &&
      error.retryable === true &&
      error.details?.reason === "tab-hidden" &&
      error.details?.tabVisible === false,
  );
  assert.equal(h.worldGlobal.__piKeyProbe, undefined);
});

test("visible tab in an unfocused OS window skips native focus() but still delivers input", async () => {
  const h = harness();
  h.target.visible = () => true;
  h.target.windowFocused = () => false;
  let focusCalls = 0;
  h.target.contents.focus = () => {
    focusCalls += 1;
  };

  await pressBrowserKey(h.target, "a", []);

  assert.equal(focusCalls, 0);
  assert.ok(h.calls.some((c) => c.method === "input" && c.params.type === "keyDown"));
});

test("background mode skips native focus() and uses CDP for key press, scroll, and submit Enter", async () => {
  const h = createProbeHarness((method, params, doc) => {
    if (method === "Input.dispatchKeyEvent" && (params.type === "rawKeyDown" || params.type === "keyDown")) {
      doc.emit("keydown");
    }
    if (method === "Input.dispatchKeyEvent" && params.type === "keyUp") {
      doc.emit("keyup");
    }
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      doc.emit("pointerup");
      doc.emit("mouseup");
      doc.emit("click");
    }
  });
  h.target.device = undefined;
  h.target.visible = () => false;
  h.target.contents.focus = () => {
    throw new Error("background mode must not call native focus()");
  };
  h.target.contents.sendInputEvent = () => {
    throw new Error("background mode should dispatch via CDP instead of native sendInputEvent");
  };

  await pressBrowserKey(h.target, "Tab", []);
  await scrollBrowserPage(h.target, { x: 50, y: 40 }, 0, 120, new globalThis.AbortController().signal);
  await typeBrowserText(
    h.target,
    {
      frame: { executeJavaScript: async () => ({ x: 10, y: 20 }) },
      offsetX: 0,
      offsetY: 0,
    },
    "snap-bg",
    "e0",
    "hello",
    true,
    new globalThis.AbortController().signal,
  );

  assert.ok(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Tab"));
  assert.ok(
    h.calls.some(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseWheel" && c.params.deltaY === 120,
    ),
  );
  assert.ok(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"));
});

test("background mode inserts CJK, punctuation, and emoji once via Input.insertText without duplicate keyDown+char", async () => {
  const h = createProbeHarness((method, params, doc) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      doc.emit("pointerup");
      doc.emit("mouseup");
      doc.emit("click");
    }
  });
  h.target.device = undefined;
  h.target.visible = () => false;
  h.target.contents.focus = () => {
    throw new Error("background mode must not call native focus()");
  };
  h.target.contents.sendInputEvent = () => {
    throw new Error("background mode should dispatch via CDP instead of native sendInputEvent");
  };

  const mode = await typeBrowserText(
    h.target,
    {
      frame: { executeJavaScript: async () => ({ x: 10, y: 20 }) },
      offsetX: 0,
      offsetY: 0,
    },
    "snap-cjk",
    "e0",
    "后台 a-b.🙂",
    false,
    new globalThis.AbortController().signal,
  );

  assert.equal(mode, "mixed-insert-text");
  const inserted = h.calls.filter((c) => c.method === "Input.insertText").map((c) => c.params.text);
  assert.deepEqual(inserted, ["后", "台", "-", ".", "🙂"]);

  const duplicateKeyEvents = h.calls.filter(
    (c) =>
      c.method === "Input.dispatchKeyEvent" &&
      (c.params.type === "keyDown" || c.params.type === "char") &&
      typeof c.params.text === "string" &&
      ["后", "台", "-", ".", "🙂"].includes(c.params.text),
  );
  assert.deepEqual(duplicateKeyEvents, []);

  assert.ok(
    h.calls.some(
      (c) =>
        c.method === "Input.dispatchKeyEvent" &&
        c.params.type === "rawKeyDown" &&
        c.params.code === "Space" &&
        c.params.windowsVirtualKeyCode === 32,
    ),
  );
  assert.ok(
    h.calls.some(
      (c) =>
        c.method === "Input.dispatchKeyEvent" &&
        c.params.type === "char" &&
        c.params.code === "Space" &&
        c.params.text === " ",
    ),
  );
});
