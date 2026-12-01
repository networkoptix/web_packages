// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

/**
 * CLOUD-18835 group G2: pure modules (seek guard, media health, 301 classifier,
 * codec-change target, role span budget, no-media detector), facade and enum.
 *
 * Matrix: claudedocs/CLOUD-18835/01-red-test-matrix.md rows SG, MH, CL, TG, BG, NM, FA.
 * Contracts: same file, section 4.1.
 *
 * Every new module is loaded inside its test through `load()` (dynamic import,
 * a missing module gives `{}`), so a missing module fails only that test, and
 * it fails on an assertion (`expect(typeof X).toBe('function')`), not on an
 * import error. The facade guards (FA-5, FA-6) must pass on baseline.
 *
 * ── Input shapes chosen by this file (the green fix must accept them) ─────────
 *
 * SeekTimestampGuard (src/utils/seek-timestamp-guard.ts)
 *   new SeekTimestampGuard()
 *   arm(fromMs, targetMs, rate, nowMs)  fromMs = position when the seek went out,
 *                                        rate = numeric playback rate
 *   accept(tsMs, nowMs): boolean         false = stale pre-seek timestamp
 *   released: boolean                    true after a timestamp near the target
 *
 * readInboundVideo(stats) (src/core/media-health.ts)
 *   stats: an RTCStatsReport-like Map (forEach / values) of reports.
 *   Reports with type 'inbound-rtp' and kind 'video' are summed.
 *   Returns a reading with { framesDecoded, packetsReceived, decodeCounter }.
 *   DecodedFrameTracker.sample(reading, nowMs) takes that reading as is.
 *
 * classifyStreamChange(input) (src/core/stream-change-classifier.ts)
 *   input = {
 *     live: boolean;                 // connection is in LIVE mode
 *     mse: boolean;                  // the PC delivers through MSE, not SRTP
 *     trackMuted: boolean | null;    // remote video track muted; null = no track yet
 *     health: PcMediaHealth | null;  // DecodedFrameTracker.snapshot() of that PC
 *   }
 *
 * chooseCodecChangeTarget(input) (src/core/codec-change-target.ts)
 *   input = {
 *     live: boolean;
 *     timestampMs?: number;                     // 301 timestampMs (codec-change position)
 *     currentPositionMs: number;                // CC archive position (seek target after a seek)
 *     lastUserSeekAtMs: number | null;          // wall time of the last user seek
 *     lastAcceptedTimestampAtMs: number | null; // wall time of the last accepted DC timestamp
 *     previous: {                               // the session this 301 came from, when it was
 *       rule: 'firstNewCodec' | 'nudge' | 'seekWins'; // itself opened by a codec-change rebuild
 *       openedAtMs: number;                     // timeline position the session opened at
 *       lastTimestampMs: number | null;         // last media position it reached (null = none)
 *     } | null;
 *   }
 *   "died at its open position" = lastTimestampMs null or < openedAtMs + NO_PROGRESS_MS.
 *
 * evaluateNoMedia(input) (src/core/no-media-detector.ts, no renegotiation input, C2)
 *   input = {
 *     nowMs: number;
 *     role: 'base' | 'upgrade';
 *     live: boolean;
 *     paused: boolean;               // user pause
 *     dataPaused: boolean;           // pause from archive data availability
 *     hidden: boolean;               // tab hidden
 *     health: PcMediaHealth | null;  // decodeCounter 'absent' suppresses a verdict;
 *                                    // 'noReport' (no RTP at all) is evidence of no media
 *     sessionOpenedAtMs: number;     // wall time the PC session opened
 *     openedByRetry: boolean;        // the session is an automatic rebuild after a no-media verdict
 *     lastUserSeekAtMs: number | null;
 *     rate: number;
 *   }
 *
 * RoleSpanBudget (src/core/role-span-budget.ts): new RoleSpanBudget(), methods per contract.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Facade mocks (copied from tests/unit/legacy-adapter.test.ts:8-142) ──────

const { mockState, MockStreamManager, MockCameraConnection } = vi.hoisted(() => {
  const mockState = {
    configureArgs: null as any,
    configureCalls: 0,
    connections: new Map<string, any>(),
    lastConnectArgs: null as any,
    positionCalls: [] as any[],
    positionCallArgs: [] as any[][],
    cameraPositionCalls: [] as any[],
    speedCalls: [] as any[],
    togglePlayingCalls: 0,
    closeAllCalls: 0,
    disposed: false,
  };

  class MockCameraConnection {
    connectionKey: string;
    private _listeners = new Map<string, Array<(...args: any[]) => void>>();

    constructor(connectionKey: string) {
      this.connectionKey = connectionKey;
    }

    on(event: string, listener: (...args: any[]) => void): () => void {
      if (!this._listeners.has(event)) {
        this._listeners.set(event, []);
      }
      this._listeners.get(event)!.push(listener);
      return () => {
        const listeners = this._listeners.get(event);
        if (listeners) {
          const idx = listeners.indexOf(listener);
          if (idx >= 0) listeners.splice(idx, 1);
        }
      };
    }

    _emit(event: string, detail: any): void {
      const listeners = this._listeners.get(event);
      if (listeners) {
        for (const listener of [...listeners]) {
          listener(detail);
        }
      }
    }

    _listenerCount(event: string): number {
      return this._listeners.get(event)?.length ?? 0;
    }

    updatePosition = vi.fn();
    updateSpeed = vi.fn();
    setDataPaused = vi.fn().mockReturnValue(true);
    activeStreamIndex = 1;
    activeStream: MediaStream | null = null;
    unsupportedCodec: string | null = null;
    getPlayingCodec = vi.fn().mockResolvedValue('video/H265');
    setVideoElement = vi.fn();
    dispose = vi.fn().mockResolvedValue(undefined);

    // CLOUD-18835 local additions (contract 4.2).
    reconnect = vi.fn().mockReturnValue(true);
    noMediaDetectorActive = vi.fn().mockReturnValue(false);
    terminalState: any = null;
  }

  class MockStreamManager {
    static _instance: MockStreamManager | null = null;

    static configure(config: any): void {
      mockState.configureArgs = config;
      mockState.configureCalls++;
      MockStreamManager._instance = new MockStreamManager();
    }

    static getInstance(): MockStreamManager {
      if (!MockStreamManager._instance) {
        throw new Error('StreamManager not configured');
      }
      return MockStreamManager._instance;
    }

    static reset(): void {
      MockStreamManager._instance = null;
    }

    connect(config: any, videoElement?: HTMLVideoElement): MockCameraConnection {
      mockState.lastConnectArgs = { config, videoElement };
      const key = `${config.systemId}:${config.cameraId}`;
      let connection = mockState.connections.get(key);
      if (!connection) {
        connection = new MockCameraConnection(key);
        mockState.connections.set(key, connection);
      }
      return connection;
    }

    getConnection(key: string): MockCameraConnection | null {
      return mockState.connections.get(key) ?? null;
    }

    // Records the full argument list, so FA-5 can see a second argument.
    updatePosition(...args: any[]): void {
      mockState.positionCalls.push(args[0]);
      mockState.positionCallArgs.push(args);
    }

    updateCameraPosition(cameraId: { id: string; systemId: string }, positionMs: number): void {
      mockState.cameraPositionCalls.push({ cameraId, positionMs });
    }

    togglePlaying(): void {
      mockState.togglePlayingCalls++;
    }

    updateSpeed(speed: number | 'unlimited'): void {
      mockState.speedCalls.push(speed);
    }

    async closeAll(): Promise<void> {
      mockState.closeAllCalls++;
      mockState.disposed = true;
    }
  }

  return { mockState, MockStreamManager, MockCameraConnection };
});

vi.mock('../../src/core/stream-manager', () => ({
  StreamManager: MockStreamManager,
}));

vi.mock('../../src/core/camera-connection', () => ({
  CameraConnection: MockCameraConnection,
}));

import { WebRTCStreamManager } from '../../src/facade/legacy-adapter';
import { ConnectionError, TargetStream } from '../../src/types';
import type { WebRtcUrlConfig } from '../../src/types';

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Loads a module that may not exist yet. A missing module gives `{}`.
 * Any other import error (syntax or runtime error in a module that exists) is
 * rethrown, so a broken green module shows its real error, not "undefined".
 */
