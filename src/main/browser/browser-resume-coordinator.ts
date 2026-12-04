import { randomUUID } from "node:crypto";
import type { BrowserResumeOutcome, BrowserResumeRequest } from "../../contract/browser.ts";
import { BrowserError } from "./browser-error.ts";

const DEFAULT_TIMEOUT_MS = 60_000;

type Pending = {
  request: BrowserResumeRequest;
  promise: Promise<boolean>;
  resolve: (allowed: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface BrowserResumeCoordinatorOptions {
  isRendererAvailable: () => boolean;
  emitRequest: (request: BrowserResumeRequest) => void;
  emitResolved: (requestId: string, sessionId: string, outcome: BrowserResumeOutcome) => void;
  now?: () => number;
  createId?: () => string;
  timeoutMs?: number;
}

export class BrowserResumeCoordinator {
  private readonly options: BrowserResumeCoordinatorOptions;
  private readonly pendingById = new Map<string, Pending>();
  private readonly pendingBySession = new Map<string, Pending>();
  private readonly queue: Pending[] = [];
  private active: Pending | null = null;
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly timeoutMs: number;

  constructor(options: BrowserResumeCoordinatorOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  request(sessionId: string, source: "local" | "channel"): Promise<boolean> {
    if (!this.options.isRendererAvailable()) return Promise.resolve(false);
    const existing = this.pendingBySession.get(sessionId);
    if (existing) return existing.promise;

    const createdAt = this.now();
    const request: BrowserResumeRequest = {
      id: this.createId(),
      sessionId,
      source,
      createdAt,
      expiresAt: createdAt + this.timeoutMs,
    };
    let resolve!: (allowed: boolean) => void;
    const promise = new Promise<boolean>((done) => {
      resolve = done;
    });
    const pending: Pending = {
      request,
      promise,
      resolve,
      timer: setTimeout(() => this.finish(pending, "timeout", false), this.timeoutMs),
    };
    this.pendingById.set(request.id, pending);
    this.pendingBySession.set(sessionId, pending);
    if (this.active) this.queue.push(pending);
    else this.activate(pending);
    return promise;
  }

  respond(requestId: string, allowed: boolean): void {
    if (typeof allowed !== "boolean") {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser resume decision is invalid");
    }
    const pending = this.pendingById.get(requestId);
    if (!pending || pending.request.expiresAt <= this.now()) {
      throw new BrowserError("INVALID_BROWSER_REQUEST", "Browser resume request is stale");
    }
    this.finish(pending, allowed ? "allowed" : "denied", allowed);
  }

  cancelSession(sessionId: string): void {
    const pending = this.pendingBySession.get(sessionId);
    if (pending) this.finish(pending, "cancelled", false);
  }

  cancelAll(): void {
    for (const pending of [...this.pendingById.values()]) this.finish(pending, "cancelled", false);
  }

  private activate(pending: Pending): void {
    this.active = pending;
    this.options.emitRequest(structuredClone(pending.request));
  }

  private finish(pending: Pending, outcome: BrowserResumeOutcome, allowed: boolean): void {
    if (!this.pendingById.has(pending.request.id)) return;
    clearTimeout(pending.timer);
    this.pendingById.delete(pending.request.id);
    if (this.pendingBySession.get(pending.request.sessionId) === pending) {
      this.pendingBySession.delete(pending.request.sessionId);
    }
    const queueIndex = this.queue.indexOf(pending);
    if (queueIndex >= 0) this.queue.splice(queueIndex, 1);
    if (this.active === pending) this.active = null;
    this.options.emitResolved(pending.request.id, pending.request.sessionId, outcome);
    pending.resolve(allowed);
    const next = this.queue.shift();
    if (next && this.pendingById.has(next.request.id)) this.activate(next);
  }
}
