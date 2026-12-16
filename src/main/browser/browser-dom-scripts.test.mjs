import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  VIEWPORT_METRICS_SCRIPT,
  createSnapshotScript,
  elementPointScript,
  externalProtocolGuardScript,
  parseViewportMetrics,
  stableElementPointScript,
  stableLocatorPointScript,
} from "./browser-dom-scripts.ts";

test("external protocol guard ignores javascript anchors and still intercepts real external protocols", () => {
  let clickListener;
  const messages = [];
  const context = {
    URL,
    location: { href: "http://192.168.8.185:8090/" },
    document: {
      addEventListener(type, listener) {
        if (type === "click") clickListener = listener;
      },
    },
    console: { info: (message) => messages.push(message) },
  };
  vm.runInNewContext(externalProtocolGuardScript("test-token"), context);

  const click = (href) => {
    const calls = [];
    clickListener({
      isTrusted: true,
      composedPath: () => [{ nodeType: 1, tagName: "A", href }],
      preventDefault: () => calls.push("preventDefault"),
      stopImmediatePropagation: () => calls.push("stopImmediatePropagation"),
    });
    return calls;
  };

  assert.deepEqual(click("javascript:void(0)"), []);
  assert.deepEqual(click("mailto:user@example.com"), ["preventDefault", "stopImmediatePropagation"]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /mailto:user@example\.com/);
});

function pointFor(href) {
  const anchor = { href };
  const element = {
    isConnected: true,
    innerText: "刷新",
    tagName: "SPAN",
    getBoundingClientRect: () => ({ width: 20, height: 10, bottom: 10, right: 20, top: 0, left: 0 }),
    closest: (selector) => (selector === "a[href]" ? anchor : null),
    getAttribute: () => null,
    contains: () => false,
    getRootNode: () => ({}),
    ownerDocument: { elementFromPoint: () => element },
  };
  const context = {
    URL,
    location: { href: "http://192.168.8.185:8090/" },
    innerWidth: 100,
    innerHeight: 100,
    document: { querySelector: () => null },
    getComputedStyle: () => ({ pointerEvents: "auto" }),
    __piBrowserRefStore: { token: "snapshot-id", refs: new Map([["e1", element]]) },
  };
  return vm.runInNewContext(elementPointScript("snapshot-id", "e1", false), context);
}

test("element point classification keeps javascript anchors in-page and exposes real external URLs", () => {
  const javascriptPoint = pointFor("javascript:void(0)");
  assert.equal(javascriptPoint.externalUrl, undefined);
  assert.equal(javascriptPoint.actionable, true);

  const httpPoint = pointFor("/refresh");
  assert.equal(httpPoint.externalUrl, undefined);

  const mailPoint = pointFor("mailto:user@example.com");
  assert.equal(mailPoint.externalUrl, "mailto:user@example.com");
});

