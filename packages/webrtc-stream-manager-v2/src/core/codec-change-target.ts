// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

/** A rebuilt session that reached less than this past its open position made no progress. */
export const NO_PROGRESS_MS = 1_000;

/** A nudge opens this far past the codec-change position. */
export const BOUNDARY_NUDGE_MS = 2_000;

export type CodecChangeRule = 'firstNewCodec' | 'nudge' | 'seekWins';

export interface CodecChangeTargetInput {
  live: boolean;
  /** `timestampMs` of the 301 (codec-change position). */
  timestampMs?: number;
  /** Archive position (the seek target after a seek). */
  currentPositionMs: number;
  lastUserSeekAtMs: number | null;
  lastAcceptedTimestampAtMs: number | null;
  /** performance.now() when a 301 rebuild opened this session; a user seek before it is spent. */
  sessionStartedAtMs?: number | null;
  /** The session that sent this 301, when a codec-change rebuild opened it. */
  previous: {
    rule: CodecChangeRule;
    openedAtMs: number;
    lastTimestampMs: number | null;
  } | null;
}

export interface CodecChangeTarget {
  rule: CodecChangeRule | 'skip' | 'handOff';
  positionMs?: number;
}

/** Chooses where a role is rebuilt after a `status:301`. */
export function chooseCodecChangeTarget(input: CodecChangeTargetInput): CodecChangeTarget {
  if (input.live) return { rule: 'skip' };

  // Only a seek after this session's last accepted timestamp and after its open wins.
  const { lastUserSeekAtMs } = input;
  const sinceMs = Math.max(input.lastAcceptedTimestampAtMs ?? -Infinity, input.sessionStartedAtMs ?? -Infinity);
  if (lastUserSeekAtMs !== null && lastUserSeekAtMs > sinceMs) {
    return { rule: 'seekWins', positionMs: input.currentPositionMs };
  }

  const ts = input.timestampMs;
  if (ts === undefined) return { rule: 'skip' };

  const prev = input.previous;
  const died =
    prev !== null &&
    (prev.lastTimestampMs === null || prev.lastTimestampMs < prev.openedAtMs + NO_PROGRESS_MS);
  if (died && prev.rule === 'nudge') return { rule: 'handOff' };
  if (died && prev.rule === 'firstNewCodec') {
    return { rule: 'nudge', positionMs: Math.max(ts, prev.openedAtMs) + BOUNDARY_NUDGE_MS };
  }
  return { rule: 'firstNewCodec', positionMs: ts + 1 };
}
