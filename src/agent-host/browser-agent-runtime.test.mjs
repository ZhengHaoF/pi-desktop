import assert from "node:assert/strict";
import test from "node:test";

import { BrowserAgentRuntime } from "./browser-agent-runtime.ts";
import { MainProcessRpcError } from "./parent-rpc.ts";

const blocked = {
  code: "NAVIGATION_BLOCKED",
  retryable: false,
  recovery: { retryable: false, reason: "policy-denied", remediation: "ask-user" },
};
const transient = {
  code: "NAVIGATION_FAILED",
  retryable: true,
  recovery: {
    retryable: true,
    reason: "transient-network",
    remediation: "wait-and-retry-once",
    retryAfterMs: 1,
  },
};
const takeover = {
  code: "USER_TOOK_CONTROL",
  retryable: false,
  recovery: { retryable: false, reason: "stale-state", remediation: "ask-user" },
};

test("channel Bash route guard covers common web clients while local sessions bypass guardBash", async () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("powershell", "channel");
  const params = { url: "https://example.test/blocked" };
  const attempt = runtime.beforeCall("powershell", "browser.open", params, 1);
  runtime.afterError("powershell", attempt.attemptKey, params, blocked);
  for (const command of [
    "curl",
    "wget",
    "iwr",
    "irm",
    "Invoke-WebRequest",
    "Invoke-RestMethod",
    "Start-Process",
    "[Net.WebClient]::new().DownloadString",
    "[System.Net.Http.HttpClient]::new().GetStringAsync",
  ])
    await assert.rejects(runtime.guardBash("powershell", `${command} 'https://example.test/blocked'`));
  await runtime.guardBash("powershell", "Write-Output 'hello'");
  // Variable-built URLs remain a documented limitation, not an authorization guarantee.
  await runtime.guardBash("powershell", "$url='https:'+'//example.test/blocked'; iwr $url");

  runtime.beginTurn("local-ps", "local");
  const localAttempt = runtime.beforeCall("local-ps", "browser.open", params, 1);
  runtime.afterError("local-ps", localAttempt.attemptKey, params, blocked);
  await runtime.guardBash("local-ps", "curl 'https://example.test/blocked'");
});

test("attempt ledger blocks equivalent non-retryable navigation and allows only one transient retry", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  const first = runtime.beforeCall("session", "browser.open", { url: "http://example.com/path/", tabId: "one" }, 2);
  runtime.afterError("session", first.attemptKey, { url: "http://example.com/path/" }, blocked);
  assert.throws(
    () =>
      runtime.beforeCall("session", "browser.navigate", { url: "https://example.com/path", tabId: "different-tab" }, 2),
    (error) => error.code === "BROWSER_RETRY_BLOCKED",
  );

  runtime.beginTurn("transient", "local");
  const attemptOne = runtime.beforeCall(
    "transient",
    "browser.navigate",
    { url: "https://example.com/temporary", tabId: "tab" },
    2,
  );
  runtime.afterError("transient", attemptOne.attemptKey, { url: "https://example.com/temporary" }, transient);
  assert.equal(runtime.canAutoRetry(transient, "browser.navigate", attemptOne.attemptNumber), true);
  const attemptTwo = runtime.beforeCall(
    "transient",
    "browser.navigate",
    { url: "https://example.com/temporary", tabId: "tab" },
    2,
  );
  runtime.afterError("transient", attemptTwo.attemptKey, { url: "https://example.com/temporary" }, transient);
  assert.throws(
    () =>
      runtime.beforeCall("transient", "browser.navigate", { url: "https://example.com/temporary", tabId: "tab" }, 2),
    (error) => error.code === "BROWSER_RETRY_BLOCKED",
  );
});

test("user takeover blocks equivalent navigation until an explicit resume", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  const params = { url: "http://192.168.8.185:8090/#/clearAllocateOtherAverage" };
  const first = runtime.beforeCall("session", "browser.open", params, 1);
  runtime.afterError("session", first.attemptKey, params, takeover);
  assert.equal(runtime.canAutoRetry(takeover, "browser.open", first.attemptNumber), false);

  for (const url of [params.url, "http://192.168.8.185:8090/", "192.168.8.185:8090"]) {
    assert.throws(
      () => runtime.beforeCall("session", "browser.open", { url }, 1),
      (error) =>
        error.code === "BROWSER_RETRY_BLOCKED" &&
        error.recovery.remediation === "ask-user" &&
        /browser_tab resume/.test(error.message),
    );
  }

  assert.equal(runtime.resumeAfterUserControl("session"), true);
  const retry = runtime.beforeCall("session", "browser.open", params, 1);
  assert.equal(retry.attemptNumber, 1);
  runtime.afterSuccess("session", retry.attemptKey, { id: "tab" }, "browser.open", params);
});

