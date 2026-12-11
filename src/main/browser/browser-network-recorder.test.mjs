import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createManualScheduler } from "#test-timing";

import { BrowserNetworkRecorder } from "./browser-network-recorder.ts";

class FakeCdp {
  listener;
  commands = [];
  bodies = new Map();
  postDataBodies = new Map();

  subscribe(_tabId, listener) {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  }

  async enableDomain(tabId, domain, params) {
    this.commands.push({ tabId, method: `${domain}.enable`, params });
    return async () => {
      this.commands.push({ tabId, method: `${domain}.disable` });
    };
  }

  async sendCommand(_tabId, method, params) {
    this.commands.push({ method, params });
    if (method === "Network.getResponseBody") {
      return { body: this.bodies.get(params?.requestId) ?? '{"ok":true}', base64Encoded: false };
    }
    if (method === "Network.getRequestPostData") {
      if (!this.postDataBodies.has(params?.requestId)) {
        throw new Error("No post data available for request");
      }
      return { postData: this.postDataBodies.get(params?.requestId) };
    }
    return {};
  }

  emit(method, params) {
    this.listener?.({ method, params });
  }
}

test("network recorder captures redacted metadata, bounded bodies, sealed replay data, and cleanup", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-browser-network-"));
  const cdp = new FakeCdp();
  let now = 1_000;
  const recorder = new BrowserNetworkRecorder({
    tabId: "tab-1",
    cdp,
    bodyDirectory: directory,
    maxRequests: () => 50,
    maxBodyBytes: () => 1024 * 1024,
    now: () => now,
  });
  await recorder.start();
  recorder.armBodyCapture();
  cdp.emit("Network.requestWillBeSent", {
    requestId: "cdp-1",
    type: "Fetch",
    request: {
      url: "https://example.com/api?token=secret&view=1",
      method: "POST",
      headers: { Authorization: "Bearer secret", Cookie: "sid=secret", "Content-Type": "application/json" },
      postData: '{"value":1}',
    },
  });
  const pending = recorder.list({}).requests[0];
  assert.equal(pending.method, "POST");
  assert.equal(pending.hasPostData, true);
  assert.equal(pending.requestBodyAvailable, true);
  assert.match(pending.url, /token=%3Credacted%3E/);
  assert.equal("Authorization" in pending.requestHeaders, false);
  assert.equal("Cookie" in pending.requestHeaders, false);
  assert.equal(recorder.getSealedReplayRecord(pending.requestId).headers.Authorization, "Bearer secret");

  const reqBody = await recorder.body(pending.requestId, { direction: "request" });
  assert.equal(reqBody.direction, "request");
  assert.equal(reqBody.mimeType, "application/json");
  assert.equal(reqBody.encoding, "utf8");
  assert.equal(reqBody.data, '{"value":1}');
  assert.equal(reqBody.source, "captured");
  assert.equal(reqBody.untrustedWebContent, true);

  cdp.emit("Network.responseReceived", {
    requestId: "cdp-1",
    type: "Fetch",
    response: {
      status: 200,
      statusText: "OK",
      mimeType: "application/json",
      headers: { "Content-Type": "application/json", "Set-Cookie": "sid=secret" },
    },
  });
  cdp.emit("Network.loadingFinished", { requestId: "cdp-1", encodedDataLength: 11 });
  await new Promise((resolve) => setImmediate(resolve));
  const body = await recorder.body(pending.requestId, {});
  assert.equal(body.direction, "response");
  assert.equal(body.data, '{"ok":true}');
  assert.equal(body.untrustedWebContent, true);
  assert.equal("Set-Cookie" in recorder.getRequest(pending.requestId).responseHeaders, false);
  const summary = recorder.summary({});
  assert.equal(summary.total, 1);
  assert.equal(summary.completed, 1);
  assert.equal(summary.byResourceType.Fetch, 1);
  assert.equal(summary.byStatusClass["2xx"], 1);
  assert.deepEqual(Object.keys(summary.recent[0]).sort(), ["method", "requestId", "resourceType", "status", "url"]);

  const waited = recorder.wait({ urlPattern: "*later*" });
  cdp.emit("Network.requestWillBeSent", {
    requestId: "cdp-2",
    type: "XHR",
    request: { url: "https://example.com/later", method: "GET", headers: {} },
  });
  assert.match((await waited).url, /later/);
  now += 10 * 60 * 1_000 + 1;
  assert.throws(
    () => recorder.getSealedReplayRecord(pending.requestId),
    (error) => error.code === "REQUEST_REPLAY_EXPIRED",
  );
  await recorder.stop();
  assert.equal(recorder.count(), 0);
});

