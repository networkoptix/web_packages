// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mock PeerConnectionWrapper ─────────────────────────────────────────────
// Defined via vi.hoisted so the class is available inside the vi.mock factory
// (which vitest hoists above all other imports).

const { mockState, MockPCW } = vi.hoisted(() => {
  const mockState = { instances: [] as any[] };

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
    getStats = vi.fn().mockResolvedValue(new Map());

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

    // ── CLOUD-18835 additions: DC status:301 ('streamchange') ─────────

    private _streamChange: any = null;
    private _streamChangeCount = 0;

    /** First 301 detail of this wrapper (null until one arrives). */
    get streamChange(): any {
      return this._streamChange;
    }

    /** Number of 301 messages this wrapper received. */
    get streamChangeCount(): number {
      return this._streamChangeCount;
    }

    /** DC `status:301`. Dispatches every time (G1a/G2 send one per packet), no-op when disposed. */
    simulateStreamChange(detail: { stream: number; timestampMs?: number; deviceId?: string }): void {
      if (this.disposed) return;
      this._streamChangeCount++;
      if (!this._streamChange) this._streamChange = detail;
      this._emitter.dispatchEvent(new CustomEvent('streamchange', { detail }));
    }

    /** Set the stored `streamChange` value without an event. */
    setStoredStreamChange(detail: { stream: number; timestampMs?: number; deviceId?: string } | null): void {
      this._streamChange = detail;
    }

    /** Test-only: dispatch a 301 even after dispose, to prove the CC drops it by itself. */
    forceStreamChange(detail: { stream: number; timestampMs?: number; deviceId?: string }): void {
      this._emitter.dispatchEvent(new CustomEvent('streamchange', { detail }));
    }
  }

  return { mockState, MockPCW };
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

// ─── CLOUD-18835 x CLOUD-18468: a 301 rebuild that the server transcodes ────
//
// A 301 rebuild opens at a position recorded in another codec, which the server
// transcodes: that is the footage at that span, not a camera that cannot play.
// As for any archive offer (CLOUD-18977), AUTO and HIGH try the other stream once,
// and where none plays the tile is NOT SUPPORTED there, not for good: a user seek recovers.

const T0 = 1_000_000;
const PRIMARY = AvailableStreams.PRIMARY; // 0 = upgrade (High)
const SECONDARY = AvailableStreams.SECONDARY; // 1 = base (Low)

/** Both streams H264: the missing mediaStreams is what hid this bug. */
const H264_BOTH = [
  { codec: KnownCodec.H264, encoderIndex: PRIMARY },
  { codec: KnownCodec.H264, encoderIndex: SECONDARY },
];

/** A config whose signaling URL prints the stream and the open position. */
function urlConfig(extra: Partial<CameraConnectionConfig> = {}): CameraConnectionConfig {
  return {
    connectionKey: 'sys1:cam1',
    availableStreams: [PRIMARY, SECONDARY],
    iceServers: [{ urls: 'stun:stun.example.com' }],
    initialStream: SECONDARY,
    mediaStreams: H264_BOTH,
    signalingUrl: (stream, _delivery, _metadata, positionMs) =>
      `wss://example.com/webrtc?stream=${stream}&positionMs=${positionMs}`,
    ...extra,
  };
}

function urlOf(pcw: MockInstance): { stream: number; positionMs: number } {
  const u = new URL(pcw.signalingUrl);
  return { stream: Number(u.searchParams.get('stream')), positionMs: Number(u.searchParams.get('positionMs')) };
}

function wrappersFrom(start: number, stream?: number): MockInstance[] {
  return mockState.instances.slice(start).filter((p: MockInstance) => stream === undefined || urlOf(p).stream === stream);
}

function videoStats(framesDecoded: number, packetsReceived: number): Map<string, any> {
  return new Map<string, any>([
    ['IT01V', {
      id: 'IT01V', type: 'inbound-rtp', kind: 'video', mediaType: 'video', timestamp: Date.now(),
      framesDecoded, packetsReceived, packetsLost: 0, jitter: 0, bytesReceived: packetsReceived * 1_000,
    }],
  ]);
}

/** Decoded frames and packets grow on every getStats() call. */
function feedFrames(pcw: MockInstance): void {
  let frames = 0;
  let packets = 0;
  pcw.getStats.mockImplementation(async () => {
    frames += 30;
    packets += 100;
    return videoStats(frames, packets);
  });
}

async function settle(ms = 200): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

function newest(): MockInstance {
  return mockState.instances[mockState.instances.length - 1] as MockInstance;
}

/** The PC delivers a track and paints (first decoded frame), with growing stats. */
function paint(pcw: MockInstance, id: string) {
  const media = makeMockStream(id, true);
  feedFrames(pcw);
  pcw.simulateDcOpen();
  pcw.simulateTrack(media.track, [media.stream]);
  simulateUnmute(media.track);
  return media;
}

/** Archive (or live when 0), base painted and on screen. */
async function setupBase(initialPosition = T0, extra: Partial<CameraConnectionConfig> = {}) {
  const cc = new CameraConnection(urlConfig({ initialPosition, ...extra }));
  await vi.advanceTimersByTimeAsync(0);
  const basePcw = getMock(0);
  basePcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  paint(basePcw, 'base');
  if (initialPosition) basePcw.simulateTimestamp({ timestampMs: initialPosition + 40, rtpTimestamp: 3_600 });
  await settle(1_000);
  return { cc, basePcw };
}

/** Archive, base painted behind a painted upgrade (High on screen). */
async function setupUpgraded(initialPosition = T0) {
  const { cc, basePcw } = await setupBase(initialPosition);
  cc.requestHighRes();
  await vi.advanceTimersByTimeAsync(0);
  const upPcw = newest();
  upPcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  paint(upPcw, 'high');
  await vi.advanceTimersByTimeAsync(0);
  upPcw.simulateTimestamp({ timestampMs: initialPosition + 40, rtpTimestamp: 3_600 });
  basePcw.simulateTimestamp({ timestampMs: initialPosition + 40, rtpTimestamp: 3_600 });
  await settle(1_000);
  expect(cc.isHighRes).toBe(true);
  return { cc, basePcw, upPcw };
}

type TranscodingPath = 'event' | 'replay';

/** Connect the newest (rebuilt) base; the server reports a transcoded video codec. */
async function connectTranscoded(path: TranscodingPath, pcw = newest()): Promise<MockInstance> {
  // Replay: the wrapper saw the transcoded codec in the SDP offer, before ICE connected.
  if (path === 'replay') pcw.setStoredTranscoding({ video: true });
  pcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  if (path === 'event') {
    pcw.simulateTranscoding({ video: true });
    await vi.advanceTimersByTimeAsync(0);
  }
  return pcw;
}

const LOW = { targetStream: TargetStream.LOW };

/** AUTO's one try on the other stream after `refused`: that base is transcoded too. */
async function refuseSwappedBase(path: TranscodingPath, refused: MockInstance): Promise<MockInstance> {
  const swapped = newest();
  expect(swapped).not.toBe(refused);
  expect(urlOf(swapped).stream).toBe(PRIMARY);
  await connectTranscoded(path, swapped);
  await settle(1_000);
  return swapped;
}

describe('CLOUD-18835: a transcoded 301 base rebuild shows NOT SUPPORTED at that footage, not terminal', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    mockState.instances = [];
    mockMseState.instances = [];
    mockIsMseSupported.mockReturnValue(true);
    vi.spyOn(Math, 'random').mockReturnValue(1);
  });

  afterEach(() => {
    vi.mocked(Math.random).mockRestore();
    vi.useRealTimers();
  });

  describe.each<TranscodingPath>(['event', 'replay'])('transcoding via %s', (path) => {
    it('a. visible LOW base: transcodingDisabled, the transcoded PC disposed', async () => {
      const { cc, basePcw } = await setupBase(T0, LOW);
      const errors = vi.fn();
      const mseFallback = vi.fn();
      cc.on('error', errors);
      cc.on('msefallback', mseFallback);
      const before = mockState.instances.length;
      const X = T0 + 5_000;

      basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: X });
      await settle();
      const rebuilt = wrappersFrom(before, SECONDARY);
      expect(rebuilt).toHaveLength(1);
      expect(urlOf(rebuilt[0]).positionMs).toBe(X + 1);

      const pcw = await connectTranscoded(path);
      await settle(1_000);

      expect(cc.terminalState).toBeNull();
      expect(errors).toHaveBeenCalledWith(ConnectionError.transcodingDisabled);
      expect(errors).not.toHaveBeenCalledWith(ConnectionError.noMedia);
      expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
      expect(cc.state).toBe(PeerState.failed);
      expect(pcw.disposed).toBe(true);
      expect(mseFallback).not.toHaveBeenCalled();
      // No new session until a user action.
      expect(mockState.instances).toHaveLength(before + 1);
    });

    it('b. a user seek after it opens a new base and ends NOT SUPPORTED', async () => {
      const { cc, basePcw } = await setupBase(T0, LOW);
      const before = mockState.instances.length;
      basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
      await settle();
      await connectTranscoded(path);
      await settle(1_000);
      expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);

      const S = T0 + 60_000;
      cc.updatePosition(S, 'user');
      await settle();

      expect(cc.unsupportedCodec).toBeNull();
      expect(cc.terminalState).toBeNull();
      const fresh = wrappersFrom(before + 1, SECONDARY);
      expect(fresh).toHaveLength(1);
      expect(urlOf(fresh[0]).positionMs).toBe(S);
      expect(cc.state).toBe(PeerState.connecting);
    });

    it('c. hidden base: HQ stops, the base tries PRIMARY once, then NOT SUPPORTED; a user seek recovers', async () => {
      const { cc, basePcw, upPcw } = await setupUpgraded(T0);
      const errors = vi.fn();
      cc.on('error', errors);
      const before = mockState.instances.length;
      const Y = T0 + 5_000;

      basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: Y });
      await settle();
      expect(wrappersFrom(before, SECONDARY)).toHaveLength(1);

      const pcw = await connectTranscoded(path, wrappersFrom(before, SECONDARY)[0]);
      await settle(1_000);

      expect(cc.isHighRes).toBe(false);
      expect(upPcw.disposed).toBe(true);
      expect(pcw.disposed).toBe(true);
      expect(errors).not.toHaveBeenCalled();

      await refuseSwappedBase(path, pcw);

      expect(cc.terminalState).toBeNull();
      expect(errors).toHaveBeenCalledWith(ConnectionError.transcodingDisabled);
      expect(errors).not.toHaveBeenCalledWith(ConnectionError.noMedia);
      expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
      expect(cc.state).toBe(PeerState.failed);
      // No new session until a user action.
      expect(mockState.instances).toHaveLength(before + 2);

      const S = T0 + 60_000;
      cc.updatePosition(S, 'user');
      await settle();

      expect(cc.unsupportedCodec).toBeNull();
      const fresh = wrappersFrom(before + 2, SECONDARY);
      expect(fresh).toHaveLength(1);
      expect(urlOf(fresh[0]).positionMs).toBe(S);
      expect(cc.state).toBe(PeerState.connecting);
    });
  });

  it('e. visible base with an upgrade in flight: the upgrade is dropped and PRIMARY opens at the 301, not blank', async () => {
    const { cc, basePcw } = await setupBase(T0);
    const errors = vi.fn();
    cc.on('error', errors);
    const before = mockState.instances.length;
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
    await settle();
    const [rebuilt] = wrappersFrom(before, SECONDARY);
    expect(rebuilt).toBeDefined();
    // An upgrade starts while the rebuilt base still connects.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const [upPcw] = wrappersFrom(before, PRIMARY);
    expect(upPcw).toBeDefined();

    await connectTranscoded('replay', rebuilt);
    await settle(1_000);

    expect(cc.terminalState).toBeNull();
    expect(errors).not.toHaveBeenCalled();
    expect(rebuilt.disposed).toBe(true);
    expect(upPcw.disposed).toBe(true);
    expect(cc.isHighRes).toBe(false);
    expect(newest()).not.toBe(upPcw);
    expect(urlOf(newest())).toEqual({ stream: PRIMARY, positionMs: T0 + 5_001 });
    expect(cc.state).toBe(PeerState.connecting);
  });

  it('f. a transcoded H265 301 rebuild still falls back to MSE', async () => {
    const cc = new CameraConnection(urlConfig({
      initialPosition: T0,
      mediaStreams: [
        { codec: KnownCodec.H265, encoderIndex: PRIMARY },
        { codec: KnownCodec.H265, encoderIndex: SECONDARY },
      ],
    }));
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    paint(basePcw, 'base');
    basePcw.simulateTimestamp({ timestampMs: T0 + 40, rtpTimestamp: 3_600 });
    await settle(1_000);
    const mseFallback = vi.fn();
    cc.on('msefallback', mseFallback);

    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
    await settle();
    await connectTranscoded('replay');

    expect(mseFallback).toHaveBeenCalledOnce();
    expect(cc.terminalState).toBeNull();
    expect(cc.unsupportedCodec).toBeNull();
  });

  describe('d. negatives: CLOUD-18468 stays as it is outside 301 rebuilds', () => {
    it('a plain archive LOW base that is transcoded still reports transcodingDisabled', async () => {
      const cc = new CameraConnection(urlConfig({ initialPosition: T0, ...LOW }));
      await vi.advanceTimersByTimeAsync(0);
      const errors = vi.fn();
      cc.on('error', errors);
      const pcw = await connectTranscoded('replay');
      await settle(1_000);

      expect(errors).toHaveBeenCalledWith(ConnectionError.transcodingDisabled);
      expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
      expect(cc.terminalState).toBeNull();
      expect(pcw.disposed).toBe(true);
    });

    it('a plain archive LOW base that gets the transcoding event later still reports transcodingDisabled', async () => {
      const { cc, basePcw } = await setupBase(T0, LOW);
      const errors = vi.fn();
      cc.on('error', errors);
      basePcw.simulateTranscoding({ video: true });
      await settle();

      expect(errors).toHaveBeenCalledWith(ConnectionError.transcodingDisabled);
      expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
      expect(cc.terminalState).toBeNull();
    });

    it('a live base that is transcoded still reports transcodingDisabled', async () => {
      const cc = new CameraConnection(urlConfig({ initialPosition: 0 }));
      await vi.advanceTimersByTimeAsync(0);
      const errors = vi.fn();
      cc.on('error', errors);
      const pcw = await connectTranscoded('replay');
      await settle(1_000);

      expect(errors).toHaveBeenCalledWith(ConnectionError.transcodingDisabled);
      expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
      expect(cc.terminalState).toBeNull();
      expect(pcw.disposed).toBe(true);
    });

    it('a resync position update does not end NOT SUPPORTED', async () => {
      const { cc, basePcw } = await setupBase(T0, LOW);
      basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
      await settle();
      await connectTranscoded('replay');
      await settle(1_000);
      expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
      const before = mockState.instances.length;

      cc.updatePosition(T0 + 6_000, 'resync');
      await settle();

      expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
      expect(mockState.instances).toHaveLength(before);
    });
  });
});