async function load(path: string): Promise<any> {
  try {
    return await import(/* @vite-ignore */ path);
  } catch (err) {
    const message = String((err as Error)?.message ?? err);
    if (/Failed to load url|Cannot find module|Does the file exist/i.test(message)) {
      return {};
    }
    throw err;
  }
}

const SEEK_GUARD = '../../src/utils/seek-timestamp-guard';
const MEDIA_HEALTH = '../../src/core/media-health';
const CLASSIFIER = '../../src/core/stream-change-classifier';
const TARGET = '../../src/core/codec-change-target';
const NO_MEDIA = '../../src/core/no-media-detector';
const BUDGET = '../../src/core/role-span-budget';
const INDEX = '../../src/index';

/** A getStats() Map with the given reports. */
function statsOf(...reports: Array<Record<string, unknown>>): Map<string, any> {
  const map = new Map<string, any>();
  reports.forEach((r, i) => map.set(String(r.id ?? `r${i}`), { id: `r${i}`, timestamp: 0, ...r }));
  return map;
}

/** One inbound-rtp video report (contract 4.4 `videoStats`). */
function videoStats(c: { framesDecoded?: number; packetsReceived: number }): Map<string, any> {
  return statsOf({ type: 'inbound-rtp', kind: 'video', ...c });
}

/** A PcMediaHealth value. Default: nothing received yet, counter present. */
function health(over: Partial<Record<string, unknown>> = {}): any {
  return {
    framesDecoded: 0,
    packetsReceived: 0,
    firstDecodedAt: null,
    lastDecodedAt: null,
    firstPacketAt: null,
    lastPacketAt: null,
    sampledAt: null,
    decodeCounter: 'present',
    ...over,
  };
}

function resetMockState(): void {
  mockState.configureArgs = null;
  mockState.configureCalls = 0;
  mockState.connections.clear();
  mockState.lastConnectArgs = null;
  mockState.positionCalls = [];
  mockState.positionCallArgs = [];
  mockState.cameraPositionCalls = [];
  mockState.speedCalls = [];
  mockState.togglePlayingCalls = 0;
  mockState.closeAllCalls = 0;
  mockState.disposed = false;
  MockStreamManager.reset();
}

async function resetFacade(): Promise<void> {
  await WebRTCStreamManager.closeAll();
  WebRTCStreamManager.logger = undefined;
  WebRTCStreamManager.USE_UNRELIABLE_DATA_CHANNEL = true;
  WebRTCStreamManager.RELAY_URL = '{systemId}.relay.vmsproxy.com';
  WebRTCStreamManager.maxBehind = 5;
  WebRTCStreamManager.USE_RELAY_PREFIX = false;
  WebRTCStreamManager.position = 0;
}

function makeUrlConfig(systemId: string, cameraId: string): WebRtcUrlConfig {
  return { systemId, cameraId, accessToken: 'test-token', targetStream: TargetStream.AUTO } as WebRtcUrlConfig;
}

