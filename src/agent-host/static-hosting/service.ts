import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import path from "node:path";
import type { RpcServer } from "../../contract/rpc.ts";
import type {
  StaticHostingChangedEvent,
  StaticHostingEntry,
  StaticHostingSiteInfo,
  StaticHostingStartParams,
} from "../../contract/static-hosting.ts";
import { isFilePathAllowed } from "../file-access-core.ts";

export const STATIC_HOSTING_LIMITS = {
  maxActiveSites: 24,
  maxDiscoveredEntries: 50,
  maxScanDepth: 2,
  watchDebounceMs: 120,
} as const;

const IGNORED_SCAN_DIRS = new Set([".git", "node_modules", ".next", ".nuxt", ".turbo", ".cache", "__pycache__"]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

const LIVE_RELOAD_SCRIPT_PATH = "/__pi_live_reload.js";
const LIVE_RELOAD_SSE_PATH = "/__pi_live_reload";
const LIVE_RELOAD_CLIENT_JS = `(() => {
  if (window.__piStaticLiveReload) return;
  window.__piStaticLiveReload = true;
  let disconnected = false;
  const connect = () => {
    const source = new EventSource("${LIVE_RELOAD_SSE_PATH}");
    source.onopen = () => {
      if (disconnected) location.reload();
      disconnected = false;
    };
    source.addEventListener("reload", () => {
      location.reload();
    });
    source.onerror = () => {
      disconnected = true;
      source.close();
      setTimeout(connect, 1500);
    };
  };
  connect();
})();
`;

export type StaticHostingErrorCode =
  | "STATIC_HOSTING_NOT_FOUND"
  | "STATIC_HOSTING_INVALID_PATH"
  | "STATIC_HOSTING_LIMIT_EXCEEDED"
  | "STATIC_HOSTING_PORT_FAILED";

export class StaticHostingError extends Error {
  constructor(
    public readonly code: StaticHostingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "StaticHostingError";
  }
}

export interface StaticHostingStartContext {
  ownerSessionId: string;
  ownerCwd: string;
  ownerLabel?: string;
  allowedRoots?: ReadonlySet<string>;
}

interface InternalSite {
  siteId: string;
  label: string;
  projectName?: string;
  ownerSessionId: string;
  ownerLabel?: string;
  realRootDir: string;
  displayRootDir: string;
  entryFile?: string;
  mode: "directory" | "file";
  liveReload: boolean;
  port: number;
  entries: StaticHostingEntry[];
  createdAt: number;
  restartedAt?: number;
  server: Server | null;
  sockets: Set<Socket>;
  sseClients: Set<ServerResponse>;
  watcher: FSWatcher | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
}

function realpath(targetPath: string): string {
  return (realpathSync.native ?? realpathSync)(targetPath);
}

function comparablePath(targetPath: string): string {
  const normalized = path.normalize(targetPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  const normalizedCandidate = comparablePath(candidate);
  const normalizedRoot = comparablePath(root);
  const withSep = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(withSep);
}

function encodeRelativeUrlPath(relativePath: string): string {
  return relativePath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function entryUrl(port: number, relativePath: string): string {
  const encoded = encodeRelativeUrlPath(relativePath);
  return `http://127.0.0.1:${port}/${encoded}`;
}

function primaryUrlForSite(site: Pick<InternalSite, "port" | "mode" | "entryFile">): string {
  if (site.entryFile) return entryUrl(site.port, site.entryFile);
  return `http://127.0.0.1:${site.port}/`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function injectLiveReloadTag(html: string): string {
  const tag = `<script src="${LIVE_RELOAD_SCRIPT_PATH}" defer></script>`;
  const closeBodyIndex = html.toLowerCase().lastIndexOf("</body>");
  if (closeBodyIndex >= 0) {
    return `${html.slice(0, closeBodyIndex)}${tag}\n${html.slice(closeBodyIndex)}`;
  }
  return `${html}\n${tag}\n`;
}

function renderDirectoryIndexHtml(site: InternalSite): string {
  const items =
    site.entries.length > 0
      ? site.entries
          .map(
            (entry) =>
              `<li><a href="/${encodeRelativeUrlPath(entry.relativePath)}">${escapeHtml(entry.relativePath)}</a></li>`,
          )
          .join("\n        ")
      : `<li class="empty">No HTML entry files found in this folder yet.</li>`;
  const rawHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(site.label)}</title>
    <style>
      body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; color: #1f2328; background: #fafaf9; }
      h1 { font-size: 18px; margin-bottom: 6px; }
      .meta { font-size: 12px; color: #666; font-family: ui-monospace, monospace; margin-bottom: 20px; }
      ul { list-style: none; padding: 0; border: 1px solid #e5e5e3; border-radius: 8px; background: #fff; overflow: hidden; }
      li { border-bottom: 1px solid #f0f0ee; }
      li:last-child { border-bottom: none; }
      a { display: block; padding: 11px 14px; color: #bd5935; text-decoration: none; font-family: ui-monospace, monospace; font-size: 13px; }
      a:hover { background: #f7f4f1; }
      .empty { padding: 14px; color: #666; font-size: 13px; }
    </style>
  </head>
  <body>
    <h1>${escapeHtml(site.label)}</h1>
    <div class="meta">${escapeHtml(site.displayRootDir)}</div>
    <ul>
      ${items}
    </ul>
  </body>
</html>`;
  return site.liveReload ? injectLiveReloadTag(rawHtml) : rawHtml;
}

async function discoverHtmlEntries(
  realRootDir: string,
  port: number,
  mode: "directory" | "file",
  entryFile?: string,
): Promise<StaticHostingEntry[]> {
  if (mode === "file" && entryFile) {
    return [{ name: path.basename(entryFile), relativePath: entryFile, url: entryUrl(port, entryFile) }];
  }

  const found: string[] = [];
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (found.length >= STATIC_HOSTING_LIMITS.maxDiscoveredEntries) return;
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (found.length >= STATIC_HOSTING_LIMITS.maxDiscoveredEntries) break;
      if (item.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (depth < STATIC_HOSTING_LIMITS.maxScanDepth && !IGNORED_SCAN_DIRS.has(item.name)) {
          await walk(path.join(dir, item.name), rel, depth + 1);
        }
        continue;
      }
      if (!item.isFile()) continue;
      const ext = path.extname(item.name).toLowerCase();
      if (ext === ".html" || ext === ".htm") found.push(rel);
    }
  };

  await walk(realRootDir, "", 0);
  found.sort((a, b) => {
    const aIndex = a.toLowerCase() === "index.html" || a.toLowerCase() === "index.htm" ? 0 : 1;
    const bIndex = b.toLowerCase() === "index.html" || b.toLowerCase() === "index.htm" ? 0 : 1;
    if (aIndex !== bIndex) return aIndex - bIndex;
    return a.localeCompare(b);
  });
  return found.map((relativePath) => ({
    name: path.basename(relativePath),
    relativePath,
    url: entryUrl(port, relativePath),
  }));
}

function sendText(res: ServerResponse, status: number, body: string, headOnly = false): void {
  const buffer = Buffer.from(body, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": buffer.length,
    "Cache-Control": "no-store",
  });
  res.end(headOnly ? undefined : buffer);
}

function sendHtml(res: ServerResponse, html: string, headOnly = false): void {
  const buffer = Buffer.from(html, "utf8");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": buffer.length,
    "Cache-Control": "no-store",
  });
  res.end(headOnly ? undefined : buffer);
}

export class StaticHostingService {
  private readonly sites = new Map<string, InternalSite>();
  private revision = 0;

  constructor(private readonly server: Pick<RpcServer, "emit">) {}

  list(): { revision: number; sites: StaticHostingSiteInfo[] } {
    const sites = [...this.sites.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((site) => this.toPublicInfo(site));
    return { revision: this.revision, sites };
  }

  async start(params: StaticHostingStartParams, context: StaticHostingStartContext): Promise<StaticHostingSiteInfo> {
    const rawPath = typeof params.path === "string" ? params.path.trim() : "";
    if (!rawPath) {
      throw new StaticHostingError("STATIC_HOSTING_INVALID_PATH", "Target path is required");
    }
    const resolvedTarget = path.resolve(context.ownerCwd, rawPath);
    if (context.allowedRoots && !isFilePathAllowed(resolvedTarget, context.allowedRoots)) {
      throw new StaticHostingError(
        "STATIC_HOSTING_INVALID_PATH",
        `Target path is outside allowed project directories: ${resolvedTarget}`,
      );
    }

    let realTarget: string;
    let stat;
    try {
      realTarget = realpath(resolvedTarget);
      stat = statSync(realTarget);
    } catch {
      throw new StaticHostingError("STATIC_HOSTING_INVALID_PATH", `Target path does not exist: ${resolvedTarget}`);
    }

    let mode: "directory" | "file";
    let realRootDir: string;
    let entryFile: string | undefined;
    let defaultLabel: string;

    if (stat.isFile()) {
      mode = "file";
      realRootDir = path.dirname(realTarget);
      entryFile = path.basename(realTarget);
      defaultLabel = entryFile;
    } else if (stat.isDirectory()) {
      mode = "directory";
      realRootDir = realTarget;
      const base = path.basename(realTarget) || realTarget;
      defaultLabel = base.endsWith("/") ? base : `${base}/`;
      if (params.entry !== undefined) {
        const cleanEntry = params.entry.trim().replaceAll("\\", "/").replace(/^\/+/, "");
        if (!cleanEntry || cleanEntry.includes("\0")) {
          throw new StaticHostingError("STATIC_HOSTING_INVALID_PATH", "Invalid entry file path");
        }
        const resolvedEntry = path.resolve(realRootDir, cleanEntry);
        let realEntry: string;
        try {
          realEntry = realpath(resolvedEntry);
        } catch {
          throw new StaticHostingError(
            "STATIC_HOSTING_INVALID_PATH",
            `Entry file does not exist inside ${realRootDir}: ${cleanEntry}`,
          );
        }
        if (!isPathInsideRoot(realEntry, realRootDir) || !statSync(realEntry).isFile()) {
          throw new StaticHostingError("STATIC_HOSTING_INVALID_PATH", `Invalid entry file: ${cleanEntry}`);
        }
        entryFile = path.relative(realRootDir, realEntry).replaceAll("\\", "/");
      }
    } else {
      throw new StaticHostingError("STATIC_HOSTING_INVALID_PATH", "Target path must be a file or directory");
    }

    const customLabel = params.label?.trim();
    const liveReload = params.liveReload ?? true;

    const existing = this.findMatchingSite(mode, realRootDir, entryFile);
    if (existing) {
      if (customLabel) existing.label = customLabel;
      if (context.ownerLabel) existing.ownerLabel = context.ownerLabel;
      existing.liveReload = liveReload;
      if (liveReload && !existing.watcher) this.attachWatcher(existing);
      if (!liveReload && existing.watcher) this.detachWatcher(existing);
      existing.entries = await discoverHtmlEntries(
        existing.realRootDir,
        existing.port,
        existing.mode,
        existing.entryFile,
      );
      this.broadcastReload(existing);
      this.emitChange(existing.siteId, "refreshed", params.activateUi);
      return this.toPublicInfo(existing);
    }

    if (this.sites.size >= STATIC_HOSTING_LIMITS.maxActiveSites) {
      throw new StaticHostingError(
        "STATIC_HOSTING_LIMIT_EXCEEDED",
        `Maximum active static hosting sites (${STATIC_HOSTING_LIMITS.maxActiveSites}) reached; stop an existing site first`,
      );
    }

    const site: InternalSite = {
      siteId: `site_${randomUUID().slice(0, 12)}`,
      label: customLabel || defaultLabel,
      projectName: path.basename(context.ownerCwd) || undefined,
      ownerSessionId: context.ownerSessionId,
      ownerLabel: context.ownerLabel?.trim() || undefined,
      realRootDir,
      displayRootDir: realRootDir,
      entryFile,
      mode,
      liveReload,
      port: 0,
      entries: [],
      createdAt: Date.now(),
      server: null,
      sockets: new Set(),
      sseClients: new Set(),
      watcher: null,
      debounceTimer: null,
      stopping: false,
    };

    try {
      await this.listenServer(site, 0);
      site.entries = await discoverHtmlEntries(site.realRootDir, site.port, site.mode, site.entryFile);
      if (site.liveReload) this.attachWatcher(site);
    } catch (error) {
      await this.disposeSiteResources(site);
      throw error;
    }

    this.sites.set(site.siteId, site);
    this.emitChange(site.siteId, "started", params.activateUi);
    return this.toPublicInfo(site);
  }

  async refresh(siteId?: string): Promise<{ revision: number; sites: StaticHostingSiteInfo[] }> {
    const targets = siteId ? [this.requireSite(siteId)] : [...this.sites.values()];
    for (const site of targets) {
      if (existsSync(site.realRootDir)) {
        site.entries = await discoverHtmlEntries(site.realRootDir, site.port, site.mode, site.entryFile);
      } else {
        site.entries = [];
      }
      this.broadcastReload(site);
    }
    this.emitChange(siteId ?? "*", "refreshed");
    return this.list();
  }

  async restart(siteId: string): Promise<StaticHostingSiteInfo> {
    const site = this.requireSite(siteId);
    const previousPort = site.port;
    await this.closeHttpResources(site);
    this.detachWatcher(site);
    await this.listenServer(site, previousPort);
    site.restartedAt = Date.now();
    site.entries = await discoverHtmlEntries(site.realRootDir, site.port, site.mode, site.entryFile);
    if (site.liveReload) this.attachWatcher(site);
    this.emitChange(site.siteId, "restarted");
    return this.toPublicInfo(site);
  }

  async stop(siteId: string): Promise<boolean> {
    const site = this.sites.get(siteId);
    if (!site) return false;
    site.stopping = true;
    this.sites.delete(siteId);
    await this.disposeSiteResources(site);
    this.emitChange(siteId, "stopped");
    return true;
  }

  async stopForSession(sessionId: string): Promise<number> {
    const targets = [...this.sites.values()].filter((site) => site.ownerSessionId === sessionId);
    for (const site of targets) {
      await this.stop(site.siteId);
    }
    return targets.length;
  }

  async stopAll(): Promise<number> {
    const targets = [...this.sites.values()];
    for (const site of targets) {
      site.stopping = true;
      this.sites.delete(site.siteId);
      await this.disposeSiteResources(site);
    }
    if (targets.length > 0) this.emitChange("*", "stopped");
    return targets.length;
  }

  private requireSite(siteId: string): InternalSite {
    const site = this.sites.get(siteId);
    if (!site) {
      throw new StaticHostingError("STATIC_HOSTING_NOT_FOUND", `Static site not found: ${siteId}`);
    }
    return site;
  }

  private findMatchingSite(
    mode: "directory" | "file",
    realRootDir: string,
    entryFile?: string,
  ): InternalSite | undefined {
    const rootCmp = comparablePath(realRootDir);
    const entryCmp = entryFile ? comparablePath(entryFile) : "";
    for (const site of this.sites.values()) {
      if (site.mode !== mode) continue;
      if (comparablePath(site.realRootDir) !== rootCmp) continue;
      if ((site.entryFile ? comparablePath(site.entryFile) : "") !== entryCmp) continue;
      return site;
    }
    return undefined;
  }

  private toPublicInfo(site: InternalSite): StaticHostingSiteInfo {
    return {
      siteId: site.siteId,
      label: site.label,
      projectName: site.projectName,
      ownerSessionId: site.ownerSessionId,
      ownerLabel: site.ownerLabel,
      rootDir: site.displayRootDir,
      entryFile: site.entryFile,
      url: primaryUrlForSite(site),
      port: site.port,
      mode: site.mode,
      liveReload: site.liveReload,
      entries: site.entries.map((entry) => ({ ...entry })),
      createdAt: site.createdAt,
      restartedAt: site.restartedAt,
    };
  }

  private emitChange(siteId: string, reason: StaticHostingChangedEvent["reason"], activateUi?: boolean): void {
    this.revision += 1;
    this.server.emit("staticHosting.changed", "*", {
      revision: this.revision,
      siteId,
      reason,
      ...(activateUi ? { activateUi: true } : {}),
    });
  }

  private broadcastReload(site: InternalSite): void {
    for (const client of site.sseClients) {
      try {
        client.write("event: reload\ndata: changed\n\n");
      } catch {
        site.sseClients.delete(client);
      }
    }
  }

  private attachWatcher(site: InternalSite): void {
    if (site.watcher) return;
    const triggerRefresh = () => {
      if (site.stopping) return;
      if (site.debounceTimer) clearTimeout(site.debounceTimer);
      site.debounceTimer = setTimeout(() => {
        site.debounceTimer = null;
        void this.handleFilesystemChange(site);
      }, STATIC_HOSTING_LIMITS.watchDebounceMs);
    };
    try {
      site.watcher = watch(site.realRootDir, { recursive: true }, (_eventType, filename) => {
        if (typeof filename === "string" && path.basename(filename).startsWith(".")) return;
        triggerRefresh();
      });
    } catch {
      try {
        site.watcher = watch(site.realRootDir, (_eventType, filename) => {
          if (typeof filename === "string" && path.basename(filename).startsWith(".")) return;
          triggerRefresh();
        });
      } catch {
        site.watcher = null;
      }
    }
    site.watcher?.on("error", () => {
      this.detachWatcher(site);
    });
  }

  private detachWatcher(site: InternalSite): void {
    if (site.debounceTimer) {
      clearTimeout(site.debounceTimer);
      site.debounceTimer = null;
    }
    if (site.watcher) {
      try {
        site.watcher.close();
      } catch {
        // ignore close failure
      }
      site.watcher = null;
    }
  }

  private async handleFilesystemChange(site: InternalSite): Promise<void> {
    if (site.stopping || !this.sites.has(site.siteId)) return;
    const prevSignature = site.entries.map((entry) => entry.relativePath).join("\0");
    if (existsSync(site.realRootDir)) {
      site.entries = await discoverHtmlEntries(site.realRootDir, site.port, site.mode, site.entryFile);
    } else {
      site.entries = [];
    }
    const nextSignature = site.entries.map((entry) => entry.relativePath).join("\0");
    this.broadcastReload(site);
    if (prevSignature !== nextSignature) {
      this.emitChange(site.siteId, "refreshed");
    }
  }

  private async listenServer(site: InternalSite, preferredPort: number): Promise<void> {
    const bindOnce = (port: number) =>
      new Promise<Server>((resolve, reject) => {
        const httpServer = createServer((req, res) => {
          void this.handleRequest(site, req, res);
        });
        const onSocket = (socket: Socket) => {
          site.sockets.add(socket);
          socket.once("close", () => site.sockets.delete(socket));
        };
        httpServer.on("connection", onSocket);
        httpServer.once("error", (error) => {
          httpServer.off("connection", onSocket);
          httpServer.close();
          reject(error);
        });
        httpServer.listen(port, "127.0.0.1", () => {
          resolve(httpServer);
        });
      });

    let bound: Server;
    try {
      bound = await bindOnce(preferredPort);
    } catch (error) {
      if (preferredPort > 0 && (error as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
        bound = await bindOnce(0);
      } else {
        throw new StaticHostingError(
          "STATIC_HOSTING_PORT_FAILED",
          `Failed to start static server on 127.0.0.1: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const address = bound.address();
    if (!address || typeof address === "string") {
      bound.close();
      throw new StaticHostingError("STATIC_HOSTING_PORT_FAILED", "Failed to determine listening loopback port");
    }
    site.server = bound;
    site.port = address.port;
  }

  private async closeHttpResources(site: InternalSite): Promise<void> {
    for (const client of site.sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    site.sseClients.clear();

    const httpServer = site.server;
    site.server = null;
    for (const socket of site.sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    site.sockets.clear();

    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    }
  }

  private async disposeSiteResources(site: InternalSite): Promise<void> {
    this.detachWatcher(site);
    await this.closeHttpResources(site);
  }

  private async handleRequest(site: InternalSite, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed");
      return;
    }
    const headOnly = method === "HEAD";

    let pathname: string;
    try {
      const parsed = new URL(req.url ?? "/", `http://127.0.0.1:${site.port}`);
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      sendText(res, 400, "Bad Request", headOnly);
      return;
    }

    if (pathname.includes("\0")) {
      sendText(res, 400, "Bad Request", headOnly);
      return;
    }

    if (site.liveReload && pathname === LIVE_RELOAD_SSE_PATH) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      if (headOnly) {
        res.end();
        return;
      }
      site.sseClients.add(res);
      req.once("close", () => {
        site.sseClients.delete(res);
      });
      return;
    }

    if (site.liveReload && pathname === LIVE_RELOAD_SCRIPT_PATH) {
      const buffer = Buffer.from(LIVE_RELOAD_CLIENT_JS, "utf8");
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Length": buffer.length,
        "Cache-Control": "no-store",
      });
      res.end(headOnly ? undefined : buffer);
      return;
    }

    const relSegments = pathname.replace(/^\/+/, "").split("/").filter(Boolean);
    const candidate = path.resolve(site.realRootDir, ...relSegments);
    if (!isPathInsideRoot(candidate, site.realRootDir)) {
      sendText(res, 403, "Forbidden", headOnly);
      return;
    }

    let realTarget: string;
    let stat;
    try {
      realTarget = realpath(candidate);
      if (!isPathInsideRoot(realTarget, site.realRootDir)) {
        sendText(res, 403, "Forbidden", headOnly);
        return;
      }
      stat = statSync(realTarget);
    } catch {
      sendText(res, 404, "Not Found", headOnly);
      return;
    }

    if (stat.isDirectory()) {
      const indexCandidates =
        pathname === "/" && site.entryFile
          ? [path.resolve(site.realRootDir, site.entryFile)]
          : [path.join(realTarget, "index.html"), path.join(realTarget, "index.htm")];
      let resolvedIndex: string | null = null;
      for (const candidateIndex of indexCandidates) {
        if (!existsSync(candidateIndex)) continue;
        try {
          const realIndex = realpath(candidateIndex);
          if (isPathInsideRoot(realIndex, site.realRootDir) && statSync(realIndex).isFile()) {
            resolvedIndex = realIndex;
            break;
          }
        } catch {
          // continue
        }
      }
      if (!resolvedIndex) {
        if (pathname === "/" || relSegments.length === 0) {
          sendHtml(res, renderDirectoryIndexHtml(site), headOnly);
          return;
        }
        sendText(res, 404, "Not Found", headOnly);
        return;
      }
      realTarget = resolvedIndex;
      stat = statSync(realTarget);
    }

    if (!stat.isFile()) {
      sendText(res, 404, "Not Found", headOnly);
      return;
    }

    const ext = path.extname(realTarget).toLowerCase();
    if (ext === ".html" || ext === ".htm") {
      try {
        const rawHtml = await readFile(realTarget, "utf8");
        const servedHtml = site.liveReload ? injectLiveReloadTag(rawHtml) : rawHtml;
        sendHtml(res, servedHtml, headOnly);
      } catch {
        sendText(res, 500, "Failed to read file", headOnly);
      }
      return;
    }

    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
    });
    if (headOnly) {
      res.end();
      return;
    }
    const stream = createReadStream(realTarget);
    stream.once("error", () => {
      if (!res.headersSent) sendText(res, 500, "Failed to read file");
      else res.destroy();
    });
    stream.pipe(res);
  }
}
