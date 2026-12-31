export const TEXT_PREVIEW_MAX_BYTES = 256 * 1024;
export const IMAGE_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
export const DOCX_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
export const FILE_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** Above this size a file is not previewed at all (0 content bytes are read). */
export const FILE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
/** Leading bytes inspected when deciding whether an unknown file is binary. */
export const BINARY_SNIFF_MAX_BYTES = 4096;

export type DocumentPreviewKind = "pdf" | "docx";

export const IMAGE_EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
};

export const AUDIO_EXT_TO_MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  weba: "audio/webm",
  webm: "audio/webm",
};

export const DOCUMENT_EXT_TO_MIME: Record<DocumentPreviewKind, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/**
 * Non-previewable binary extensions. Previewable payloads that happen to be
 * containers (`.docx`, `.pdf`, images, audio, `.svg`, plain text) are absent on
 * purpose: their preview routes decode the bytes themselves.
 */
export const BINARY_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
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
]);

function getBaseName(filePath: string): string {
  return filePath.replace(/\\/g, "/").split("/").pop() ?? "";
}

export function getFileExt(filePath: string): string {
  const baseName = getBaseName(filePath).toLowerCase();
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) return "";
  return baseName.slice(dotIndex + 1);
}

export function getImageMime(filePath: string): string | null {
  return IMAGE_EXT_TO_MIME[getFileExt(filePath)] ?? null;
}

export function getAudioMime(filePath: string): string | null {
  return AUDIO_EXT_TO_MIME[getFileExt(filePath)] ?? null;
}

export function getDocumentMime(filePath: string): string | null {
  return DOCUMENT_EXT_TO_MIME[getFileExt(filePath) as DocumentPreviewKind] ?? null;
}

export function documentPreviewKind(filePath: string): DocumentPreviewKind | null {
  const ext = getFileExt(filePath);
  if (ext === "pdf" || ext === "docx") return ext;
  return null;
}

export function isImagePath(filePath: string): boolean {
  return getImageMime(filePath) !== null;
}

export function isAudioPath(filePath: string): boolean {
  return getAudioMime(filePath) !== null;
}

export function isDocumentPreviewPath(filePath: string): boolean {
  return documentPreviewKind(filePath) !== null;
}

/** `ext` may be given with or without the leading dot. */
export function isBinaryExtension(ext: string): boolean {
  return BINARY_FILE_EXTENSIONS.has(ext.replace(/^\./, "").toLowerCase());
}

export function isBinaryFilePath(filePath: string): boolean {
  return isBinaryExtension(getFileExt(filePath));
}

/**
 * Cheap binary sniffing for unknown extensions: a NUL byte inside the leading
 * sample means the payload is not UTF-8 text. UTF-16 text is exempt because it
 * uses NUL bytes as ordinary high/low bytes.
 */
export function isLikelyBinaryBuffer(buf: Uint8Array): boolean {
  const sample = buf.subarray(0, BINARY_SNIFF_MAX_BYTES);
  if (sample.length === 0) return false;
  if (sample.length >= 2) {
    const isUtf16Le = sample[0] === 0xff && sample[1] === 0xfe;
    const isUtf16Be = sample[0] === 0xfe && sample[1] === 0xff;
    if (isUtf16Le || isUtf16Be) return false;
  }
  return sample.includes(0x00);
}