/** Connects one camera and returns the facade instance and its mock connection. */
function setupInstance() {
  const obs = WebRTCStreamManager.connect(makeUrlConfig('sys1', 'cam1'));
  const emissions: any[] = [];
  const sub = obs.subscribe((value) => emissions.push(value));
  const connection = mockState.connections.get('sys1:cam1')!;
  connection._emit('track', {
    track: {} as MediaStreamTrack,
    streams: [{ id: 'stream-1' } as unknown as MediaStream],
  });
  const facade = emissions[0][2] as WebRTCStreamManager;
  return { facade, connection, sub };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date', 'performance'] });
  vi.setSystemTime(0);
  resetMockState();
});

afterEach(async () => {
  await resetFacade();
  resetMockState();
  vi.useRealTimers();
});

// ─── SG: SeekTimestampGuard ─────────────────────────────────────────────────

describe('CLOUD-18835 SeekTimestampGuard', () => {
  async function newGuard(): Promise<any> {
    const mod = await load(SEEK_GUARD);
    expect(typeof mod.SeekTimestampGuard).toBe('function');
    return new mod.SeekTimestampGuard();
  }

  it('CLOUD-18835 SG-1 rejects a pre-seek timestamp', async () => {
    // Given a guard that was never armed (a PC with no seek), then every timestamp is accepted
    const idle = await newGuard();
    expect(idle.accept(100_800, 800)).toBe(true);
    // Given a seek from 100_000 to 200_000 at 1x at t=0
    const guard = await newGuard();
    guard.arm(100_000, 200_000, 1, 0);
    // When a timestamp that continues the old stream arrives at t=800
    // Then it is rejected and the guard stays armed
    expect(guard.accept(100_800, 800)).toBe(false);
    expect(guard.released).toBe(false);
  });

  it('CLOUD-18835 SG-2 accepts a timestamp near the target and releases', async () => {
    // Given an armed guard
    const guard = await newGuard();
    guard.arm(100_000, 200_000, 1, 0);
    // When a timestamp within 1500 ms of the target arrives
    expect(guard.accept(200_500, 800)).toBe(true);
    // Then the guard is released, and any later timestamp is accepted
    expect(guard.released).toBe(true);
    expect(guard.accept(100_900, 900)).toBe(true);

    // Given a forward seek into a gap, when the server answers from the next chunk
    // (a timestamp far past the target), then it is accepted (RG7: the marker follows it)
    const gap = await newGuard();
    gap.arm(100_000, 200_000, 1, 0);
    expect(gap.accept(260_000, 800)).toBe(true);
  });

  it('CLOUD-18835 SG-3 pre-seek window advances at the playback rate', async () => {
    // Given a seek at 2x
    const guard = await newGuard();
    guard.arm(100_000, 200_000, 2, 0);
    // When the old stream continues at 2x for 4000 ms (ts = from + 2 * 4000)
    // Then the timestamp is still inside the pre-seek window and is rejected
    expect(guard.accept(108_000, 4_000)).toBe(false);
    // Contrast: at 1x the same timestamp is past the window (100_000 + 1500 + 4000) and is accepted
    const slow = await newGuard();
    slow.arm(100_000, 200_000, 1, 0);
    expect(slow.accept(108_000, 4_000)).toBe(true);
  });

  it('CLOUD-18835 SG-4 backward seek rejects timestamps that continue the old window', async () => {
    // Given a backward seek from 100_000 to 50_000
    const guard = await newGuard();
    guard.arm(100_000, 50_000, 1, 0);
    // When a timestamp later than the target, inside the old window, arrives
    // Then it is rejected; a timestamp at the target is accepted
    expect(guard.accept(100_500, 500)).toBe(false);
    expect(guard.accept(50_200, 600)).toBe(true);
    expect(guard.released).toBe(true);
  });

  it('CLOUD-18835 SG-5 chain of two seeks rejects both stale windows until the last target', async () => {
    // Given a seek 100_000 -> 200_000 at t=0, and a second seek 200_000 -> 500_000 at t=1500
    const guard = await newGuard();
    guard.arm(100_000, 200_000, 1, 0);
    guard.arm(200_000, 500_000, 1, 1_500);
    // When timestamps from the first pre-seek window and from between the seeks arrive
    // Then both are rejected
    expect(guard.accept(101_000, 1_600)).toBe(false);
    expect(guard.accept(200_400, 1_700)).toBe(false);
    expect(guard.released).toBe(false);
    // When a timestamp near the last target arrives, then it is accepted
    expect(guard.accept(500_300, 1_800)).toBe(true);
    expect(guard.released).toBe(true);
  });

  it('CLOUD-18835 SG-6 anchors age out after SEEK_GUARD_TIMEOUT_MS', async () => {
    const mod = await load(SEEK_GUARD);
    expect(mod.SEEK_GUARD_TIMEOUT_MS).toBe(12_000);
    expect(mod.SEEK_TS_TOLERANCE_MS).toBe(1_500);
    // Given a seek at t=0
    const guard = new mod.SeekTimestampGuard();
    guard.arm(100_000, 200_000, 1, 0);
    // When a pre-seek timestamp arrives just before the timeout, then it is rejected
    expect(guard.accept(100_500, 11_999)).toBe(false);
    // When the same timestamp arrives at the timeout, then it is accepted
    expect(guard.accept(100_500, 12_000)).toBe(true);
  });

  it('CLOUD-18835 SG-7 exports SEEK_TS_TOLERANCE_MS = 1500 from src/index.ts', async () => {
    // Given the package root, then the tolerance is a public constant
    const index = await load(INDEX);
    expect(typeof index.PeerConnectionWrapper).toBe('function'); // the root module loaded
    expect(index.SEEK_TS_TOLERANCE_MS).toBe(1_500);
  });
});

