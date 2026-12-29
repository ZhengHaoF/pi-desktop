import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { BrowserWindow, protocol, session, type Session } from "electron";
import { PDF_PREVIEW_LIMITS, type PdfPreviewResult } from "../../contract/pdf-preview.ts";
import { PdfPreviewError, computePdfRenderPlan, normalizePdfPreviewRequest } from "./pdf-preview-math.ts";

const PDF_PREVIEW_SCHEME = "pi-pdf";
const PDF_PREVIEW_HOST = "app";
const PDF_PREVIEW_ORIGIN = `${PDF_PREVIEW_SCHEME}://${PDF_PREVIEW_HOST}`;

const PDF_PREVIEW_CSP =
  "default-src 'none'; " +
  "script-src 'self' 'wasm-unsafe-eval'; " +
  "worker-src 'self' blob:; " +
  "connect-src 'self'; " +
  "img-src 'self' data: blob:; " +
  "style-src 'self' 'unsafe-inline'; " +
  "font-src 'self' data: blob:; " +
  "object-src 'none'; " +
  "base-uri 'none'; " +
  "form-action 'none'";

const ASSET_MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".icc": "application/octet-stream",
  ".properties": "text/plain; charset=utf-8",
};

const VIEWER_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>PDF Preview</title>
  </head>
  <body>
    <script type="module" src="/viewer.js"></script>
  </body>
</html>
`;

const VIEWER_JS = `import * as pdfjsLib from "/pdfjs/build/pdf.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdfjs/build/pdf.worker.mjs";

const docCache = new Map();
const MAX_CACHED_DOCS = ${PDF_PREVIEW_LIMITS.maxCachedDocuments};

async function getDocument(token, cacheKey) {
  const existing = docCache.get(cacheKey);
  if (existing) {
    docCache.delete(cacheKey);
    docCache.set(cacheKey, existing);
    return await existing;
  }
  const loadingTask = pdfjsLib.getDocument({
    url: "/doc/" + encodeURIComponent(token) + ".pdf",
    cMapUrl: "/pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/pdfjs/standard_fonts/",
    wasmUrl: "/pdfjs/wasm/",
    iccUrl: "/pdfjs/iccs/",
    useSystemFonts: true,
    disableRange: false,
    disableStream: false,
    disableAutoFetch: false,
    isEvalSupported: false,
  });
  const promise = loadingTask.promise.catch((err) => {
    docCache.delete(cacheKey);
    throw err;
  });
  docCache.set(cacheKey, promise);
  while (docCache.size > MAX_CACHED_DOCS) {
    const oldestKey = docCache.keys().next().value;
    if (!oldestKey) break;
    const oldestPromise = docCache.get(oldestKey);
    docCache.delete(oldestKey);
    void Promise.resolve(oldestPromise)
      .then((doc) => doc.destroy())
      .catch(() => undefined);
  }
  return await promise;
}

window.__piPdfInspectPage = async ({ token, cacheKey, page }) => {
  const doc = await getDocument(token, cacheKey);
  const totalPages = doc.numPages;
  if (page < 1 || page > totalPages) {
    throw new Error("PDF_PREVIEW_PAGE_OUT_OF_RANGE: Requested page " + page + " is outside 1.." + totalPages);
  }
  const pdfPage = await doc.getPage(page);
  const viewport = pdfPage.getViewport({ scale: 1 });
  return {
    totalPages,
    rotation: viewport.rotation || 0,
    pageSizePt: {
      width: Math.round(viewport.width * 100) / 100,
      height: Math.round(viewport.height * 100) / 100,
    },
  };
};

