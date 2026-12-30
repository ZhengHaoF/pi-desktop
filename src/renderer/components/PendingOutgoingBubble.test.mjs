/**
 * PendingOutgoingBubble: shows the composed text with a labeled, spinning
 * in-flight indicator while a shared-session send acquires the writer lease.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { act } from "react-test-renderer";
import { installDomTestEnvironment } from "./ui/dom-test-env.mjs";

const { PendingOutgoingBubble } = await importTestBundle("pending-outgoing-bubble", {
  packages: "external",
  stdin: {
    contents: `export { PendingOutgoingBubble } from "./PendingOutgoingBubble.tsx";`,
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*", "lucide-react"],
  plugins: [
    {
      name: "pending-bubble-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/chat-appearance$/ }, ({ path }) => ({
          path,
          namespace: "pending-bubble-test",
        }));
        build.onLoad({ filter: /.*/, namespace: "pending-bubble-test" }, () => ({
          contents: "export const scaledChatFont = (size) => size;",
        }));
      },
    },
  ],
});

function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.props) return textOf(node.props.children);
  return "";
}

async function mount(pending) {
  installDomTestEnvironment();
  let renderer;
  await act(async () => {
    renderer = create(createElement(PendingOutgoingBubble, { pending }));
  });
  return renderer;
}

test("renders the composed text as a user bubble", async () => {
  const renderer = await mount({ text: "你好", sendingLabel: "Sending to the paired computer…" });
  const bubble = renderer.root.findByProps({ className: "chat-user-bubble" });
  assert.equal(textOf(bubble.props.children).includes("你好"), true);
});

test("exposes the in-flight state as a labeled status and keeps the spinner animated", async () => {
  const renderer = await mount({ text: "你好", sendingLabel: "Sending to the paired computer…" });
  const status = renderer.root.findByProps({ role: "status" });
  assert.equal(status.props["aria-label"], "Sending to the paired computer…");
  const spinner = renderer.root.findByProps({ className: "spin" });
  assert.equal(spinner.type.displayName ?? spinner.type, "LoaderCircle");
});
