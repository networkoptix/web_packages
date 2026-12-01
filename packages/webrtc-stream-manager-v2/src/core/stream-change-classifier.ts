// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

import type { PcMediaHealth } from './media-health';

export type StreamChangeClass = 'beforeFirstFrame' | 'afterFrames' | 'ignored';

export interface StreamChangeInput {
  live: boolean;
  /** The PC delivers through MSE, not SRTP. */
  mse: boolean;
  /** Remote video track muted; `null` = no track yet. */
  trackMuted: boolean | null;
  health: PcMediaHealth | null;
}

/**
 * Classifies a `status:301` of one PC. `'afterFrames'` means the session got
 * media before the codec change, so a rebuild at a new position can play.
 * `'beforeFirstFrame'` means the session never got media.
 */
export function classifyStreamChange(input: StreamChangeInput): StreamChangeClass {
  if (input.live || input.mse) return 'ignored';
  const { health } = input;
  if (health && (health.firstDecodedAt !== null || health.firstPacketAt !== null)) {
    return 'afterFrames';
  }
  return input.trackMuted === false ? 'afterFrames' : 'beforeFirstFrame';
}