test("createSnapshotScript captures visible UI-library dropdown/menu/tree options with semantic roles", () => {
  const makeNode = ({
    tagName = "LI",
    innerText = "",
    classes = [],
    role = null,
    rect = { x: 100, y: 260, width: 140, height: 34 },
    display = "block",
    hasTreeItemAncestor = false,
  }) => {
    const attrs = new Map();
    if (role) attrs.set("role", role);
    const classSet = new Set(classes);
    return {
      tagName,
      innerText,
      _display: display,
      classList: { contains: (cls) => classSet.has(cls) },
      matches: (sel) =>
        sel.split(",").some((part) => part.startsWith(".") && classSet.has(part.slice(1).split(/\s+/)[0])),
      closest: (sel) => (sel === '[role="treeitem"]' && hasTreeItemAncestor ? {} : null),
      getBoundingClientRect: () => rect,
      getAttribute: (name) => attrs.get(name) ?? null,
      setAttribute: (name, value) => attrs.set(name, value),
      removeAttribute: (name) => attrs.delete(name),
      getRootNode: () => ({}),
    };
  };

  const visibleOption = makeNode({
    innerText: "测试空调设备类",
    classes: ["el-select-dropdown__item"],
  });
  const disabledOption = makeNode({
    innerText: "已停用类别",
    classes: ["el-select-dropdown__item", "is-disabled"],
  });
  const hiddenOption = makeNode({
    innerText: "隐藏选项",
    classes: ["el-select-dropdown__item"],
    rect: { x: 0, y: 0, width: 0, height: 0 },
  });
  const menuOption = makeNode({
    innerText: "导出",
    classes: ["el-dropdown-menu__item"],
  });
  const unroledTreeRow = makeNode({
    tagName: "DIV",
    innerText: "未标role树节点",
    classes: ["el-tree-node__content"],
  });
  const roledTreeRow = makeNode({
    tagName: "DIV",
    innerText: "已有treeitem父级",
    classes: ["el-tree-node__content"],
    hasTreeItemAncestor: true,
  });

  const queriedSelectors = [];
  const context = {
    location: { pathname: "/#/EquipmentArchives", search: "" },
    document: {
      title: "客房通",
      activeElement: null,
      body: { innerText: "设备类别" },
      querySelectorAll: (selector) => {
        if (selector === "[data-pi-browser-ref]" || selector === "*") return [];
        if (selector === "input" || selector === 'input[type="password"]' || selector === "iframe") return [];
        queriedSelectors.push(selector);
        return [visibleOption, disabledOption, hiddenOption, menuOption, unroledTreeRow, roledTreeRow];
      },
      querySelector: () => null,
    },
    getComputedStyle: (el) => ({ visibility: "visible", display: el._display }),
  };

  const result = vm.runInNewContext(createSnapshotScript("snap-1", 50, 2000, 0), context);
  assert.equal(queriedSelectors.length, 1);
  assert.match(queriedSelectors[0], /\.el-select-dropdown__item/);
  assert.doesNotMatch(queriedSelectors[0], /(?:^|,)li(?:$|,)/);

  assert.deepEqual(
    structuredClone(result.nodes.map((n) => ({ ref: n.ref, role: n.role, name: n.name, disabled: n.disabled }))),
    [
      { ref: "e1", role: "option", name: "测试空调设备类", disabled: false },
      { ref: "e2", role: "option", name: "已停用类别", disabled: true },
      { ref: "e3", role: "menuitem", name: "导出", disabled: false },
      { ref: "e4", role: "treeitem", name: "未标role树节点", disabled: false },
    ],
  );
});

test("VIEWPORT_METRICS_SCRIPT and parseViewportMetrics report viewport dimensions and horizontal overflow", () => {
  const raw = vm.runInNewContext(VIEWPORT_METRICS_SCRIPT, {
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 120,
    devicePixelRatio: 3,
    document: {
      documentElement: { clientWidth: 390, clientHeight: 844, scrollWidth: 440, scrollHeight: 1600 },
      body: { scrollWidth: 420, scrollHeight: 1500 },
    },
  });
  assert.deepEqual(parseViewportMetrics(raw), {
    innerWidth: 390,
    innerHeight: 844,
    clientWidth: 390,
    clientHeight: 844,
    scrollWidth: 440,
    scrollHeight: 1600,
    scrollX: 0,
    scrollY: 120,
    devicePixelRatio: 3,
    horizontalOverflow: true,
  });
  assert.equal(parseViewportMetrics(false), undefined);
  assert.equal(parseViewportMetrics({ innerWidth: 0, innerHeight: 800 }), undefined);
});