test("resume after user control does not clear policy denials", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  const deniedParams = { url: "https://example.com/private" };
  const denied = runtime.beforeCall("session", "browser.open", deniedParams, 1);
  runtime.afterError("session", denied.attemptKey, deniedParams, blocked);

  const takeoverParams = { url: "https://example.com/other" };
  const interrupted = runtime.beforeCall("session", "browser.open", takeoverParams, 1);
  runtime.afterError("session", interrupted.attemptKey, takeoverParams, takeover);

  assert.equal(runtime.resumeAfterUserControl("session"), true);
  assert.throws(
    () => runtime.beforeCall("session", "browser.open", deniedParams, 1),
    (error) => error.code === "BROWSER_RETRY_BLOCKED" && error.recovery.reason === "policy-denied",
  );
  assert.doesNotThrow(() => runtime.beforeCall("session", "browser.open", takeoverParams, 1));
  assert.equal(runtime.resumeAfterUserControl("session"), false);
});

test("resume after user control invalidates stale page evidence", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  const tabId = "tab";
  for (let index = 1; index <= 3; index += 1) {
    const params = { tabId, marker: index };
    const attempt = runtime.beforeCall("session", "browser.inspect", params, 1);
    runtime.afterSuccess(
      "session",
      attempt.attemptKey,
      { tabId, inspectionId: `inspection-${index}`, generation: 1 },
      "browser.inspect",
      params,
    );
  }

  const clickParams = { tabId, ref: "e1", snapshotId: "snapshot", generation: 1 };
  const click = runtime.beforeCall("session", "browser.click", clickParams, 1);
  runtime.afterError("session", click.attemptKey, clickParams, takeover);
  assert.equal(runtime.resumeAfterUserControl("session"), true);
  assert.doesNotThrow(() => runtime.beforeCall("session", "browser.inspect", { tabId }, 1));
});

test("Browser calls are not blocked by arbitrary call-count or replan ceilings", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  for (let index = 0; index < 110; index += 1) {
    const attempt = runtime.beforeCall("session", "browser.listTabs", { marker: index }, 1);
    runtime.afterSuccess("session", attempt.attemptKey, { ok: true });
  }
  assert.equal(runtime.getMetrics("session").callCount, 110);
  runtime.beginTurn("session", "local");
  const resumed = runtime.beforeCall("session", "browser.listTabs", {}, 1);
  runtime.afterSuccess("session", resumed.attemptKey, { ok: true });
  assert.equal(runtime.getMetrics("session").callCount, 1);
});

test("identical mutating actions are rejected as a loop", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  for (let index = 0; index < 2; index += 1) {
    const params = { tabId: "tab", ref: "e1", snapshotId: `snapshot-${index}`, generation: index };
    const attempt = runtime.beforeCall("session", "browser.click", params, 1);
    runtime.afterSuccess("session", attempt.attemptKey, { ok: true });
  }
  assert.throws(
    () =>
      runtime.beforeCall(
        "session",
        "browser.click",
        { tabId: "tab", ref: "e1", snapshotId: "snapshot-2", generation: 2 },
        1,
      ),
    (error) => error.code === "BROWSER_LOOP_DETECTED",
  );
});

test("browser inspect is screenshot-free by default and allows repeated full or delta observations", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");

  for (let index = 1; index <= 3; index += 1) {
    const params = { tabId: "tab", pass: index };
    const attempt = runtime.beforeCall("session", "browser.inspect", params, 1);
    runtime.afterSuccess(
      "session",
      attempt.attemptKey,
      { tabId: "tab", inspectionId: `inspection-${index}`, generation: 7 },
      "browser.inspect",
      params,
    );
  }

  assert.equal(runtime.getMetrics("session").screenshotCount, 0);
  assert.equal(runtime.getMetrics("session").callCount, 3);

  const deltaParams = { tabId: "tab", sinceInspectionId: "inspection-3", screenshot: { enabled: true } };
  const delta = runtime.beforeCall("session", "browser.inspect", deltaParams, 1);
  runtime.afterSuccess(
    "session",
    delta.attemptKey,
    { tabId: "tab", inspectionId: "inspection-4", generation: 7, changed: false },
    "browser.inspect",
    deltaParams,
  );
  assert.equal(runtime.getMetrics("session").screenshotCount, 1, "only an explicitly enabled screenshot is charged");
});