// ─── Review fixes: a superseded rebuild, and an upgrade failure while paused ──

describe('CLOUD-18835: a transcoded 301 rebuild that a user seek superseded', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    mockState.instances = [];
    mockMseState.instances = [];
    mockIsMseSupported.mockReturnValue(true);
    vi.spyOn(Math, 'random').mockReturnValue(1);
  });

  afterEach(() => {
    vi.mocked(Math.random).mockRestore();
    vi.useRealTimers();
  });

  describe.each<TranscodingPath>(['event', 'replay'])('transcoding via %s', (path) => {
    it('g. visible base: no terminal, a plain base opens at the seek target', async () => {
      const { cc, basePcw } = await setupBase(T0);
      const errors = vi.fn();
      cc.on('error', errors);
      const before = mockState.instances.length;
      basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
      await settle();
      const [rebuilt] = wrappersFrom(before, SECONDARY);
      expect(urlOf(rebuilt).positionMs).toBe(T0 + 5_001);

      // The user seeks back while the rebuild still connects.
      const S = T0 - 60_000;
      cc.updatePosition(S, 'user');
      await vi.advanceTimersByTimeAsync(0);
      await connectTranscoded(path, rebuilt);
      await settle(1_000);

      expect(cc.terminalState).toBeNull();
      expect(cc.unsupportedCodec).toBeNull();
      expect(errors).not.toHaveBeenCalled();
      expect(rebuilt.disposed).toBe(true);
      const fresh = wrappersFrom(before + 1, SECONDARY);
      expect(fresh).toHaveLength(1);
      expect(urlOf(fresh[0]).positionMs).toBe(S);
      expect(cc.state).toBe(PeerState.connecting);
    });

    it('h. hidden base: HQ stays at the seek target, a plain base opens there behind it', async () => {
      const { cc, basePcw, upPcw } = await setupUpgraded(T0);
      const errors = vi.fn();
      cc.on('error', errors);
      const before = mockState.instances.length;
      basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
      await settle();
      const [rebuilt] = wrappersFrom(before, SECONDARY);
      expect(rebuilt).toBeDefined();
      upPcw.sendSeek.mockClear();

      const S = T0 - 60_000;
      cc.updatePosition(S, 'user');
      await vi.advanceTimersByTimeAsync(0);
      // The seek already moved the upgrade.
      expect(upPcw.sendSeek).toHaveBeenCalledWith(S);
      await connectTranscoded(path, rebuilt);
      await settle(1_000);

      expect(cc.terminalState).toBeNull();
      expect(cc.unsupportedCodec).toBeNull();
      expect(errors).not.toHaveBeenCalled();
      expect(cc.isHighRes).toBe(true);
      expect(cc.state).toBe(PeerState.connected);
      expect(upPcw.disposed).toBe(false);
      expect(rebuilt.disposed).toBe(true);
      const fresh = wrappersFrom(before + 1, SECONDARY);
      expect(fresh).toHaveLength(1);
      expect(urlOf(fresh[0]).positionMs).toBe(S);
    });
  });
});

