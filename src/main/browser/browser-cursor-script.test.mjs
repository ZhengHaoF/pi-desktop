import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { CURSOR_OVERLAY_HOST_ID, cursorOverlayScript } from "./browser-cursor-script.ts";

function createFakeDom({ reducedMotion = false, supportsShadow = true } = {}) {
  const timers = new Map();
  let nextTimerId = 1;
  const animations = [];
  const elementsById = new Map();
  const rafCallbacks = [];
  const styleProperties = { visibility: "visibility" };

  class FakeDOMMatrixReadOnly {
    constructor(value) {
      const match = String(value).match(/matrix\(([^)]+)\)/);
      assert.ok(match, `unexpected matrix value: ${value}`);
      const parts = match[1].split(",").map(Number);
      this.e = parts[4];
      this.f = parts[5];
    }
  }

  function camelCase(name) {
    return name.replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase());
  }

  function makeElement(tagName, namespace = "http://www.w3.org/1999/xhtml") {
    const attrs = new Map();
    const children = [];
    const style = {
      setProperty(name, value) {
        void styleProperties[name];
        style[camelCase(name)] = String(value);
      },
    };
    const el = {
      tagName: tagName.toUpperCase(),
      namespace,
      attrs,
      children,
      parentNode: null,
      style,
      shadowRoot: null,
      isConnected: false,
      get id() {
        return attrs.get("id") ?? "";
      },
      set id(value) {
        if (attrs.has("id") && elementsById.get(attrs.get("id")) === el) {
          elementsById.delete(attrs.get("id"));
        }
        attrs.set("id", value);
        elementsById.set(String(value), el);
      },
      get textContent() {
        return el._text ?? "";
      },
      set textContent(value) {
        el._text = value;
        if (value === "") {
          const removed = children.splice(0);
          for (const child of removed) {
            child.parentNode = null;
            markConnected(child, false);
          }
        }
      },
      setAttribute(name, value) {
        if (name === "id") {
          el.id = String(value);
          return;
        }
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      appendChild(child) {
        if (child.parentNode) {
          const oldIndex = child.parentNode.children.indexOf(child);
          if (oldIndex >= 0) child.parentNode.children.splice(oldIndex, 1);
        }
        child.parentNode = el;
        markConnected(child, el.isConnected || el === rootEl);
        children.push(child);
        return child;
      },
      remove() {
        if (attrs.has("id") && elementsById.get(attrs.get("id")) === el) {
          elementsById.delete(attrs.get("id"));
        }
        if (el.parentNode) {
          const idx = el.parentNode.children.indexOf(el);
          if (idx >= 0) el.parentNode.children.splice(idx, 1);
          el.parentNode = null;
        }
        markConnected(el, false);
      },
      animate(keyframes, options) {
        const listeners = { finish: new Set(), cancel: new Set() };
        const anim = {
          keyframes,
          options,
          cancelled: false,
          addEventListener(type, fn) {
            listeners[type]?.add(fn);
          },
          removeEventListener(type, fn) {
            listeners[type]?.delete(fn);
          },
          finish() {
            for (const fn of [...(listeners.finish ?? [])]) fn();
          },
          cancel() {
            anim.cancelled = true;
            for (const fn of [...(listeners.cancel ?? [])]) fn();
          },
        };
        animations.push(anim);
        return anim;
      },
    };
    if (supportsShadow) {
      el.attachShadow = (init) => {
        const shadow = makeElement("#shadow-root");
        shadow.mode = init.mode;
        shadow.isConnected = el.isConnected;
        el.shadowRoot = init.mode === "open" ? shadow : null;
        return shadow;
      };
    }
    return el;
  }

  function markConnected(node, connected) {
    node.isConnected = connected;
    for (const child of node.children) markConnected(child, connected);
  }

  const rootEl = makeElement("html");
  rootEl.isConnected = true;

  const context = {
    document: {
      documentElement: rootEl,
      createElement: (tag) => makeElement(tag),
      createElementNS: (ns, tag) => makeElement(tag, ns),
      getElementById: (id) => elementsById.get(id) ?? null,
    },
    matchMedia: () => ({ matches: reducedMotion }),
    DOMMatrixReadOnly: FakeDOMMatrixReadOnly,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    requestAnimationFrame(cb) {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    },
  };

  return {
    context,
    rootEl,
    timers,
    animations,
    elementsById,
    setVisualTransform(matrix) {
      context.getComputedStyle = () => ({ transform: matrix });
    },
    clearVisualTransform() {
      delete context.getComputedStyle;
    },
    flushAnimationFrames() {
      while (rafCallbacks.length > 0) {
        const batch = rafCallbacks.splice(0);
        for (const cb of batch) cb();
      }
    },
    run(command) {
      return vm.runInNewContext(cursorOverlayScript(command), context);
    },
    fireTimer(predicate) {
      const entry = [...timers.entries()].find(([, t]) => predicate(t.ms));
      assert.ok(entry, "expected matching timer to be scheduled");
      const [id, timer] = entry;
      timers.delete(id);
      timer.fn();
    },
    makeElement,
  };
}

