import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./file-types.ts");
}

test("detects image, audio, and document preview paths", async () => {
  const { getAudioMime, getDocumentMime, getImageMime, isAudioPath, isDocumentPreviewPath, isImagePath } =
    await loadSubject();

  assert.equal(getImageMime("/tmp/screenshot.PNG"), "image/png");
  assert.equal(getAudioMime("C:\\Users\\me\\voice.OPUS"), "audio/ogg");
  assert.equal(
    getDocumentMime("/tmp/report.docx"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assert.equal(isImagePath("/tmp/screenshot.PNG"), true);
  assert.equal(isAudioPath("C:\\Users\\me\\voice.OPUS"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.pdf"), true);
  assert.equal(isDocumentPreviewPath("/tmp/report.txt"), false);
});

test("extracts extensions from mixed path styles", async () => {
  const { documentPreviewKind, getFileExt } = await loadSubject();

  assert.equal(getFileExt("/tmp/archive.tar.gz"), "gz");
  assert.equal(getFileExt("C:\\Users\\me\\photo.AVIF"), "avif");
  assert.equal(getFileExt("\\\\server\\share\\nested.name\\manual.DOCX"), "docx");
  assert.equal(getFileExt(".env.local"), "local");
  assert.equal(documentPreviewKind("/tmp/manual.PDF"), "pdf");
  assert.equal(documentPreviewKind("/tmp/manual.md"), null);
});

test("does not invent extensions for bare names, dotfiles, trailing dots, or directories", async () => {
  const { getFileExt, getImageMime, isImagePath } = await loadSubject();

  for (const filePath of ["png", "/tmp/png", ".png", "/tmp/.env", "file.", "C:\\tmp\\photo.", "/tmp/"]) {
    assert.equal(getFileExt(filePath), "", filePath);
  }
  assert.equal(getImageMime("png"), null);
  assert.equal(isImagePath("png"), false);
  assert.equal(getImageMime(".png"), null);
  assert.equal(isImagePath("/tmp/actual.png"), true);
});

test("classifies known non-previewable binaries without blocking previewable payloads", async () => {
  const { BINARY_FILE_EXTENSIONS, FILE_PREVIEW_MAX_BYTES, isBinaryExtension, isBinaryFilePath } = await loadSubject();

  assert.equal(FILE_PREVIEW_MAX_BYTES, 20 * 1024 * 1024);

  for (const ext of [
    "apk",
    "aab",
    "ipa",
    "zip",
    "tar",
    "tgz",
    "gz",
    "bz2",
    "xz",
    "7z",
    "rar",
    "jar",
    "war",
    "class",
    "exe",
    "dll",
    "sys",
    "so",
    "dylib",
    "bin",
    "wasm",
    "o",
    "obj",
    "a",
    "lib",
    "dmg",
    "pkg",
    "msi",
    "deb",
    "rpm",
    "iso",
    "img",
    "sqlite",
    "sqlite3",
    "db",
    "jks",
    "keystore",
    "p12",
    "pfx",
    "woff",
    "woff2",
    "ttf",
    "otf",
    "eot",
    "pyc",
    "pyo",
  ]) {
    assert.equal(BINARY_FILE_EXTENSIONS.has(ext), true, ext);
    assert.equal(isBinaryExtension(ext), true, ext);
  }

  // Previewable payloads must never be treated as opaque binaries.
  for (const filePath of [
    "/tmp/shot.png",
    "C:\\tmp\\clip.mp3",
    "/tmp/report.pdf",
    "/tmp/report.docx",
    "/tmp/logo.svg",
    "/tmp/app.ts",
    "/tmp/readme.md",
    "/tmp/notes.txt",
    "/tmp/data.json",
    "/tmp/Dockerfile",
  ]) {
    assert.equal(isBinaryFilePath(filePath), false, filePath);
  }
  assert.equal(isBinaryFilePath("C:\\build\\app-release.APK"), true);
  assert.equal(isBinaryExtension(".Zip"), true);
});

test("sniffs NUL bytes in the leading sample and exempts UTF-16 text", async () => {
  const { BINARY_SNIFF_MAX_BYTES, isLikelyBinaryBuffer } = await loadSubject();

  assert.equal(isLikelyBinaryBuffer(new Uint8Array()), false);
  assert.equal(isLikelyBinaryBuffer(Buffer.from("plain utf8 text\n")), false);
  assert.equal(isLikelyBinaryBuffer(Buffer.from([0x50, 0x4b, 0x00, 0x04])), true);
  // NUL bytes past the sniffing window do not count.
  assert.equal(BINARY_SNIFF_MAX_BYTES, 4096);
  const beyond = Buffer.alloc(BINARY_SNIFF_MAX_BYTES + 16, 0x41);
  beyond[BINARY_SNIFF_MAX_BYTES + 4] = 0x00;
  assert.equal(isLikelyBinaryBuffer(beyond), false);
  // UTF-16 text uses NUL bytes for the high/low byte, so a BOM exempts it.
  assert.equal(isLikelyBinaryBuffer(Buffer.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00])), false);
  assert.equal(isLikelyBinaryBuffer(Buffer.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69])), false);
});
