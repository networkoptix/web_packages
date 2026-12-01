// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

// CLOUD-18835 G6: CameraConnection media health (H-1..H-3) and no-media detector (N-1..N-8).
// Red tests read new members (mediaHealth, noMediaDetectorActive, terminalState, 'nomedia'/'terminal'
// events) through casts, so a missing surface fails on an assertion. N-4, N-5, N-8 are guards.
// Harness copied from camera-connection.test.ts:9-360, plus a per-wrapper media plan and videoStats().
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

describe('CLOUD-18835 G6: CameraConnection media health and no-media detector', () => {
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
    delete (document as any).visibilityState;
    delete (document as any).hidden;
    vi.mocked(Math.random).mockRestore();
    vi.useRealTimers();
  });

  // ── H: media health record ──────────────────────────────────────────

  it('CLOUD-18835 H-1 cc.mediaHealth exposes base, upgrade, active, presenting, paused, userPaused, dataPaused', async () => {
    // Given archive playback upgraded to High, both PCs receive packets and decode frames.
    mockState.defaultMedia = () => ({ ...PLAYING });
    const { cc } = await setupArchiveUpgraded();
    await step(3_000);

    // Then the snapshot has the contract shape.
    const h = mediaHealth(cc);
    expect(Object.keys(h)).toEqual(
      expect.arrayContaining(['base', 'upgrade', 'active', 'presenting', 'paused', 'userPaused', 'dataPaused']),
    );
    for (const role of ['base', 'upgrade'] as const) {
      expect(h[role]).toEqual(
        expect.objectContaining({
          framesDecoded: expect.any(Number),
          packetsReceived: expect.any(Number),
          firstDecodedAt: expect.any(Number),
          lastDecodedAt: expect.any(Number),
          firstPacketAt: expect.any(Number),
          lastPacketAt: expect.any(Number),
          sampledAt: expect.any(Number),
          decodeCounter: 'present',
        }),
      );
      expect(h[role].framesDecoded).toBeGreaterThan(0);
    }
    // The upgrade routes events and is on screen.
    expect(h.active).toBe('upgrade');
    expect(h.presenting).toBe('upgrade');
    expect(h).toEqual(expect.objectContaining({ paused: false, userPaused: false, dataPaused: false }));

    // When the user pauses, then data-pauses: the flags follow.
    cc.sendPause();
    expect(mediaHealth(cc)).toEqual(expect.objectContaining({ paused: true, userPaused: true, dataPaused: false }));
    cc.sendResume();
    cc.setDataPaused(true);
    expect(mediaHealth(cc)).toEqual(expect.objectContaining({ paused: true, userPaused: false, dataPaused: true }));
  });

  it('CLOUD-18835 H-1 a report without framesDecoded reads decodeCounter absent', async () => {
    // Given a browser whose inbound-rtp report has no framesDecoded.
    mockState.defaultMedia = () => ({ ...PLAYING, counter: 'absent' });
    const { cc } = await setupArchiveBase();
    await step(2_000);
    // Then the base record says 'absent', and upgrade is null with no upgrade PC.
    const h = mediaHealth(cc);
    expect(h.base?.decodeCounter).toBe('absent');
    expect(h.upgrade).toBeNull();
    expect(h.active).toBe('base');
  });

  it('CLOUD-18835 H-2 a rebuild starts a fresh health record (firstDecodedAt null)', async () => {
    // Given a base that decoded frames.
    mockState.defaultMedia = () => ({ ...PLAYING });
    const { cc } = await setupArchiveBase();
    await step(3_000);
    expect(typeof mediaHealth(cc).base?.firstDecodedAt).toBe('number');

    // When the connection is rebuilt (stall recovery) and the new PC has no frame yet.
    mockState.defaultMedia = () => ({ framesPerSec: 0, packetsPerSec: 0 });
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(2);
    await connectNewest('rebuilt');

    // Then the base record belongs to the new PC: nothing decoded yet
    // (before the first poll the record may also be absent).
    const before = mediaHealth(cc).base;
    expect(before === null || before?.firstDecodedAt === null).toBe(true);
    await step(1_000);
    const after = mediaHealth(cc).base;
    expect(after).not.toBeNull();
    expect(after?.firstDecodedAt).toBeNull();
    expect(after?.framesDecoded).toBe(0);
  });

  it('CLOUD-18835 H-3 getStats runs once per PC per second, for base and upgrade', async () => {
    // Given base and upgrade connected in archive.
    mockState.defaultMedia = () => ({ ...PLAYING });
    const { lowPcw, highPcw } = await setupArchiveUpgraded();
    lowPcw.getStats.mockClear();
    highPcw.getStats.mockClear();

    // When 5 s pass.
    await step(5_000);

    // Then each PC was sampled exactly once per poll.
    expect(highPcw.getStats).toHaveBeenCalledTimes(5);
    expect(lowPcw.getStats).toHaveBeenCalledTimes(5);
  });

  it('CLOUD-18835 H-3 lastPacketAt follows packetsReceived', async () => {
    // Given a base that receives packets for 3 s.
    mockState.defaultMedia = () => ({ framesPerSec: 0, packetsPerSec: 30 });
    const { cc, lowPcw } = await setupArchiveBase();
    await step(2_000);
    const early = mediaHealth(cc).base?.lastPacketAt;
    await step(1_000);
    const atStop = mediaHealth(cc).base?.lastPacketAt;
    expect(typeof early).toBe('number');
    expect(typeof atStop).toBe('number');
    expect(atStop).toBeGreaterThan(early);

    // When packets stop for 3 s.
    lowPcw.media.packetsPerSec = 0;
    await step(3_000);

    // Then lastPacketAt stays at the last sample that saw new packets, while sampledAt moves.
    const h = mediaHealth(cc).base;
    expect(h?.lastPacketAt).toBe(atStop);
    expect(h?.sampledAt).toBeGreaterThan(atStop);
    expect(h?.packetsReceived).toBe(lowPcw.media.packets);
  });

  // ── N: no-media detector ────────────────────────────────────────────

  it('CLOUD-18835 N-1 upgrade with packets and no decoded frame for 15 s gets noFirstFrame, reveals base, emits upgradefailed', async () => {
    // Given archive, base painting; upgrade connected, its track unmuted (RTP), but it decodes nothing.
    mockState.defaultMedia = () => ({ ...PLAYING });
    const { cc, lowPcw, low } = await setupArchiveBase();
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    mockState.instances[1].media = { ...mockState.instances[1].media, ...SILENT_WITH_PACKETS };
    const nomedia = listen(cc, 'nomedia');
    const upgradefailed = listen(cc, 'upgradefailed');
    const { pcw: highPcw } = await connectNewest('high');
    expect(cc.isHighRes).toBe(true);

    // When 12 s pass: no verdict yet (the G3 status:301 at about 10 s must act first).
    await step(12_000);
    expect(nomedia).not.toHaveBeenCalled();

    // When the 15 s first-frame limit passes.
    await step(5_000);

    // Then one upgrade noFirstFrame verdict with the session position.
    expect(nomedia).toHaveBeenCalledTimes(1);
    expect(nomedia).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'upgrade', verdict: 'noFirstFrame', sessionPositionMs: T0 }),
    );
    expect(nomedia.mock.calls[0][0]).toHaveProperty('lastMediaTimestampMs');
    // And the upgrade failure tail: base revealed, upgradefailed, upgrade disposed.
    expect(upgradefailed).toHaveBeenCalled();
    expect(cc.isHighRes).toBe(false);
    expect(highPcw.disposed).toBe(true);
    expect(lowPcw.disposed).toBe(false);
    expect(cc.activeStream!.getVideoTracks()).toContain(low.track);
  });

  it('CLOUD-18835 N-2 silent visible base: one rebuild after 15 s, terminal noMedia after the 30 s retry, at most 2 base wrappers', async () => {
    // Given archive, base only, visible, RTP arrives but no frame is decoded (every base session).
    mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS });
    const { cc, lowPcw } = await setupArchiveBase();
    const nomedia = listen(cc, 'nomedia');
    const terminal = listen(cc, 'terminal');
    const errors = listen(cc, 'error');

    // When 13 s pass: no verdict before the limit.
    await step(13_000);
    expect(nomedia).not.toHaveBeenCalled();
    expect(mockState.instances).toHaveLength(1);

    // When the 15 s limit passes.
    await step(4_000);

    // Then one base noFirstFrame verdict and exactly one base rebuild (stream=1) at the session position.
    expect(nomedia).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'base', verdict: 'noFirstFrame', sessionPositionMs: T0 }),
    );
    expect(mockState.instances).toHaveLength(2);
    expect(lowPcw.disposed).toBe(true);
    expect(getMock(1).signalingUrl).toContain(`stream=${AvailableStreams.SECONDARY}`);
    await connectNewest('base-rebuild');

    // When the rebuild is silent for 25 s: still within the 30 s retry limit, no terminal.
    await step(25_000);
    expect(terminal).not.toHaveBeenCalled();

    // When the retry limit passes (all within 57 s of the first base open).
    await step(57_000 - 17_000 - 25_000);

    // Then a visible terminal state: noMedia error once, failed state, terminal event, base disposed.
    expect(terminal).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'base', cause: 'noMedia', positionMs: expect.any(Number) }),
    );
    expect((cc as any).terminalState).toEqual(expect.objectContaining({ role: 'base', cause: 'noMedia' }));
    expect(errors.mock.calls.filter(([e]) => e === 'noMedia')).toHaveLength(1);
    expect(cc.state).toBe(PeerState.failed);
    expect(getMock(1).disposed).toBe(true);

    // And no further base session opens (no re-arm loop) for a long time.
    await step(120_000);
    expect(mockState.instances).toHaveLength(2);
    expect(errors.mock.calls.filter(([e]) => e === 'noMedia')).toHaveLength(1);
  });

  it('CLOUD-18835 N-3 frames then flat for 13 s gives a stalled verdict and one bounded rebuild', async () => {
    // Given archive, base visible and decoding for 5 s.
    mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS });
    const { cc, lowPcw } = await setupArchiveBase();
    lowPcw.media.framesPerSec = PLAYING.framesPerSec;
    const nomedia = listen(cc, 'nomedia');
    const terminal = listen(cc, 'terminal');
    await step(5_000);

    // When decoding stops while packets still arrive.
    lowPcw.media.framesPerSec = 0;
    await step(STALLED_MS - 2_000);
    expect(nomedia).not.toHaveBeenCalled();
    await step(4_000);

    // Then one base 'stalled' verdict and one base rebuild.
    expect(nomedia).toHaveBeenCalledTimes(1);
    expect(nomedia).toHaveBeenCalledWith(expect.objectContaining({ role: 'base', verdict: 'stalled' }));
    expect(mockState.instances).toHaveLength(2);
    await connectNewest('base-rebuild');

    // When the rebuild is silent too: CC-NM-1 (the next base verdict after one rebuild is terminal),
    // so the end is a visible terminal noMedia state and there is no third session.
    await step(120_000);
    expect(mockState.instances).toHaveLength(2);
    expect(terminal).toHaveBeenCalledWith(expect.objectContaining({ role: 'base', cause: 'noMedia' }));
    expect(cc.state).toBe(PeerState.failed);
  });

  describe('CLOUD-18835 N-4 suppression (guard)', () => {
    it('CLOUD-18835 N-4 no nomedia in live', async () => {
      // Given a silent live base for 60 s. Then no verdict and no rebuild.
      mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS });
      const { cc } = await setupArchiveBase(0);
      const nomedia = listen(cc, 'nomedia');
      await step(60_000);
      expect(nomedia).not.toHaveBeenCalled();
      expect(mockState.instances).toHaveLength(1);
    });

    it('CLOUD-18835 N-4 no nomedia while user-paused', async () => {
      mockState.defaultMedia = () => ({ framesPerSec: 0, packetsPerSec: 0 });
      const { cc } = await setupArchiveBase();
      const nomedia = listen(cc, 'nomedia');
      // Given the user paused; a paused stream sends nothing by design.
      cc.sendPause();
      await step(60_000);
      expect(nomedia).not.toHaveBeenCalled();
      expect(mockState.instances).toHaveLength(1);
    });

    it('CLOUD-18835 N-4 no nomedia while data-paused', async () => {
      mockState.defaultMedia = () => ({ framesPerSec: 0, packetsPerSec: 0 });
      const { cc } = await setupArchiveBase();
      const nomedia = listen(cc, 'nomedia');
      // Given an archive gap pause.
      cc.setDataPaused(true);
      await step(60_000);
      expect(nomedia).not.toHaveBeenCalled();
      expect(mockState.instances).toHaveLength(1);
    });

    it('CLOUD-18835 N-4 no nomedia with a hidden tab', async () => {
      mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS });
      const { cc } = await setupArchiveBase();
      const nomedia = listen(cc, 'nomedia');
      // Given document.visibilityState is 'hidden' (browsers throttle decode).
      setVisibility('hidden');
      await step(60_000);
      expect(nomedia).not.toHaveBeenCalled();
      expect(mockState.instances).toHaveLength(1);
    });

    it('CLOUD-18835 N-4 no nomedia when decodeCounter is absent', async () => {
      mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS, counter: 'absent' });
      const { cc } = await setupArchiveBase();
      const nomedia = listen(cc, 'nomedia');
      // Given a browser with no framesDecoded in inbound-rtp.
      await step(60_000);
      expect(nomedia).not.toHaveBeenCalled();
      expect(mockState.instances).toHaveLength(1);
    });
  });

  it('CLOUD-18835 N-5 a silent hidden base behind a playing upgrade gets no base verdict (guard)', async () => {
    // Given archive upgraded; the upgrade plays, the hidden base decodes nothing (config T base behind High).
    mockState.defaultMedia = () => ({ ...PLAYING });
    const { cc, lowPcw } = await setupArchiveUpgraded();
    lowPcw.media.framesPerSec = 0;
    lowPcw.media.packetsPerSec = 0;
    const nomedia = listen(cc, 'nomedia');

    // When 60 s pass.
    await step(60_000);

    // Then no base verdict and the base is not rebuilt.
    expect(nomedia.mock.calls.filter(([d]) => d?.role === 'base')).toHaveLength(0);
    expect(lowPcw.disposed).toBe(false);
    expect(mockState.instances).toHaveLength(2);
  });

  it('CLOUD-18835 N-6 noMediaDetectorActive() is true in archive with a present counter', async () => {
    // Given archive, base decoding with a present counter.
    mockState.defaultMedia = () => ({ ...PLAYING });
    const { cc } = await setupArchiveBase();
    await step(2_000);
    // Then the detector owns no-media recovery for this camera.
    expect(detectorActive(cc)).toBe(true);
  });

  it('CLOUD-18835 N-6 noMediaDetectorActive() is false in live and with an absent counter', async () => {
    // Given live playback with a present counter: inactive.
    mockState.defaultMedia = () => ({ ...PLAYING });
    const live = await setupArchiveBase(0);
    await step(2_000);
    expect(detectorActive(live.cc)).toBe(false);
    live.cc.dispose();

    // Given archive with no decode counter: inactive (WGL stall recovery keeps working).
    mockState.instances = [];
    mockState.defaultMedia = () => ({ ...PLAYING, counter: 'absent' });
    const absent = await setupArchiveBase();
    await step(2_000);
    expect(detectorActive(absent.cc)).toBe(false);
  });

  it('CLOUD-18835 N-6 noMediaDetectorActive() is false in the terminal state', async () => {
    // Given a silent base that reaches the terminal state (N-2 path).
    mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS });
    const { cc } = await setupArchiveBase();
    const terminal = listen(cc, 'terminal');
    await step(17_000);
    expect(mockState.instances).toHaveLength(2);
    await connectNewest('base-rebuild');
    await step(40_000);
    expect(terminal).toHaveBeenCalled();
    // Then the detector is inactive.
    expect(detectorActive(cc)).toBe(false);
  });

  it('CLOUD-18835 N-7 encrypted archive: packets and DC timestamps flow, no frame -> noFirstFrame at 15 s, bounded rebuild, terminal', async () => {
    // Given archive, base visible; packets and DC timestamps arrive, framesDecoded stays 0 (CLOUD-17710).
    // DC timestamps flow for 8 s (T0 .. T0 + 7000), all inside one 10 s span (SPAN_RADIUS_MS), so the
    // span the budget charges does not depend on whether it reads the session position or the last
    // timestamp. An implementation that counts DC timestamps as media would give 'stalled' later, not
    // 'noFirstFrame' at 15 s. The rebuild gets packets only (no DC timestamps).
    mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS });
    const { cc, lowPcw } = await setupArchiveBase();
    lowPcw.media.tsNextMs = T0;
    lowPcw.media.tsUntilMs = T0 + 7_000;
    const nomedia = listen(cc, 'nomedia');
    const terminal = listen(cc, 'terminal');
    const timestamps = listen(cc, 'timestamp');
    let lastForwardedTs: number | null = null;
    timestamps.mockImplementation((d: any) => { lastForwardedTs = d.timestampMs; });
    let tsAtVerdict: number | null = null;
    nomedia.mockImplementation(() => { tsAtVerdict = lastForwardedTs; });

    // When 13 s pass: DC timestamps alone do not count as media, but no verdict before the limit.
    await step(13_000);
    expect(timestamps).toHaveBeenCalled();
    expect(nomedia).not.toHaveBeenCalled();

    // When the 15 s limit passes.
    await step(4_000);

    // Then noFirstFrame, carrying the session position and the last media timestamp.
    expect(nomedia).toHaveBeenCalledTimes(1);
    expect(nomedia).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'base', verdict: 'noFirstFrame', sessionPositionMs: T0 }),
    );
    expect(tsAtVerdict).toBe(T0 + 7_000);
    expect(nomedia.mock.calls[0][0].lastMediaTimestampMs).toBe(tsAtVerdict);

    // And one bounded rebuild, which is also silent, ending in terminal noMedia.
    expect(mockState.instances).toHaveLength(2);
    await connectNewest('base-rebuild');
    await step(NO_FIRST_FRAME_RETRY_MS + 5_000);
    expect(terminal).toHaveBeenCalledWith(expect.objectContaining({ role: 'base', cause: 'noMedia' }));
    expect(cc.state).toBe(PeerState.failed);
    await step(60_000);
    expect(mockState.instances).toHaveLength(2);
  });

  describe('CLOUD-18835 N-8 no verdict within 1.5 s after a user seek (guard)', () => {
    it('CLOUD-18835 N-8 a silent session seeked just before its limit gets no verdict in the settle window', async () => {
      // Given a silent archive base for 14 s (1 s before the first-frame limit).
      mockState.defaultMedia = () => ({ ...SILENT_WITH_PACKETS });
      const { cc } = await setupArchiveBase();
      const nomedia = listen(cc, 'nomedia');
      await step(NO_FIRST_FRAME_MS - 1_000);
      expect(nomedia).not.toHaveBeenCalled();

      // When the user seeks.
      cc.updatePosition(T0 + 3_600_000);

      // Then no verdict within SEEK_SETTLE_MS.
      await step(1_000);
      await vi.advanceTimersByTimeAsync(SEEK_SETTLE_MS - 1_000);
      expect(nomedia).not.toHaveBeenCalled();

      // And the first-frame limit restarts at the user seek (no-media rule 6: anchor = userSeekAt),
      // so there is still no verdict 12 s after the seek. A detector that kept the open anchor
      // would give noFirstFrame about 1 s after the seek.
      await step(12_000 - SEEK_SETTLE_MS);
      expect(nomedia).not.toHaveBeenCalled();
    });

    it('CLOUD-18835 N-8 a user seek just before the stall limit restarts the clock (no verdict in the settle window or after it)', async () => {
      // Given archive base decoding for 5 s, then flat (packets only) for STALLED_MS - 2 s.
      mockState.defaultMedia = () => ({ ...PLAYING });
      const { cc, lowPcw } = await setupArchiveBase();
      const nomedia = listen(cc, 'nomedia');
      await step(5_000);
      lowPcw.media.framesPerSec = 0;
      await step(STALLED_MS - 2_000);
      expect(nomedia).not.toHaveBeenCalled();

      // When the user seeks and frames do not come back yet (new part not delivered).
      cc.updatePosition(T0 + 3_600_000);

      // Then no verdict within SEEK_SETTLE_MS.
      await vi.advanceTimersByTimeAsync(SEEK_SETTLE_MS);
      expect(nomedia).not.toHaveBeenCalled();

      // And no 'stalled' verdict from the pre-seek frame clock: 12 s after the seek, still none.
      // A detector that ignored the seek would give 'stalled' about 2 s after it.
      await step(12_000 - SEEK_SETTLE_MS);
      expect(nomedia).not.toHaveBeenCalled();
    });
  });
});