// ─── MH: readInboundVideo + DecodedFrameTracker ─────────────────────────────

describe('CLOUD-18835 media health', () => {
  it('CLOUD-18835 MH-1 readInboundVideo reads and sums inbound-rtp video counters', async () => {
    const mod = await load(MEDIA_HEALTH);
    expect(typeof mod.readInboundVideo).toBe('function');

    // Given two inbound video reports plus audio and outbound noise
    const two = statsOf(
      { type: 'inbound-rtp', kind: 'video', framesDecoded: 10, packetsReceived: 100 },
      { type: 'inbound-rtp', kind: 'video', framesDecoded: 5, packetsReceived: 50 },
      { type: 'inbound-rtp', kind: 'audio', packetsReceived: 999 },
      { type: 'outbound-rtp', kind: 'video', framesEncoded: 7, packetsSent: 70 },
    );
    // Then the video counters are summed and the counter is present
    const r = mod.readInboundVideo(two);
    expect(r.framesDecoded).toBe(15);
    expect(r.packetsReceived).toBe(150);
    expect(r.decodeCounter).toBe('present');

    // Given a video report with no framesDecoded, then the counter is absent
    const absent = mod.readInboundVideo(videoStats({ packetsReceived: 40 }));
    expect(absent.packetsReceived).toBe(40);
    expect(absent.decodeCounter).toBe('absent');

    // Given no inbound video report, then decodeCounter is 'noReport'
    const none = mod.readInboundVideo(statsOf({ type: 'inbound-rtp', kind: 'audio', packetsReceived: 3 }));
    expect(none.decodeCounter).toBe('noReport');
  });

  it('CLOUD-18835 MH-2 DecodedFrameTracker timestamps follow counter growth', async () => {
    const mod = await load(MEDIA_HEALTH);
    expect(typeof mod.DecodedFrameTracker).toBe('function');
    const read = (framesDecoded: number, packetsReceived: number) =>
      mod.readInboundVideo(videoStats({ framesDecoded, packetsReceived }));

    const t = new mod.DecodedFrameTracker();
    // Given a first sample with nothing received
    t.sample(read(0, 0), 500);
    let s = t.snapshot();
    expect(s.firstDecodedAt).toBeNull();
    expect(s.firstPacketAt).toBeNull();
    expect(s.sampledAt).toBe(500);

    // When packets grow and frames do not, then only the packet times move
    t.sample(read(0, 10), 1_000);
    s = t.snapshot();
    expect(s.firstPacketAt).toBe(1_000);
    expect(s.lastPacketAt).toBe(1_000);
    expect(s.firstDecodedAt).toBeNull();
    expect(s.lastDecodedAt).toBeNull();

    // When both grow, then both move
    t.sample(read(5, 20), 2_000);
    s = t.snapshot();
    expect(s.firstDecodedAt).toBe(2_000);
    expect(s.lastDecodedAt).toBe(2_000);
    expect(s.lastPacketAt).toBe(2_000);
    expect(s.framesDecoded).toBe(5);
    expect(s.packetsReceived).toBe(20);

    // When nothing grows, then only sampledAt moves
    t.sample(read(5, 20), 3_000);
    s = t.snapshot();
    expect(s.lastDecodedAt).toBe(2_000);
    expect(s.lastPacketAt).toBe(2_000);
    expect(s.sampledAt).toBe(3_000);

    // When only frames grow, then only the decode time moves
    t.sample(read(6, 20), 4_000);
    s = t.snapshot();
    expect(s.firstDecodedAt).toBe(2_000);
    expect(s.lastDecodedAt).toBe(4_000);
    expect(s.firstPacketAt).toBe(1_000);
    expect(s.lastPacketAt).toBe(2_000);
    expect(s.decodeCounter).toBe('present');

    // When a sample older than the last one arrives, then it is dropped
    t.sample(read(50, 500), 3_500);
    s = t.snapshot();
    expect(s.framesDecoded).toBe(6);
    expect(s.packetsReceived).toBe(20);
    expect(s.lastDecodedAt).toBe(4_000);
    expect(s.sampledAt).toBe(4_000);
  });
});

// ─── CL: classifyStreamChange ───────────────────────────────────────────────

describe('CLOUD-18835 classifyStreamChange', () => {
  it('CLOUD-18835 CL-1 classifies a 301 as ignored, afterFrames or beforeFirstFrame', async () => {
    const mod = await load(CLASSIFIER);
    expect(typeof mod.classifyStreamChange).toBe('function');
    const playing = health({ framesDecoded: 10, firstDecodedAt: 1_000, lastDecodedAt: 2_000, packetsReceived: 30, firstPacketAt: 900, lastPacketAt: 2_000, sampledAt: 2_000 });
    const base = { live: false, mse: false, trackMuted: true, health: health({ sampledAt: 2_000 }) };

    // Given live, or an MSE PC, then the 301 is ignored (even with frames)
    expect(mod.classifyStreamChange({ ...base, live: true, health: playing, trackMuted: false })).toBe('ignored');
    expect(mod.classifyStreamChange({ ...base, mse: true, health: playing, trackMuted: false })).toBe('ignored');

    // Given a decoded frame, then afterFrames
    expect(mod.classifyStreamChange({ ...base, health: playing })).toBe('afterFrames');
    // Given an unmuted track and no stats yet, then afterFrames
    expect(mod.classifyStreamChange({ ...base, trackMuted: false, health: null })).toBe('afterFrames');
    // Given a first video packet and no frame, then afterFrames
    expect(
      mod.classifyStreamChange({ ...base, health: health({ packetsReceived: 3, firstPacketAt: 1_500, lastPacketAt: 1_500, sampledAt: 2_000 }) }),
    ).toBe('afterFrames');

    // Given nothing received and a muted track, then beforeFirstFrame
    expect(mod.classifyStreamChange(base)).toBe('beforeFirstFrame');
    expect(mod.classifyStreamChange({ ...base, trackMuted: null, health: null })).toBe('beforeFirstFrame');
  });
});