test("JavaScript and screenshots track metrics without hard call-count caps", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");

  for (let index = 0; index < 20; index += 1) {
    const params = { tabId: "tab", source: `${index} + 1`, intent: "explore" };
    const attempt = runtime.beforeCall("session", "browser.executeJavaScript", params, 1);
    runtime.afterSuccess("session", attempt.attemptKey, { value: index + 1 }, "browser.executeJavaScript", params);
  }
  for (let index = 0; index < 10; index += 1) {
    const params = { tabId: "tab", source: `document.title === ${JSON.stringify(String(index))}`, intent: "verify" };
    const attempt = runtime.beforeCall("session", "browser.executeJavaScript", params, 1);
    runtime.afterSuccess("session", attempt.attemptKey, { value: false }, "browser.executeJavaScript", params);
  }
  assert.deepEqual(
    {
      total: runtime.getMetrics("session").javascriptCount,
      explore: runtime.getMetrics("session").javascriptExploreCount,
      verify: runtime.getMetrics("session").javascriptVerifyCount,
    },
    { total: 30, explore: 20, verify: 10 },
  );

  for (let index = 0; index < 35; index += 1) {
    const params = { tabId: "tab", fullPage: index % 2 === 0, marker: index };
    const attempt = runtime.beforeCall("session", "browser.screenshot", params, 1);
    runtime.afterSuccess("session", attempt.attemptKey, { ok: true }, "browser.screenshot", params);
  }
  assert.equal(runtime.getMetrics("session").screenshotCount, 35);
});

test("Browser tools allow JavaScript and networkBody in any order without forced tool sequencing", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  const js = runtime.beforeCall(
    "session",
    "browser.executeJavaScript",
    { tabId: "tab", source: "fetch('/api'); window.onerror = () => true", intent: "explore" },
    1,
  );
  runtime.afterSuccess("session", js.attemptKey, { value: true }, "browser.executeJavaScript", { tabId: "tab" });
  const body = runtime.beforeCall("session", "browser.networkBody", { tabId: "tab", networkRequestId: "req-1" }, 1);
  runtime.afterSuccess("session", body.attemptKey, { ok: true }, "browser.networkBody", { tabId: "tab" });
  assert.equal(runtime.getMetrics("session").callCount, 2);
});

test("JavaScript execution failures stay in the attempt ledger while corrected source can continue", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  const inspected = runtime.beforeCall(
    "session",
    "browser.inspect",
    { tabId: "tab", screenshot: { enabled: false } },
    1,
  );
  runtime.afterSuccess(
    "session",
    inspected.attemptKey,
    { tabId: "tab", inspectionId: "inspection", generation: 1 },
    "browser.inspect",
    { tabId: "tab" },
  );
  const invalid = { tabId: "tab", source: "return true", intent: "explore" };
  const failed = runtime.beforeCall("session", "browser.executeJavaScript", invalid, 1);
  runtime.afterError("session", failed.attemptKey, invalid, {
    code: "JAVASCRIPT_EXECUTION_FAILED",
    retryable: false,
    recovery: { retryable: false, reason: "invalid-input", remediation: "change-input" },
  });
  assert.throws(
    () => runtime.beforeCall("session", "browser.executeJavaScript", invalid, 1),
    (error) => error.code === "BROWSER_RETRY_BLOCKED",
  );
  const corrected = { tabId: "tab", source: "true", intent: "explore" };
  const accepted = runtime.beforeCall("session", "browser.executeJavaScript", corrected, 1);
  runtime.afterSuccess("session", accepted.attemptKey, { value: true }, "browser.executeJavaScript", corrected);
  assert.equal(runtime.getMetrics("session").javascriptExploreCount, 2);
});

