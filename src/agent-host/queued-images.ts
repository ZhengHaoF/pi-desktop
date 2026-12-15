import type { PromptImageContent } from "../contract/agent-commands";
import type { AgentEvent } from "../contract/types";

export type QueueLane = "steering" | "followUp";
export type QueuePreflightResult = "started" | "queued" | "handled";

interface TrackedQueueEntry {
  text: string;
  images: PromptImageContent[];
}

interface PendingPush {
  lane: QueueLane;
  images: PromptImageContent[];
  consumed: boolean;
}

function cloneImages(images: readonly PromptImageContent[]): PromptImageContent[] {
  return images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }));
}

function countsFor(entries: readonly TrackedQueueEntry[]): number[] | undefined {
  const counts = entries.map((entry) => entry.images.length);
  return counts.some((count) => count > 0) ? counts : undefined;
}

function imagesFor(entries: readonly TrackedQueueEntry[]): PromptImageContent[][] | undefined {
  const groups = entries.map((entry) => cloneImages(entry.images));
  return groups.some((group) => group.length > 0) ? groups : undefined;
}

/**
 * Tracks image attachments for pi-coding-agent's steering and follow-up queues.
 *
 * The upstream SDK queues full multimodal user messages in `Agent`, but its
 * public queue inspection (`getSteeringMessages`, `getFollowUpMessages`,
 * `clearQueue`, and `queue_update`) exposes only message strings. This sidecar
 * reconciles image attachments against those string queues so UI badges and
 * queue recall preserve images without modifying the SDK package.
 */
export class QueuedImageTracker {
  private steering: TrackedQueueEntry[] = [];
  private followUp: TrackedQueueEntry[] = [];
  private pending: PendingPush | null = null;
  private queueChain: Promise<void> = Promise.resolve();

  async runInsert<T>(
    lane: QueueLane,
    images: readonly PromptImageContent[] | undefined,
    exec: (onPreflight: (result: QueuePreflightResult) => void) => Promise<T>,
    getTexts?: () => readonly string[],
  ): Promise<T> {
    const validImages = images?.length ? cloneImages(images) : undefined;
    let releaseLock!: () => void;
    const currentLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const prevLock = this.queueChain;
    this.queueChain = prevLock.then(() => currentLock);

    await prevLock;

    let lockReleased = false;
    const release = () => {
      if (lockReleased) return;
      lockReleased = true;
      releaseLock();
    };

    let pending: PendingPush | null = validImages ? { lane, images: validImages, consumed: false } : null;
    if (pending) this.pending = pending;

    const cancelPending = () => {
      if (pending && this.pending === pending) {
        this.pending = null;
      }
      pending = null;
    };

    let preflightResult: QueuePreflightResult | undefined;
    const onPreflight = (result: QueuePreflightResult) => {
      preflightResult = result;
      if (result !== "queued") cancelPending();
      // Release once preflight decides so a prompt that falls through to _startRun
      // does not block subsequent queue operations during the full LLM turn.
      release();
    };

    try {
      const result = await exec(onPreflight);
      if (pending && !pending.consumed && preflightResult !== "handled" && preflightResult !== "started") {
        const texts = getTexts?.();
        const entries = lane === "steering" ? this.steering : this.followUp;
        if (texts && texts.length > entries.length) {
          const reconciled = this.reconcileLane(entries, texts, pending);
          if (lane === "steering") this.steering = reconciled;
          else this.followUp = reconciled;
        } else if ((result as unknown) === "queued") {
          pending.consumed = true;
          entries.push({ text: "", images: pending.images });
        }
      }
      return result;
    } finally {
      cancelPending();
      release();
    }
  }

  onQueueUpdate(event: AgentEvent): AgentEvent {
    if (event.type !== "queue_update") return event;
    const steeringTexts = Array.isArray(event.steering) ? (event.steering as string[]) : [];
    const followUpTexts = Array.isArray(event.followUp) ? (event.followUp as string[]) : [];
    this.reconcile(steeringTexts, followUpTexts);
    const steeringImageCounts = countsFor(this.steering);
    const followUpImageCounts = countsFor(this.followUp);
    if (!steeringImageCounts && !followUpImageCounts) return event;
    return {
      ...event,
      ...(steeringImageCounts ? { steeringImageCounts } : {}),
      ...(followUpImageCounts ? { followUpImageCounts } : {}),
    };
  }