// ─── TG: chooseCodecChangeTarget ────────────────────────────────────────────

describe('CLOUD-18835 chooseCodecChangeTarget', () => {
  const archive = {
    live: false,
    timestampMs: 150_000,
    currentPositionMs: 149_000,
    lastUserSeekAtMs: 1_000 as number | null,
    lastAcceptedTimestampAtMs: 4_000 as number | null, // a timestamp was accepted after the seek
    previous: null as any,
  };

  async function target(): Promise<any> {
    const mod = await load(TARGET);
    expect(typeof mod.chooseCodecChangeTarget).toBe('function');
    return mod;
  }

  it('CLOUD-18835 TG-1 live skips', async () => {
    const mod = await target();
    // Given live, when a 301 arrives, then no rebuild target
    expect(mod.chooseCodecChangeTarget({ ...archive, live: true }).rule).toBe('skip');
  });

  it('CLOUD-18835 TG-2 a seek after the last accepted timestamp wins', async () => {
    const mod = await target();
    // Given a user seek to 200_000 after the last accepted timestamp
    const r = mod.chooseCodecChangeTarget({
      ...archive,
      currentPositionMs: 200_000,
      lastUserSeekAtMs: 5_000,
      lastAcceptedTimestampAtMs: 4_000,
    });
    // Then the rebuild opens at the seek target
    expect(r).toEqual({ rule: 'seekWins', positionMs: 200_000 });
    // Also with no accepted timestamp at all after the seek
    const r2 = mod.chooseCodecChangeTarget({ ...archive, currentPositionMs: 200_000, lastUserSeekAtMs: 5_000, lastAcceptedTimestampAtMs: null });
    expect(r2).toEqual({ rule: 'seekWins', positionMs: 200_000 });
  });

  it('CLOUD-18835 TG-3 no timestampMs skips', async () => {
    const mod = await target();
    // Given a 301 without timestampMs and no recent seek, then skip
    const { timestampMs: _drop, ...noTs } = archive;
    expect(mod.chooseCodecChangeTarget(noTs).rule).toBe('skip');
  });

  it('CLOUD-18835 TG-4 firstNewCodec opens at timestampMs + 1', async () => {
    const mod = await target();
    // Given continuous play and a 301 at 150_000, then rebuild at 150_001
    expect(mod.chooseCodecChangeTarget(archive)).toEqual({ rule: 'firstNewCodec', positionMs: 150_001 });
    // Given a previous firstNewCodec session that progressed, then firstNewCodec again
    const progressed = { rule: 'firstNewCodec', openedAtMs: 150_001, lastTimestampMs: 160_000 };
    expect(mod.chooseCodecChangeTarget({ ...archive, timestampMs: 170_000, previous: progressed })).toEqual({
      rule: 'firstNewCodec',
      positionMs: 170_001,
    });
  });

  it('CLOUD-18835 TG-5 nudge when the firstNewCodec session died at its open position', async () => {
    const mod = await target();
    expect(mod.NO_PROGRESS_MS).toBe(1_000);
    expect(mod.BOUNDARY_NUDGE_MS).toBe(2_000);
    // Given the previous firstNewCodec session opened at 150_001 and reached only 150_500
    const died = { rule: 'firstNewCodec', openedAtMs: 150_001, lastTimestampMs: 150_500 };
    // When its 301 says 150_000, then nudge at max(150_000, 150_001) + 2000
    expect(mod.chooseCodecChangeTarget({ ...archive, previous: died })).toEqual({ rule: 'nudge', positionMs: 152_001 });
    // When its 301 says 150_200 and the session reached no timestamp, then nudge at 150_200 + 2000
    const silent = { rule: 'firstNewCodec', openedAtMs: 150_001, lastTimestampMs: null };
    expect(mod.chooseCodecChangeTarget({ ...archive, timestampMs: 150_200, previous: silent })).toEqual({
      rule: 'nudge',
      positionMs: 152_200,
    });
  });

  it('CLOUD-18835 TG-6 handOff when the nudge session died at its open position', async () => {
    const mod = await target();
    // Given the previous nudge session opened at 152_001 and made no progress
    const died = { rule: 'nudge', openedAtMs: 152_001, lastTimestampMs: 152_100 };
    // Then the role is handed off (terminal), no further position
    expect(mod.chooseCodecChangeTarget({ ...archive, timestampMs: 152_000, previous: died }).rule).toBe('handOff');
    const silent = { rule: 'nudge', openedAtMs: 152_001, lastTimestampMs: null };
    expect(mod.chooseCodecChangeTarget({ ...archive, timestampMs: 152_000, previous: silent }).rule).toBe('handOff');
  });
});

