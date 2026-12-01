// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

// CLOUD-18835 review finding: a terminal base verdict while an upgrade is pending.
// enterTerminal does nothing while the upgrade connects or waits for its swap, so
// the verdict repeats every poll. It must be counted once, or the role failure cap
// makes the base terminal at every position.
// Harness copied from cloud-18835-no-media-detection.test.ts:1-503.
// C1: no test here needs a signaling socket after connect (PCW is mocked).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mock PeerConnectionWrapper ─────────────────────────────────────────────
// Defined via vi.hoisted so the class is available inside the vi.mock factory
// (which vitest hoists above all other imports).

const { mockState, MockPCW, videoStats } = vi.hoisted(() => {
  /**
   * Per-wrapper media plan, advanced by the local `step()` helper once per
   * second while the wrapper is `connected`. `counter` controls how the
   * inbound-rtp video report looks: 'present' (has framesDecoded), 'absent'
   * (report without framesDecoded), 'noReport' (empty stats map).
   */
  interface MediaPlan {
    framesPerSec: number;
    packetsPerSec: number;
    frames: number;
    packets: number;
    counter: 'present' | 'absent' | 'noReport';
    /** When set, the wrapper emits one DC timestamp per second, starting here. */
    tsNextMs: number | null;
    /** When set, DC timestamps stop after this value (the last one emitted is <= it). */
    tsUntilMs: number | null;
  }

  const mockState = {
    instances: [] as any[],
    /** Plan given to each new wrapper (a rebuild inherits it). */
    defaultMedia: (): Partial<MediaPlan> => ({}),
  };

  /** A getStats() result with one inbound-rtp video report. A report without
   *  `framesDecoded` models a browser with no decode counter ('absent'). */
  function videoStats(opts: { framesDecoded?: number; packetsReceived: number }): Map<string, any> {
    const report: Record<string, unknown> = {
      id: 'IT01V',
      type: 'inbound-rtp',
      kind: 'video',
      timestamp: Date.now(),
      packetsReceived: opts.packetsReceived,
      bytesReceived: opts.packetsReceived * 1_000,
      packetsLost: 0,
      jitter: 0,
    };
    if (opts.framesDecoded !== undefined) report.framesDecoded = opts.framesDecoded;
    return new Map([['IT01V', report]]);
  }

  /**
   * Minimal mock that reproduces the PeerConnectionWrapper surface used by
   * CameraConnection: constructor config, state, on/emit, dispose, and
   * data-channel forwarding stubs.
   */
  class MockPCW {
    private _ac = new AbortController();
    private _emitter = new EventTarget();
    private _state = 'connecting';

    signalingUrl: string;
    iceServers?: RTCIceServer[];

    get state() {
      return this._state;
    }
    get disposed() {
      return this._ac.signal.aborted;
    }
    get signal() {
      return this._ac.signal;
    }

    sendStreamRequest = vi.fn();
    sendSeek = vi.fn();
    sendPause = vi.fn().mockReturnValue(true);
    sendResume = vi.fn().mockReturnValue(true);
    sendNextFrame = vi.fn().mockReturnValue(true);
    media: MediaPlan = {
      framesPerSec: 0,
      packetsPerSec: 0,
      frames: 0,
      packets: 0,
      counter: 'present',
      tsNextMs: null,
      tsUntilMs: null,
      ...mockState.defaultMedia(),
    };
    getStats = vi.fn(() => {
      const m = this.media;
      if (m.counter === 'noReport') return Promise.resolve(new Map());
      return Promise.resolve(
        videoStats({
          framesDecoded: m.counter === 'present' ? m.frames : undefined,
          packetsReceived: m.packets,
        }),
      );
    });

    private _deliveryMethodDetail: any = null;
    private _transcodingDetail: any = null;
    private _activeStream: MediaStream | null = null;
    private _dataChannelOpen = false;

    get deliveryMethod() {
      return this._deliveryMethodDetail;
    }

    get transcoding() {
      return this._transcodingDetail;
    }

    get activeStream(): MediaStream | null {
      return this._activeStream;
    }

    get dataChannelOpen(): boolean {
      return this._dataChannelOpen;
    }

    constructor(config: {
      signalingUrl: string;
      iceServers?: RTCIceServer[];
      parentSignal?: AbortSignal;
    }) {
      this.signalingUrl = config.signalingUrl;
      this.iceServers = config.iceServers;

      if (config.parentSignal) {
        const onAbort = () => this.dispose();
        config.parentSignal.addEventListener('abort', onAbort, {
          signal: this._ac.signal,
        });
      }

      mockState.instances.push(this);
    }

    on(event: string, listener: (...args: any[]) => void): () => void {
      const handler = (evt: Event) => {
        const detail = (evt as CustomEvent).detail;
        if (detail !== undefined) {
          listener(detail);
        } else {
          listener();
        }
      };
      this._emitter.addEventListener(event, handler);
      return () => this._emitter.removeEventListener(event, handler);
    }

    async dispose(): Promise<void> {
      if (this.disposed) return;
      this._ac.abort();
    }

    // ── Simulation helpers (test-only) ────────────────────────────────

    simulateStateChange(state: string): void {
      if (this.disposed) return;
      const prev = this._state;
      this._state = state;
      this._emitter.dispatchEvent(
        new CustomEvent('statechange', {
          detail: { state, previousState: prev },
        }),
      );
    }

    simulateTrack(track: any, streams: any[]): void {
      if (this.disposed) return;
      this._emitter.dispatchEvent(
        new CustomEvent('track', { detail: { track, streams } }),
      );
    }

    simulateTimestamp(detail: any): void {
      if (this.disposed) return;
      this._emitter.dispatchEvent(
        new CustomEvent('timestamp', { detail }),
      );
    }

    simulateBuffer(data: ArrayBuffer): void {
      if (this.disposed) return;
      this._emitter.dispatchEvent(
        new CustomEvent('buffer', { detail: data }),
      );
    }

    simulateTranscoding(detail: { video: boolean; audio?: boolean }): void {
      if (this.disposed) return;
      this._transcodingDetail = detail;
      this._emitter.dispatchEvent(
        new CustomEvent('transcoding', { detail }),
      );
    }

    /** Set transcoding detail without emitting (simulates pre-connected state). */
    setStoredTranscoding(detail: { video: boolean; audio?: boolean }): void {
      this._transcodingDetail = detail;
    }

    simulateDeliveryMethod(detail: { method: string; mime?: string }): void {
      if (this.disposed) return;
      this._deliveryMethodDetail = detail;
      this._emitter.dispatchEvent(
        new CustomEvent('deliverymethod', { detail }),
      );
    }

    /** Flip the DC-open flag and fire 'dcopen', mirroring what real PCW does after SCTP open. */
    simulateDcOpen(): void {
      if (this.disposed) return;
      this._dataChannelOpen = true;
      this._emitter.dispatchEvent(new CustomEvent('dcopen'));
    }

    /** Store activeStream without firing 'track' — production ontrack fires before ICE connects, so setBasePc's replay is the only delivery. */
    setStoredActiveStream(stream: MediaStream | null): void {
      this._activeStream = stream;
    }

    /** Set the dcopen flag without firing the event (for the synchronous-replay path inside setBasePc/setUpgradePc). */
    setDataChannelOpen(open: boolean): void {
      this._dataChannelOpen = open;
    }
  }

  return { mockState, MockPCW, videoStats };
});

