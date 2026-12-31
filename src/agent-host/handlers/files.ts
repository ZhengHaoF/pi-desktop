import { closeSync, constants, existsSync, openSync, readSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { ApiHandler } from "../../contract/rpc";
import { RpcError } from "../../contract/types";
import {
  BINARY_SNIFF_MAX_BYTES,
  DOCX_PREVIEW_MAX_BYTES,
  FILE_DOWNLOAD_MAX_BYTES,
  FILE_PREVIEW_MAX_BYTES,
  IMAGE_PREVIEW_MAX_BYTES,
  TEXT_PREVIEW_MAX_BYTES,
  documentPreviewKind,
  getAudioMime,
  getDocumentMime,
  getImageMime,
  isBinaryFilePath,
  isLikelyBinaryBuffer,
} from "../../shared/file-types";
import { buildEntriesFromFiles, filterFileEntries } from "../../shared/file-fuzzy";
import { assertPathAllowed } from "../path-authorization";
import { readTextPreview } from "../text-preview";
import {
  FileSuggestionRequestError,
  IGNORED_NAMES,
  fileSuggestionService,
  normalizeFileSuggestionQuery,
} from "../file-suggestions";
import type { PeerRoutedResponse } from "../peer/peer-router";
import { PEER_MAX_BINARY_CHUNK_BYTES } from "../peer/policy";
import type { createFileWatchService } from "../file-watch";

interface PeerFilePort {
  selfHostId?: () => string;
  request?: (
    hostId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<PeerRoutedResponse>;
}

const REMOTE_INDEX_CACHE_TTL_MS = 45_000;
const REMOTE_INDEX_CACHE_MAX = 32;

function joinRemoteChild(dirPath: string, name: string): string {
  return dirPath.startsWith("/") ? path.posix.join(dirPath, name) : path.win32.join(dirPath, name);
}

function remoteRelativePosix(rootPath: string, candidate: string): string | null {
  const isPosix = rootPath.startsWith("/");
  const api = isPosix ? path.posix : path.win32;
  const normalizedRoot = isPosix ? rootPath : rootPath.toLowerCase();
  const normalizedCandidate = isPosix ? candidate : candidate.toLowerCase();
  const rel = api.relative(normalizedRoot, normalizedCandidate);
  if (!rel || rel === ".." || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel)) return null;
  // Recover original casing from candidate suffix when on Windows.
  const originalRel = isPosix ? rel : candidate.slice(candidate.length - rel.length);
  return originalRel.replace(/\\/g, "/").replace(/^\/+/, "");
}
function fileWatchLeaseKey(filePath: string, watchId?: string): string {
  if (typeof filePath !== "string" || !filePath)
    throw new RpcError({ code: "BAD_REQUEST", message: "Watch path is required" });
  // Keep path-only leases for existing callers until the compatibility adapter
  // is retired. Identified consumers cannot replace or stop those leases.
  if (watchId === undefined) return `files.watch:${filePath}`;
  if (typeof watchId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(watchId)) {
    throw new RpcError({ code: "BAD_REQUEST", message: "Invalid file watch ID" });
  }
  return `files.watch.id:${watchId}:${filePath}`;
}

const EXT_TO_LANGUAGE: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  cpp: "cpp",
  h: "c",
  hpp: "cpp",
  cs: "csharp",
  html: "html",
  htm: "html",
  css: "css",
  scss: "css",
  less: "css",
  json: "json",
  jsonl: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  xml: "xml",
  md: "markdown",
  mdx: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  sql: "sql",
  txt: "text",
};

function getLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === ".env" || base.startsWith(".env.")) return "bash";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  const ext = base.split(".").pop() ?? "";
  return EXT_TO_LANGUAGE[ext] ?? "text";
}

/**
 * Looks at the leading bytes only, so an unknown 1 GB binary still answers
 * instantly. A FIFO swapped in after authorization must not block `open`, so
 * POSIX opens non-blocking (same trick as the text preview reader). Any read
 * failure falls through to the text path, which reports the real error.
 */