describe('CLOUD-18835 chooseCodecChangeTarget: seek before the session opened', () => {
  it('CLOUD-18835 TG-7 a user seek before the rebuilt session opened does not win over the nudge', async () => {
    const mod = await load(TARGET);
    // Given a user seek at 5_000, then a firstNewCodec rebuild that opened at 6_000
    // and reached no accepted timestamp before its own 301
    const silent = { rule: 'firstNewCodec', openedAtMs: 150_001, lastTimestampMs: null };
    const r = mod.chooseCodecChangeTarget({
      live: false,
      timestampMs: 150_001,
      currentPositionMs: 150_001,
      lastUserSeekAtMs: 5_000,
      lastAcceptedTimestampAtMs: null,
      sessionStartedAtMs: 6_000,
      previous: silent,
    });
    // Then the old seek is ignored: nudge past the boundary
    expect(r).toEqual({ rule: 'nudge', positionMs: 152_001 });
    // And a seek after the session opened still wins
    const r2 = mod.chooseCodecChangeTarget({
      live: false,
      timestampMs: 150_001,
      currentPositionMs: 200_000,
      lastUserSeekAtMs: 7_000,
      lastAcceptedTimestampAtMs: null,
      sessionStartedAtMs: 6_000,
      previous: silent,
    });
    expect(r2).toEqual({ rule: 'seekWins', positionMs: 200_000 });
  });
});

// ─── BG: RoleSpanBudget ─────────────────────────────────────────────────────

describe('CLOUD-18835 RoleSpanBudget', () => {
  async function budget(): Promise<{ mod: any; b: any }> {
    const mod = await load(BUDGET);
    expect(typeof mod.RoleSpanBudget).toBe('function');
    return { mod, b: new mod.RoleSpanBudget() };
  }

  it('CLOUD-18835 BG-1 codecMismatch is terminal at once', async () => {
    const { b } = await budget();
    // Given no failure, when a codecMismatch is recorded, then terminal at once
    expect(b.record('base', 'codecMismatch', 100_000, 0)).toBe('terminal');
    // Then the span is terminal, a far position is not
    expect(b.isTerminalAt('base', 100_000)).toBe(true);
    expect(b.isTerminalAt('base', 100_000 + 50_000)).toBe(false);
  });

  it('CLOUD-18835 BG-2 codecChange allows 2 rebuilds per span', async () => {
    const { mod, b } = await budget();
    expect(mod.SPAN_RADIUS_MS).toBe(10_000);
    // Given three codec changes within one span, then retry, retry, terminal
    expect(b.record('upgrade', 'codecChange', 100_000, 0)).toBe('retry');
    expect(b.record('upgrade', 'codecChange', 102_000, 3_000)).toBe('retry');
    expect(b.record('upgrade', 'codecChange', 104_000, 6_000)).toBe('terminal');
    expect(b.isTerminalAt('upgrade', 103_000)).toBe(true);
  });

  it('CLOUD-18835 BG-3 noMedia and stall allow 1 rebuild per span', async () => {
    const { b } = await budget();
    // Given noMedia twice in one span, then retry, terminal
    expect(b.record('base', 'noMedia', 100_000, 0)).toBe('retry');
    expect(b.record('base', 'noMedia', 101_000, 15_000)).toBe('terminal');
    // Given stall twice in one span (other role), then retry, terminal
    expect(b.record('upgrade', 'stall', 300_000, 0)).toBe('retry');
    expect(b.record('upgrade', 'stall', 302_000, 13_000)).toBe('terminal');
  });

  it('CLOUD-18835 BG-4 a failure outside the span radius opens a new span', async () => {
    const { b } = await budget();
    // Given a noMedia at 100_000
    expect(b.record('base', 'noMedia', 100_000, 0)).toBe('retry');
    // When the next noMedia is more than 10_000 ms from the span start, then retry (new span)
    expect(b.record('base', 'noMedia', 111_000, 15_000)).toBe('retry');
    expect(b.isTerminalAt('base', 100_000)).toBe(false);
  });

  it('CLOUD-18835 BG-5 6 failures per role in 600000 ms are camera terminal', async () => {
    const { mod, b } = await budget();
    expect(mod.ROLE_FAILURE_CAP).toBe(6);
    expect(mod.ROLE_FAILURE_WINDOW_MS).toBe(600_000);
    // Given 5 failures of one role, each in its own span, within 10 minutes
    for (let i = 0; i < 5; i++) {
      expect(b.record('upgrade', 'noMedia', 100_000 + i * 20_000, i * 60_000)).toBe('retry');
    }
    // When the 6th failure comes (its own span too), then terminal, at any position
    expect(b.record('upgrade', 'noMedia', 200_000, 300_000)).toBe('terminal');
    expect(b.isTerminalAt('upgrade', 5_000_000)).toBe(true);
    // The other role is not affected
    expect(b.isTerminalAt('base', 5_000_000)).toBe(false);
  });

  it('CLOUD-18835 BG-6 roles independent; clear, isTerminalAt and noteStable', async () => {
    const { mod, b } = await budget();
    expect(mod.STABLE_MS).toBe(15_000);
    // Given the upgrade terminal at 100_000, then the base is not
    b.record('upgrade', 'codecMismatch', 100_000, 0);
    expect(b.record('base', 'noMedia', 100_000, 0)).toBe('retry');
    expect(b.isTerminalAt('upgrade', 100_000)).toBe(true);
    expect(b.isTerminalAt('base', 100_000)).toBe(false);

    // When clear('upgrade'), then only the upgrade is cleared
    b.clear('upgrade');
    expect(b.isTerminalAt('upgrade', 100_000)).toBe(false);
    expect(b.record('base', 'noMedia', 100_500, 1_000)).toBe('terminal');

    // When clear(), then all roles are cleared
    b.record('upgrade', 'codecMismatch', 100_000, 1_000);
    b.clear();
    expect(b.isTerminalAt('upgrade', 100_000)).toBe(false);
    expect(b.isTerminalAt('base', 100_000)).toBe(false);

    // noteStable shorter than STABLE_MS keeps the span
    const short = new mod.RoleSpanBudget();
    expect(short.record('base', 'noMedia', 100_000, 0)).toBe('retry');
    short.noteStable('base', 1_000);
    short.noteStable('base', 5_000);
    expect(short.record('base', 'noMedia', 100_000, 5_000)).toBe('terminal');

    // noteStable for STABLE_MS clears that role's spans
    const stable = new mod.RoleSpanBudget();
    expect(stable.record('base', 'noMedia', 100_000, 0)).toBe('retry');
    stable.noteStable('base', 1_000);
    stable.noteStable('base', 16_000);
    expect(stable.record('base', 'noMedia', 100_000, 16_000)).toBe('retry');
  });
});