vi.mock('../../src/core/peer-connection', () => ({
  PeerConnectionWrapper: MockPCW,
}));

// ─── Mock MseRenderer ────────────────────────────────────────────────────────

const { mockMseState, MockMseRenderer } = vi.hoisted(() => {
  const mockMseState = { instances: [] as any[] };

  class MockMseRenderer {
    private _ac = new AbortController();
    private _emitter = new EventTarget();

    get disposed() {
      return this._ac.signal.aborted;
    }
    get signal() {
      return this._ac.signal;
    }
    get stream() {
      return null;
    }

    appendBuffer = vi.fn();
    dispose = vi.fn().mockImplementation(() => {
      if (this.disposed) return;
      this._ac.abort();
    });

    linkTo(parentSignal: AbortSignal): void {
      parentSignal.addEventListener('abort', () => this.dispose(), {
        signal: this._ac.signal,
      });
    }

    on(event: string, listener: (...args: any[]) => void): () => void {
      const handler = (evt: Event) => {
        const detail = (evt as CustomEvent).detail;
        listener(detail);
      };
      this._emitter.addEventListener(event, handler);
      return () => this._emitter.removeEventListener(event, handler);
    }

    // Test helper: simulate the MseRenderer emitting a stream.
    simulateStream(stream: MediaStream): void {
      this._emitter.dispatchEvent(
        new CustomEvent('stream', { detail: stream }),
      );
    }

    simulateError(err: Error): void {
      this._emitter.dispatchEvent(
        new CustomEvent('error', { detail: err }),
      );
    }

    constructor(private readonly _config: { mime: string }) {
      mockMseState.instances.push(this);
    }

    get mimeType(): string {
      return this._config.mime;
    }
  }

  return { mockMseState, MockMseRenderer };
});

