import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { StaticHostingService, createStaticHostingToolDefinitions, setAgentSessionSource } = await importTestBundle(
  "pi-static-hosting",
  {
    packages: "external",
    stdin: {
      resolveDir: import.meta.dirname,
      loader: "ts",
      contents: `
        export { StaticHostingService } from "./service.ts";
        export { createStaticHostingToolDefinitions } from "./tools.ts";
        export { setAgentSessionSource } from "../session-source.ts";
      `,
    },
  },
);

function createCollectorServer() {
  const events = [];
  return {
    events,
    emit(topic, channel, payload) {
      events.push({ topic, channel, payload });
    },
  };
}

function rawHttpRequest(url, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("serves directory with live reload script injection, assets, traversal protection, and lifecycle controls", async (t) => {
  const tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-static-hosting-")));
  const demosDir = path.join(tempRoot, "ui-demos");
  const subDir = path.join(demosDir, "nested");
  const outsideFile = path.join(tempRoot, "secret.txt");
  mkdirSync(subDir, { recursive: true });
  writeFileSync(path.join(demosDir, "alpha.html"), "<html><body><h1>Alpha</h1></body></html>");
  writeFileSync(path.join(demosDir, "styles.css"), "body { color: #333; }");
  writeFileSync(path.join(subDir, "beta.html"), "<html><body>Beta</body></html>");
  writeFileSync(outsideFile, "TOP_SECRET");
  try {
    symlinkSync(outsideFile, path.join(demosDir, "leak.txt"));
  } catch {
    // Symlink creation can require elevation on older Windows setups; lexical checks still run.
  }

  const server = createCollectorServer();
  const service = new StaticHostingService(server);
  t.after(async () => {
    await service.stopAll();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const site = await service.start(
    { path: "ui-demos", activateUi: true },
    {
      ownerSessionId: "session-a",
      ownerCwd: tempRoot,
      ownerLabel: "UI Demo Review",
      allowedRoots: new Set([tempRoot]),
    },
  );

  assert.equal(site.mode, "directory");
  assert.equal(site.liveReload, true);
  assert.equal(site.label, "ui-demos/");
  assert.equal(site.ownerLabel, "UI Demo Review");
  assert.deepEqual(
    site.entries.map((entry) => entry.relativePath),
    ["alpha.html", "nested/beta.html"],
  );
  assert.equal(server.events.at(-1)?.topic, "staticHosting.changed");
  assert.equal(server.events.at(-1)?.payload?.activateUi, true);

  // Directory root index lists HTML entries when index.html is absent
  const indexRes = await globalThis.fetch(site.url);
  assert.equal(indexRes.status, 200);
  assert.equal(indexRes.headers.get("cache-control"), "no-store");
  const indexHtml = await indexRes.text();
  assert.match(indexHtml, /alpha\.html/);
  assert.match(indexHtml, /nested\/beta\.html/);
  assert.match(indexHtml, /\/__pi_live_reload\.js/);

  // Direct HTML file gets live-reload script tag injected
  const alphaRes = await globalThis.fetch(site.entries[0].url);
  assert.equal(alphaRes.status, 200);
  const alphaHtml = await alphaRes.text();
  assert.match(alphaHtml, /<h1>Alpha<\/h1>/);
  assert.match(alphaHtml, /<script src="\/__pi_live_reload\.js" defer><\/script>/);

  // Live reload JS client is served on same origin
  const reloadScriptRes = await globalThis.fetch(`http://127.0.0.1:${site.port}/__pi_live_reload.js`);
  assert.equal(reloadScriptRes.status, 200);
  assert.match(await reloadScriptRes.text(), /EventSource/);

  // Static CSS asset serves with proper MIME type
  const cssRes = await globalThis.fetch(`http://127.0.0.1:${site.port}/styles.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);

  // POST is rejected with 405
  const postRes = await rawHttpRequest(site.url, "POST");
  assert.equal(postRes.status, 405);

  // Traversal and symlink outside rootDir are blocked
  const traversalRes = await rawHttpRequest(`http://127.0.0.1:${site.port}/..%2Fsecret.txt`);
  assert.equal(traversalRes.status, 403);
  const leakRes = await rawHttpRequest(`http://127.0.0.1:${site.port}/leak.txt`);
  assert.notEqual(leakRes.status, 200);

  // Idempotent start reuses site and detects newly created file
  writeFileSync(path.join(demosDir, "gamma.html"), "<html><body>Gamma</body></html>");
  const reused = await service.start(
    { path: "ui-demos" },
    { ownerSessionId: "session-a", ownerCwd: tempRoot, allowedRoots: new Set([tempRoot]) },
  );
  assert.equal(reused.siteId, site.siteId);
  assert.equal(reused.entries.length, 3);

  // Manual refresh picks up newly added HTML file
  writeFileSync(path.join(demosDir, "delta.html"), "<html><body>Delta</body></html>");
  const refreshed = await service.refresh(site.siteId);
  assert.equal(refreshed.sites[0].entries.length, 4);

  // Restart keeps site operational
  const restarted = await service.restart(site.siteId);
  assert.equal(restarted.siteId, site.siteId);
  assert.ok(restarted.restartedAt);
  const afterRestart = await globalThis.fetch(restarted.entries[0].url);
  assert.equal(afterRestart.status, 200);

  // Stop removes site from list
  const removed = await service.stop(site.siteId);
  assert.equal(removed, true);
  assert.equal(service.list().sites.length, 0);
});

test("single-file mode, session cleanup, tool definitions, and security guards", async (t) => {
  const tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-static-single-")));
  const allowedDir = path.join(tempRoot, "project");
  const outsideDir = path.join(tempRoot, "outside");
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const reportFile = path.join(allowedDir, "report.html");
  writeFileSync(reportFile, "<html><body>Report</body></html>");
  writeFileSync(path.join(allowedDir, "helper.js"), "console.log('ok');");

  const server = createCollectorServer();
  const service = new StaticHostingService(server);
  t.after(async () => {
    await service.stopAll();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const tools = createStaticHostingToolDefinitions(allowedDir, [allowedDir], service);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const localManager = {
    getSessionId: () => "session-local",
    getSessionName: () => "Local Review",
  };
  setAgentSessionSource(localManager, "local");

  // Reject path outside allowedRoots
  await assert.rejects(
    byName.static_serve_start.execute("call-1", { path: outsideDir }, undefined, undefined, {
      sessionManager: localManager,
    }),
    (error) => error instanceof Error && /STATIC_HOSTING_INVALID_PATH/.test(error.message),
  );

  // Start single file via tool
  const startOut = await byName.static_serve_start.execute("call-2", { path: "report.html" }, undefined, undefined, {
    sessionManager: localManager,
  });
  const started = JSON.parse(startOut.content[0].text);
  assert.equal(started.mode, "file");
  assert.equal(started.label, "report.html");
  assert.equal(started.url, `http://127.0.0.1:${started.port}/report.html`);

  // Sibling asset in same parent dir resolves cleanly
  const jsRes = await globalThis.fetch(`http://127.0.0.1:${started.port}/helper.js`);
  assert.equal(jsRes.status, 200);

  // Messaging channel turns are denied
  const channelManager = { getSessionId: () => "session-channel" };
  setAgentSessionSource(channelManager, "channel");
  await assert.rejects(
    byName.static_serve_list.execute("call-3", {}, undefined, undefined, { sessionManager: channelManager }),
    (error) => error instanceof Error && /unavailable for messaging-channel turns/.test(error.message),
  );

  // Second session hosts another site; stopping session-local leaves second site running
  const siteB = await service.start(
    { path: allowedDir },
    { ownerSessionId: "session-other", ownerCwd: allowedDir, allowedRoots: new Set([allowedDir]) },
  );
  assert.equal(service.list().sites.length, 2);

  await byName.static_serve_stop.execute("call-4", { allForSession: true }, undefined, undefined, {
    sessionManager: localManager,
  });
  const remaining = service.list().sites;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].siteId, siteB.siteId);

  // Invalid siteId throws STATIC_HOSTING_NOT_FOUND
  await assert.rejects(
    byName.static_serve_stop.execute("call-5", { siteId: "missing" }, undefined, undefined, {
      sessionManager: localManager,
    }),
    (error) => error instanceof Error && /STATIC_HOSTING_NOT_FOUND/.test(error.message),
  );
});