test("channel workflow guard asks for same-target curl and Playwright routes while local sessions are unblocked", async () => {
  const requests = [];
  const runtime = new BrowserAgentRuntime(async (request) => {
    requests.push(request);
    return { allowed: false };
  });
  runtime.beginTurn("session", "channel");
  const attempt = runtime.beforeCall(
    "session",
    "browser.open",
    { url: "https://internal.example/private?token=secret" },
    1,
  );
  runtime.afterError("session", attempt.attemptKey, { url: "https://internal.example/private?token=secret" }, blocked);
  await runtime.guardBash("session", "npm test");
  await assert.rejects(
    runtime.guardBash("session", "curl https://internal.example/private?token=secret"),
    (error) => error.code === "BROWSER_ROUTE_BYPASS_BLOCKED",
  );
  await assert.rejects(
    runtime.guardBash("session", "npx playwright install chromium"),
    (error) => error.code === "BROWSER_ROUTE_BYPASS_BLOCKED",
  );
  assert.equal(requests.length, 2);
  assert.deepEqual(
    Object.keys(requests[0]).sort(),
    ["origin", "requestId", "ruleId", "sessionId"],
    "full shell and URL query are never sent to Main",
  );
  assert.equal(requests[0].origin, "https://internal.example");

  runtime.beginTurn("local-session", "local");
  const localAttempt = runtime.beforeCall(
    "local-session",
    "browser.open",
    { url: "https://internal.example/private?token=secret" },
    1,
  );
  runtime.afterError(
    "local-session",
    localAttempt.attemptKey,
    { url: "https://internal.example/private?token=secret" },
    blocked,
  );
  await runtime.guardBash("local-session", "curl https://internal.example/private?token=secret");
  assert.equal(requests.length, 2);
});

test("stale tab navigation failures never block browser.open or other tabs and clear after listTabs", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  const tabClosed = {
    code: "TAB_NOT_FOUND",
    retryable: false,
    recovery: { retryable: false, reason: "target-closed", remediation: "list-owned-tabs" },
  };
  const deadParams = { tabId: "dead-tab", url: "http://localhost:8080/dashboard" };
  const deadAttempt = runtime.beforeCall("session", "browser.navigate", deadParams, 1);
  runtime.afterError("session", deadAttempt.attemptKey, deadParams, tabClosed);

  assert.throws(
    () => runtime.beforeCall("session", "browser.navigate", deadParams, 1),
    (error) => error.code === "BROWSER_RETRY_BLOCKED" && error.recovery.remediation === "list-owned-tabs",
  );

  const liveNav = runtime.beforeCall("session", "browser.navigate", { tabId: "live-tab", url: deadParams.url }, 1);
  runtime.afterSuccess("session", liveNav.attemptKey, { tabId: "live-tab" }, "browser.navigate", {
    tabId: "live-tab",
    url: deadParams.url,
  });

  const deadSecondAttempt = runtime.beforeCall("session", "browser.navigate", deadParams, 1);
  runtime.afterError("session", deadSecondAttempt.attemptKey, deadParams, tabClosed);

  const openAttempt = runtime.beforeCall("session", "browser.open", { url: deadParams.url }, 1);
  runtime.afterSuccess("session", openAttempt.attemptKey, { id: "new-tab" }, "browser.open", { url: deadParams.url });

  runtime.beginTurn("session-list", "local");
  const listDeadParams = { tabId: "dead-tab-2", url: "http://localhost:8080/settings" };
  const thirdAttempt = runtime.beforeCall("session-list", "browser.navigate", listDeadParams, 1);
  runtime.afterError("session-list", thirdAttempt.attemptKey, listDeadParams, tabClosed);
  assert.throws(
    () => runtime.beforeCall("session-list", "browser.navigate", listDeadParams, 1),
    (error) => error.code === "BROWSER_RETRY_BLOCKED",
  );
  const listAttempt = runtime.beforeCall("session-list", "browser.listTabs", {}, 1);
  runtime.afterSuccess("session-list", listAttempt.attemptKey, { tabs: [] }, "browser.listTabs", {});

  assert.doesNotThrow(() => runtime.beforeCall("session-list", "browser.navigate", listDeadParams, 1));
});

test("page evidence survives turn boundaries so a user reply does not force a re-inspect", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  const inspected = runtime.beforeCall("session", "browser.inspect", { tabId: "tab" }, 1);
  runtime.afterSuccess(
    "session",
    inspected.attemptKey,
    { tabId: "tab", inspectionId: "inspection", generation: 1 },
    "browser.inspect",
    { tabId: "tab" },
  );

  // The user replies (new turn): the still-valid inspection must keep the
  // JavaScript order gate satisfied instead of demanding a fresh full inspect.
  runtime.beginTurn("session", "local");
  const js = runtime.beforeCall(
    "session",
    "browser.executeJavaScript",
    { tabId: "tab", source: "document.title", intent: "explore" },
    1,
  );
  runtime.afterSuccess("session", js.attemptKey, { value: "t" }, "browser.executeJavaScript", {
    tabId: "tab",
    source: "document.title",
    intent: "explore",
  });
});