test("cursor overlay mounts a closed non-interactive host, moves in logical CSS coordinates, and unmounts when idle", async () => {
  const dom = createFakeDom();
  assert.equal(dom.run({ type: "move", x: 120, y: 240, fromX: 20, fromY: 40, durationMs: 180 }), true);

  const host = dom.rootEl.children[0];
  assert.equal(host.id, CURSOR_OVERLAY_HOST_ID);
  assert.equal(host.getAttribute("aria-hidden"), "true");
  assert.equal(host.style.pointerEvents, "none");
  assert.equal(host.style.zIndex, "2147483647");
  assert.equal(host.shadowRoot, null);

  const state = dom.context.__piBrowserCursorState;
  assert.equal(state.cursor.style.transform, "translate3d(120px, 240px, 0px)");
  assert.equal(state.touch, false);
  assert.equal(state.visual.children[0].tagName, "SVG");
  assert.equal(dom.animations.length, 1);
  assert.deepEqual(
    Array.from(dom.animations[0].keyframes, (frame) => ({ transform: frame.transform })),
    [{ transform: "translate3d(20px, 40px, 0px)" }, { transform: "translate3d(120px, 240px, 0px)" }],
  );

  // After 4s idle the cursor fades out, then removes the host from the DOM.
  dom.fireTimer((ms) => ms === 4000);
  assert.equal(state.cursor.style.opacity, "0");
  assert.equal(dom.rootEl.children.length, 1);
  dom.fireTimer((ms) => ms === 300);
  assert.equal(dom.rootEl.children.length, 0);
  assert.equal(dom.context.__piBrowserCursorState, undefined);
  assert.equal(dom.timers.size, 0);

  // Subsequent activity mounts a fresh cursor again.
  assert.equal(dom.run({ type: "move", x: 140, y: 260, durationMs: 0 }), true);
  assert.equal(dom.context.__piBrowserCursorState.cursor.style.opacity, "1");
});

test("interrupted cursor moves continue from the live visual position instead of jumping to the previous target", () => {
  const dom = createFakeDom();
  dom.run({ type: "move", x: 200, y: 100, fromX: 0, fromY: 100, durationMs: 200 });
  const firstAnim = dom.animations[0];
  assert.equal(firstAnim.cancelled, false);

  // Cursor is visually halfway (x=80) when a new move starts, although the
  // previous target was 200 and the caller passes a stale fromX of 0.
  dom.setVisualTransform("matrix(1, 0, 0, 1, 80, 100)");
  dom.run({ type: "move", x: 300, y: 100, fromX: 0, fromY: 0, durationMs: 200 });
  assert.equal(firstAnim.cancelled, true);
  const secondAnim = dom.animations[1];
  assert.equal(secondAnim.keyframes[0].transform, "translate3d(80px, 100px, 0px)");
  assert.equal(secondAnim.keyframes[1].transform, "translate3d(300px, 100px, 0px)");
});

