import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AiFeedbackStore } from "../src/agent-host/ai-feedback/store.ts";
import { resolveDefaultRecordsFile, resolveFeedbackSelector, runFeedbackCli } from "./feedback.mjs";

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-feedback-cli-"));
  const recordsFile = path.join(dir, "ai-feedback-records.json");
  const settingsFile = path.join(dir, "ai-feedback-settings.json");
  const store = new AiFeedbackStore(settingsFile, recordsFile);
  const first = await store.add(
    { category: "workflow", content: "First issue\nSecond line", context: "ctx-1" },
    { projectName: "alpha", sessionId: "session-alpha" },
  );
  const second = await store.add(
    { category: "tool_gap", content: "Second issue" },
    { projectName: "pi-desktop", sessionId: "session-beta" },
  );
  return { dir, recordsFile, store, first, second };
}

function capture() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    },
  };
}

test("resolveFeedbackSelector supports 1-based index, exact ID, and unique prefix", () => {
  const records = [
    { id: "a575bc93-1111", category: "tool_gap", content: "one", createdAt: "2026-12-29T00:00:00.000Z" },
    { id: "a575ff00-2222", category: "workflow", content: "two", createdAt: "2026-12-28T00:00:00.000Z" },
    { id: "89764563-3333", category: "workflow", content: "three", createdAt: "2026-12-27T00:00:00.000Z" },
  ];
  assert.equal(resolveFeedbackSelector(records, "1").record.id, "a575bc93-1111");
  assert.equal(resolveFeedbackSelector(records, "a575ff00-2222").index, 2);
  assert.equal(resolveFeedbackSelector(records, "a575bc").record.id, "a575bc93-1111");
  // All-digit 8-char UUID prefixes must not be parsed as list indexes.
  assert.equal(resolveFeedbackSelector(records, "89764563").record.id, "89764563-3333");
  assert.throws(() => resolveFeedbackSelector(records, "a575"), /Ambiguous/);
  assert.throws(() => resolveFeedbackSelector(records, "4"), /out of range/);
  assert.throws(() => resolveFeedbackSelector(records, "nope"), /not found/);
});

test("feedback CLI lists, shows, filters, and replies via stdin and message-file", async (t) => {
  const { dir, recordsFile, store, first, second } = await fixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const listCap = capture();
  assert.equal(await runFeedbackCli(["list", "--file", recordsFile, "--json"], listCap.io), 0);
  const listJson = JSON.parse(listCap.out.join("\n"));
  assert.equal(listJson.total, 2);
  assert.equal(listJson.items[0].id, second.id);
  assert.equal(listJson.items[0].index, 1);

  const showCap = capture();
  assert.equal(await runFeedbackCli(["show", first.id.slice(0, 8), "--file", recordsFile], showCap.io), 0);
  assert.match(showCap.out.join("\n"), /First issue\nSecond line/);
  assert.match(showCap.out.join("\n"), /ctx-1/);

  // Reply using stdin ("--message -") to avoid shell quoting issues.
  const replyCap = capture();
  assert.equal(
    await runFeedbackCli(
      [
        "reply",
        second.id.slice(0, 8),
        "--status",
        "fixed",
        "--commit",
        "e7927f8",
        "--author",
        "Antigravity",
        "--message",
        "-",
        "--file",
        recordsFile,
      ],
      { ...replyCap.io, readStdin: () => "Fixed root cause.\nAdded regression test." },
    ),
    0,
  );
  assert.match(replyCap.out.join("\n"), /status=fixed/);

  // Reply using --message-file.
  const msgFile = path.join(dir, "reply.txt");
  fs.writeFileSync(msgFile, "Won't fix: intended behavior.", "utf8");
  const replyFileCap = capture();
  assert.equal(
    await runFeedbackCli(
      ["reply", "2", "--status", "wontfix", "--message-file", msgFile, "--file", recordsFile],
      replyFileCap.io,
    ),
    0,
  );
  assert.match(replyFileCap.out.join("\n"), /status=wontfix/);

  // Default open filter is now empty; status=all still shows both with replies.
  const openCap = capture();
  assert.equal(await runFeedbackCli(["list", "--file", recordsFile], openCap.io), 0);
  assert.match(openCap.out.join("\n"), /No feedback records matched/);

  const allCap = capture();
  assert.equal(
    await runFeedbackCli(["list", "--status", "all", "--project", "alpha", "--file", recordsFile], allCap.io),
    0,
  );
  assert.match(allCap.out.join("\n"), /\(1 reply\)/);
  assert.equal(store.list().find((r) => r.id === second.id)?.status, "fixed");
  assert.equal(
    store.list().find((r) => r.id === second.id)?.replies?.[0].message,
    "Fixed root cause.\nAdded regression test.",
  );
});

test("resolveDefaultRecordsFile prefers env overrides, then Electron userData, then ~/.pi/desktop fallback", () => {
  assert.equal(
    resolveDefaultRecordsFile({ env: { PI_DESKTOP_USER_DATA: "/custom/data" }, fileExists: () => false }),
    path.join("/custom/data", "ai-feedback-records.json"),
  );
  assert.equal(
    resolveDefaultRecordsFile({ env: { PI_CODING_AGENT_DIR: "/custom/pi" }, fileExists: () => false }),
    path.join("/custom/pi", "desktop", "ai-feedback-records.json"),
  );
  assert.equal(
    resolveDefaultRecordsFile({
      env: { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" },
      platform: "win32",
      home: "C:\\Users\\demo",
      fileExists: () => false,
    }),
    path.join("C:\\Users\\demo\\AppData\\Roaming", "Pi Agent Desktop", "ai-feedback-records.json"),
  );
  assert.equal(
    resolveDefaultRecordsFile({
      env: { XDG_CONFIG_HOME: "/xdg" },
      platform: "linux",
      home: "/home/demo",
      fileExists: () => false,
    }),
    path.join("/xdg", "Pi Agent Desktop", "ai-feedback-records.json"),
  );
  assert.equal(
    resolveDefaultRecordsFile({
      env: {},
      platform: "darwin",
      home: "/Users/demo",
      fileExists: () => false,
    }),
    path.join("/Users/demo", "Library", "Application Support", "Pi Agent Desktop", "ai-feedback-records.json"),
  );
});
