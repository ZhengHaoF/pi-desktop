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
import { spawn } from "node:child_process";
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
    await a.stop();
    await b.stop();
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
      PEER_PROBE_CONFIG: JSON.stringify({
        relayUrl,
        hostId: "host-a",
        name: "PC-A",
        e2eePublicKey: aKeys.publicKey,
        e2eePrivateKey: aKeys.privateKey,
        peer: { peers: [{ hostId: "host-b", e2eePublicKey: bKeys.publicKey }], roots: [rootA] },
      }),
    });
    b = startChild([...NODE_ARGS, "scripts/peer-host-probe.ts"], {
      PEER_PROBE_CONFIG: JSON.stringify({
        relayUrl,
        hostId: "host-b",
        name: "PC-B",
        e2eePublicKey: bKeys.publicKey,
        e2eePrivateKey: bKeys.privateKey,
        peer: { peers: [{ hostId: "host-a", e2eePublicKey: aKeys.publicKey }], roots: [rootB] },
      }),
    });

    const readyA = await a.next();
    const readyB = await b.next();
    assert.equal(readyA.event, "ready");
    assert.equal(readyB.event, "ready");
    assert.equal(readyA.peerPlane, true);
    assert.equal(readyB.peerPlane, true);

    // 1. Unpaired hosts: the relay has no binding, so the frame never lands
    //    and the caller times out. This is the gate, not an accident.
    const before = await a.send(`read host-b ${fileB} 2500`, 6000);
    assert.equal(before.event, "command-error");
    assert.match(before.message, /timeout/i);

    // 2. Pair A→B with a one-time token issued by A, consumed by B.
    const created = await a.send("pair-create");
    assert.equal(created.event, "pair-create");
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
  } finally {
    await stopAll();
  }

  t.diagnostic(`relay=${relayOut.trim()} stderr=${relayErr.trim()}`);
});