vi.mock('../../src/core/mse-renderer', () => ({
  MseRenderer: MockMseRenderer,
}));

// ─── Mock codecs utilities ───────────────────────────────────────────────────

const mockIsMseSupported = vi.fn().mockReturnValue(true);

vi.mock('../../src/utils/codecs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/codecs')>()),
  isMseSupported: () => mockIsMseSupported(),
}));

// ─── Imports (after mock setup) ─────────────────────────────────────────────

import {
  CameraConnection,
  type CameraConnectionConfig,
} from '../../src/core/camera-connection';
import {
  PeerState,
  AvailableStreams,
  ConnectionError,
  KnownCodec,
  TargetStream,
} from '../../src/types';

// ─── Helpers ────────────────────────────────────────────────────────────────

type MockInstance = InstanceType<typeof MockPCW>;

function getMock(index: number): MockInstance {
  const inst = mockState.instances[index];
  if (!inst) {
    throw new Error(
      `No MockPCW at index ${index} (have ${mockState.instances.length})`,
    );
  }
  return inst;
}

/** Create a mock MediaStream with a single video track. `muted` mirrors the RTP
 *  lifecycle: a fresh track arrives muted and unmutes on its first decoded frame. */
function makeMockStream(id: string, muted = false) {
  const trackTarget = new EventTarget();
  const track = Object.assign(trackTarget, {
    kind: 'video',
    id: `track-${id}`,
    muted,
    readyState: 'live' as MediaStreamTrackState,
  }) as unknown as MediaStreamTrack;
  const stream = {
    id,
    getVideoTracks: () => [track],
    getAudioTracks: () => [],
  } as unknown as MediaStream;
  return { track, stream };
}

/** First frame decoded: the track starts producing pixels. */
function simulateUnmute(track: MediaStreamTrack): void {
  (track as unknown as { muted: boolean }).muted = false;
  track.dispatchEvent(new Event('unmute'));
}

/** Server-side SRTP teardown ends the track without any ICE state change. */
function simulateTrackEnded(track: MediaStreamTrack): void {
  (track as unknown as { readyState: MediaStreamTrackState }).readyState =
    'ended';
  track.dispatchEvent(new Event('ended'));
}

const TEST_CONFIG: CameraConnectionConfig = {
  connectionKey: 'sys1:cam1',
  signalingUrl: (stream) => `wss://example.com/webrtc?stream=${stream}`,
  availableStreams: [AvailableStreams.PRIMARY, AvailableStreams.SECONDARY],
  iceServers: [{ urls: 'stun:stun.example.com' }],
};

/**
 * Common setup: create a CameraConnection and connect the low-res PCW.
 * Returns references to both for further interaction.
 */
// A fresh copy: the targetStream setter writes into the config it was given.
async function setupWithLowConnected(config = { ...TEST_CONFIG }) {
  const cc = new CameraConnection(config);
  // Flush microtasks to let the async signalingUrl resolve and create the PCW.
  await vi.advanceTimersByTimeAsync(0);
  const lowPcw = getMock(0);

  // Simulate low-res reaching 'connected' state.
  lowPcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);

  return { cc, lowPcw };
}


