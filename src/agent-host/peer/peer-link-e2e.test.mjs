/**
 * Real-link evidence for the peer plane: a genuine relay process plus two
 * independent host processes with different hostIds, different E2EE keypairs
 * and different exposed roots. Nothing is mocked — the frames travel over
 * WebSocket, are sealed end to end, and the relay refuses them until the two
 * hosts have completed a peer pairing.
 */
import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const NODE_ARGS = ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-transform-types"];

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/** Line-oriented JSON child: one event per stdout line, `log` events skipped. */
function startChild(args, env) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events = [];
  const waiters = [];
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (!line.startsWith("{")) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed.event === "log") continue;
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else events.push(parsed);
    }
  });
  const next = (timeoutMs = 8000) =>
    events.length > 0
      ? Promise.resolve(events.shift())
      : new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`child event timeout; stderr=${stderr}`)), timeoutMs);
          waiters.push((event) => {
            clearTimeout(timer);
            resolve(event);
          });
        });
  return {
    child,
    next,
    send(command, timeoutMs) {
      child.stdin.write(`${command}\n`);
      return next(timeoutMs);
    },
    async stop() {
      try {
        child.stdin.write("quit\n");
      } catch {
        /* already gone */
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill();
          resolve();
        }, 1500);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    stderrText: () => stderr,
  };
}