window.__piPdfRenderPage = async ({
  token,
  cacheKey,
  page,
  scale,
  offsetX,
  offsetY,
  width,
  height,
  format,
  quality,
  includeText,
  maxTextChars,
}) => {
  const doc = await getDocument(token, cacheKey);
  const pdfPage = await doc.getPage(page);
  const viewport = pdfPage.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Failed to create 2D canvas context");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  const transform = offsetX !== 0 || offsetY !== 0 ? [1, 0, 0, 1, -offsetX, -offsetY] : undefined;
  await pdfPage.render({
    canvasContext: ctx,
    viewport,
    ...(transform ? { transform } : {}),
  }).promise;

  const mime = format === "jpeg" ? "image/jpeg" : "image/png";
  const dataUrl = format === "jpeg" ? canvas.toDataURL(mime, quality / 100) : canvas.toDataURL(mime);
  const commaIdx = dataUrl.indexOf(",");
  const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;

  canvas.width = 0;
  canvas.height = 0;

  let hasTextLayer = false;
  let text = undefined;
  let textTruncated = undefined;
  try {
    const content = await pdfPage.getTextContent();
    const parts = [];
    for (const item of content.items) {
      if (item && typeof item.str === "string" && item.str.trim().length > 0) {
        parts.push(item.str);
      }
    }
    const joined = parts.join(" ").replace(/\\s+/g, " ").trim();
    hasTextLayer = joined.length > 0;
    if (includeText && joined.length > 0) {
      textTruncated = joined.length > maxTextChars;
      text = textTruncated ? joined.slice(0, maxTextChars) : joined;
    } else if (includeText) {
      text = "";
      textTruncated = false;
    }
  } catch {
    hasTextLayer = false;
    if (includeText) {
      text = "";
      textTruncated = false;
    }
  }

  return {
    mime,
    base64,
    hasTextLayer,
    ...(text !== undefined ? { text } : {}),
    ...(textTruncated !== undefined ? { textTruncated } : {}),
  };
};