test("createSnapshotScript captures Vue2 cursor:pointer chips without duplicating child spans or grabbing wrappers", () => {
  const makeEl = ({
    tagName = "DIV",
    innerText = "",
    classes = [],
    cursor = "default",
    rect = { x: 10, y: 10, width: 80, height: 28 },
    onclick = false,
    parent = null,
    children = [],
  }) => {
    const attrs = new Map();
    if (onclick) attrs.set("onclick", "fn()");
    const classSet = new Set(classes);
    const node = {
      tagName,
      innerText,
      _cursor: cursor,
      parentElement: parent,
      children,
      classList: { contains: (cls) => classSet.has(cls) },
      matches: (sel) =>
        sel.split(",").some((part) => part.startsWith(".") && classSet.has(part.slice(1).split(/\s+/)[0])),
      closest: () => null,
      contains: (other) => {
        if (other === node) return true;
        return children.some((child) => child.contains(other));
      },
      getBoundingClientRect: () => rect,
      hasAttribute: (name) => attrs.has(name),
      getAttribute: (name) => attrs.get(name) ?? null,
      setAttribute: (name, value) => attrs.set(name, value),
      removeAttribute: (name) => attrs.delete(name),
      getRootNode: () => ({}),
    };
    for (const child of children) child.parentElement = node;
    return node;
  };

  const chipSpan = makeEl({ tagName: "SPAN", innerText: "待铺床", cursor: "pointer" });
  const chipDiv = makeEl({
    tagName: "DIV",
    innerText: "待铺床",
    cursor: "pointer",
    children: [chipSpan],
  });
  const secondChip = makeEl({ tagName: "DIV", innerText: "已铺床", cursor: "pointer" });
  const chipBar = makeEl({
    tagName: "DIV",
    innerText: "待铺床 已铺床",
    cursor: "pointer",
    rect: { x: 0, y: 0, width: 300, height: 40 },
    children: [chipDiv, secondChip],
  });
  const modalMask = makeEl({
    tagName: "DIV",
    innerText: "",
    cursor: "pointer",
    rect: { x: 0, y: 0, width: 1200, height: 800 },
  });
  const uiTag = makeEl({ tagName: "SPAN", innerText: "夜床标签", classes: ["el-tag"] });
  const inlineOnclick = makeEl({ tagName: "SPAN", innerText: "导出明细", onclick: true });
  const allScanned = [modalMask, chipBar, chipDiv, chipSpan, secondChip, uiTag, inlineOnclick];

  const context = {
    location: { pathname: "/#/Yechuang", search: "" },
    document: {
      title: "夜床分配",
      activeElement: null,
      body: { innerText: "待铺床 已铺床 夜床标签" },
      querySelectorAll: (selector) => {
        if (selector === "*") return allScanned;
        return [];
      },
      querySelector: () => null,
    },
    getComputedStyle: (el) => ({
      visibility: "visible",
      display: "block",
      pointerEvents: "auto",
      cursor: el._cursor ?? "default",
    }),
  };

  const result = vm.runInNewContext(createSnapshotScript("snap-vue2", 50, 2000, 0), context);
  assert.deepEqual(structuredClone(result.nodes.map((n) => ({ ref: n.ref, role: n.role, name: n.name }))), [
    { ref: "e1", role: "clickable", name: "待铺床" },
    { ref: "e2", role: "clickable", name: "已铺床" },
    { ref: "e3", role: "clickable", name: "夜床标签" },
    { ref: "e4", role: "clickable", name: "导出明细" },
  ]);
});

test("stableElementPointScript waits for animating/covered element to stabilize before returning point", async () => {
  let frame = 0;
  const target = {
    isConnected: true,
    innerText: "确认",
    tagName: "DIV",
    getBoundingClientRect: () => {
      // Frame 0: sliding (y=50), Frame 1+: settled (y=120)
      const y = frame === 0 ? 50 : 120;
      return { left: 100, right: 180, top: y, bottom: y + 32, x: 100, y, width: 80, height: 32 };
    },
    closest: () => null,
    getAttribute: () => null,
    contains: () => false,
    getRootNode: () => ({}),
    ownerDocument: {
      // Frame 0 & 1: covered by mask; Frame 2 & 3: uncovered and stable!
      elementFromPoint: () => (frame < 2 ? { tagName: "DIV", innerText: "mask", getAttribute: () => null } : target),
    },
  };

  const context = {
    URL,
    Date,
    Math,
    location: { href: "http://localhost/" },
    innerWidth: 800,
    innerHeight: 600,
    requestAnimationFrame: (cb) =>
      setImmediate(() => {
        frame += 1;
        cb();
      }),
    document: { querySelector: () => null },
    getComputedStyle: () => ({ pointerEvents: "auto" }),
    __piBrowserRefStore: { token: "snap-anim", refs: new Map([["e1", target]]) },
  };

  const point = await vm.runInNewContext(stableElementPointScript("snap-anim", "e1", false, 500), context);
  assert.equal(frame, 3);
  assert.deepEqual(structuredClone(point), {
    x: 140,
    y: 136,
    externalUrl: undefined,
    actionable: true,
  });
});

