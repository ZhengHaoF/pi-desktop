import assert from "node:assert/strict";
import test from "node:test";

import { copyText } from "./clipboard.ts";

function setGlobal(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  });
}

test("copyText prefers the main-process clipboard bridge", async (t) => {
  const writes = [];
  setGlobal(t, "window", { piBridge: { writeClipboardText: async (text) => writes.push(text) } });
  setGlobal(t, "navigator", {
    clipboard: {
      writeText: async () => {
        throw new Error("browser clipboard should not be used");
      },
    },
  });

  await copyText("feedback");

  assert.deepEqual(writes, ["feedback"]);
});

test("copyText falls back to the browser clipboard without the desktop bridge", async (t) => {
  const writes = [];
  setGlobal(t, "window", undefined);
  setGlobal(t, "navigator", { clipboard: { writeText: async (text) => writes.push(text) } });

  await copyText("fallback");

  assert.deepEqual(writes, ["fallback"]);
});

test("copyText propagates desktop clipboard failures without hiding them in the browser fallback", async (t) => {
  let browserCalled = false;
  setGlobal(t, "window", {
    piBridge: {
      writeClipboardText: async () => {
        throw new Error("clipboard denied");
      },
    },
  });
  setGlobal(t, "navigator", {
    clipboard: {
      writeText: async () => {
        browserCalled = true;
      },
    },
  });

  await assert.rejects(copyText("feedback"), /clipboard denied/);
  assert.equal(browserCalled, false);
});
