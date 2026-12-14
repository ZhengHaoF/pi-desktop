import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  VIEWPORT_METRICS_SCRIPT,
  createSnapshotScript,
  elementPointScript,
  externalProtocolGuardScript,
  parseViewportMetrics,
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