// ─── CLOUD-18835 G6 local helpers ───────────────────────────────────────────

const T0 = 1_700_000_000_000; // archive position (epoch ms) used by every archive test
const NO_FIRST_FRAME_MS = 15_000;
const NO_FIRST_FRAME_RETRY_MS = 30_000;
const STALLED_MS = 13_000;
const SEEK_SETTLE_MS = 1_500;

/** Signaling URL that carries stream and positionMs, so a rebuild's role and position are visible. */
function urlConfig(initialPosition = T0): CameraConnectionConfig {
  return {
    ...TEST_CONFIG,
    initialPosition,
    signalingUrl: (stream, _delivery, _metadata, positionMs) =>
      `wss://example.com/webrtc?stream=${stream}&positionMs=${positionMs}`,
  };
}

/** Advance fake time in 1000 ms steps. Before each step every connected wrapper
 *  gets its per-second packets/frames (and a DC timestamp when planned). */
async function step(totalMs: number): Promise<void> {
  for (let t = 0; t < totalMs; t += 1_000) {
    for (const inst of mockState.instances) {
      if (inst.disposed || inst.state !== PeerState.connected) continue;
      const m = inst.media;
      m.frames += m.framesPerSec;
      m.packets += m.packetsPerSec;
      if (m.tsNextMs !== null && (m.tsUntilMs === null || m.tsNextMs <= m.tsUntilMs)) {
        inst.simulateTimestamp({ timestampMs: m.tsNextMs, rtpTimestamp: m.tsNextMs * 90 });
        m.tsNextMs += 1_000;
      }
    }
    await vi.advanceTimersByTimeAsync(1_000);
  }
}

/** Connect the newest wrapper and give it an unmuted video track (RTP arrived). */
async function connectNewest(id = `pc${mockState.instances.length - 1}`) {
  const pcw = mockState.instances[mockState.instances.length - 1] as MockInstance;
  pcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  const media = makeMockStream(id, false);
  pcw.simulateTrack(media.track, [media.stream]);
  pcw.simulateDcOpen();
  await vi.advanceTimersByTimeAsync(0);
  return { pcw, ...media };
}

/** Archive, base visible with an unmuted track. */
async function setupArchiveBase(initialPosition = T0) {
  const { cc, lowPcw } = await setupWithLowConnected(urlConfig(initialPosition));
  const low = makeMockStream('low', false);
  lowPcw.simulateTrack(low.track, [low.stream]);
  lowPcw.simulateDcOpen();
  await vi.advanceTimersByTimeAsync(0);
  return { cc, lowPcw, low };
}

/** Archive, base connected and painted, upgrade (stream=0) connected with an
 *  unmuted track, so the upgrade is active and first in the managed stream. */
async function setupArchiveUpgraded(initialPosition = T0) {
  const { cc, lowPcw, low } = await setupArchiveBase(initialPosition);
  cc.requestHighRes();
  await vi.advanceTimersByTimeAsync(0);
  const { pcw: highPcw, track: highTrack } = await connectNewest('high');
  expect(cc.isHighRes).toBe(true);
  return { cc, lowPcw, low, highPcw, highTrack };
}

/** Read the new `mediaHealth` getter through a cast; a missing getter fails on an assertion. */
function mediaHealth(cc: CameraConnection): any {
  const h = (cc as any).mediaHealth;
  expect(h, 'cc.mediaHealth (MediaHealthSnapshot)').toBeDefined();
  return h;
}

/** Call the new `noMediaDetectorActive()` through a cast; a missing method fails on an assertion. */
function detectorActive(cc: CameraConnection): boolean {
  const fn = (cc as any).noMediaDetectorActive;
  expect(typeof fn, 'cc.noMediaDetectorActive()').toBe('function');
  return fn.call(cc);
}

function listen(cc: CameraConnection, event: string) {
  const fn = vi.fn();
  (cc as any).on(event, fn);
  return fn;
}

