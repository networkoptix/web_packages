// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

/** A DC timestamp this close to the seek target belongs to the new position. */
export const SEEK_TS_TOLERANCE_MS = 1_500;

/** A seek anchor stops rejecting timestamps after this time. */
export const SEEK_GUARD_TIMEOUT_MS = 12_000;

interface SeekAnchor {
  fromMs: number;
  targetMs: number;
  rate: number;
  armedAtMs: number;
}

/**
 * Rejects DC timestamps that the server sent before it handled a seek.
 *
 * Each `arm()` adds an anchor. A timestamp inside the pre-seek window of an
 * anchor (from `fromMs`, advancing at `rate`, plus the tolerance) is stale,
 * unless it is near the last target. The first accepted timestamp releases
 * the guard and drops all anchors.
 */
export class SeekTimestampGuard {
  private anchors: SeekAnchor[] = [];
  private _released = false;

  /** True after a timestamp was accepted since the last `arm()`. */
  get released(): boolean {
    return this._released;
  }

  arm(fromMs: number, targetMs: number, rate: number, nowMs: number): void {
    this.anchors.push({ fromMs, targetMs, rate, armedAtMs: nowMs });
    this._released = false;
  }

  /** Returns `false` for a stale pre-seek timestamp. */
  accept(tsMs: number, nowMs: number): boolean {
    this.anchors = this.anchors.filter((a) => nowMs - a.armedAtMs < SEEK_GUARD_TIMEOUT_MS);
    const last = this.anchors[this.anchors.length - 1];
    if (last && Math.abs(tsMs - last.targetMs) > SEEK_TS_TOLERANCE_MS) {
      const stale = this.anchors.some((a) => {
        const reachedMs = a.fromMs + a.rate * (nowMs - a.armedAtMs);
        return (
          tsMs >= Math.min(a.fromMs, reachedMs) - SEEK_TS_TOLERANCE_MS &&
          tsMs <= Math.max(a.fromMs, reachedMs) + SEEK_TS_TOLERANCE_MS
        );
      });
      if (stale) return false;
    }
    this.anchors = [];
    this._released = true;
    return true;
  }
}
