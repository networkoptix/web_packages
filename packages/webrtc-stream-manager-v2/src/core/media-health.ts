// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

/**
 * `'absent'`: the browser gives an inbound video report with no `framesDecoded`.
 * `'noReport'`: no inbound video report, so no RTP packet arrived.
 */
export type DecodeCounterState = 'present' | 'absent' | 'noReport';

/** Summed inbound-rtp video counters of one `getStats()` call. */
export interface InboundVideoReading {
  framesDecoded: number;
  packetsReceived: number;
  decodeCounter: DecodeCounterState;
}

/** Media health of one peer connection. The `*At` times are sample times. */
export interface PcMediaHealth {
  framesDecoded: number;
  packetsReceived: number;
  firstDecodedAt: number | null;
  lastDecodedAt: number | null;
  firstPacketAt: number | null;
  lastPacketAt: number | null;
  sampledAt: number | null;
  decodeCounter: DecodeCounterState;
}

/** Reads and sums the counters of all inbound-rtp video reports. */
export function readInboundVideo(stats: RTCStatsReport): InboundVideoReading {
  let framesDecoded = 0;
  let packetsReceived = 0;
  let decodeCounter: DecodeCounterState = 'noReport';

  stats.forEach((report) => {
    if (report.type !== 'inbound-rtp' || (report as { kind?: string }).kind !== 'video') return;
    const { framesDecoded: frames, packetsReceived: packets } = report as {
      framesDecoded?: number;
      packetsReceived?: number;
    };
    packetsReceived += packets ?? 0;
    if (typeof frames === 'number') {
      framesDecoded += frames;
      decodeCounter = 'present';
    } else if (decodeCounter === 'noReport') {
      decodeCounter = 'absent';
    }
  });

  return { framesDecoded, packetsReceived, decodeCounter };
}

/**
 * Follows the counters of one peer connection. The decode and packet times
 * move only when their counter grows. A sample older than the last one is
 * dropped (an out-of-order `getStats()` result).
 */
export class DecodedFrameTracker {
  private health: PcMediaHealth = {
    framesDecoded: 0,
    packetsReceived: 0,
    firstDecodedAt: null,
    lastDecodedAt: null,
    firstPacketAt: null,
    lastPacketAt: null,
    sampledAt: null,
    decodeCounter: 'noReport',
  };

  sample(reading: InboundVideoReading, nowMs: number): void {
    const h = this.health;
    if (h.sampledAt !== null && nowMs < h.sampledAt) return;

    if (reading.framesDecoded > h.framesDecoded) {
      h.firstDecodedAt ??= nowMs;
      h.lastDecodedAt = nowMs;
    }
    if (reading.packetsReceived > h.packetsReceived) {
      h.firstPacketAt ??= nowMs;
      h.lastPacketAt = nowMs;
    }
    h.framesDecoded = reading.framesDecoded;
    h.packetsReceived = reading.packetsReceived;
    h.decodeCounter = reading.decodeCounter;
    h.sampledAt = nowMs;
  }

  snapshot(): PcMediaHealth {
    return { ...this.health };
  }
}