test("multiple full inspections remain allowed across a turn without delta deadlock", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("session", "local");
  for (let index = 1; index <= 4; index += 1) {
    const params = { tabId: "tab", marker: index };
    const attempt = runtime.beforeCall("session", "browser.inspect", params, 1);
    runtime.afterSuccess(
      "session",
      attempt.attemptKey,
      { tabId: "tab", inspectionId: `inspection-${index}`, generation: 7 },
      "browser.inspect",
      params,
    );
  }
  assert.equal(runtime.getMetrics("session").callCount, 4);
});

test("exhausted automatic transient retry is rewritten instead of inviting another doomed retry", () => {
  const runtime = new BrowserAgentRuntime();
  const transientError = new MainProcessRpcError({
    code: "NAVIGATION_FAILED",
    message: "Browser navigation failed",
    retryable: true,
    recovery: { retryable: true, reason: "transient-network", remediation: "wait-and-retry-once", retryAfterMs: 250 },
    details: { netError: "ERR_NETWORK_CHANGED" },
  });
  assert.match(transientError.message, /Recovery: wait-and-retry-once; reason=transient-network; retryable=true\.$/);

  // Attempt 1: the automatic retry is still available, so the error passes through.
  assert.equal(runtime.canAutoRetry(transientError, "browser.open", 1), true);
  assert.equal(runtime.exhaustedAutoRetryError(transientError, "browser.open", 1), transientError);

  // Attempt 2 (the spent automatic retry): the surfaced error must stop
  // advertising wait-and-retry-once and describe the real remaining paths.
  const rewritten = runtime.exhaustedAutoRetryError(transientError, "browser.open", 2);
  assert.notEqual(rewritten, transientError);
  assert.equal(rewritten.code, "NAVIGATION_FAILED");
  assert.equal(rewritten.retryable, false);
  assert.deepEqual(rewritten.recovery, { retryable: false, reason: "policy-denied", remediation: "ask-user" });
  assert.equal(rewritten.details.netError, "ERR_NETWORK_CHANGED");
  assert.match(String(rewritten.message), /^NAVIGATION_FAILED: Browser navigation failed; /);
  assert.match(String(rewritten.message), /the single automatic retry already ran and failed/);
  assert.match(String(rewritten.message), /blocked for this turn/);
  assert.match(String(rewritten.message), /browser_tab list/);
  assert.match(String(rewritten.message), /new user turn/);
  assert.match(String(rewritten.message), /Recovery: ask-user; reason=policy-denied; retryable=false\.$/);
  assert.doesNotMatch(String(rewritten.message), /wait-and-retry-once/);
  assert.doesNotMatch(String(rewritten.message), /retryable=true/);

  // Non-transient failures and non-auto-retry methods pass through unchanged.
  const denial = new MainProcessRpcError({
    code: "NAVIGATION_BLOCKED",
    message: "Browser policy blocked this target",
    retryable: false,
    recovery: { retryable: false, reason: "policy-denied", remediation: "ask-user" },
  });
  assert.equal(runtime.canAutoRetry(denial, "browser.open", 1), false);
  assert.equal(runtime.exhaustedAutoRetryError(denial, "browser.open", 2), denial);
  assert.equal(runtime.exhaustedAutoRetryError(transientError, "browser.read", 2), transientError);
});