test("stableLocatorPointScript locates innermost element by text, selector, and nearText proximity", async () => {
  const makeNode = ({ tagName = "DIV", text = "", classes = [], rect, children = [] }) => {
    const classSet = new Set(classes);
    const el = {
      isConnected: true,
      tagName,
      innerText: text,
      textContent: text,
      children,
      classList: { contains: (cls) => classSet.has(cls) },
      matches: (sel) => sel.split(",").some((part) => part.startsWith(".") && classSet.has(part.slice(1))),
      closest: () => null,
      contains: (other) => other === el || children.some((c) => c.contains(other)),
      getAttribute: () => null,
      setAttribute: () => {},
      getRootNode: () => ({}),
      getBoundingClientRect: () => ({
        x: rect.x,
        y: rect.y,
        left: rect.x,
        top: rect.y,
        right: rect.x + rect.width,
        bottom: rect.y + rect.height,
        width: rect.width,
        height: rect.height,
      }),
    };
    el.ownerDocument = { elementFromPoint: () => el };
    return el;
  };

  const firstChip = makeNode({
    tagName: "SPAN",
    text: "待铺床",
    classes: ["chip"],
    rect: { x: 40, y: 100, width: 60, height: 24 },
  });
  const secondChip = makeNode({
    tagName: "SPAN",
    text: "待铺床",
    classes: ["chip"],
    rect: { x: 40, y: 400, width: 60, height: 24 },
  });
  const nearAnchor = makeNode({
    tagName: "DIV",
    text: "夜床筛选",
    rect: { x: 20, y: 390, width: 80, height: 20 },
  });
  const outerWrap = makeNode({
    tagName: "DIV",
    text: "待铺床 夜床筛选",
    rect: { x: 0, y: 0, width: 500, height: 500 },
    children: [firstChip, secondChip, nearAnchor],
  });
  const all = [outerWrap, firstChip, secondChip, nearAnchor];

  const context = {
    URL,
    Date,
    Math,
    location: { href: "http://localhost/" },
    innerWidth: 800,
    innerHeight: 600,
    document: {
      querySelectorAll: (sel) => (sel === ".chip" ? [firstChip, secondChip] : all),
    },
    getComputedStyle: () => ({ visibility: "visible", display: "block", pointerEvents: "auto" }),
  };

  const hit = await vm.runInNewContext(
    stableLocatorPointScript({ text: "待铺床", nearText: "夜床筛选" }, { snapshotId: "s1", ref: "__locator__" }, 0),
    context,
  );
  assert.equal(hit.found, true);
  assert.equal(hit.matchCount, 2);
  assert.equal(hit.x, 70);
  assert.equal(hit.y, 412);

  const missed = await vm.runInNewContext(stableLocatorPointScript({ text: "不存在的按钮" }, undefined, 0), context);
  assert.deepEqual(structuredClone(missed), { found: false, matchCount: 0 });
});