test("cursor overlay supports touch mode, click ripples, drag trails, scroll badges, and typing indicator with reliable fx cleanup", () => {
  const dom = createFakeDom();
  dom.run({ type: "click", x: 50, y: 60, button: "right", clickCount: 2, touch: true });
  const state = dom.context.__piBrowserCursorState;
  assert.equal(state.touch, true);
  assert.equal(state.visual.children[0].tagName, "DIV");
  assert.equal(state.fxLayer.children.length, 2);
  assert.match(state.fxLayer.children[0].style.border, /#3b82f6/);

  dom.run({ type: "drag", fromX: 10, fromY: 10, toX: 110, toY: 60, durationMs: 220, touch: false });
  assert.equal(state.touch, false);
  assert.equal(state.cursor.style.transform, "translate3d(110px, 60px, 0px)");
  assert.equal(state.fxLayer.children.length, 3);
  const dragMoveAnim = dom.animations.findLast((a) => a.keyframes[0]?.transform);
  assert.equal(dragMoveAnim.options.easing, "linear");

  dom.run({ type: "scroll", x: 80, y: 90, deltaX: 0, deltaY: 120 });
  assert.equal(state.fxLayer.children.length, 4);
  dom.run({ type: "type", x: 20, y: 30 });
  assert.equal(state.fxLayer.children.length, 5);

  const fxAnims = dom.animations.filter((a) => a.keyframes[0]?.opacity !== undefined);
  assert.ok(fxAnims.length >= 5);
  // 1) normal finish removes the node
  fxAnims[0].finish();
  // 2) cancel also removes the node (finish would never fire in a real cancel)
  fxAnims[1].cancel();
  // 3) neither finish nor cancel fires -> unconditional fallback timer cleans up
  assert.ok(state.fxLayer.children.length >= 3);
  while ([...dom.timers.values()].some((t) => t.ms < 4000)) {
    dom.fireTimer((ms) => ms < 4000);
  }
  assert.equal(state.fxLayer.children.length, 0, "fallback timers remove all remaining fx nodes");
});

test("screenshot visibility holds are counted, survive concurrent wake() calls, and wait for animation frames", async () => {
  const dom = createFakeDom({ supportsShadow: false });
  assert.equal(dom.run({ type: "visibility", hidden: true }), false);

  dom.run({ type: "click", x: 30, y: 40, clickCount: 1 });
  const state = dom.context.__piBrowserCursorState;
  assert.equal(state.fxLayer.children.length, 1);

  let settled = false;
  const hidePromise = Promise.resolve(dom.run({ type: "visibility", hidden: true })).then((value) => {
    settled = true;
    return value;
  });
  assert.equal(state.host.style.visibility, "hidden");
  assert.equal(state.fxLayer.children.length, 0);
  await Promise.resolve();
  assert.equal(settled, false, "hide waits for a compositor frame before resolving");

  // Concurrent cursor activity during capture must not unhide the overlay.
  dom.run({ type: "move", x: 80, y: 90, durationMs: 0 });
  dom.run({ type: "click", x: 80, y: 90, clickCount: 1 });
  assert.equal(state.host.style.visibility, "hidden");

  dom.flushAnimationFrames();
  assert.equal(await hidePromise, true);

  const secondHide = Promise.resolve(dom.run({ type: "visibility", hidden: true }));
  dom.flushAnimationFrames();
  assert.equal(await secondHide, true);
  assert.equal(await dom.run({ type: "visibility", hidden: false }), true);
  assert.equal(state.host.style.visibility, "hidden", "one restore only releases one hide hold");
  assert.equal(await dom.run({ type: "visibility", hidden: false }), true);
  assert.equal(state.host.style.visibility, "", "both hide holds released -> visible again");
  assert.ok(
    [...dom.timers.values()].some((t) => t.ms === 4000),
    "unhide re-arms the idle hide timer",
  );

  assert.equal(dom.run({ type: "remove" }), true);
  assert.equal(dom.rootEl.children.length, 0);
  assert.equal(dom.context.__piBrowserCursorState, undefined);
});

test("remove cancels animations and timers and never deletes a page-owned element with a colliding id", () => {
  const dom = createFakeDom();
  dom.run({ type: "move", x: 100, y: 100, fromX: 0, fromY: 0, durationMs: 200 });
  const anim = dom.animations[0];
  assert.ok(anim, "non-zero move distance schedules a WAAPI animation");
  assert.ok(dom.timers.size > 0);

  assert.equal(dom.run({ type: "remove" }), true);
  assert.equal(anim.cancelled, true);
  assert.equal(dom.timers.size, 0);
  assert.equal(dom.rootEl.children.length, 0);
  assert.equal(dom.context.__piBrowserCursorState, undefined);

  const pageOwnDiv = dom.makeElement("div");
  pageOwnDiv.id = CURSOR_OVERLAY_HOST_ID;
  dom.rootEl.appendChild(pageOwnDiv);
  assert.equal(dom.run({ type: "remove" }), true);
  assert.equal(pageOwnDiv.isConnected, true, "page-owned element without marker attribute is untouched");
  assert.equal(dom.run({ type: "click", x: 1, y: 2 }), true);
  assert.equal(dom.run({ type: "remove" }), true);
  assert.equal(pageOwnDiv.isConnected, true);
});

test("cursor overlay respects prefers-reduced-motion", () => {
  const dom = createFakeDom({ reducedMotion: true });
  dom.run({ type: "move", x: 100, y: 200, fromX: 0, fromY: 0, durationMs: 200 });
  dom.run({ type: "click", x: 100, y: 200, clickCount: 2 });
  dom.run({ type: "drag", fromX: 0, fromY: 0, toX: 80, toY: 80 });
  dom.run({ type: "scroll", x: 50, y: 50, deltaX: 0, deltaY: 100 });
  dom.run({ type: "type", x: 50, y: 50 });

  assert.equal(dom.animations.length, 0);
  assert.equal(dom.context.__piBrowserCursorState.fxLayer.children.length, 0);
});
