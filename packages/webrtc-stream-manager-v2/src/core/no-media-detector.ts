// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

import type { PcMediaHealth } from './media-health';

/** First-frame limit of a session. */
export const NO_FIRST_FRAME_MS = 15_000;

/** First-frame limit of a session opened by a rebuild after a no-media verdict. */
export const NO_FIRST_FRAME_RETRY_MS = 30_000;

/** Minimum time with no new frame before a `stalled` verdict. */
export const STALLED_MS = 13_000;

/** Frames decoded this soon after a user seek are pre-seek frames (jitter buffer, in flight). */
export const SEEK_SETTLE_MS = 1_500;

export type NoMediaVerdict = 'noFirstFrame' | 'stalled';

export interface NoMediaInput {
  nowMs: number;
  role: 'base' | 'upgrade';
  live: boolean;
  /** User pause. */
  paused: boolean;
  /** Pause from archive data availability. */
  dataPaused: boolean;
  /** Tab hidden. */
  hidden: boolean;
  health: PcMediaHealth | null;
  /** Wall time the PC session opened. */
  sessionOpenedAtMs: number;
  /** The session is an automatic rebuild after a no-media verdict. */
  openedByRetry: boolean;
  lastUserSeekAtMs: number | null;
  rate: number;
}

/**
 * Judges whether a connected PC delivers media. Returns `null` when there is
 * no verdict, or when a verdict is not possible (live, paused, hidden, no
 * decode counter in this browser).
 */
export function evaluateNoMedia(input: NoMediaInput): NoMediaVerdict | null {
  const { nowMs, health } = input;
  if (input.live || input.paused || input.dataPaused || input.hidden) return null;
  if (!health || health.sampledAt === null || health.decodeCounter === 'absent') return null;

  const limit = input.openedByRetry ? NO_FIRST_FRAME_RETRY_MS : NO_FIRST_FRAME_MS;

  // A user seek is a new expectation: a frame from before it does not count.
  const seekAt = input.lastUserSeekAtMs;
  const seekIsAnchor = seekAt !== null && seekAt >= input.sessionOpenedAtMs;
  const anchor = seekIsAnchor ? seekAt : input.sessionOpenedAtMs;
  const frameFloor = seekIsAnchor ? seekAt + SEEK_SETTLE_MS : anchor;

  if (health.lastDecodedAt === null || health.lastDecodedAt < frameFloor) {
    // An upgrade with no packet at all has a muted track: the swap deadline owns it.
    if (input.role === 'upgrade' && health.firstDecodedAt === null && health.firstPacketAt === null) {
      return null;
    }
    return nowMs - anchor >= limit ? 'noFirstFrame' : null;
  }

  // A slow camera gets a longer stall limit (3 frame intervals), and so does a slow speed.
  const meanIntervalMs =
    health.framesDecoded >= 2 && health.firstDecodedAt !== null
      ? (health.lastDecodedAt - health.firstDecodedAt) / (health.framesDecoded - 1)
      : 0;
  let stallLimit = Math.max(STALLED_MS, 3 * meanIntervalMs);
  if (input.rate > 0 && input.rate < 1) stallLimit /= input.rate;
  return nowMs - health.lastDecodedAt >= stallLimit ? 'stalled' : null;
}
