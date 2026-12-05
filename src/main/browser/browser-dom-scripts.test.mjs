import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { elementPointScript, externalProtocolGuardScript } from "./browser-dom-scripts.ts";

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