test("network recorder creates replay response entries with provenance", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-browser-replay-"));
  try {
    const recorder = new BrowserNetworkRecorder({
      tabId: "tab-1",
      cdp: new FakeCdp(),
      bodyDirectory: directory,
      maxRequests: () => 50,
      maxBodyBytes: () => 1024 * 1024,
    });
    await recorder.start();
    recorder.armBodyCapture();
    const replayed = recorder.recordReplay({
      replayedFrom: "source-request",
      method: "PUT",
      url: "https://example.com/api",
      requestHeaders: { Authorization: "secret", "Content-Type": "application/json" },
      requestBody: '{"updated":true}',
      status: 204,
      statusText: "No Content",
      responseHeaders: {},
      body: Buffer.alloc(0),
      mimeType: "application/json",
    });
    assert.equal(replayed.replayedFrom, "source-request");
    assert.equal(replayed.method, "PUT");
    assert.equal(replayed.requestHeaders.Authorization, undefined);
    assert.equal(replayed.requestBodyAvailable, true);
    const replayedReqBody = await recorder.body(replayed.requestId, { direction: "request" });
    assert.equal(replayedReqBody.direction, "request");
    assert.equal(replayedReqBody.source, "replay");
    assert.equal(replayedReqBody.data, '{"updated":true}');
    await recorder.stop();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("network recorder reports truncation and evicts body files in deterministic LRU order", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-browser-body-lru-"));
  try {
    const cdp = new FakeCdp();
    cdp.bodies.set("cdp-1", "12345678");
    cdp.bodies.set("cdp-2", "abcdefghijklmnopqrst");
    const recorder = new BrowserNetworkRecorder({
      tabId: "tab-1",
      cdp,
      bodyDirectory: directory,
      maxRequests: () => 50,
      maxBodyBytes: () => 10,
    });
    await recorder.start();
    recorder.armBodyCapture();
    for (const [requestId, url, encodedDataLength] of [
      ["cdp-1", "https://example.com/one", 8],
      ["cdp-2", "https://example.com/two", 20],
    ]) {
      cdp.emit("Network.requestWillBeSent", {
        requestId,
        type: "Fetch",
        request: { url, method: "GET", headers: {} },
      });
      cdp.emit("Network.responseReceived", {
        requestId,
        type: "Fetch",
        response: { status: 200, mimeType: "text/plain", headers: {} },
      });
      cdp.emit("Network.loadingFinished", { requestId, encodedDataLength });
      await new Promise((resolve) => setImmediate(resolve));
    }
    const requests = recorder.list({}).requests;
    assert.equal(recorder.getRequest(requests[0].requestId).bodyAvailable, false);
    const secondBody = await recorder.body(requests[1].requestId, {});
    assert.equal(secondBody.data, "abcdefghij");
    assert.equal(secondBody.totalBytes, 20);
    assert.equal(secondBody.truncated, true);
    await recorder.stop();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("network recorder suspends body and sealed replay capture after idle while retaining metadata", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-browser-body-idle-"));
  try {
    const cdp = new FakeCdp();
    const scheduler = createManualScheduler();
    const recorder = new BrowserNetworkRecorder({
      tabId: "tab-1",
      cdp,
      bodyDirectory: directory,
      maxRequests: () => 50,
      maxBodyBytes: () => 1024 * 1024,
      bodyCaptureIdleMs: 25,
      timers: scheduler,
    });
    await recorder.start();
    recorder.armBodyCapture();
    cdp.emit("Network.requestWillBeSent", {
      requestId: "cdp-active",
      type: "Fetch",
      request: { url: "https://example.com/active", method: "POST", headers: {}, postData: "secret" },
    });
    cdp.emit("Network.responseReceived", {
      requestId: "cdp-active",
      type: "Fetch",
      response: { status: 200, mimeType: "application/json", headers: {} },
    });
    cdp.emit("Network.loadingFinished", { requestId: "cdp-active", encodedDataLength: 11 });
    await new Promise((resolve) => setImmediate(resolve));
    const active = recorder.list({}).requests[0];
    assert.equal(recorder.getRequest(active.requestId).bodyAvailable, true);
    assert.equal(recorder.getRequest(active.requestId).requestBodyAvailable, true);
    assert.equal(recorder.getSealedReplayRecord(active.requestId).method, "POST");

    await scheduler.runNext();
    assert.equal(recorder.count(), 1, "request metadata remains available after payload capture idles");
    assert.equal(recorder.getRequest(active.requestId).bodyAvailable, false);
    assert.equal(recorder.getRequest(active.requestId).requestBodyAvailable, false);
    assert.throws(
      () => recorder.getSealedReplayRecord(active.requestId),
      (error) => error.code === "REQUEST_REPLAY_EXPIRED",
    );

    const bodyReadsBeforeIdleRequest = cdp.commands.filter(({ method }) => method === "Network.getResponseBody").length;
    cdp.emit("Network.requestWillBeSent", {
      requestId: "cdp-idle",
      type: "Fetch",
      request: { url: "https://example.com/idle", method: "GET", headers: {} },
    });
    cdp.emit("Network.responseReceived", {
      requestId: "cdp-idle",
      type: "Fetch",
      response: { status: 200, mimeType: "application/json", headers: {} },
    });
    cdp.emit("Network.loadingFinished", { requestId: "cdp-idle", encodedDataLength: 11 });
    await new Promise((resolve) => setImmediate(resolve));
    const idle = recorder.list({}).requests.find(({ url }) => url.endsWith("/idle"));
    assert.equal(recorder.getRequest(idle.requestId).bodyAvailable, false);
    assert.equal(
      cdp.commands.filter(({ method }) => method === "Network.getResponseBody").length,
      bodyReadsBeforeIdleRequest,
      "idle metadata capture does not read response bodies",
    );

    recorder.armBodyCapture();
    cdp.emit("Network.requestWillBeSent", {
      requestId: "cdp-rearmed",
      type: "Fetch",
      request: { url: "https://example.com/rearmed", method: "GET", headers: {} },
    });
    cdp.emit("Network.responseReceived", {
      requestId: "cdp-rearmed",
      type: "Fetch",
      response: { status: 200, mimeType: "application/json", headers: {} },
    });
    cdp.emit("Network.loadingFinished", { requestId: "cdp-rearmed", encodedDataLength: 11 });
    await new Promise((resolve) => setImmediate(resolve));
    const rearmed = recorder.list({}).requests.find(({ url }) => url.endsWith("/rearmed"));
    assert.equal(recorder.getRequest(rearmed.requestId).bodyAvailable, true);
    assert.equal(recorder.getSealedReplayRecord(rearmed.requestId).method, "GET");
    await recorder.stop();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("network recorder lazily reads request postData via CDP, decodes postDataEntries, and validates direction", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-browser-req-body-"));
  try {
    const cdp = new FakeCdp();
    cdp.postDataBodies.set("cdp-lazy", '{"email":"user@example.com"}');
    const recorder = new BrowserNetworkRecorder({
      tabId: "tab-1",
      cdp,
      bodyDirectory: directory,
      maxRequests: () => 50,
      maxBodyBytes: () => 1024 * 1024,
    });
    await recorder.start();

    // Emitted while body capture is idle (e.g. long after initial page load) with only hasPostData.
    cdp.emit("Network.requestWillBeSent", {
      requestId: "cdp-lazy",
      type: "XHR",
      request: {
        url: "https://api.example.com/index/sendEmail",
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        hasPostData: true,
      },
    });
    const lazyReq = recorder.list({}).requests[0];
    assert.equal(lazyReq.hasPostData, true);
    assert.equal(lazyReq.requestBodyAvailable, false);

    // Reading after re-arming (e.g. browser_network list/body) fetches from CDP Network.getRequestPostData.
    recorder.armBodyCapture();
    const firstSlice = await recorder.body(lazyReq.requestId, { direction: "request", offset: 0, maxBytes: 10 });
    assert.equal(firstSlice.direction, "request");
    assert.equal(firstSlice.source, "cdp");
    assert.equal(firstSlice.encoding, "utf8");
    assert.equal(firstSlice.data, '{"email":"');
    assert.equal(firstSlice.truncated, true);
    assert.equal(firstSlice.totalBytes, 28);
    assert.equal(recorder.getRequest(lazyReq.requestId).requestBodyAvailable, true);

    const restSlice = await recorder.body(lazyReq.requestId, { direction: "request", offset: 10, maxBytes: 50 });
    assert.equal(restSlice.data, 'user@example.com"}');
    assert.equal(restSlice.truncated, false);

    // Base64 postDataEntries with form-urlencoded mimeType returns utf8 text.
    cdp.emit("Network.requestWillBeSent", {
      requestId: "cdp-form",
      type: "XHR",
      request: {
        url: "https://api.example.com/form",
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        postDataEntries: [
          { bytes: Buffer.from("a=1&", "utf8").toString("base64") },
          { bytes: Buffer.from("b=2", "utf8").toString("base64") },
        ],
      },
    });
    const formReq = recorder.list({}).requests.find((item) => item.url.endsWith("/form"));
    const formBody = await recorder.body(formReq.requestId, { direction: "request" });
    assert.equal(formBody.encoding, "utf8");
    assert.equal(formBody.data, "a=1&b=2");

    // GET request without body rejects without calling Network.getRequestPostData.
    cdp.emit("Network.requestWillBeSent", {
      requestId: "cdp-get",
      type: "Fetch",
      request: { url: "https://api.example.com/ping", method: "GET", headers: {} },
    });
    const getReq = recorder.list({}).requests.find((item) => item.url.endsWith("/ping"));
    const cdpPostCallsBeforeGet = cdp.commands.filter(({ method }) => method === "Network.getRequestPostData").length;
    await assert.rejects(
      () => recorder.body(getReq.requestId, { direction: "request" }),
      (error) => error.code === "REQUEST_REPLAY_NOT_AVAILABLE" && error.retryable === false,
    );
    assert.equal(
      cdp.commands.filter(({ method }) => method === "Network.getRequestPostData").length,
      cdpPostCallsBeforeGet,
    );

    await assert.rejects(
      () => recorder.body(lazyReq.requestId, { direction: "invalid" }),
      (error) => error.code === "INVALID_BROWSER_REQUEST",
    );
    await recorder.stop();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("network recorder preserves original request body across redirects and shares LRU quota with responses", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-browser-req-lru-"));
  try {
    const cdp = new FakeCdp();
    cdp.bodies.set("cdp-redir", "12345678");
    const recorder = new BrowserNetworkRecorder({
      tabId: "tab-1",
      cdp,
      bodyDirectory: directory,
      maxRequests: () => 50,
      maxBodyBytes: () => 12,
    });
    await recorder.start();
    recorder.armBodyCapture();

    cdp.emit("Network.requestWillBeSent", {
      requestId: "cdp-redir",
      type: "XHR",
      request: {
        url: "https://example.com/submit",
        method: "POST",
        headers: { "content-type": "application/json" },
        postData: '{"hop":1}',
      },
    });
    cdp.emit("Network.requestWillBeSent", {
      requestId: "cdp-redir",
      type: "XHR",
      redirectResponse: { status: 302, statusText: "Found", headers: {} },
      request: {
        url: "https://example.com/final",
        method: "GET",
        headers: {},
      },
    });
    const requests = recorder.list({}).requests;
    assert.equal(requests.length, 2);
    const firstHopBody = await recorder.body(requests[0].requestId, { direction: "request" });
    assert.equal(firstHopBody.data, '{"hop":1}');

    // Writing a 8-byte response body under 12-byte total limit evicts the 9-byte request body.
    cdp.emit("Network.responseReceived", {
      requestId: "cdp-redir",
      type: "XHR",
      response: { status: 200, mimeType: "text/plain", headers: {} },
    });
    cdp.emit("Network.loadingFinished", { requestId: "cdp-redir", encodedDataLength: 8 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(recorder.getRequest(requests[0].requestId).requestBodyAvailable, false);
    assert.equal(recorder.getRequest(requests[1].requestId).bodyAvailable, true);
    await recorder.stop();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
