import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./file-links.ts");
}

test("resolves absolute markdown file links and strips line suffixes", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("/home/me/project/components/MarkdownBody.tsx:36", "/home/me/project"),
    "/home/me/project/components/MarkdownBody.tsx",
  );
});

test("resolves absolute file links outside cwd", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("/home/me/.codex/config.toml:12", "/home/me/project"),
    "/home/me/.codex/config.toml",
  );
});

test("resolves relative markdown file links against cwd", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("components/AppShell.tsx#L42", "/home/me/project"),
    "/home/me/project/components/AppShell.tsx",
  );
});

test("does not let relative links escape cwd", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(resolveLocalFileHref("../outside.md", "/home/me/project"), null);
});

test("resolves markdown assets from the document directory within cwd", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("../assets/diagram.png", "/home/me/project", "/home/me/project/docs/guide"),
    "/home/me/project/docs/assets/diagram.png",
  );
  assert.equal(resolveLocalFileHref("../../../outside.png", "/home/me/project", "/home/me/project/docs/guide"), null);
});

test("does not treat app or external URLs as file links", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(resolveLocalFileHref("/api/files/home/me/project/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("https://example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("ftp://example.com/a.ts", "/home/me/project"), null);
  assert.equal(resolveLocalFileHref("//example.com/a.ts", "/home/me/project"), null);
});

test("resolves Windows file URLs without a synthetic leading slash", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("file:///C:/Users/me/project/file.txt:10", "C:/Users/me/project"),
    "C:/Users/me/project/file.txt",
  );
});

test("resolves UNC file URLs and backslash UNC paths", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("file://server/share/project/file.txt", "/home/me/project"),
    "//server/share/project/file.txt",
  );
  assert.equal(
    resolveLocalFileHref("\\\\server\\share\\project\\file.txt", "/home/me/project"),
    "//server/share/project/file.txt",
  );
});

test("rejects malformed four-slash file URLs instead of treating them as UNC", async () => {
  const { resolveLocalFileHref } = await loadSubject();
  assert.equal(resolveLocalFileHref("file:////tmp/a.txt", "/tmp"), null);
});

test("resolves explicit repo-relative, dot-relative, and absolute markdown link targets", async () => {
  const { resolveLocalFileHref } = await loadSubject();

  assert.equal(
    resolveLocalFileHref("src/renderer/App.tsx", "/home/me/project"),
    "/home/me/project/src/renderer/App.tsx",
  );
  assert.equal(resolveLocalFileHref("./src/a.ts", "/home/me/project"), "/home/me/project/src/a.ts");
  assert.equal(resolveLocalFileHref("src/a/b.ts:12", "/home/me/project"), "/home/me/project/src/a/b.ts");
  assert.equal(resolveLocalFileHref("/etc/hosts", "/home/me/project"), "/etc/hosts");
  assert.equal(resolveLocalFileHref("/abs/path/file.ts", "/home/me/project"), "/abs/path/file.ts");
  assert.equal(resolveLocalFileHref("D:/repo/a.png", "C:/work/project"), "D:/repo/a.png");
});

test("recognizes local file URLs that Markdown sanitizers would discard", async () => {
  const { isLocalFileUrl } = await loadSubject();

  for (const url of [
    "D:/work/carhome/icon-512.png",
    "d:\\work\\carhome\\icon-512.png",
    "file:///C:/Users/me/icon.png",
    "\\\\server\\share\\icon.png",
    "  C:/icon.png  ",
  ]) {
    assert.equal(isLocalFileUrl(url), true, url);
  }

  for (const url of [
    "",
    "   ",
    "https://example.com/a.png",
    "ftp://example.com/a.png",
    "//example.com/a.png",
    "a/b.png",
  ]) {
    assert.equal(isLocalFileUrl(url), false, url);
  }
});
