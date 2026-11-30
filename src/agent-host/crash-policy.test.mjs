import assert from "node:assert/strict";
import test from "node:test";
import { classifyUncaughtError } from "./crash-policy.ts";

function socketError(code) {
  const error = new Error(`read ${code}`);
  error.code = code;
  error.stack = [
    `Error: read ${code}`,
    "    at tryReadStart (node:net:776:20)",
    "    at Socket._read (node:net:791:5)",
    "    at Readable.read (node:internal/streams/readable:741:12)",
    "    at new Socket (node:net:501:12)",
    "    at createSocket (node:internal/child_process:337:14)",
    "    at ChildProcess.spawn (node:child_process:475:23)",
    "    at execFile (node:child_process:349:17)",
  ].join("\n");
  return error;
}

test("child-process pipe errno from the socket layer keeps the Host alive", () => {
  assert.equal(classifyUncaughtError(socketError("ENOTCONN")), "continue");
  assert.equal(classifyUncaughtError(socketError("ECONNRESET")), "continue");
});

test("same errno from application frames still exits", () => {
  const error = new Error("read ENOTCONN");
  error.code = "ENOTCONN";
  error.stack = "Error: read ENOTCONN\n    at RpcServer.handle (app/rpc.ts:12:9)";
  assert.equal(classifyUncaughtError(error), "exit");
});

test("non-I/O throw types always exit", () => {
  assert.equal(classifyUncaughtError(new TypeError("cannot read properties of undefined")), "exit");
  assert.equal(classifyUncaughtError("string payload"), "exit");
  assert.equal(classifyUncaughtError(null), "exit");
});
