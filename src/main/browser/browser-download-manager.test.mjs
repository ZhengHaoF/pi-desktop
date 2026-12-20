import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BrowserDownloadManager,
  safeDownloadPath,
  sanitizeDownloadFilename,
  uniqueDownloadPath,
} from "./browser-download-manager.ts";

const tempRoot = fs.mkdtempSync(path.join(tmpdir(), "pi-browser-downloads-"));
test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

test("download filenames are normalized and cannot traverse the approved directory", () => {
  assert.equal(sanitizeDownloadFilename("../../secret.txt"), "secret.txt");
  assert.equal(sanitizeDownloadFilename("a<b>c?.txt"), "a_b_c_.txt");
  assert.equal(sanitizeDownloadFilename("\0\n"), "download");
  const root = path.resolve("/tmp/downloads");
  assert.equal(safeDownloadPath(root, "../report.txt"), path.join(root, "report.txt"));
});

function startDownload(settings, options = {}) {
  const session = new EventEmitter(),
    item = new EventEmitter(),
    events = [],
    calls = [];
  let prevented = false,
    finished = false,
    inside = false;
  const manager = new BrowserDownloadManager({
    session,
    getSettings: () => settings,
    getSessionDirectory: options.getSessionDirectory,
    getTabForWebContents: () => ({ tabId: "tab", sessionId: "session" }),
    emit: (event) => events.push(event.download),
  });
  Object.assign(item, {
    getFilename: () => options.filename ?? "../test?.txt",
    getURL: () => "https://example.invalid/test",
    getTotalBytes: () => 24,
    getReceivedBytes: () => 24,
    getState: () => {
      assert.equal(finished, false, "finished DownloadItems are no longer valid");
      return "progressing";
    },
    setSavePath: (path) => {
      assert.ok(inside);
      calls.push(["path", path]);
    },
    setSaveDialogOptions: (options) => {
      assert.ok(inside);
      calls.push(["dialog", options.defaultPath]);
    },
    getSavePath: () => "/chosen/renamed.txt",
    cancel: () => {
      calls.push(["cancel"]);
    },
  });
  inside = true;
  session.emit(
    "will-download",
    {
      preventDefault() {
        prevented = true;
      },
    },
    item,
    { id: 1 },
  );
  inside = false;
  return {
    manager,
    item,
    calls,
    events,
    prevented,
    finish(state) {
      item.emit("done", {}, state);
      finished = true;
    },
  };
}
test("ask mode uses Electron's save dialog during will-download and records the final chosen path", () => {
  const f = startDownload({ mode: "ask" });
  assert.deepEqual(f.calls, [["dialog", "test_.txt"]]);
  f.item.emit("updated", {}, "progressing");
  assert.equal(f.events.at(-1).state, "progressing");
  f.finish("completed");
  assert.equal(f.events.at(-1).savePath, "/chosen/renamed.txt");
  assert.equal(f.manager.list()[0].state, "completed");
  f.manager.dispose();
});
test("cancel and interruption are terminal even after the response reaches 100 percent", () => {
  for (const outcome of ["cancelled", "interrupted"]) {
    const f = startDownload({ mode: "ask" });
    f.item.emit("updated", {}, "progressing");
    f.finish(outcome);
    assert.equal(f.events.at(-1).state, outcome);
    assert.equal(f.events.at(-1).savePath, undefined);
    f.manager.dispose();
  }
});
test("denied downloads open no dialog, approved directory writes synchronously, and shutdown cancels active items", () => {
  const denied = startDownload({ mode: "deny" });
  assert.ok(denied.prevented);
  assert.deepEqual(denied.calls, []);
  assert.deepEqual(denied.manager.list(), []);
  const directory = path.join(tempRoot, "approved");
  const approved = startDownload({ mode: "allow-to-directory", directory });
  assert.deepEqual(approved.calls, [["path", path.join(directory, "test_.txt")]]);
  assert.equal(fs.existsSync(directory), true);
  approved.manager.dispose();
  assert.deepEqual(approved.calls.at(-1), ["cancel"]);
});

test("session directory overrides ask mode, creates missing directories, uniquifies collisions, and respects global deny", () => {
  const sessionDir = path.join(tempRoot, "nested", "session-dir");
  const first = startDownload(
    { mode: "ask" },
    { getSessionDirectory: (id) => (id === "session" ? sessionDir : undefined) },
  );
  assert.deepEqual(first.calls, [["path", path.join(sessionDir, "test_.txt")]]);
  assert.equal(fs.existsSync(sessionDir), true);
  fs.writeFileSync(path.join(sessionDir, "test_.txt"), "existing");
  first.manager.dispose();

  const second = startDownload({ mode: "ask" }, { getSessionDirectory: () => sessionDir });
  assert.deepEqual(second.calls, [["path", path.join(sessionDir, "test_ (1).txt")]]);
  fs.writeFileSync(path.join(sessionDir, "test_ (1).txt"), "existing-1");
  second.manager.dispose();

  assert.equal(uniqueDownloadPath(sessionDir, "test_.txt"), path.join(sessionDir, "test_ (2).txt"));

  const denied = startDownload({ mode: "deny" }, { getSessionDirectory: () => sessionDir });
  assert.ok(denied.prevented);
  assert.deepEqual(denied.calls, []);
  denied.manager.dispose();

  const fileAsDir = path.join(tempRoot, "not-a-dir");
  fs.writeFileSync(fileAsDir, "blocking-file");
  const failed = startDownload({ mode: "ask" }, { getSessionDirectory: () => fileAsDir });
  assert.deepEqual(failed.calls, [["cancel"]]);
  assert.equal(failed.events.at(-1).state, "interrupted");
  failed.manager.dispose();
});