describe('CLOUD-18835: a PC that failed while paused, then a NOT SUPPORTED base', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    mockState.instances = [];
    mockMseState.instances = [];
    mockIsMseSupported.mockReturnValue(true);
    vi.spyOn(Math, 'random').mockReturnValue(1);
  });

  afterEach(() => {
    vi.mocked(Math.random).mockRestore();
    vi.useRealTimers();
  });

  it('j. resume does not open HQ under the NOT SUPPORTED tile', async () => {
    const { cc, basePcw } = await setupBase(T0);
    const before = mockState.instances.length;
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
    await settle();
    const [rebuilt] = wrappersFrom(before, SECONDARY);
    expect(rebuilt).toBeDefined();

    // An upgrade connects (not painted: the base stays visible), then the user pauses.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const [upPcw] = wrappersFrom(before, PRIMARY);
    expect(upPcw).toBeDefined();
    upPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    cc.sendPause();

    // The upgrade fails while paused: its rebuild waits for resume.
    upPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(upPcw.disposed).toBe(true);

    // The rebuilt base is transcoded, and so is the PRIMARY one AUTO tries.
    await connectTranscoded('replay', rebuilt);
    await settle(1_000);
    await refuseSwappedBase('replay', rebuilt);
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
    const afterBlock = mockState.instances.length;

    cc.sendResume();
    await settle(1_000);

    expect(wrappersFrom(afterBlock, PRIMARY)).toHaveLength(0);
    expect(mockState.instances).toHaveLength(afterBlock);
    expect(cc.isHighRes).toBe(false);
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
    expect(cc.state).toBe(PeerState.failed);
  });

  it('k. resume does not open a base under the NOT SUPPORTED tile after a base failed while paused', async () => {
    const { cc, basePcw } = await setupBase(T0);
    cc.sendPause();
    // The base fails while paused: its rebuild waits for resume.
    basePcw.simulateStateChange(PeerState.failed);
    await settle();
    // A metadata toggle reopens the base while paused, and the resume flag stays set.
    const beforeToggle = mockState.instances.length;
    cc.disableMetadata();
    await settle();
    const [reopened] = wrappersFrom(beforeToggle, SECONDARY);
    expect(reopened).toBeDefined();
    reopened.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    paint(reopened, 'base2');
    reopened.simulateTimestamp({ timestampMs: T0 + 40, rtpTimestamp: 3_600 });
    await settle(1_000);

    // 301, and the rebuilt base is transcoded, and so is the PRIMARY one AUTO tries.
    const before = mockState.instances.length;
    reopened.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
    await settle();
    const [rebuilt] = wrappersFrom(before, SECONDARY);
    expect(rebuilt).toBeDefined();
    await connectTranscoded('replay', rebuilt);
    await settle(1_000);
    await refuseSwappedBase('replay', rebuilt);
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
    const afterBlock = mockState.instances.length;

    cc.sendResume();
    await settle(1_000);

    expect(mockState.instances).toHaveLength(afterBlock);
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
    expect(cc.state).toBe(PeerState.failed);
  });
});