test("stableLocatorPointScript pure text match prioritizes extracted clickable div over plain/hidden nodes and skips unmeasurable candidates", async () => {
  const makeEl = ({
    tagName = "DIV",
    text = "",
    attrs = {},
    rect,
    opacity = "1",
    cursor = "default",
    children = [],
  }) => {
    const el = {
      isConnected: true,
      tagName,
      innerText: text,
      textContent: text,
      children,
      classList: { contains: () => false },
      matches: () => false,
      closest: () => null,
      contains: (other) => other === el || children.some((c) => c.contains(other)),
      hasAttribute: (k) => Object.hasOwn(attrs, k),
      getAttribute: (k) => (Object.hasOwn(attrs, k) ? attrs[k] : null),
      setAttribute: () => {},
      scrollIntoView: () => {},
      getRootNode: () => ({}),
      getBoundingClientRect: () => ({
        x: rect.x,
        y: rect.y,
        left: rect.x,
        top: rect.y,
        right: rect.x + rect.width,
        bottom: rect.y + rect.height,
        width: rect.width,
        height: rect.height,
      }),
      _style: { visibility: "visible", display: "block", pointerEvents: "auto", opacity, cursor },
    };
    el.ownerDocument = { elementFromPoint: () => el };
    return el;
  };

  const ghost = makeEl({
    tagName: "DIV",
    text: "抹尘放水",
    opacity: "0",
    rect: { x: 10, y: 10, width: 80, height: 30 },
  });
  const plainHeading = makeEl({
    tagName: "P",
    text: "抹尘放水",
    rect: { x: 10, y: 50, width: 80, height: 20 },
  });
  const offscreenClickable = makeEl({
    tagName: "DIV",
    text: "抹尘放水",
    attrs: { "data-pi-browser-ref": "s2:e1" },
    cursor: "pointer",
    rect: { x: -400, y: 100, width: 80, height: 32 },
  });
  const innerSpan = makeEl({
    tagName: "SPAN",
    text: "抹尘放水",
    cursor: "pointer",
    rect: { x: 120, y: 205, width: 60, height: 20 },
  });
  const clickableDiv = makeEl({
    tagName: "DIV",
    text: "抹尘放水",
    attrs: { "data-pi-browser-ref": "s2:e2", "aria-label": "附加项" },
    cursor: "pointer",
    rect: { x: 100, y: 200, width: 100, height: 32 },
    children: [innerSpan],
  });
  const all = [ghost, plainHeading, offscreenClickable, clickableDiv, innerSpan];

  const context = {
    URL,
    Date,
    Math,
    location: { href: "http://localhost/" },
    innerWidth: 360,
    innerHeight: 800,
    document: { querySelectorAll: () => all },
    getComputedStyle: (el) => el._style,
  };

  const hit = await vm.runInNewContext(
    stableLocatorPointScript({ text: "抹尘放水" }, { snapshotId: "s2", ref: "__locator__" }, 0),
    context,
  );
  assert.equal(hit.found, true);
  // Selected clickableDiv (center 150, 216) rather than offscreenClickable, ghost, plainHeading, or innerSpan.
  assert.equal(hit.x, 150);
  assert.equal(hit.y, 216);
  assert.equal(context.__piBrowserLocatorHighlightTarget.element, clickableDiv);
});

test("stableElementPointScript resolves via timer fallback when requestAnimationFrame stalls", async () => {
  const target = {
    isConnected: true,
    innerText: "确认",
    tagName: "DIV",
    getBoundingClientRect: () => ({ left: 10, right: 90, top: 20, bottom: 52, x: 10, y: 20, width: 80, height: 32 }),
    closest: () => null,
    getAttribute: () => null,
    contains: () => false,
    getRootNode: () => ({}),
    ownerDocument: { elementFromPoint: () => target },
  };
  const context = {
    URL,
    Date,
    Math,
    setTimeout,
    clearTimeout,
    location: { href: "http://localhost/" },
    innerWidth: 360,
    innerHeight: 800,
    // Intentionally never invoke rAF callback to simulate throttled/stalled frame callbacks.
    requestAnimationFrame: () => 1,
    document: { querySelector: () => null },
    getComputedStyle: () => ({ pointerEvents: "auto" }),
    __piBrowserRefStore: { token: "snap-stalled-raf", refs: new Map([["e1", target]]) },
  };

  const point = await vm.runInNewContext(stableElementPointScript("snap-stalled-raf", "e1", false, 40), context);
  assert.deepEqual(structuredClone(point), {
    x: 50,
    y: 36,
    externalUrl: undefined,
    actionable: true,
  });
});