  snapshot(
    steeringTexts: readonly string[],
    followUpTexts: readonly string[],
  ): {
    steering: string[];
    followUp: string[];
    steeringImageCounts?: number[];
    followUpImageCounts?: number[];
  } {
    this.reconcile(steeringTexts, followUpTexts);
    const steeringImageCounts = countsFor(this.steering);
    const followUpImageCounts = countsFor(this.followUp);
    return {
      steering: [...steeringTexts],
      followUp: [...followUpTexts],
      ...(steeringImageCounts ? { steeringImageCounts } : {}),
      ...(followUpImageCounts ? { followUpImageCounts } : {}),
    };
  }

  takeForClear(
    steeringTexts: readonly string[],
    followUpTexts: readonly string[],
  ): { steeringImages?: PromptImageContent[][]; followUpImages?: PromptImageContent[][] } {
    this.reconcile(steeringTexts, followUpTexts);
    const steeringImages = imagesFor(this.steering);
    const followUpImages = imagesFor(this.followUp);
    this.steering = [];
    this.followUp = [];
    return {
      ...(steeringImages ? { steeringImages } : {}),
      ...(followUpImages ? { followUpImages } : {}),
    };
  }

  reset(): void {
    this.steering = [];
    this.followUp = [];
    this.pending = null;
  }

  private reconcile(steeringTexts: readonly string[], followUpTexts: readonly string[]): void {
    const steeringPending =
      this.pending && !this.pending.consumed && this.pending.lane === "steering" ? this.pending : null;
    this.steering = this.reconcileLane(this.steering, steeringTexts, steeringPending);
    const followUpPending =
      this.pending && !this.pending.consumed && this.pending.lane === "followUp" ? this.pending : null;
    this.followUp = this.reconcileLane(this.followUp, followUpTexts, followUpPending);
  }

  private reconcileLane(
    entries: readonly TrackedQueueEntry[],
    nextTexts: readonly string[],
    pending: PendingPush | null,
  ): TrackedQueueEntry[] {
    if (nextTexts.length === 0) return [];

    // Fast path: pure append to the tail (normal push or extension-inserted item).
    if (nextTexts.length > entries.length && entries.every((entry, index) => nextTexts[index] === entry.text)) {
      const next = entries.map((entry) => ({ text: entry.text, images: entry.images }));
      for (let i = entries.length; i < nextTexts.length; i++) {
        const attachPending = i === nextTexts.length - 1 && pending && !pending.consumed;
        if (attachPending) {
          pending.consumed = true;
          next.push({ text: nextTexts[i], images: pending.images });
        } else {
          next.push({ text: nextTexts[i], images: [] });
        }
      }
      return next;
    }

    // AgentSession consumes queued messages via indexOf() (FIFO removal from the front),
    // so matching remaining texts right-to-left preserves the surviving tail entries
    // even when multiple queued messages share identical text (e.g. image-only "").
    const matched = new Array<TrackedQueueEntry | null>(nextTexts.length).fill(null);
    let cursor = entries.length - 1;
    for (let j = nextTexts.length - 1; j >= 0; j--) {
      const targetText = nextTexts[j];
      let found = -1;
      for (let i = cursor; i >= 0; i--) {
        if (entries[i].text === targetText) {
          found = i;
          break;
        }
      }
      if (found !== -1) {
        matched[j] = entries[found];
        cursor = found - 1;
      }
    }

    return nextTexts.map((text, j) => {
      const hit = matched[j];
      if (hit) return { text: hit.text, images: hit.images };
      if (j === nextTexts.length - 1 && pending && !pending.consumed) {
        pending.consumed = true;
        return { text, images: pending.images };
      }
      return { text, images: [] };
    });
  }
}