// ─── NM: evaluateNoMedia ────────────────────────────────────────────────────

describe('CLOUD-18835 evaluateNoMedia', () => {
  /** Archive, base, 1x, session opened at 1000, packets since 1500, no frame. */
  function input(over: Record<string, unknown> = {}): any {
    const nowMs = (over.nowMs as number) ?? 2_000;
    return {
      nowMs,
      role: 'base',
      live: false,
      paused: false,
      dataPaused: false,
      hidden: false,
      health: health({ packetsReceived: 50, firstPacketAt: 1_500, lastPacketAt: nowMs, sampledAt: nowMs }),
      sessionOpenedAtMs: 1_000,
      openedByRetry: false,
      lastUserSeekAtMs: null,
      rate: 1,
      ...over,
    };
  }

  /** 100 frames, 40 ms apart, from 1500 to 5460; then flat. */
  function framesUntil5460(nowMs: number): any {
    return health({
      framesDecoded: 100,
      firstDecodedAt: 1_500,
      lastDecodedAt: 5_460,
      packetsReceived: 300,
      firstPacketAt: 1_400,
      lastPacketAt: 5_460,
      sampledAt: nowMs,
    });
  }

  async function detector(): Promise<any> {
    const mod = await load(NO_MEDIA);
    expect(typeof mod.evaluateNoMedia).toBe('function');
    return mod;
  }

  it('CLOUD-18835 NM-1 noFirstFrame after NO_FIRST_FRAME_MS, 30000 after a rebuild', async () => {
    const mod = await detector();
    expect(mod.NO_FIRST_FRAME_MS).toBe(15_000);
    expect(mod.NO_FIRST_FRAME_RETRY_MS).toBe(30_000);
    // Given a session opened at 1000 with no decoded frame
    // Then no verdict before the limit, noFirstFrame at the limit
    expect(mod.evaluateNoMedia(input({ nowMs: 15_999 }))).toBeNull();
    expect(mod.evaluateNoMedia(input({ nowMs: 16_000 }))).toBe('noFirstFrame');
    // Given the session is an automatic rebuild, then the limit is 30000
    expect(mod.evaluateNoMedia(input({ nowMs: 16_000, openedByRetry: true }))).toBeNull();
    expect(mod.evaluateNoMedia(input({ nowMs: 30_999, openedByRetry: true }))).toBeNull();
    expect(mod.evaluateNoMedia(input({ nowMs: 31_000, openedByRetry: true }))).toBe('noFirstFrame');
    // Given a totally silent base (no RTP packet, so no inbound video report), then 'noReport'
    // is evidence of no media, not a missing counter: noFirstFrame at the same limit
    const silent = (nowMs: number) => health({ decodeCounter: 'noReport', sampledAt: nowMs });
    expect(mod.evaluateNoMedia(input({ nowMs: 15_999, health: silent(15_999) }))).toBeNull();
    expect(mod.evaluateNoMedia(input({ nowMs: 16_000, health: silent(16_000) }))).toBe('noFirstFrame');
  });

  it('CLOUD-18835 NM-2 stalled after STALLED_MS with no new frame', async () => {
    const mod = await detector();
    expect(mod.STALLED_MS).toBe(13_000);
    // Given frames until 5460, then flat
    // Then no verdict 12_999 ms after the last frame, stalled at 13_000
    expect(mod.evaluateNoMedia(input({ nowMs: 18_459, health: framesUntil5460(18_459) }))).toBeNull();
    expect(mod.evaluateNoMedia(input({ nowMs: 18_460, health: framesUntil5460(18_460) }))).toBe('stalled');
  });

  it('CLOUD-18835 NM-3 no verdict after a seek settle window, live, paused, data-paused, hidden, absent counter', async () => {
    const mod = await detector();
    expect(mod.SEEK_SETTLE_MS).toBe(1_500);
    // Given frames that stopped at 5460 (stalled long ago) and a user seek at 30_000
    // Then no verdict within SEEK_SETTLE_MS after the seek
    for (const nowMs of [30_000, 30_750, 31_499]) {
      expect(mod.evaluateNoMedia(input({ nowMs, health: framesUntil5460(nowMs), lastUserSeekAtMs: 30_000 }))).toBeNull();
    }
    // Given no frame for a very long time, then no verdict in live, paused, data-paused, hidden
    const late = { nowMs: 1_000_000 };
    expect(mod.evaluateNoMedia(input({ ...late }))).toBe('noFirstFrame'); // control: the case is a verdict
    expect(mod.evaluateNoMedia(input({ ...late, live: true }))).toBeNull();
    expect(mod.evaluateNoMedia(input({ ...late, paused: true }))).toBeNull();
    expect(mod.evaluateNoMedia(input({ ...late, dataPaused: true }))).toBeNull();
    expect(mod.evaluateNoMedia(input({ ...late, hidden: true }))).toBeNull();
    // Given the browser has no framesDecoded counter, then no verdict
    expect(
      mod.evaluateNoMedia(
        input({ ...late, health: health({ packetsReceived: 50, firstPacketAt: 1_500, lastPacketAt: 999_000, sampledAt: 1_000_000, decodeCounter: 'absent' }) }),
      ),
    ).toBeNull();
  });

  it('CLOUD-18835 NM-4 encrypted archive: packets and zero frames give noFirstFrame at 15000 (CLOUD-17710)', async () => {
    const mod = await detector();
    // Given packets keep arriving and framesDecoded stays 0 (encrypted archive, unknown IV)
    const encrypted = (nowMs: number) =>
      health({ framesDecoded: 0, packetsReceived: 5_000, firstPacketAt: 1_200, lastPacketAt: nowMs, sampledAt: nowMs });
    for (const role of ['base', 'upgrade']) {
      // Then no verdict before 15_000 after open, noFirstFrame at it
      expect(mod.evaluateNoMedia(input({ role, nowMs: 15_999, health: encrypted(15_999) }))).toBeNull();
      expect(mod.evaluateNoMedia(input({ role, nowMs: 16_000, health: encrypted(16_000) }))).toBe('noFirstFrame');
    }
  });
});