window.__piPdfReady = true;
`;

export function registerPdfPreviewProtocol(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: PDF_PREVIEW_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

function resolvePdfjsRoot(): string {
  const pkgPath = require.resolve("pdfjs-dist/package.json");
  return path.dirname(pkgPath);
}

function isRemoteUncPath(filePath: string): boolean {
  return process.platform === "win32" && (/^\\\\/.test(filePath) || /^\/\//.test(filePath));
}

function resolvePdfAssetPath(pdfjsRoot: string, relativePath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relativePath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || path.isAbsolute(decoded)) return null;
  const resolved = path.resolve(pdfjsRoot, decoded);
  const rel = path.relative(pdfjsRoot, resolved);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return resolved;
}

export class PdfPreviewService {
  private readonly pdfjsRoot: string;
  private window: BrowserWindow | null = null;
  private previewSession: Session | null = null;
  private readyPromise: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private readonly activeDocs = new Map<string, { filePath: string; size: number }>();

  constructor(pdfjsRoot?: string) {
    this.pdfjsRoot = pdfjsRoot ?? resolvePdfjsRoot();
  }

  preview(rawRequest: unknown): Promise<PdfPreviewResult> {
    if (this.disposed) {
      return Promise.reject(new PdfPreviewError("PDF_PREVIEW_DISPOSED", "PDF preview service is shutting down"));
    }
    const run = this.queue.then(
      () => this.executePreview(rawRequest),
      () => this.executePreview(rawRequest),
    );
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    this.activeDocs.clear();
    this.readyPromise = null;
    if (this.previewSession) {
      try {
        this.previewSession.protocol.unhandle(PDF_PREVIEW_SCHEME);
      } catch {
        // Ignore cleanup errors.
      }
      this.previewSession = null;
    }
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
  }

  private async executePreview(rawRequest: unknown): Promise<PdfPreviewResult> {
    const req = normalizePdfPreviewRequest(rawRequest);
    if (!path.isAbsolute(req.path)) {
      throw new PdfPreviewError("PDF_PREVIEW_INVALID_PATH", "PDF path must be absolute");
    }
    if (isRemoteUncPath(req.path)) {
      throw new PdfPreviewError("PDF_PREVIEW_INVALID_PATH", "Remote UNC PDF paths are not supported");
    }
    const resolvedPath = path.resolve(req.path);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(resolvedPath);
    } catch {
      throw new PdfPreviewError("PDF_PREVIEW_NOT_FOUND", `PDF file not found: ${resolvedPath}`);
    }
    if (!stat.isFile()) {
      throw new PdfPreviewError("PDF_PREVIEW_INVALID_PATH", "Target path must be a regular file");
    }
    if (stat.size > PDF_PREVIEW_LIMITS.maxFileBytes) {
      throw new PdfPreviewError(
        "PDF_PREVIEW_TOO_LARGE",
        `PDF exceeds maximum size (${PDF_PREVIEW_LIMITS.maxFileBytes} bytes)`,
      );
    }

    this.clearIdleTimer();
    const token = randomUUID();
    const cacheKey = `${resolvedPath}\0${stat.size}\0${stat.mtimeMs}`;
    this.activeDocs.set(token, { filePath: resolvedPath, size: stat.size });
    try {
      await this.ensureReady();
      const wc = this.window!.webContents;
      const meta = await withTimeout(
        wc.executeJavaScript(
          `window.__piPdfInspectPage(${JSON.stringify({ token, cacheKey, page: req.page })})`,
          true,
        ) as Promise<{ totalPages: number; rotation: number; pageSizePt: { width: number; height: number } }>,
        PDF_PREVIEW_LIMITS.timeoutMs,
      );

      const plan = computePdfRenderPlan({
        pageWidthPt: meta.pageSizePt.width,
        pageHeightPt: meta.pageSizePt.height,
        requestedDpi: req.dpi,
        crop: req.crop,
        maxDimension: req.maxDimension,
        maxPixels: PDF_PREVIEW_LIMITS.maxPixels,
      });

      const rendered = await withTimeout(
        wc.executeJavaScript(
          `window.__piPdfRenderPage(${JSON.stringify({
            token,
            cacheKey,
            page: req.page,
            scale: plan.scale,
            offsetX: plan.offsetX,
            offsetY: plan.offsetY,
            width: plan.width,
            height: plan.height,
            format: req.format,
            quality: req.quality,
            includeText: req.includeText,
            maxTextChars: req.maxTextChars,
          })})`,
          true,
        ) as Promise<{
          mime: "image/png" | "image/jpeg";
          base64: string;
          hasTextLayer: boolean;
          text?: string;
          textTruncated?: boolean;
        }>,
        PDF_PREVIEW_LIMITS.timeoutMs,
      );

      const byteLength = Buffer.byteLength(rendered.base64, "base64");
      if (byteLength > PDF_PREVIEW_LIMITS.maxImageBytes) {
        throw new PdfPreviewError(
          "PDF_PREVIEW_IMAGE_TOO_LARGE",
          `Rendered image (${byteLength} bytes) exceeds limit; try lower dpi, smaller crop, or format="jpeg"`,
        );
      }

      return {
        path: resolvedPath,
        totalPages: meta.totalPages,
        page: req.page,
        rotation: meta.rotation,
        pageSizePt: meta.pageSizePt,
        ...(req.crop ? { crop: req.crop } : {}),
        requestedDpi: req.dpi,
        effectiveDpi: plan.effectiveDpi,
        downscaled: plan.downscaled,
        width: plan.width,
        height: plan.height,
        mime: rendered.mime,
        base64: rendered.base64,
        hasTextLayer: rendered.hasTextLayer,
        ...(rendered.text !== undefined ? { text: rendered.text } : {}),
        ...(rendered.textTruncated !== undefined ? { textTruncated: rendered.textTruncated } : {}),
      };
    } catch (error) {
      if (error instanceof PdfPreviewError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (/^PDF_PREVIEW_[A-Z_]+:/.test(msg)) throw new Error(msg);
      throw new PdfPreviewError("PDF_PREVIEW_RENDER_FAILED", msg);
    } finally {
      this.activeDocs.delete(token);
      this.scheduleIdleDispose();
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.window && !this.window.isDestroyed() && this.readyPromise) {
      await this.readyPromise;
      return;
    }
    this.readyPromise = this.initWindow();
    try {
      await this.readyPromise;
    } catch (error) {
      this.readyPromise = null;
      throw error;
    }
  }

  private async initWindow(): Promise<void> {
    if (!this.previewSession) {
      const ses = session.fromPartition(`pi-pdf-preview-${randomUUID()}`, { cache: false });
      ses.setPermissionCheckHandler(() => false);
      ses.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
      ses.protocol.handle(PDF_PREVIEW_SCHEME, (request) => this.handleProtocolRequest(request));
      this.previewSession = ses;
    }
    const win = new BrowserWindow({
      show: false,
      width: 16,
      height: 16,
      webPreferences: {
        session: this.previewSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        devTools: false,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    this.window = win;
    await withTimeout(win.loadURL(`${PDF_PREVIEW_ORIGIN}/index.html`), PDF_PREVIEW_LIMITS.timeoutMs);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (win.isDestroyed()) throw new PdfPreviewError("PDF_PREVIEW_RENDER_FAILED", "PDF preview window closed");
      const ready = (await win.webContents.executeJavaScript("Boolean(window.__piPdfReady)", true)) as boolean;
      if (ready) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new PdfPreviewError("PDF_PREVIEW_TIMEOUT", "PDF preview renderer failed to initialize");
  }

  private async handleProtocolRequest(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    if (url.protocol !== `${PDF_PREVIEW_SCHEME}:` || url.hostname !== PDF_PREVIEW_HOST) {
      return new Response("Forbidden", { status: 403 });
    }
    const pathname = url.pathname;
    if (pathname === "/index.html") {
      return new Response(VIEWER_HTML, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": PDF_PREVIEW_CSP,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (pathname === "/viewer.js") {
      return new Response(VIEWER_JS, {
        status: 200,
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (pathname.startsWith("/pdfjs/")) {
      const target = resolvePdfAssetPath(this.pdfjsRoot, pathname.slice("/pdfjs/".length));
      if (!target) return new Response("Forbidden", { status: 403 });
      try {
        const data = await fs.promises.readFile(target);
        const ext = path.extname(target).toLowerCase();
        return new Response(data, {
          status: 200,
          headers: {
            "Content-Type": ASSET_MIME[ext] ?? "application/octet-stream",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          },
        });
      } catch {
        return new Response("Not Found", { status: 404 });
      }
    }
    if (pathname.startsWith("/doc/") && pathname.endsWith(".pdf")) {
      const token = decodeURIComponent(pathname.slice("/doc/".length, -".pdf".length));
      const doc = this.activeDocs.get(token);
      if (!doc) return new Response("Not Found", { status: 404 });
      const headers: Record<string, string> = {
        "Content-Type": "application/pdf",
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      };
      const rangeHeader = request.headers.get("range");
      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Math.min(Number(match[2]), doc.size - 1) : doc.size - 1;
          if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && start < doc.size) {
            headers["Content-Range"] = `bytes ${start}-${end}/${doc.size}`;
            headers["Content-Length"] = String(end - start + 1);
            const stream = fs.createReadStream(doc.filePath, { start, end });
            return new Response(Readable.toWeb(stream) as ReadableStream, { status: 206, headers });
          }
          return new Response("Range Not Satisfiable", {
            status: 416,
            headers: { "Content-Range": `bytes */${doc.size}` },
          });
        }
      }
      headers["Content-Length"] = String(doc.size);
      const stream = fs.createReadStream(doc.filePath);
      return new Response(Readable.toWeb(stream) as ReadableStream, { status: 200, headers });
    }
    return new Response("Not Found", { status: 404 });
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleDispose(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeDocs.size > 0) return;
      this.readyPromise = null;
      if (this.window && !this.window.isDestroyed()) {
        this.window.destroy();
      }
      this.window = null;
    }, PDF_PREVIEW_LIMITS.idleDisposeMs);
    this.idleTimer.unref?.();
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new PdfPreviewError("PDF_PREVIEW_TIMEOUT", `PDF preview timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
