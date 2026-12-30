import assert from "node:assert/strict";
import test from "node:test";

import rehypeKatex from "rehype-katex";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkTex } from "./remark-tex.ts";
import {
  linkifyLocalFileText,
  createMarkdownRehypePlugins,
  markdownRehypePlugins,
  markdownRemarkPlugins,
  rehypeLocalFileUrls,
  rehypeRawToText,
  remarkLocalFileLinks,
} from "./markdown.ts";

test("Markdown plugins preserve GFM/math, keep AST path links, and show raw HTML as text", () => {
  assert.deepEqual(markdownRemarkPlugins, [remarkGfm, remarkMath, remarkTex, remarkLocalFileLinks]);
  assert.equal(markdownRehypePlugins.length, 3);
  assert.equal(markdownRehypePlugins[0], rehypeRawToText);
  assert.equal(markdownRehypePlugins[1], rehypeLocalFileUrls);
  assert.equal(markdownRehypePlugins[2][0], rehypeSanitize);
  const richPlugins = createMarkdownRehypePlugins({ katex: rehypeKatex });
  assert.equal(richPlugins[0], rehypeRawToText);
  assert.equal(richPlugins[1], rehypeLocalFileUrls);
  assert.equal(richPlugins[2][0], rehypeSanitize);
  assert.equal(richPlugins[3][0], rehypeKatex);
  assert.deepEqual(richPlugins[3][1], { throwOnError: false, strict: false });
  const schema = richPlugins[2][1];
  assert.deepEqual(schema.strip.slice(-4), ["iframe", "object", "style", "form"]);
  assert.ok(schema.protocols.href.includes("file"));
  assert.ok(schema.protocols.src.includes("file"));
});

test("rehypeLocalFileUrls rewrites drive and UNC href/src so sanitize keeps them", () => {
  const tree = {
    type: "root",
    children: [
      { type: "element", tagName: "img", properties: { src: "D:/work/carhome/icon-512.png", alt: "icon" } },
      { type: "element", tagName: "img", properties: { src: "\\\\server\\share\\icon.png" } },
      { type: "element", tagName: "a", properties: { href: "C:\\work\\a.md", className: ["x"] } },
      { type: "element", tagName: "img", properties: { src: "https://example.com/a.png" } },
      { type: "element", tagName: "a", properties: { href: "relative/b.md" } },
    ],
  };
  rehypeLocalFileUrls()(tree);
  const [localImage, uncImage, localLink, remoteImage, relativeLink] = tree.children;
  assert.equal(localImage.properties.src, "file:///D:/work/carhome/icon-512.png");
  assert.equal(uncImage.properties.src, "file://server/share/icon.png");
  assert.equal(localLink.properties.href, "file:///C:/work/a.md");
  assert.equal(remoteImage.properties.src, "https://example.com/a.png");
  assert.equal(relativeLink.properties.href, "relative/b.md");
});

test("rehypeRawToText converts raw HTML nodes to literal text before sanitizing", () => {
  const tree = {
    type: "root",
    children: [
      { type: "text", value: "keep" },
      { type: "raw", value: "<b>bold</b>" },
      { type: "element", tagName: "p", children: [{ type: "raw", value: "<br>" }] },
    ],
  };
  rehypeRawToText()(tree);
  assert.deepEqual(tree, {
    type: "root",
    children: [
      { type: "text", value: "keep" },
      { type: "text", value: "<b>bold</b>" },
      { type: "element", tagName: "p", children: [{ type: "text", value: "<br>" }] },
    ],
  });
});

function linkTargets(value) {
  return linkifyLocalFileText(value)
    .filter((node) => node.type === "link")
    .map((node) => [node.children[0].value, node.url]);
}

test("links POSIX, Windows, UNC, and canonical file URLs from ordinary text nodes", () => {
  assert.deepEqual(linkTargets("at /home/me/src/main.ts:10 now"), [
    ["/home/me/src/main.ts:10", "file:///home/me/src/main.ts:10"],
  ]);
  assert.deepEqual(linkTargets(String.raw`at C:\Users\me\Pi Desktop.exe now`), [
    [String.raw`C:\Users\me\Pi Desktop.exe`, "file:///C:/Users/me/Pi%20Desktop.exe"],
  ]);
  assert.deepEqual(linkTargets(String.raw`at \\server\share\report.docx now`), [
    [String.raw`\\server\share\report.docx`, "file://server/share/report.docx"],
  ]);
  assert.deepEqual(linkTargets("at file:///tmp/a%20b.txt now"), [["file:///tmp/a%20b.txt", "file:///tmp/a%20b.txt"]]);
});

test("links multiple paths while preserving trailing punctuation and @ project references", () => {
  const nodes = linkifyLocalFileText("@src/main.ts then /tmp/a.txt, and /tmp/b.txt.");
  assert.equal(
    nodes.map((node) => (node.type === "text" ? node.value : node.children[0].value)).join(""),
    "@src/main.ts then /tmp/a.txt, and /tmp/b.txt.",
  );
  assert.deepEqual(
    nodes.filter((node) => node.type === "link").map((node) => node.url),
    ["file:///tmp/a.txt", "file:///tmp/b.txt"],
  );
});