// ─── FA: facade and enum ────────────────────────────────────────────────────

describe('CLOUD-18835 facade and enum', () => {
  it('CLOUD-18835 FA-1 ConnectionError.noMedia is "noMedia" and the enum has 9 members', () => {
    // Given the V2 ConnectionError enum, then it has the new terminal value
    expect((ConnectionError as any).noMedia).toBe('noMedia');
    expect(Object.keys(ConnectionError)).toHaveLength(9);
  });

  it('CLOUD-18835 FA-2 facade instance updatePosition forwards origin "resync"', () => {
    // Given a facade instance
    const { facade, connection, sub } = setupInstance();
    // When the app resyncs the position through the instance
    facade.updatePosition(1_234_000);
    // Then the connection gets the 'resync' origin
    expect(connection.updatePosition).toHaveBeenCalledWith(1_234_000, 'resync');
    sub.unsubscribe();
  });

  it('CLOUD-18835 FA-3 facade instance reconnect returns the connection boolean', () => {
    // Given a connection whose reconnect refuses (budget terminal)
    const { facade, connection, sub } = setupInstance();
    connection.reconnect.mockReturnValue(false);
    // When the app asks the instance to reconnect, then it gets false
    expect((facade as any).reconnect()).toBe(false);
    connection.reconnect.mockReturnValue(true);
    expect((facade as any).reconnect()).toBe(true);
    expect(connection.reconnect).toHaveBeenCalledTimes(2);
    sub.unsubscribe();
  });

  it('CLOUD-18835 FA-4 facade instance noMediaDetectorActive() and terminalState pass through', () => {
    // Given a connection with an active detector and a terminal state
    const { facade, connection, sub } = setupInstance();
    const detail = { role: 'base', cause: 'noMedia', positionMs: 150_000 };
    connection.noMediaDetectorActive.mockReturnValue(true);
    connection.terminalState = detail;
    // Then the instance reports both
    expect(typeof (facade as any).noMediaDetectorActive).toBe('function');
    expect((facade as any).noMediaDetectorActive()).toBe(true);
    expect((facade as any).terminalState).toEqual(detail);
    // When the connection leaves the terminal state, then the instance follows
    connection.noMediaDetectorActive.mockReturnValue(false);
    connection.terminalState = null;
    expect((facade as any).noMediaDetectorActive()).toBe(false);
    expect((facade as any).terminalState).toBeNull();
    sub.unsubscribe();
  });

  it('CLOUD-18835 FA-5 static WebRTCStreamManager.updatePosition (user path) does not pass "resync"', () => {
    // Given a configured facade
    const { sub } = setupInstance();
    mockState.positionCallArgs = [];
    // When the user seeks through the static API
    WebRTCStreamManager.updatePosition(1_234_000);
    // Then StreamManager gets the position with no 'resync' origin
    expect(mockState.positionCallArgs).toHaveLength(1);
    expect(mockState.positionCallArgs[0][0]).toBe(1_234_000);
    expect(mockState.positionCallArgs[0]).not.toContain('resync');
    sub.unsubscribe();
  });

  // Matrix guard row. It overlaps legacy-adapter.test.ts "discards pre-swap pairs on a track swap
  // even when the old clock is young"; kept here so the CLOUD-18835 rebuild path names it.
  it('CLOUD-18835 FA-6 RtpEpochBinder resets on the track event of a rebuilt connection', () => {
    // Given DC pairs bound on the old PC
    const { facade, connection, sub } = setupInstance();
    connection._emit('timestamp', { timestampMs: 1_000_000, rtpTimestamp: 900_000 });
    expect(facade.displayedEpochMs(900_090)).toBe(1_000_001);
    // When a rebuilt PC delivers its track (RTP clock restarts, C2: no in-band renegotiation)
    connection._emit('track', { track: {} as MediaStreamTrack, streams: [{ id: 'stream-2' } as unknown as MediaStream] });
    // Then an RTP value bound only to the old pairs is not resolved
    expect(facade.displayedEpochMs(900_090)).toBeNull();
    // And new pairs bind again
    connection._emit('timestamp', { timestampMs: 2_000_000, rtpTimestamp: 9_000 });
    expect(facade.displayedEpochMs(9_090)).toBe(2_000_001);
    sub.unsubscribe();
  });
});