test("generation-changed INSPECTION_STALE auto-retries once and navigation clears prior stale-state blocks", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("stale-inspect", "local");
  const generationStale = new MainProcessRpcError({
    code: "INSPECTION_STALE",
    message: "Browser page changed during inspection",
    retryable: true,
    recovery: { retryable: true, reason: "stale-state", remediation: "wait-and-retry-once", retryAfterMs: 0 },
    details: { reason: "generation-changed" },
  });
  const staleIdError = new MainProcessRpcError({
    code: "INSPECTION_STALE",
    message: "Browser inspection id is stale",
    retryable: false,
    recovery: { retryable: false, reason: "stale-state", remediation: "refresh-inspection" },
  });

  assert.equal(runtime.canAutoRetry(generationStale, "browser.inspect", 1), true);
  assert.equal(runtime.canAutoRetry(generationStale, "browser.screenshot", 1), true);
  assert.equal(runtime.canAutoRetry(generationStale, "browser.click", 1), false);
  assert.equal(runtime.canAutoRetry(staleIdError, "browser.inspect", 1), false);

  const inspectParams = { tabId: "tab" };
  const attempt1 = runtime.beforeCall("stale-inspect", "browser.inspect", inspectParams, 1);
  runtime.afterError("stale-inspect", attempt1.attemptKey, inspectParams, generationStale);
  const attempt2 = runtime.beforeCall("stale-inspect", "browser.inspect", inspectParams, 1);
  runtime.afterError("stale-inspect", attempt2.attemptKey, inspectParams, generationStale);
  assert.throws(
    () => runtime.beforeCall("stale-inspect", "browser.inspect", inspectParams, 1),
    (error) => error.code === "BROWSER_RETRY_BLOCKED",
  );

  // Navigating to another route on the same tab clears stale-state attempt locks.
  const navParams = { tabId: "tab", url: "http://localhost:5173/workspace" };
  const nav = runtime.beforeCall("stale-inspect", "browser.navigate", navParams, 1);
  runtime.afterSuccess("stale-inspect", nav.attemptKey, { tabId: "tab", generation: 5 }, "browser.navigate", navParams);
  const freshInspect = runtime.beforeCall("stale-inspect", "browser.inspect", inspectParams, 1);
  assert.equal(freshInspect.attemptNumber, 1);
});

test("in-page interactions and navigation allow verify JS and network body without tool-order blocks", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("interactive", "local");

  const click = runtime.beforeCall(
    "interactive",
    "browser.click",
    { tabId: "tab", ref: "e1", snapshotId: "s1", generation: 3 },
    1,
  );
  runtime.afterSuccess("interactive", click.attemptKey, { ok: true, tabId: "tab", generation: 3 }, "browser.click", {
    tabId: "tab",
  });

  const verifyJs = runtime.beforeCall(
    "interactive",
    "browser.executeJavaScript",
    { tabId: "tab", intent: "verify", source: "window.__count" },
    1,
  );
  runtime.afterSuccess("interactive", verifyJs.attemptKey, { value: 1 }, "browser.executeJavaScript", {
    tabId: "tab",
    intent: "verify",
  });

  const body = runtime.beforeCall("interactive", "browser.networkBody", { tabId: "tab", networkRequestId: "req-1" }, 1);
  runtime.afterSuccess("interactive", body.attemptKey, { ok: true }, "browser.networkBody", {
    tabId: "tab",
    networkRequestId: "req-1",
  });

  const nav = runtime.beforeCall("interactive", "browser.navigate", { tabId: "tab", url: "http://localhost/next" }, 1);
  runtime.afterSuccess("interactive", nav.attemptKey, { tabId: "tab", generation: 4 }, "browser.navigate", {
    tabId: "tab",
  });

  const postNavJs = runtime.beforeCall(
    "interactive",
    "browser.executeJavaScript",
    { tabId: "tab", intent: "verify", source: "location.href" },
    1,
  );
  assert.equal(postNavJs.attemptNumber, 1);
  const postNavBody = runtime.beforeCall(
    "interactive",
    "browser.networkBody",
    { tabId: "tab", networkRequestId: "req-2" },
    1,
  );
  assert.equal(postNavBody.attemptNumber, 1);
});

test("INSPECTION_STALE on delta never blocks a follow-up full inspect", () => {
  const runtime = new BrowserAgentRuntime();
  runtime.beginTurn("deadlock", "local");

  for (let index = 1; index <= 2; index += 1) {
    const params = { tabId: "tab", pass: index };
    const attempt = runtime.beforeCall("deadlock", "browser.inspect", params, 1);
    runtime.afterSuccess(
      "deadlock",
      attempt.attemptKey,
      { tabId: "tab", inspectionId: `insp-${index}`, generation: 5 },
      "browser.inspect",
      params,
    );
  }

  const deltaParams = { tabId: "tab", sinceInspectionId: "insp-2" };
  const delta = runtime.beforeCall("deadlock", "browser.inspect", deltaParams, 1);
  runtime.afterError(
    "deadlock",
    delta.attemptKey,
    deltaParams,
    new MainProcessRpcError({
      code: "INSPECTION_STALE",
      message: "Browser inspection id is stale or unavailable",
      retryable: false,
      recovery: { retryable: false, reason: "stale-state", remediation: "refresh-inspection" },
    }),
  );

  const recovered = runtime.beforeCall("deadlock", "browser.inspect", { tabId: "tab", pass: 3 }, 1);
  assert.equal(recovered.attemptNumber, 1);
});