/** Configure base silence: RTP arrives, the decoder never outputs a frame. */
const SILENT_WITH_PACKETS = { framesPerSec: 0, packetsPerSec: 30 } as const;
const PLAYING = { framesPerSec: 10, packetsPerSec: 30 } as const;

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
}
// ─── Tests ──────────────────────────────────────────────────────────────────

describe('CLOUD-18835 RF-8: a terminal base verdict while an upgrade is pending is counted once', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    mockState.instances = [];
    mockState.defaultMedia = () => ({});
    mockMseState.instances = [];
    mockIsMseSupported.mockReturnValue(true);
    vi.spyOn(Math, 'random').mockReturnValue(1);
  });

  afterEach(() => {
    vi.mocked(Math.random).mockRestore();
    vi.useRealTimers();
  });

  it('CLOUD-18835 RF-8 repeat base verdicts behind a pending upgrade do not reach the role failure cap', async () => {
    // Given archive, a silent visible base that already used its one no-media rebuild.
    mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS });
    const { cc } = await setupArchiveBase();
    const budget = (cc as any).roleBudget;
    const record = vi.spyOn(budget, 'record');
    const terminal = listen(cc, 'terminal');
    await step(NO_FIRST_FRAME_MS + 2_000);
    expect(mockState.instances).toHaveLength(2);
    const { pcw: rebuiltBase } = await connectNewest('base-rebuild');
    expect(record).toHaveBeenCalledTimes(1);

    // And an upgrade starts while the rebuilt base is still silent (it stays connecting).
    await step(NO_FIRST_FRAME_RETRY_MS - 3_000);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(3);
    const nomedia = listen(cc, 'nomedia');

    // When the retry limit passes and the upgrade stays pending for 8 more polls.
    await step(3_000 + 8_000);

    // Then the terminal verdict is recorded once, not once per poll, and the role cap is not reached.
    expect(record).toHaveBeenCalledTimes(2);
    expect(nomedia.mock.calls.filter(([d]) => d?.role === 'base').length).toBeLessThanOrEqual(1);
    expect(budget.roles.get('base').terminal).toBe(false);
    expect(terminal).not.toHaveBeenCalled();
    expect(rebuiltBase.disposed).toBe(false);

    // When the upgrade paints and playback moves on more than a span away.
    const { pcw: highPcw } = await connectNewest('high');
    highPcw.media.framesPerSec = PLAYING.framesPerSec;
    highPcw.media.packetsPerSec = PLAYING.packetsPerSec;
    highPcw.media.tsNextMs = T0 + 20_000;
    await step(3_000);
    expect(cc.isHighRes).toBe(true);
    cc.releaseHighRes();
    await vi.advanceTimersByTimeAsync(0);

    // Then the base is revealed or rebuilt there, not terminal.
    expect(terminal).not.toHaveBeenCalled();
    expect((cc as any).terminalState).toBeNull();
    expect(cc.state).not.toBe(PeerState.failed);
  });
  it('CLOUD-18835 RF-8 reconnect() of a terminal base behind a pending upgrade records no new failure', async () => {
    // Given archive, a silent base whose rebuild got its terminal verdict while an upgrade connects.
    mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS });
    const { cc } = await setupArchiveBase();
    const budget = (cc as any).roleBudget;
    await step(NO_FIRST_FRAME_MS + 2_000);
    const { pcw: rebuiltBase } = await connectNewest('base-rebuild');
    await step(NO_FIRST_FRAME_RETRY_MS - 3_000);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    await step(4_000);
    expect(budget.isTerminalAt('base', T0)).toBe(true);
    const record = vi.spyOn(budget, 'record');

    // When the consumer calls reconnect() six times.
    const results = [];
    for (let i = 0; i < 6; i++) results.push(cc.reconnect());

    // Then nothing is rebuilt or recorded, and the role cap is not reached.
    expect(results).toEqual([false, false, false, false, false, false]);
    expect(record).not.toHaveBeenCalled();
    expect(budget.roles.get('base').terminal).toBe(false);
    expect(rebuiltBase.disposed).toBe(false);
  });
});