function sniffsAsBinary(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
    const buffer = Buffer.allocUnsafe(BINARY_SNIFF_MAX_BYTES);
    const bytesRead = readSync(fd, buffer, 0, BINARY_SNIFF_MAX_BYTES, 0);
    return isLikelyBinaryBuffer(buffer.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

type FileHandlers = {
  list: NonNullable<ApiHandler["files.list"]>;
  read: NonNullable<ApiHandler["files.read"]>;
  download: NonNullable<ApiHandler["files.download"]>;
  meta: NonNullable<ApiHandler["files.meta"]>;
  preview: NonNullable<ApiHandler["files.preview"]>;
  index: NonNullable<ApiHandler["files.index"]>;
  startWatch: NonNullable<ApiHandler["files.watchStart"]>;
  stopWatch: NonNullable<ApiHandler["files.watchStop"]>;
};

export function createFileHandlers(
  fileWatch: Pick<ReturnType<typeof createFileWatchService>, "start" | "stop">,
  peer?: PeerFilePort,
) {
  const remoteIndexCache = new Map<string, { files: string[]; truncated: boolean; expiresAt: number }>();

  const resolveRemoteHost = (hostId: unknown): string | null => {
    if (typeof hostId !== "string" || !hostId.trim()) return null;
    const trimmed = hostId.trim();
    if (trimmed === peer?.selfHostId?.()) return null;
    if (!peer?.request) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Peer connection is not available" });
    }
    return trimmed;
  };

  const callPeer = async (
    hostId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> => {
    const response = await peer!.request!(hostId, method, params, timeoutMs);
    if (!response.ok) {
      const code = response.error?.code;
      throw new RpcError({
        code: code === "PEER_NOT_FOUND" ? "NOT_FOUND" : code === "PEER_OUTSIDE_ROOT" ? "FORBIDDEN" : "BAD_REQUEST",
        message: response.error?.message ?? `Remote ${method} failed`,
      });
    }
    return (response.result ?? {}) as Record<string, unknown>;
  };

  // Chunked transfers share one queue per peer: the relay rate-limits every
  // frame, so parallel downloads must not stack up against that budget.
  const remoteTransferQueues = new Map<string, Promise<void>>();
  const enqueueRemoteTransfer = <T>(hostId: string, task: () => Promise<T>): Promise<T> => {
    const previous = remoteTransferQueues.get(hostId) ?? Promise.resolve();
    const next = previous.then(task);
    remoteTransferQueues.set(
      hostId,
      next.then(
        () => {},
        () => {},
      ),
    );
    return next;
  };

  /** Pull one file through bounded binary chunks and re-encode as base64. */
  const readRemoteBinary = (hostId: string, filePath: string, size: number): Promise<string> =>
    enqueueRemoteTransfer(hostId, async () => {
      const chunks: Buffer[] = [];
      let offset = 0;
      while (offset < size) {
        const result = await callPeer(hostId, "peer.fs.readBinary", {
          path: filePath,
          offset,
          length: PEER_MAX_BINARY_CHUNK_BYTES,
        });
        const chunk = Buffer.from(typeof result.base64 === "string" ? result.base64 : "", "base64");
        if (chunk.length === 0) break;
        chunks.push(chunk);
        offset += chunk.length;
        if (result.eof === true) break;
      }
      return Buffer.concat(chunks).toString("base64");
    });

  return {
    list: async (params) => {
      const { path: dirPath, hostId } = params as { path: string; hostId?: string };
      const remote = resolveRemoteHost(hostId);
      if (remote) {
        const result = await callPeer(remote, "peer.fs.list", { path: dirPath, maxDepth: 1 });
        const rawEntries = Array.isArray(result.entries)
          ? (result.entries as Array<{ name?: unknown; type?: unknown; size?: unknown }>)
          : [];
        const entries: Array<{
          name: string;
          isDir: boolean;
          size: number;
          mtime: number;
          path: string;
          type: "file" | "directory";
        }> = [];
        for (const item of rawEntries) {
          if (typeof item.name !== "string") continue;
          const rel = item.name.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
          if (!rel || rel.includes("/") || IGNORED_NAMES.has(rel)) continue;
          if (item.type !== "directory" && item.type !== "file") continue;
          const isDir = item.type === "directory";
          entries.push({
            name: rel,
            path: joinRemoteChild(dirPath, rel),
            isDir,
            type: isDir ? "directory" : "file",
            size: typeof item.size === "number" ? item.size : 0,
            mtime: 0,
          });
        }
        entries.sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        return { entries };
      }
      await assertPathAllowed(dirPath);
      if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
        throw new RpcError({ code: "NOT_FOUND", message: "Directory not found" });
      }
      const names = readdirSync(dirPath);
      const entries: Array<{
        name: string;
        isDir: boolean;
        size: number;
        mtime: number;
        path: string;
        type: "file" | "directory";
      }> = [];
      for (const name of names) {
        if (IGNORED_NAMES.has(name)) continue;
        const full = path.join(dirPath, name);
        try {
          const st = statSync(full);
          const isDir = st.isDirectory();
          entries.push({
            name,
            path: full,
            isDir,
            type: isDir ? "directory" : "file",
            size: st.size,
            mtime: st.mtimeMs,
          });
        } catch {
          /* skip unreadable */
        }
      }
      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return { entries };
    },

    read: async (params) => {
      const {
        path: filePath,
        sourceSessionId,
        hostId,
      } = params as {
        path: string;
        sourceSessionId?: string;
        hostId?: string;
      };
      const remote = resolveRemoteHost(hostId);
      if (remote) {
        const imageMime = getImageMime(filePath);
        const audioMime = getAudioMime(filePath);
        const documentMime = getDocumentMime(filePath);
        const binaryMime = imageMime || audioMime || documentMime;
        if (binaryMime) {
          const limit = imageMime
            ? IMAGE_PREVIEW_MAX_BYTES
            : documentMime
              ? DOCX_PREVIEW_MAX_BYTES
              : FILE_DOWNLOAD_MAX_BYTES;
          const stat = await callPeer(remote, "peer.fs.stat", { path: filePath });
          if (stat.exists !== true) throw new RpcError({ code: "NOT_FOUND", message: "File not found" });
          const size = typeof stat.size === "number" ? stat.size : 0;
          if (size > limit) {
            return {
              content: "",
              encoding: "too_large" as const,
              mime: binaryMime,
              language: getLanguage(filePath),
              size,
              truncated: true,
            };
          }
          return {
            content: await readRemoteBinary(remote, filePath, size),
            encoding: "base64" as const,
            mime: binaryMime,
            language: getLanguage(filePath),
            size,
            truncated: false,
          };
        }
        const language = getLanguage(filePath);
        // Never pull content for oversized or binary files: the peer frame (and
        // the renderer) must not turn a 25 MB APK into garbled UTF-8 text.
        const stat = await callPeer(remote, "peer.fs.stat", { path: filePath });
        if (stat.exists !== true) throw new RpcError({ code: "NOT_FOUND", message: "File not found" });
        const remoteSize = typeof stat.size === "number" ? stat.size : 0;
        if (remoteSize > FILE_PREVIEW_MAX_BYTES) {
          return { content: "", encoding: "too_large" as const, language, size: remoteSize, truncated: true };
        }
        if (isBinaryFilePath(filePath)) {
          return { content: "", encoding: "binary" as const, language, size: remoteSize, truncated: false };
        }
        const result = await callPeer(remote, "peer.fs.read", { path: filePath });
        const size = typeof result.size === "number" ? result.size : remoteSize;
        if (result.truncated === true) {
          return {
            content: "",
            encoding: "too_large" as const,
            language,
            size,
            truncated: true,
          };
        }
        const content = typeof result.content === "string" ? result.content : "";
        if (content.includes("\u0000")) {
          return { content: "", encoding: "binary" as const, language, size, truncated: false };
        }
        return {
          content,
          encoding: "utf8" as const,
          language,
          size,
          truncated: false,
        };
      }
      await assertPathAllowed(filePath, sourceSessionId);
      const st = statSync(filePath);
      if (!st.isFile()) {
        throw new RpcError({ code: "BAD_REQUEST", message: "Not a file" });
      }

      const imageMime = getImageMime(filePath);
      const audioMime = getAudioMime(filePath);
      const documentMime = getDocumentMime(filePath);
      const binaryMime = imageMime || audioMime || documentMime;

      // ISSUE-004: binary as base64+mime; never UTF-8 corrupt
      if (binaryMime) {
        const limit = imageMime ? IMAGE_PREVIEW_MAX_BYTES : documentMime ? DOCX_PREVIEW_MAX_BYTES : 50 * 1024 * 1024;
        if (st.size > limit) {
          return {
            content: "",
            encoding: "too_large" as const,
            mime: binaryMime,
            language: getLanguage(filePath),
            size: st.size,
            truncated: true,
          };
        }
        return {
          content: readFileSync(filePath).toString("base64"),
          encoding: "base64" as const,
          mime: binaryMime,
          language: getLanguage(filePath),
          size: st.size,
          truncated: false,
        };
      }

      const language = getLanguage(filePath);
      // Guard before reading any content: a 25 MB APK would otherwise be decoded
      // as garbled UTF-8, and oversized text cannot be previewed meaningfully.
      if (st.size > FILE_PREVIEW_MAX_BYTES) {
        return { content: "", encoding: "too_large" as const, size: st.size, language, truncated: true };
      }
      if (isBinaryFilePath(filePath) || sniffsAsBinary(filePath)) {
        return { content: "", encoding: "binary" as const, size: st.size, language, truncated: false };
      }
      const preview = await readTextPreview(filePath, TEXT_PREVIEW_MAX_BYTES);
      return { ...preview, encoding: "utf8" as const, language };
    },

    download: async (params) => {
      const {
        path: filePath,
        sourceSessionId,
        hostId,
      } = params as {
        path: string;
        sourceSessionId?: string;
        hostId?: string;
      };
      const remote = resolveRemoteHost(hostId);
      if (remote) {
        const stat = await callPeer(remote, "peer.fs.stat", { path: filePath });
        if (stat.exists !== true) throw new RpcError({ code: "NOT_FOUND", message: "File not found" });
        const size = typeof stat.size === "number" ? stat.size : 0;
        if (size > FILE_DOWNLOAD_MAX_BYTES) {
          throw new RpcError({
            code: "RESULT_TOO_LARGE",
            message: `File exceeds the ${FILE_DOWNLOAD_MAX_BYTES / 1024 / 1024} MiB download limit`,
            detail: { size, maxBytes: FILE_DOWNLOAD_MAX_BYTES },
          });
        }
        return {
          base64: await readRemoteBinary(remote, filePath, size),
          size,
          mime:
            getImageMime(filePath) || getAudioMime(filePath) || getDocumentMime(filePath) || "application/octet-stream",
        };
      }
      await assertPathAllowed(filePath, sourceSessionId);
      const st = statSync(filePath);
      if (!st.isFile()) {
        throw new RpcError({ code: "BAD_REQUEST", message: "Not a file" });
      }
      if (st.size > FILE_DOWNLOAD_MAX_BYTES) {
        throw new RpcError({
          code: "RESULT_TOO_LARGE",
          message: `File exceeds the ${FILE_DOWNLOAD_MAX_BYTES / 1024 / 1024} MiB download limit`,
          detail: { size: st.size, maxBytes: FILE_DOWNLOAD_MAX_BYTES },
        });
      }
      return {
        base64: readFileSync(filePath).toString("base64"),
        size: st.size,
        mime:
          getImageMime(filePath) || getAudioMime(filePath) || getDocumentMime(filePath) || "application/octet-stream",
      };
    },

    meta: async (params) => {
      const {
        path: filePath,
        sourceSessionId,
        hostId,
      } = params as {
        path: string;
        sourceSessionId?: string;
        hostId?: string;
      };
      const remote = resolveRemoteHost(hostId);
      if (remote) {
        const result = await callPeer(remote, "peer.fs.stat", { path: filePath });
        if (result.exists !== true) throw new RpcError({ code: "NOT_FOUND", message: "File not found" });
        const imageMime = getImageMime(filePath);
        const audioMime = getAudioMime(filePath);
        const documentMime = getDocumentMime(filePath);
        return {
          size: typeof result.size === "number" ? result.size : 0,
          mtime: typeof result.mtimeMs === "number" ? result.mtimeMs : 0,
          language: getLanguage(filePath),
          kind: documentPreviewKind(filePath) ?? (imageMime ? "image" : "file"),
          mime: imageMime ?? audioMime ?? documentMime ?? "text/plain",
        };
      }
      await assertPathAllowed(filePath, sourceSessionId);
      const st = statSync(filePath);
      const imageMime = getImageMime(filePath);
      const audioMime = getAudioMime(filePath);
      const documentMime = getDocumentMime(filePath);
      return {
        size: st.size,
        mtime: st.mtimeMs,
        language: getLanguage(filePath),
        kind: documentPreviewKind(filePath) ?? (imageMime ? "image" : "file"),
        mime: imageMime ?? audioMime ?? documentMime ?? "text/plain",
      };
    },

    preview: async (params) => {
      const {
        path: filePath,
        sourceSessionId,
        hostId,
      } = params as {
        path: string;
        sourceSessionId?: string;
        hostId?: string;
      };
      const remote = resolveRemoteHost(hostId);
      if (remote) {
        const stat = await callPeer(remote, "peer.fs.stat", { path: filePath });
        if (stat.exists !== true) throw new RpcError({ code: "NOT_FOUND", message: "File not found" });
        const size = typeof stat.size === "number" ? stat.size : 0;
        const imgMime = getImageMime(filePath);
        if (imgMime) {
          if (size > IMAGE_PREVIEW_MAX_BYTES) return { kind: "too_large", mime: imgMime, size };
          return { kind: "image", mime: imgMime, base64: await readRemoteBinary(remote, filePath, size) };
        }
        if (documentPreviewKind(filePath) === "docx") {
          const mime = getDocumentMime(filePath) ?? undefined;
          if (size > DOCX_PREVIEW_MAX_BYTES) return { kind: "too_large", mime, size };
          return { kind: "docx", mime, base64: await readRemoteBinary(remote, filePath, size) };
        }
        // Opaque payloads must never come back as a garbled text preview.
        if (size > FILE_PREVIEW_MAX_BYTES) {
          return { kind: "too_large", mime: "application/octet-stream", size };
        }
        if (isBinaryFilePath(filePath)) {
          return { kind: "binary", mime: "application/octet-stream", size };
        }
        const result = await callPeer(remote, "peer.fs.read", { path: filePath });
        const content = typeof result.content === "string" ? result.content : "";
        if (content.includes("\u0000")) {
          return { kind: "binary", mime: "application/octet-stream", size };
        }
        return {
          kind: "text",
          content,
          language: getLanguage(filePath),
          ...(result.truncated === true ? { truncated: true } : {}),
        };
      }
      await assertPathAllowed(filePath, sourceSessionId);
      const st = statSync(filePath);
      if (!st.isFile()) throw new RpcError({ code: "BAD_REQUEST", message: "Not a file" });
      const imgMime = getImageMime(filePath);
      if (imgMime) {
        if (st.size > IMAGE_PREVIEW_MAX_BYTES) {
          return { kind: "too_large", mime: imgMime, size: st.size };
        }
        return {
          kind: "image",
          mime: imgMime,
          base64: readFileSync(filePath).toString("base64"),
        };
      }
      const docKind = documentPreviewKind(filePath);
      if (docKind === "docx") {
        if (st.size > DOCX_PREVIEW_MAX_BYTES) {
          return { kind: "too_large", mime: getDocumentMime(filePath) ?? undefined, size: st.size };
        }
        return {
          kind: "docx",
          mime: getDocumentMime(filePath) ?? undefined,
          base64: readFileSync(filePath).toString("base64"),
        };
      }
      if (st.size > FILE_PREVIEW_MAX_BYTES) {
        return { kind: "too_large", mime: "application/octet-stream", size: st.size };
      }
      if (isBinaryFilePath(filePath) || sniffsAsBinary(filePath)) {
        return { kind: "binary", mime: "application/octet-stream", size: st.size };
      }
      const preview = await readTextPreview(filePath, TEXT_PREVIEW_MAX_BYTES);
      return {
        kind: "text",
        content: preview.content,
        language: getLanguage(filePath),
        ...(preview.truncated ? { truncated: true } : {}),
      };
    },

    index: async (params) => {
      const { root, query, hostId } = params as { root: string; query?: string; hostId?: string };
      const remote = resolveRemoteHost(hostId);
      if (remote) {
        let normalizedQuery: string;
        try {
          normalizedQuery = normalizeFileSuggestionQuery(query);
        } catch (error) {
          if (error instanceof FileSuggestionRequestError) {
            throw new RpcError({ code: "BAD_REQUEST", message: error.message });
          }
          throw error;
        }
        const cacheKey = `${remote}\0${root}`;
        const now = Date.now();
        let cached = remoteIndexCache.get(cacheKey);
        if (!cached || cached.expiresAt <= now) {
          const result = await callPeer(remote, "peer.fs.find", { path: root, pattern: "*" });
          const rawMatches = Array.isArray(result.matches) ? (result.matches as Array<{ path?: unknown }>) : [];
          const files: string[] = [];
          for (const item of rawMatches) {
            if (typeof item.path !== "string") continue;
            const rel = remoteRelativePosix(root, item.path);
            if (!rel) continue;
            const segments = rel.split("/");
            if (segments.some((segment) => IGNORED_NAMES.has(segment))) continue;
            files.push(rel);
          }
          cached = {
            files,
            truncated: result.truncated === true,
            expiresAt: now + REMOTE_INDEX_CACHE_TTL_MS,
          };
          if (remoteIndexCache.size >= REMOTE_INDEX_CACHE_MAX) {
            const oldest = remoteIndexCache.keys().next().value;
            if (oldest !== undefined) remoteIndexCache.delete(oldest);
          }
          remoteIndexCache.set(cacheKey, cached);
        }
        const matches = filterFileEntries(buildEntriesFromFiles(cached.files), normalizedQuery);
        return {
          files: cached.files.slice(0, 300),
          matches,
          truncated: cached.truncated,
        };
      }
      await assertPathAllowed(root);
      try {
        return await fileSuggestionService.suggest(root, query);
      } catch (error) {
        if (error instanceof FileSuggestionRequestError) {
          throw new RpcError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }
    },

    startWatch: async (params, context) => {
      const { path: filePath, sourceSessionId, watchId } = params;
      const leaseKey = fileWatchLeaseKey(filePath, watchId);
      if (watchId !== undefined && !context)
        throw new RpcError({ code: "BAD_REQUEST", message: "Watch IDs require an RPC context" });
      let released = false;
      let acquired: (() => void) | undefined;
      const release = () => {
        if (released) return;
        released = true;
        acquired?.();
        acquired = undefined;
      };
      // Reserve before authorization/installation can suspend. A stop or port
      // close can now retire this exact pending acquisition as well.
      context?.setLease(leaseKey, release);
      try {
        if (released) return { ok: true as const };
        const stop = await fileWatch.start(filePath, sourceSessionId);
        if (released) stop();
        else acquired = stop;
        return { ok: true as const };
      } catch (error) {
        if (!released) {
          if (context) context.releaseLease(leaseKey);
          else release();
        }
        throw error;
      }
    },

    stopWatch: async (params, context) => {
      const { path: filePath, watchId } = params;
      const leaseKey = fileWatchLeaseKey(filePath, watchId);
      if (watchId !== undefined && !context)
        throw new RpcError({ code: "BAD_REQUEST", message: "Watch IDs require an RPC context" });
      if (context) context.releaseLease(leaseKey);
      else fileWatch.stop(filePath);
      return { ok: true as const };
    },
  } satisfies FileHandlers;
}