test("separates adjacent local paths joined by English or Chinese prose", () => {
  assert.deepEqual(linkTargets("compare /tmp/a.txt 和 /tmp/b.txt"), [
    ["/tmp/a.txt", "file:///tmp/a.txt"],
    ["/tmp/b.txt", "file:///tmp/b.txt"],
  ]);
  assert.deepEqual(linkTargets("compare /tmp/a.txt and /tmp/b.txt"), [
    ["/tmp/a.txt", "file:///tmp/a.txt"],
    ["/tmp/b.txt", "file:///tmp/b.txt"],
  ]);
});

test("links local filenames containing spaces and absolute directories without extensions", () => {
  assert.deepEqual(linkTargets("open /tmp/a b.txt now"), [["/tmp/a b.txt", "file:///tmp/a%20b.txt"]]);
  assert.deepEqual(linkTargets("open /tmp/pi-desktop-ui-test.Xu9qVi/repo/folder now"), [
    ["/tmp/pi-desktop-ui-test.Xu9qVi/repo/folder", "file:///tmp/pi-desktop-ui-test.Xu9qVi/repo/folder"],
  ]);
});

test("AST transform skips existing links, images, code, inline code, HTML, and math", () => {
  const tree = {
    type: "root",
    children: [
      { type: "paragraph", children: [{ type: "text", value: "/tmp/plain.txt" }] },
      { type: "link", url: "https://example.com", children: [{ type: "text", value: "/tmp/link.txt" }] },
      { type: "image", url: "/tmp/image.png", children: [] },
      { type: "code", value: "/tmp/code.txt" },
      { type: "inlineCode", value: "/tmp/inline.txt" },
      { type: "html", value: '<a href="https://example.com/x">x</a>' },
      { type: "math", value: "/tmp/math.txt" },
    ],
  };
  remarkLocalFileLinks()(tree);
  assert.equal(tree.children[0].children[0].type, "link");
  assert.equal(tree.children[1].children[0].type, "text");
  assert.equal(tree.children[1].children[0].value, "/tmp/link.txt");
  assert.equal(tree.children[5].value, '<a href="https://example.com/x">x</a>');
});

test("does not treat web URLs, relative @ references, or bare drive roots as local paths", () => {
  assert.deepEqual(linkTargets("https://example.com/x @src/main.ts C:\\"), []);
});

test("does not linkify slash-separated prose fragments glued to preceding prose", () => {
  const first = "控制模式（含 browserRequestConfirmation 确认流程）/JS/渠道会话/下载/本地预览、受管进程、AI 反馈开关";
  const firstNodes = linkifyLocalFileText(first);
  assert.deepEqual(
    firstNodes.map((node) => (node.type === "text" ? node.value : node.children[0].value)).join(""),
    first,
  );
  assert.deepEqual(linkTargets(first), []);

  const second = "Profiles/Identity/Header 规则/Snippets/Diagnostics/Reset 保持不变";
  assert.deepEqual(linkTargets(second), []);
  assert.equal(
    linkifyLocalFileText(second)
      .map((node) => (node.type === "text" ? node.value : node.children[0].value))
      .join(""),
    second,
  );

  // Glued to a CJK character or closing punctuation, even with an extension.
  assert.deepEqual(linkTargets("规则/Snippets/Diagnostics/Reset.txt"), []);
  assert.deepEqual(linkTargets("确认流程）/Users/me/project/README.md"), []);
  // Multi-segment capitalized labels without an extension are prose labels.
  assert.deepEqual(linkTargets("see /Snippets/Diagnostics/Reset here"), []);
  // Chinese enumeration punctuation inside the fragment marks it as prose.
  assert.deepEqual(linkTargets("open /home/me/下载、文件.txt now"), []);
});

test("still links real absolute paths with extensions or valid leading boundaries", () => {
  assert.deepEqual(linkTargets("open /Users/foo/bar.ts now"), [["/Users/foo/bar.ts", "file:///Users/foo/bar.ts"]]);
  assert.deepEqual(linkTargets("open /etc/hosts now"), [["/etc/hosts", "file:///etc/hosts"]]);
  assert.deepEqual(linkTargets("/abs/path/file.ts:12"), [["/abs/path/file.ts:12", "file:///abs/path/file.ts:12"]]);
  assert.deepEqual(linkTargets("at D:/repo/a.png now"), [["D:/repo/a.png", "file:///D:/repo/a.png"]]);
  assert.deepEqual(linkTargets("open (/tmp/a.txt)"), [["/tmp/a.txt", "file:///tmp/a.txt"]]);
  assert.deepEqual(linkTargets("see /home/me/.codex/config.toml:12 end"), [
    ["/home/me/.codex/config.toml:12", "file:///home/me/.codex/config.toml:12"],
  ]);
});
