/**
 * Live timing anchors for the streaming token-rate display.
 *
 * Reference semantics (host-measured, cumulative):
 * - `providerWaitMs`: request dispatch to the provider's first stream event,
 *   accumulated across retry attempts of the same visible message.
 * - `modelStreamDurationMs`: streaming time of completed segments,
 *   accumulated across retries; the current segment's start epoch travels
 *   along so the renderer can add its in-flight elapsed time itself.
 *
 * Our anchors: `turn_start` stands in for request dispatch (the agent loop
 * converts context, then dispatches), `message_start` is the provider
 * stream's start event. The tracker is a pure observer over the session
 * event stream; `rpc-manager` attaches the returned snapshot to forwarded
 * message copies only — persisted messages are never mutated.
 */

export interface LiveStreamTimingFields {
  /** Accumulated dispatch-to-first-event wait across attempts, when measured. */
  providerWaitMs?: number;
  /** Streaming milliseconds from completed segments (excludes the current segment). */
  modelStreamDurationMs?: number;
  /** Epoch milliseconds when the current streaming segment began, while it is open. */
  streamSegmentStartedAtMs?: number;
}

interface TimingEvent {
  type: string;
  message?: { role?: string };
}

export class LiveStreamTimingTracker {
  private requestStartedAt: number | undefined;
  private segmentStartedAt: number | undefined;
  private segmentWaitMs = 0;
  private accumulatedWaitMs = 0;
  private accumulatedStreamMs = 0;
  private hasWait = false;

  observe(event: TimingEvent, now = Date.now()): LiveStreamTimingFields | undefined {
    switch (event.type) {
      case "turn_start": {
        // A fresh turn after a finished message resets the accumulators; a
        // turn_start while a segment is still open is a retry of the same
        // visible message, so fold the open segment instead of resetting.
        if (this.segmentStartedAt === undefined) {
          this.accumulatedWaitMs = 0;
          this.accumulatedStreamMs = 0;
          this.hasWait = false;
          this.segmentWaitMs = 0;
        } else {
          this.foldSegment(now);
        }
        this.requestStartedAt = now;
        return undefined;
      }
      case "message_start": {
        if (event.message?.role !== "assistant") return undefined;
        // A second start with a segment still open is a retry attempt: fold
        // the previous segment and treat the new attempt's wait as unmeasured
        // (its dispatch time is not announced by a fresh turn_start).
        const retried = this.segmentStartedAt !== undefined;
        if (retried) this.foldSegment(now);
        this.segmentStartedAt = now;
        this.segmentWaitMs =
          !retried && this.requestStartedAt !== undefined ? Math.max(0, now - this.requestStartedAt) : 0;
        if (!retried && this.requestStartedAt !== undefined) this.hasWait = true;
        return this.snapshot();
      }
      case "message_update": {
        if (event.message?.role !== "assistant" || this.segmentStartedAt === undefined) return undefined;
        return this.snapshot();
      }
      case "message_end": {
        if (event.message?.role !== "assistant") return undefined;
        if (this.segmentStartedAt !== undefined) this.foldSegment(now);
        return this.snapshot();
      }
      case "agent_end":
      case "agent_settled": {
        this.requestStartedAt = undefined;
        this.segmentStartedAt = undefined;
        this.segmentWaitMs = 0;
        this.accumulatedWaitMs = 0;
        this.accumulatedStreamMs = 0;
        this.hasWait = false;
        return undefined;
      }
      default:
        return undefined;
    }
  }

  private foldSegment(now: number): void {
    if (this.segmentStartedAt !== undefined) {
      this.accumulatedStreamMs += Math.max(0, now - this.segmentStartedAt);
      this.segmentStartedAt = undefined;
    }
    if (this.hasWait) this.accumulatedWaitMs += this.segmentWaitMs;
    this.segmentWaitMs = 0;
  }

  private snapshot(): LiveStreamTimingFields {
    const providerWaitMs = this.hasWait ? this.accumulatedWaitMs + this.segmentWaitMs : undefined;
    return {
      ...(providerWaitMs !== undefined ? { providerWaitMs } : {}),
      ...(this.accumulatedStreamMs > 0 ? { modelStreamDurationMs: this.accumulatedStreamMs } : {}),
      ...(this.segmentStartedAt !== undefined ? { streamSegmentStartedAtMs: this.segmentStartedAt } : {}),
    };
  }
}
