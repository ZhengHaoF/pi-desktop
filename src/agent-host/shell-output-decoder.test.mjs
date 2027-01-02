import assert from "node:assert/strict";
import test from "node:test";
import { createShellOutputDecoder, decodeShellOutput } from "./shell-output-decoder.ts";

function pushAll(decoder, chunks) {
  return Buffer.concat([...chunks.map((chunk) => decoder.push(chunk)), decoder.flush()]);
}

function fakeOperations(emit, failure) {
  return {
    async exec(_command, _cwd, options) {
      emit(options.onData);
      if (failure) throw failure;
      return { exitCode: 0 };
    },
  };
}

const GBK_WARNING = Buffer.concat([Buffer.from("warning C4018: "), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a])]);

test("keeps valid UTF-8 bytes unchanged, including every two-chunk split", () => {
  const text = "warning C4018: 中文 ✓ — done\n";
  const bytes = Buffer.from(text, "utf8");
  assert.deepEqual(pushAll(createShellOutputDecoder("win32"), [bytes]), bytes);
  const withBom = Buffer.from("\uFEFFwarning\n", "utf8");
  assert.deepEqual(pushAll(createShellOutputDecoder("win32"), [withBom]), withBom);
  for (let split = 0; split <= bytes.length; split++) {
    const output = pushAll(createShellOutputDecoder("win32"), [bytes.subarray(0, split), bytes.subarray(split)]);
    assert.deepEqual(output, bytes, `split at byte ${split}`);
  }
});

test("decodes GBK/CP936 bytes to UTF-8", () => {
  assert.equal(pushAll(createShellOutputDecoder("win32"), [GBK_WARNING]).toString("utf8"), "warning C4018: 中文\n");
});

test("decodes GBK split across chunk boundaries, including between two GBK bytes", () => {
  const output = pushAll(
    createShellOutputDecoder("win32"),
    [...GBK_WARNING].map((byte) => Buffer.from([byte])),
  );
  assert.equal(output.toString("utf8"), "warning C4018: 中文\n");
});

test("decodes mixed GBK and UTF-8 lines without latching to GBK", () => {
  const utf8Line = Buffer.from("编译完成\n", "utf8");
  const cases = [
    { bytes: Buffer.concat([GBK_WARNING, utf8Line]), expected: "warning C4018: 中文\n编译完成\n" },
    { bytes: Buffer.concat([utf8Line, GBK_WARNING]), expected: "编译完成\nwarning C4018: 中文\n" },
  ];
  for (const { bytes, expected } of cases) {
    assert.equal(pushAll(createShellOutputDecoder("win32"), [bytes]).toString("utf8"), expected, "single chunk");
    for (let split = 0; split <= bytes.length; split++) {
      const output = pushAll(createShellOutputDecoder("win32"), [bytes.subarray(0, split), bytes.subarray(split)]);
      assert.equal(output.toString("utf8"), expected, `split at byte ${split}`);
    }
  }
});

test("decodes GBK after an ASCII-only prefix that was already emitted", () => {
  const decoder = createShellOutputDecoder("win32");
  const first = decoder.push(Buffer.from("warning C4018: "));
  const second = Buffer.concat([
    decoder.push(Buffer.from([0xd6])),
    decoder.push(Buffer.from([0xd0, 0xce, 0xc4])),
    decoder.flush(),
  ]);
  assert.equal(first.toString("utf8"), "warning C4018: ");
  assert.equal(second.toString("utf8"), "中文");
});

test("flushes a truncated trailing sequence instead of dropping it", () => {
  const decoder = createShellOutputDecoder("win32");
  assert.equal(decoder.push(Buffer.from([0xd6])).length, 0);
  assert.equal(decoder.flush().toString("utf8"), "\uFFFD");
});

test("passes raw bytes through on non-win32 platforms", () => {
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
  for (const platform of ["linux", "darwin"]) {
    const decoder = createShellOutputDecoder(platform);
    const chunk = gbk.subarray(0, 2);
    assert.equal(decoder.push(chunk), chunk, `${platform} must not copy or transcode`);
    assert.equal(decoder.push(gbk.subarray(2)).toString("utf8"), "\uFFFD\uFFFD");
    assert.equal(decoder.flush().length, 0);
  }
});

test("wraps Bash operations so the SDK only receives UTF-8 chunks", async () => {
  let text = "";
  const operations = decodeShellOutput(
    fakeOperations((onData) => onData(GBK_WARNING)),
    "win32",
  );
  await operations.exec("cl.exe /c app.c", "/workspace", {
    onData: (chunk) => {
      text += chunk.toString("utf8");
    },
  });
  assert.equal(text, "warning C4018: 中文\n");
});

test("wraps Bash operations with split chunks and flushes before a failure propagates", async () => {
  const failure = new Error("timeout:5");
  let text = "";
  const operations = decodeShellOutput(
    fakeOperations((onData) => {
      onData(Buffer.from("warning: "));
      onData(Buffer.from([0xd6, 0xd0]));
      onData(Buffer.from([0xce]));
      onData(Buffer.from([0xc4]));
    }, failure),
    "win32",
  );
  await assert.rejects(
    operations.exec("cl.exe /c app.c", "/workspace", {
      onData: (chunk) => {
        text += chunk.toString("utf8");
      },
    }),
    failure,
  );
  assert.equal(text, "warning: 中文");
});

test("wraps Bash operations without transcoding on non-win32 platforms", async () => {
  const chunks = [Buffer.from([0xd6, 0xd0]), Buffer.from([0xce, 0xc4])];
  const received = [];
  const operations = decodeShellOutput(
    fakeOperations((onData) => chunks.forEach(onData)),
    "linux",
  );
  await operations.exec("printf", "/workspace", {
    onData: (chunk) => {
      received.push(chunk);
    },
  });
  assert.deepEqual(received, chunks);
});