test("two independent host processes read each other's files through a real relay", async (t) => {
  const mod = await importTestBundle(
    "peer-link-e2e",
    {
      packages: "external",
      absWorkingDir: root,
      stdin: {
        contents: 'export * as cipher from "./agent-host/remote/cipher.ts";\n',
        resolveDir: path.join(root, "src"),
        loader: "ts",
      },
    },
    { projectRoot: root },
  );
  const aKeys = mod.cipher.generateKeyPair();
  const bKeys = mod.cipher.generateKeyPair();

  const temp = mkdtempSync(path.join(tmpdir(), "pi-peer-link-"));
  const rootA = path.join(temp, "machine-a");
  const rootB = path.join(temp, "machine-b");
  mkdirSync(rootA, { recursive: true });
  mkdirSync(rootB, { recursive: true });
  const fileA = path.join(rootA, "frontend.ts");
  const fileB = path.join(rootB, "backend.py");
  const outside = path.join(temp, "outside.txt");
  writeFileSync(fileA, "export const where = 'frontend';\n");
  writeFileSync(fileB, "print('backend')\n");
  writeFileSync(outside, "not exposed\n");

  // P1-b fixtures on B: a binary blob and a real git repo with a modified file.
  const binB = path.join(rootB, "blob.bin");
  const binBody = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  writeFileSync(binB, binBody);
  const repoB = path.join(rootB, "repo");
  mkdirSync(repoB, { recursive: true });
  const git = (args) => execFileSync("git", args, { cwd: repoB, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.email", "probe@test.local"]);
  git(["config", "user.name", "probe"]);
  const trackedB = path.join(repoB, "tracked.txt");
  writeFileSync(trackedB, "line one\n");
  git(["add", "."]);
  git(["commit", "-qm", "init"]);
  writeFileSync(trackedB, "line one\nline two\n");

  const port = await freePort();
  const relayState = path.join(temp, "relay-state.json");
  const relay = spawn(process.execPath, [...NODE_ARGS, "server/src/index.ts"], {
    cwd: root,
    env: {
      ...process.env,
      RELAY_PORT: String(port),
      RELAY_STATE_PATH: relayState,
      RELAY_HEARTBEAT_MS: "4000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let relayOut = "";
  let relayErr = "";
  relay.stdout.setEncoding("utf8");
  relay.stderr.setEncoding("utf8");
  relay.stdout.on("data", (chunk) => {
    relayOut += chunk;
  });
  relay.stderr.on("data", (chunk) => {
    relayErr += chunk;
  });

  const stopAll = async () => {
    await a?.stop();
    await b?.stop();
    relay.kill();
    rmSync(temp, { recursive: true, force: true });
  };

  let a;
  let b;
  try {
    // Wait for the relay to accept connections.
    const deadline = Date.now() + 8000;
    while (!relayOut.includes("listening on") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(relayOut.includes("listening on"), `relay did not start: ${relayOut} ${relayErr}`);

    const relayUrl = `ws://127.0.0.1:${port}/ws`;
    a = startChild([...NODE_ARGS, "scripts/peer-host-probe.ts"], {
      PI_DESKTOP_USER_DATA: path.join(rootA, "desktop"),
      PEER_PROBE_CONFIG: JSON.stringify({
        relayUrl,
        hostId: "host-a",
        name: "PC-A",
        e2eePublicKey: aKeys.publicKey,
        e2eePrivateKey: aKeys.privateKey,
        peer: {
          peers: [{ hostId: "host-b", e2eePublicKey: bKeys.publicKey }],
          roots: [rootA],
          // A knows the shared project (so incoming mirrors pass its guard)
          // but owns no sessions of its own.
          sessionHistory: { projects: [{ id: "proj:shared", shared: true }], sessions: [] },
        },
      }),
    });
    const readyA = await a.next();
    assert.equal(readyA.event, "ready");
    assert.equal(readyA.peerPlane, true);

    // 1. Unpaired hosts: host B is still offline, so the relay has no binder
    //    to route through, the frame never lands, and the caller times out.
    //    This is the gate, not an accident. (With both hosts online the relay
    //    instead closes an unpaired same-role sender; server/test/peer.test.ts
    //    covers that policy.)
    const before = await a.send(`read host-b ${fileB} 2500`, 6000);
    assert.equal(before.event, "command-error");
    assert.match(before.message, /timeout/i);

    // 2. Bring B online, then pair A→B with a one-time token issued by A and
    //    consumed by B.
    b = startChild([...NODE_ARGS, "scripts/peer-host-probe.ts"], {
      PI_DESKTOP_USER_DATA: path.join(rootB, "desktop"),
      PEER_PROBE_CONFIG: JSON.stringify({
        relayUrl,
        hostId: "host-b",
        name: "PC-B",
        e2eePublicKey: bKeys.publicKey,
        e2eePrivateKey: bKeys.privateKey,
        peer: {
          peers: [{ hostId: "host-a", e2eePublicKey: aKeys.publicKey }],
          roots: [rootB],
          sessionHistory: {
            projects: [{ id: "proj:shared", shared: true }, { id: "proj:private" }],
            sessions: [
              {
                id: "s1",
                projectId: "proj:shared",
                name: "Remote work",
                created: "2026-01-01T00:00:00Z",
                modified: "2026-01-02T00:00:00Z",
                messageCount: 2,
                firstMessage: "build feature",
                messages: [
                  { role: "user", content: "build feature" },
                  { role: "assistant", content: [{ type: "text", text: "done" }] },
                ],
              },
              {
                id: "s2",
                projectId: "proj:private",
                created: "2026-01-01T00:00:00Z",
                modified: "2026-01-02T00:00:00Z",
                messageCount: 1,
                firstMessage: "secret",
                messages: [{ role: "user", content: "secret" }],
              },
            ],
          },
        },
      }),
    });
    const readyB = await b.next();
    assert.equal(readyB.event, "ready");
    assert.equal(readyB.peerPlane, true);

    const created = await a.send("pair-create");
    assert.equal(created.event, "pair-create", JSON.stringify(created));
    const token = created.result?.token;
    assert.equal(typeof token, "string");
    assert.ok(token.length > 0);
    const submitted = await b.send(`pair-submit ${token}`);
    assert.equal(submitted.event, "pair-submit");
    assert.equal(submitted.result.ok, true);
    assert.equal(submitted.result.peerHostId, "host-a");

    // 3. A reads B, B reads A — both directions over sealed frames.
    const readB = await a.send(`read host-b ${fileB}`);
    assert.equal(readB.event, "read");
    assert.equal(readB.ok, true, JSON.stringify(readB));
    assert.equal(readB.result.content, "print('backend')\n");
    const readA = await b.send(`read host-a ${fileA}`);
    assert.equal(readA.event, "read");
    assert.equal(readA.ok, true, JSON.stringify(readA));
    assert.equal(readA.result.content, "export const where = 'frontend';\n");

    // 4. The search surface travels too: grep + list on the remote root.
    const grepB = await a.send(`grep host-b ${rootB} backend`);
    assert.equal(grepB.event, "grep");
    assert.equal(grepB.ok, true, JSON.stringify(grepB));
    assert.equal(grepB.result.matches.length, 1);
    assert.equal(grepB.result.matches[0].line, 1);
    const listB = await a.send(`ls host-b ${rootB}`);
    assert.equal(listB.event, "ls");
    assert.equal(listB.ok, true, JSON.stringify(listB));
    assert.ok(listB.result.entries.some((entry) => entry.name === "backend.py"));

    // 5. The exposure is the declared root only; a sibling file is refused.
    const denied = await a.send(`read host-b ${outside}`);
    assert.equal(denied.event, "read");
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, "PEER_OUTSIDE_ROOT");

    // 6. Both sides see each other as a live peer, per relay bookkeeping.
    const peersA = await a.send("peers");
    assert.deepEqual(peersA.hosts, ["host-b"]);
    const peersB = await b.send("peers");
    assert.deepEqual(peersB.hosts, ["host-a"]);

    // 7. M2: a real write lands on the other machine's disk.
    const written = path.join(rootB, "from-a.txt");
    const body = "written by host-a\n";
    const writeResult = await a.send(`write host-b ${written} ${Buffer.from(body).toString("base64")}`);
    assert.equal(writeResult.event, "write");
    assert.equal(writeResult.ok, true, JSON.stringify(writeResult));
    assert.equal(writeResult.result.created, true);
    assert.equal(readFileSync(written, "utf8"), body);

    // 8. M2: a real command runs on B. Remote shell asks for approval first;
    //    the ticket is issued by B and must be presented verbatim.
    const shellName = process.platform === "win32" ? "powershell" : "bash";
    const command = process.platform === "win32" ? "Write-Output peer-shell-ok" : "echo peer-shell-ok";
    const challenged = await a.send(`shell host-b ${shellName} ${rootB} ${command}`, 20000);
    assert.equal(challenged.event, "shell");
    assert.equal(challenged.ok, false);
    assert.equal(challenged.error.code, "PEER_APPROVAL_REQUIRED");
    const ticket = challenged.error.detail?.ticket;
    assert.equal(typeof ticket, "string");
    const approvedProbe = await a.send(`approve ${ticket}`);
    assert.equal(approvedProbe.event, "approve");
    const shellResult = await a.send(`shell host-b ${shellName} ${rootB} ${command}`, 20000);
    assert.equal(shellResult.event, "shell");
    assert.equal(shellResult.ok, true, JSON.stringify(shellResult));
    assert.match(shellResult.result.stdout, /peer-shell-ok/);
    assert.equal(shellResult.result.exitCode, 0);
    assert.equal(shellResult.result.cwd, rootB);

    // 9. M2: the machine that ran the work kept an audit trail.
    const audit = await a.send("audit host-b 5");
    assert.equal(audit.event, "audit");
    assert.equal(audit.ok, true, JSON.stringify(audit));
    const methods = audit.result.entries.map((entry) => entry.method);
    assert.ok(methods.includes("peer.shell.exec"), `audit missing shell: ${JSON.stringify(methods)}`);
    assert.ok(methods.includes("peer.fs.write"), `audit missing write: ${JSON.stringify(methods)}`);
    assert.ok(
      audit.result.entries.some((entry) => entry.method === "peer.shell.exec" && entry.outcome === "ok"),
      "approved shell must be recorded as ok",
    );

    // 10. P1-b: remote Git status + diff travel over the sealed link.
    const statusB = await a.send(`git-status host-b ${repoB}`);
    assert.equal(statusB.event, "git-status");
    assert.equal(statusB.ok, true, JSON.stringify(statusB));
    assert.equal(statusB.result.isGit, true);
    assert.ok(
      statusB.result.entries.some((entry) => entry.path === "tracked.txt"),
      `modified file listed: ${JSON.stringify(statusB.result.entries)}`,
    );
    const diffB = await a.send(`git-diff host-b ${trackedB}`);
    assert.equal(diffB.event, "git-diff");
    assert.equal(diffB.ok, true, JSON.stringify(diffB));
    assert.equal(diffB.result.oldContent, "line one\n");
    assert.equal(diffB.result.newContent, "line one\nline two\n");

    // 11. P1-b: binary reads reassemble across chunks without utf8 loss.
    const chunk1 = await a.send(`read-binary host-b ${binB} 0 4`);
    assert.equal(chunk1.ok, true, JSON.stringify(chunk1));
    assert.equal(chunk1.result.eof, false);
    const chunk2 = await a.send(`read-binary host-b ${binB} 4 5`);
    assert.equal(chunk2.ok, true, JSON.stringify(chunk2));
    assert.equal(chunk2.result.eof, true);
    const reassembled = Buffer.concat([
      Buffer.from(chunk1.result.base64, "base64"),
      Buffer.from(chunk2.result.base64, "base64"),
    ]);
    assert.deepEqual(reassembled, binBody);

    // 12. P2: read-only session history crosses only for shared projects.
    const listShared = await a.send("session-list host-b proj:shared");
    assert.equal(listShared.ok, true, JSON.stringify(listShared));
    assert.deepEqual(
      listShared.result.sessions.map((session) => session.id),
      ["s1"],
    );
    const listPrivate = await a.send("session-list host-b proj:private");
    assert.equal(listPrivate.ok, false, "private project history must be refused");
    const ctx = await a.send("session-context host-b s1");
    assert.equal(ctx.ok, true, JSON.stringify(ctx));
    assert.equal(ctx.result.messages[0].text, "build feature");
    assert.equal(ctx.result.messages[1].text, "done");
    const ctxPrivate = await a.send("session-context host-b s2");
    assert.equal(ctxPrivate.ok, false, "private session history must be refused");
    const summary = await a.send("session-summary host-b s1");
    assert.equal(summary.ok, true, JSON.stringify(summary));
    assert.ok(summary.result.summary.includes("build feature"));

    // 13. P3-1: mirror replicas cross as append-only chunks; private stays out.
    const mirrorList = await a.send("mirror-list host-b");
    assert.equal(mirrorList.ok, true, JSON.stringify(mirrorList));
    assert.deepEqual(
      mirrorList.result.sessions.map((session) => session.sessionId),
      ["s1"],
      "private sessions never mirror",
    );
    const pull1 = await a.send("mirror-pull host-b s1 0 20");
    assert.equal(pull1.ok, true, JSON.stringify(pull1));
    assert.equal(pull1.result.headerId, "s1");
    assert.equal(pull1.result.eof, false);
    const pullPrivate = await a.send("mirror-pull host-b s2 0 20");
    assert.equal(pullPrivate.ok, false, "private session bytes must be refused");
    const reconciled = await a.send("mirror-reconcile", 20000);
    assert.equal(reconciled.event, "mirror-reconcile");
    assert.deepEqual(
      reconciled.sessions.map((session) => session.sessionId),
      ["s1"],
    );
    assert.equal(reconciled.sessions[0].state, "synced");
    const originBody =
      [
        JSON.stringify({ type: "session", id: "s1", cwd: "/", version: 3 }),
        JSON.stringify({ role: "user", content: "build feature" }),
        JSON.stringify({ role: "assistant", content: [{ type: "text", text: "done" }] }),
      ].join("\n") + "\n";
    const cat = await a.send("mirror-cat s1");
    assert.equal(cat.ok, true, JSON.stringify(cat));
    assert.equal(cat.content, originBody, "replica is byte-identical to the origin");
    // Push path: B appends + announces; A pulls only the delta.
    const appendLine = `${JSON.stringify({ role: "user", content: "next step" })}\n`;
    const appended = await b.send(`mirror-append s1 ${Buffer.from(appendLine).toString("base64")}`);
    assert.equal(appended.ok, true, JSON.stringify(appended));
    const announced = await b.send("mirror-announce host-a s1");
    assert.equal(announced.ok, true, JSON.stringify(announced));
    let grown;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const snap = await a.send("mirror-snapshot");
      grown = snap.sessions.find((session) => session.sessionId === "s1");
      if (grown && grown.state === "synced" && grown.size > reconciled.sessions[0].size) break;
    }
    assert.ok(grown && grown.size > reconciled.sessions[0].size, "push triggered a delta pull");
    const cat2 = await a.send("mirror-cat s1");
    assert.equal(cat2.content, originBody + appendLine, "delta appended without rewriting");

    // 14. P3-2: single-writer lease — mutual exclusion, out-of-band audit line, release relay.
    const bAcq = await b.send("writer-acquire s1");
    assert.equal(bAcq.event, "writer-acquire");
    assert.equal(bAcq.result.granted, true, JSON.stringify(bAcq));
    const aBusy = await a.send("writer-acquire s1");
    assert.equal(aBusy.result.granted, false, "the other host is refused while B holds");
    assert.equal(aBusy.result.reason, "busy");
    assert.equal(aBusy.result.currentWriter.hostId, "host-b");
    const auditCat = await b.send("audit-cat");
    assert.equal(auditCat.ok, true, JSON.stringify(auditCat));
    assert.ok(auditCat.content.includes('"type":"desktop/writer"'), "writer audit line recorded out-of-band");
    const originCat = await b.send("origin-cat s1");
    assert.equal(originCat.ok, true, JSON.stringify(originCat));
    assert.ok(!originCat.content.includes('"type":"desktop/writer"'), "session transcript stays free of audit lines");
    // Append a real turn while B holds; release relays permission and A catches up before acquiring.
    const leasedTurn = `${JSON.stringify({ role: "assistant", content: [{ type: "text", text: "from writer B" }] })}\n`;
    const leasedAppended = await b.send(`mirror-append s1 ${Buffer.from(leasedTurn).toString("base64")}`);
    assert.equal(leasedAppended.ok, true, JSON.stringify(leasedAppended));
    const bRel = await b.send("writer-release s1");
    assert.equal(bRel.result.ok, true);
    const aAcq = await a.send("writer-acquire s1", 20000);
    assert.equal(aAcq.result.granted, true, JSON.stringify(aAcq));
    const aState = await a.send("writer-state s1");
    assert.equal(aState.result.held, true);
    assert.equal(aState.result.writer.hostId, "host-a");
    await a.send("writer-release s1");
  } finally {
    await stopAll();
  }

  t.diagnostic(`relay=${relayOut.trim()} stderr=${relayErr.trim()}`);
});
