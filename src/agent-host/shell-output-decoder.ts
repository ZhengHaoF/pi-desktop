import { TextDecoder } from "node:util";
import type { BashOperations } from "@earendil-works/pi-coding-agent";

/**
 * Native Windows diagnostics are localized: MSVC `cl.exe` on a Chinese Windows prints GBK/CP936
 * bytes. The SDK Bash backend passes raw `Buffer`s straight from the child pipes, decodes them as
 * UTF-8 for display and writes them unchanged to `pi-bash-*.log`, so those bytes become U+FFFD.
 * Transcode the stream to UTF-8 before it reaches the SDK, keeping valid UTF-8 untouched.
 */
export interface ShellOutputDecoder {
  /** Transcode one stream chunk; returns UTF-8 bytes (empty when the chunk only completes a sequence). */
  push(chunk: Buffer): Buffer;
  /** Flush a sequence left incomplete by the end of the stream. */
  flush(): Buffer;
}

/** Decode strictly, or report that the bytes are not complete valid UTF-8. */
function decodeUtf8Strict(bytes: Buffer): string | undefined {
  try {
    // Keep a BOM in the chunk: the SDK's own stream decoder still strips a stream-leading one.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function isAsciiOnly(bytes: Buffer): boolean {
  for (const byte of bytes) {
    if (byte >= 0x80) return false;
  }
  return true;
}

/**
 * Length of a UTF-8 sequence that starts inside the buffer but is not complete yet.
 * The caller holds those bytes back so the next chunk can complete them.
 */
function incompleteUtf8TailLength(bytes: Buffer): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back];
    if ((byte & 0xc0) === 0x80) continue;
    if (byte < 0x80) return 0;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
    return length > back ? back : 0;
  }
  return 0;
}

function createGbkDecoder(): TextDecoder | undefined {
  try {
    return new TextDecoder("gbk");
  } catch {
    // A Node build without full ICU cannot decode GBK; keep UTF-8 replacement behavior instead.
    return undefined;
  }
}

/**
 * Create a streaming decoder for Bash output. Only Windows shells can emit non-UTF-8 bytes,
 * so every other platform passes chunks through untouched. Encoding is decided per line:
 * one Bash call can run `cl.exe` (GBK stderr) and then echo UTF-8 text, so a decode mode
 * must not latch for the rest of the command. 0x0A is never a GBK trail byte, which makes
 * every newline a safe place to finish a GBK line and start deciding again.
 */
export function createShellOutputDecoder(platform: string = process.platform): ShellOutputDecoder {
  if (platform !== "win32") {
    return { push: (chunk) => chunk, flush: () => Buffer.alloc(0) };
  }

  let encoding: "undecided" | "utf8" | "gbk" = "undecided";
  let pending = Buffer.alloc(0);
  const gbk = createGbkDecoder();
  const fallbackUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });
  const flushUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

  const decodeGbk = (bytes?: Buffer): string => {
    if (gbk) return bytes ? gbk.decode(bytes, { stream: true }) : gbk.decode();
    return bytes ? fallbackUtf8.decode(bytes, { stream: true }) : fallbackUtf8.decode();
  };

  const toBuffer = (text: string): Buffer => (text.length === 0 ? Buffer.alloc(0) : Buffer.from(text, "utf8"));

  // A line ends at 0x0A in both encodings, so it can be decoded from a clean state.
  const decodeLine = (line: Buffer): Buffer => {
    const text = decodeUtf8Strict(line);
    return toBuffer(text ?? decodeGbk(line));
  };

  return {
    push(chunk) {
      if (chunk.length === 0) return chunk;
      // Plain ASCII is identical in both encodings; keep it streaming without a decode round trip.
      if (encoding !== "gbk" && pending.length === 0 && isAsciiOnly(chunk)) return chunk;

      const out: Buffer[] = [];
      let bytes = chunk;
      if (encoding === "gbk") {
        const newline = bytes.indexOf(0x0a);
        if (newline === -1) return toBuffer(decodeGbk(bytes));
        // No GBK character can straddle the newline: finish the GBK line, then decide afresh.
        out.push(toBuffer(decodeGbk(bytes.subarray(0, newline + 1))));
        encoding = "undecided";
        bytes = bytes.subarray(newline + 1);
      }
      if (pending.length > 0) {
        bytes = Buffer.concat([pending, bytes]);
        pending = Buffer.alloc(0);
      }

      let start = 0;
      for (let newline = bytes.indexOf(0x0a); newline !== -1; newline = bytes.indexOf(0x0a, start)) {
        out.push(decodeLine(bytes.subarray(start, newline + 1)));
        encoding = "undecided";
        start = newline + 1;
      }

      if (start < bytes.length) {
        const rest = bytes.subarray(start);
        const tail = incompleteUtf8TailLength(rest);
        const head = rest.subarray(0, rest.length - tail);

        // Plain ASCII is identical in both encodings, so emit it without deciding yet.
        if (encoding === "undecided" && isAsciiOnly(head)) {
          if (tail > 0) pending = Buffer.from(rest.subarray(head.length));
          out.push(toBuffer(head.toString("latin1")));
        } else {
          const text = decodeUtf8Strict(head);
          if (text !== undefined) {
            encoding = "utf8";
            if (tail > 0) pending = Buffer.from(rest.subarray(head.length));
            out.push(toBuffer(text));
          } else {
            // Not valid UTF-8: a Windows-native tool printed GBK/CP936. Decode the whole
            // held prefix as GBK so bytes buffered while undecided are not lost.
            encoding = "gbk";
            out.push(toBuffer(decodeGbk(rest)));
          }
        }
      }
      return out.length === 1 ? out[0] : Buffer.concat(out);
    },
    flush() {
      if (encoding === "gbk") return toBuffer(decodeGbk());
      if (pending.length === 0) return Buffer.alloc(0);
      const text = flushUtf8.decode(pending);
      pending = Buffer.alloc(0);
      return toBuffer(text);
    },
  };
}

/**
 * Wrap Bash operations so every chunk they report is valid UTF-8. The SDK decodes `onData`
 * chunks as UTF-8 and persists them to the full-output log, so transcoding here fixes both.
 */
export function decodeShellOutput(operations: BashOperations, platform: string = process.platform): BashOperations {
  return {
    async exec(command, cwd, options) {
      const decoder = createShellOutputDecoder(platform);
      const emit = (data: Buffer) => {
        if (data.length > 0) options.onData(data);
      };
      try {
        return await operations.exec(command, cwd, {
          ...options,
          onData: (chunk) => emit(decoder.push(chunk)),
        });
      } finally {
        // The SDK still accepts output while it handles a failed or timed-out command.
        emit(decoder.flush());
      }
    },
  };
}
