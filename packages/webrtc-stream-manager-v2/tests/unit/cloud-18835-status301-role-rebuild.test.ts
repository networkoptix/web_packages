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

// ─── CLOUD-18835 G4 helpers ─────────────────────────────────────────────────
//
// Group G4 of claudedocs/CLOUD-18835/01-red-test-matrix.md: CameraConnection
// 301 role rebuild, target choice, resync floor, bounds and per-line timing.
// Constraint C1: no test here needs an open signaling socket. MockPCW has no
// socket at all; a 301 arrives on the data channel ('streamchange').
// Constraint C2: no test answers or expects an in-band SDP offer.

const T0 = 1_000_000;
const PRIMARY = AvailableStreams.PRIMARY; // 0 = upgrade (High)
const SECONDARY = AvailableStreams.SECONDARY; // 1 = base (Low)

/** A config whose signaling URL prints the stream and the open position. */
function urlConfig(extra: Partial<CameraConnectionConfig> = {}, cam = 'cam1'): CameraConnectionConfig {
  return {
    ...TEST_CONFIG,
    connectionKey: `sys1:${cam}`,
    signalingUrl: (stream, _delivery, _metadata, positionMs) =>
      `wss://example.com/webrtc?cam=${cam}&stream=${stream}&positionMs=${positionMs}`,
    ...extra,
  };
}

function urlOf(pcw: MockInstance): { cam: string | null; stream: number; positionMs: number } {
  const u = new URL(pcw.signalingUrl);
  return {
    cam: u.searchParams.get('cam'),
    stream: Number(u.searchParams.get('stream')),
    positionMs: Number(u.searchParams.get('positionMs')),
  };
}

/** Wrappers constructed at or after index `start`, optionally for one stream and camera. */
function wrappersFrom(start: number, stream?: number, cam?: string): MockInstance[] {
  return mockState.instances
    .slice(start)
    .filter((p: MockInstance) => stream === undefined || urlOf(p).stream === stream)
    .filter((p: MockInstance) => cam === undefined || urlOf(p).cam === cam);
}

/** getStats() result with one inbound-rtp video report. */
function videoStats({ framesDecoded, packetsReceived }: { framesDecoded: number; packetsReceived: number }): Map<string, any> {
  return new Map<string, any>([
    [
      'IT01V',
      {
        id: 'IT01V',
        type: 'inbound-rtp',
        kind: 'video',
        mediaType: 'video',
        timestamp: Date.now(),
        framesDecoded,
        packetsReceived,
        packetsLost: 0,
        jitter: 0,
        bytesReceived: packetsReceived * 1_000,
      },
    ],
  ]);
}

/** Decoded frames and packets grow on every getStats() call. */
function feedFrames(pcw: MockInstance): void {
  let frames = 0;
  let packets = 0;
  pcw.getStats.mockImplementation(async () => {
    frames += 30;
    packets += 100;
    return videoStats({ framesDecoded: frames, packetsReceived: packets });
  });
}

/** Counters stay flat (no new frame, no new packet). */
function flatStats(pcw: MockInstance, framesDecoded = 0, packetsReceived = 0): void {
  pcw.getStats.mockImplementation(async () => videoStats({ framesDecoded, packetsReceived }));
}

async function settle(ms = 200): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** Connect the newest wrapper (ICE connected). */
async function connectNewest(): Promise<MockInstance> {
  const pcw = mockState.instances[mockState.instances.length - 1] as MockInstance;
  pcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  return pcw;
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

/** The PC delivers a track that never paints (no frame, no packet). */
function silentTrack(pcw: MockInstance, id: string) {
  const media = makeMockStream(id, true);
  flatStats(pcw, 0, 0);
  pcw.simulateDcOpen();
  pcw.simulateTrack(media.track, [media.stream]);
  return media;
}

/** Archive, base only (not upgraded), base painted and timestamps flowing. */
async function setupBaseArchive(initialPosition = T0, opts: { painted?: boolean; config?: CameraConnectionConfig } = {}) {
  const start = mockState.instances.length;
  const cc = new CameraConnection(opts.config ?? urlConfig({ initialPosition }));
  await vi.advanceTimersByTimeAsync(0);
  const basePcw = getMock(start);
  basePcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  const base = opts.painted === false ? silentTrack(basePcw, `base-${start}`) : paint(basePcw, `base-${start}`);
  if (opts.painted !== false) {
    basePcw.simulateTimestamp({ timestampMs: initialPosition + 40, rtpTimestamp: 3_600 });
  }
  await settle(1_000);
  return { cc, basePcw, base };
}

/** Archive (or live when 0), base painted behind a painted upgrade (High on screen). */
async function setupArchiveUpgraded(initialPosition = T0) {
  const { cc, basePcw, base } = await setupBaseArchive(initialPosition, {
    config: urlConfig({ initialPosition }),
  });
  cc.requestHighRes();
  await vi.advanceTimersByTimeAsync(0);
  const upPcw = await connectNewest();
  const high = paint(upPcw, 'high');
  await vi.advanceTimersByTimeAsync(0);
  if (initialPosition) {
    upPcw.simulateTimestamp({ timestampMs: initialPosition + 40, rtpTimestamp: 3_600 });
    basePcw.simulateTimestamp({ timestampMs: initialPosition + 40, rtpTimestamp: 3_600 });
  }
  await settle(1_000);
  expect(cc.isHighRes).toBe(true);
  return { cc, basePcw, base, upPcw, high };
}

/** Every sendSeek value of a wrapper. */
function seeksOf(pcw: MockInstance): number[] {
  return pcw.sendSeek.mock.calls.map((c: unknown[]) => c[0] as number);
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('CLOUD-18835 G4: CameraConnection 301 role rebuild', () => {
  beforeEach(() => {
    // performance is faked too: the upgrade backoff is timed with performance.now().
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

  // ── C1-7 ──────────────────────────────────────────────────────────────

  it('CLOUD-18835 C1-7 a 301 rebuild uses a new wrapper and never drives the old one', async () => {
    // Given: archive, High on screen, the upgrade painted.
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    const before = mockState.instances.length;

    // Record the call counts at the moment of disposal, so a call made after
    // dispose() inside the same 301 handling is also caught.
    let counts: Record<string, number> | null = null;
    const realDispose = upPcw.dispose.bind(upPcw);
    upPcw.dispose = async () => {
      counts ??= {
        seek: upPcw.sendSeek.mock.calls.length,
        request: upPcw.sendStreamRequest.mock.calls.length,
        pause: upPcw.sendPause.mock.calls.length,
        resume: upPcw.sendResume.mock.calls.length,
        next: upPcw.sendNextFrame.mock.calls.length,
      };
      return realDispose();
    };

    // When: the upgrade DC sends status:301 after frames.
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 + 5_000 });
    await settle();

    // Then: one new stream=0 wrapper, the emitting wrapper is disposed.
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(1);
    expect(upPcw.disposed).toBe(true);
    expect(counts).not.toBeNull();

    // And: the new wrapper connects and the user drives the camera.
    const fresh = await connectNewest();
    paint(fresh, 'high-2');
    await settle();
    cc.updatePosition(T0 + 20_000);
    cc.sendPause();
    cc.sendResume();
    cc.sendNextFrame();
    await settle();

    // Then: the old wrapper is never driven after its disposal (C1, C2).
    const c = counts!;
    expect(upPcw.sendSeek).toHaveBeenCalledTimes(c.seek);
    expect(upPcw.sendStreamRequest).toHaveBeenCalledTimes(c.request);
    expect(upPcw.sendPause).toHaveBeenCalledTimes(c.pause);
    expect(upPcw.sendResume).toHaveBeenCalledTimes(c.resume);
    expect(upPcw.sendNextFrame).toHaveBeenCalledTimes(c.next);
    expect(fresh.sendSeek).toHaveBeenCalledWith(T0 + 20_000);
  });

  // ── R-1 .. R-5: rebuild of the emitting role at the target ────────────

  it('CLOUD-18835 R-1 upgrade 301 after frames rebuilds only the upgrade', async () => {
    // Given: upgraded archive, upgrade painted.
    const { cc, basePcw, upPcw } = await setupArchiveUpgraded(T0);
    const failed = vi.fn();
    cc.on('upgradefailed', failed);
    const before = mockState.instances.length;

    // When: upgrade 301 with timestampMs.
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 + 5_000 });
    await settle();
    if (mockState.instances.length > before) await connectNewest();
    await settle(1_000);

    // Then: exactly one new stream=0 wrapper, base kept, no upgradefailed.
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(1);
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(0);
    expect(basePcw.disposed).toBe(false);
    expect(failed).not.toHaveBeenCalled();
  });

  it('CLOUD-18835 R-2 base is revealed before the new upgrade', async () => {
    // Given: upgraded archive, base painted behind the upgrade.
    const { cc, upPcw, base } = await setupArchiveUpgraded(T0);

    // When: upgrade 301 after frames; the new upgrade is not connected yet.
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 + 5_000 });
    await settle();

    // Then: Low (base) is on screen, not the dead High frame.
    expect(cc.isHighRes).toBe(false);
    expect(cc.activeStream?.getVideoTracks()).toEqual([base.track]);
  });

  it('CLOUD-18835 R-3 hidden base 301 rebuilds only the base', async () => {
    // Given: upgraded archive (config A: both roles see the codec change).
    const { cc, upPcw, basePcw } = await setupArchiveUpgraded(T0);
    const before = mockState.instances.length;
    const Y = T0 + 5_000;

    // When: the hidden base gets 301 after frames.
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: Y });
    await settle();

    // Then: one new stream=1 wrapper at the first new-codec position; upgrade kept.
    const fresh = wrappersFrom(before, SECONDARY);
    expect(fresh).toHaveLength(1);
    expect(urlOf(fresh[0]).positionMs).toBe(Y + 1);
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(0);
    expect(upPcw.disposed).toBe(false);
    expect(cc.isHighRes).toBe(true);
  });

  it('CLOUD-18835 R-4 visible base 301 rebuilds the base at timestampMs+1', async () => {
    // Given: archive, not upgraded, base painted.
    const { basePcw } = await setupBaseArchive(T0);
    const before = mockState.instances.length;
    const X = T0 + 5_000;

    // When: base 301 with timestampMs X.
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: X });
    await settle();

    // Then: one new stream=1 wrapper whose URL positionMs is X+1.
    const fresh = wrappersFrom(before, SECONDARY);
    expect(fresh).toHaveLength(1);
    expect(urlOf(fresh[0]).positionMs).toBe(X + 1);
  });

  it('CLOUD-18835 R-5 seekWins: a 301 after a user seek rebuilds at the seek target', async () => {
    // Given: upgraded archive at chunk 1; user seeks to T (chunk 2).
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    const T = T0 + 600_000;
    cc.updatePosition(T);
    // A stale pre-seek timestamp still arrives from the old upgrade.
    upPcw.simulateTimestamp({ timestampMs: T0 + 80, rtpTimestamp: 7_200 });
    const before = mockState.instances.length;

    // When: 301 with an older timestampMs X.
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 + 3_000 });
    await settle();

    // Then: the rebuild opens at T, and its dcopen sends no seek below T.
    const fresh = wrappersFrom(before, PRIMARY);
    expect(fresh).toHaveLength(1);
    expect(urlOf(fresh[0]).positionMs).toBe(T);
    const pcw = await connectNewest();
    pcw.simulateDcOpen();
    await settle();
    expect(seeksOf(pcw).filter((s) => s < T)).toEqual([]);
  });

  // ── R-6 .. R-9: guards (no action) ─────────────────────────────────────

  it('CLOUD-18835 R-6 301 without timestampMs and no later seek does nothing', async () => {
    // Given: upgraded archive.
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    const errors = vi.fn();
    cc.on('error', errors);
    const before = mockState.instances.length;

    // When: 301 with no timestampMs.
    upPcw.simulateStreamChange({ stream: PRIMARY });
    await settle(2_000);

    // Then: no new wrapper, no error, nothing torn down, no terminal state.
    expect(mockState.instances).toHaveLength(before);
    expect(errors).not.toHaveBeenCalled();
    expect(upPcw.disposed).toBe(false);
    expect(cc.isHighRes).toBe(true);
    expect((cc as any).terminalState ?? null).toBeNull();
  });

  it('CLOUD-18835 R-7 301 in live is ignored', async () => {
    // Given: live (position 0), upgraded.
    const { cc, upPcw, basePcw } = await setupArchiveUpgraded(0);
    const failed = vi.fn();
    cc.on('upgradefailed', failed);
    const before = mockState.instances.length;

    // When: both roles get a 301.
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 });
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 });
    await settle(2_000);

    // Then: no new wrapper, nothing torn down, no terminal state, High stays.
    expect(mockState.instances).toHaveLength(before);
    expect(upPcw.disposed).toBe(false);
    expect(basePcw.disposed).toBe(false);
    expect(cc.isHighRes).toBe(true);
    expect(failed).not.toHaveBeenCalled();
    expect((cc as any).terminalState ?? null).toBeNull();
  });

  it('CLOUD-18835 R-8 301 on an MSE session is ignored', async () => {
    // Given: an MSE archive session (G1a 6.1.0: H265 base goes to MSE).
    const cc = new CameraConnection(urlConfig({ initialPosition: T0, needsMse: true }));
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    basePcw.simulateDeliveryMethod({ method: 'mse', mime: 'video/mp4; codecs="hev1"' });
    expect(mockMseState.instances).toHaveLength(1);
    mockMseState.instances[0].simulateStream(makeMockStream('mse').stream);
    expect(cc.deliveryMethod).toBe('mse');
    const errors = vi.fn();
    cc.on('error', errors);
    const before = mockState.instances.length;

    // When: 301 on the MSE wrapper (getStats has no inbound-rtp video report in MSE,
    // so a fix that does not skip MSE would read it as beforeFirstFrame).
    basePcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 + 5_000 });
    await settle(2_000);

    // Then: no new wrapper, the MSE session is kept, no error, no terminal state.
    expect(mockState.instances).toHaveLength(before);
    expect(basePcw.disposed).toBe(false);
    expect(mockMseState.instances[0].disposed).toBe(false);
    expect(errors).not.toHaveBeenCalled();
    expect((cc as any).terminalState ?? null).toBeNull();
  });

  it('CLOUD-18835 R-9 301 from a disposed or replaced wrapper is ignored', async () => {
    // Given: upgraded archive; the user goes to Low, so the upgrade is disposed.
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    cc.releaseHighRes();
    await settle();
    expect(upPcw.disposed).toBe(true);
    let before = mockState.instances.length;

    // When: the disposed upgrade still dispatches a 301.
    upPcw.forceStreamChange({ stream: PRIMARY, timestampMs: T0 + 5_000 });
    await settle(1_000);
    // Then: nothing happens.
    expect(mockState.instances).toHaveLength(before);

    // Given: the base is replaced by a recovery rebuild.
    const oldBase = getMock(0);
    const beforeReconnect = mockState.instances.length;
    cc.reconnect();
    await settle();
    // Precondition: the base really was replaced (REC-3), so the next 301 is from a stale wrapper.
    expect(oldBase.disposed).toBe(true);
    expect(wrappersFrom(beforeReconnect, SECONDARY)).toHaveLength(1);
    before = mockState.instances.length;

    // When: the replaced base dispatches a 301.
    oldBase.forceStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
    await settle(1_000);
    // Then: nothing happens.
    expect(mockState.instances).toHaveLength(before);

    // Given: the connection itself is disposed.
    const current = mockState.instances[mockState.instances.length - 1] as MockInstance;
    cc.dispose();
    before = mockState.instances.length;
    current.forceStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
    await settle(1_000);
    expect(mockState.instances).toHaveLength(before);
  });

  // ── R-10, R-11 ────────────────────────────────────────────────────────

  it('CLOUD-18835 R-10 many 301s on one wrapper give one rebuild', async () => {
    // Given: upgraded archive.
    const { upPcw } = await setupArchiveUpgraded(T0);
    const before = mockState.instances.length;
    const X = T0 + 5_000;

    // When: G1a/G2 send one 301 per video packet.
    for (let i = 0; i < 5; i++) {
      upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: X + i * 40 });
    }
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 5; i < 8; i++) {
      upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: X + i * 40 });
    }
    await settle(1_000);

    // Then: exactly one rebuild of the upgrade, none of the base.
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(1);
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(0);
  });

  it('CLOUD-18835 R-11 CC emits streamchange {role,cls,timestampMs} once per handled upgrade 301', async () => {
    // Given: upgraded archive, upgrade painted.
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    const listener = vi.fn();
    (cc as any).on('streamchange', listener);
    const X = T0 + 5_000;

    // When: one upgrade 301 after frames.
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: X });
    await settle();

    // Then: one CC streamchange with role, class and timestamp.
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'upgrade', cls: 'afterFrames', timestampMs: X }),
    );
  });

  it('CLOUD-18835 R-11 CC emits streamchange {role,cls,timestampMs} once per handled base 301', async () => {
    // Given: upgraded archive, hidden base painted.
    const { cc, basePcw } = await setupArchiveUpgraded(T0);
    const listener = vi.fn();
    (cc as any).on('streamchange', listener);
    const Y = T0 + 6_000;

    // When: one hidden base 301 after frames.
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: Y });
    await settle();

    // Then: one CC streamchange for the base role.
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'base', cls: 'afterFrames', timestampMs: Y }),
    );
  });

  // ── R-12, R-13: before-first-frame and bounds ───────────────────────────

  it('CLOUD-18835 R-12 301 before the first frame is terminal at once', async () => {
    // Given: archive, the base PC has no decoded frame, no unmute and no packet.
    const { cc, basePcw } = await setupBaseArchive(T0, { painted: false });
    const terminal = vi.fn();
    (cc as any).on('terminal', terminal);
    const before = mockState.instances.length;

    // When: 301 arrives (codec mismatch at session start).
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 1 });
    await settle();

    // Then: the role is terminal for its span, and no wrapper opens (not even later).
    expect((cc as any).terminalState).toEqual(
      expect.objectContaining({ role: 'base', cause: 'codecMismatch' }),
    );
    expect(terminal).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'base', cause: 'codecMismatch' }),
    );
    await settle(60_000);
    expect(mockState.instances).toHaveLength(before);
  });

  it('CLOUD-18835 R-13 codec change is bounded to 2 rebuilds per span', async () => {
    // Given: archive, visible base painted.
    const { cc, basePcw } = await setupBaseArchive(T0);
    const before = mockState.instances.length;
    const X = T0 + 5_000;

    // When: 301 at X -> first rebuild at X+1 (firstNewCodec).
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: X });
    await settle();
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(1);
    const f1 = await connectNewest();
    expect(urlOf(f1).positionMs).toBe(X + 1);
    paint(f1, 'f1');
    await settle(500);

    // When: the rebuilt session dies at its open position -> one nudge at +2000 ms.
    f1.simulateStreamChange({ stream: SECONDARY, timestampMs: X + 1 });
    await settle();
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(2);
    const f2 = await connectNewest();
    expect(urlOf(f2).positionMs).toBe(X + 1 + 2_000);
    paint(f2, 'f2');
    await settle(500);

    // When: the nudge session dies at its open position -> handOff, terminal.
    f2.simulateStreamChange({ stream: SECONDARY, timestampMs: X + 1 + 2_000 });
    await settle(60_000);

    // Then: at most 2 new wrappers for the role, and a visible terminal state.
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(2);
    expect((cc as any).terminalState).toEqual(expect.objectContaining({ role: 'base' }));
  });

  // ── R-14 .. R-16: resync floor and budget reset ────────────────────────

  it('CLOUD-18835 R-14 resync floor: the rebuilt upgrade is never DC-seeked below its open position', async () => {
    // Given: upgraded archive; the last stored server timestamp is X-500.
    const { upPcw } = await setupArchiveUpgraded(T0);
    const X = T0 + 5_000;
    upPcw.simulateTimestamp({ timestampMs: X - 1_000, rtpTimestamp: 1 });
    upPcw.simulateTimestamp({ timestampMs: X - 500, rtpTimestamp: 2 });
    const before = mockState.instances.length;

    // When: 301 at X -> rebuild; the rebuilt PC's data channel opens.
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: X });
    await settle();
    const fresh = wrappersFrom(before, PRIMARY);
    expect(fresh).toHaveLength(1);
    const pcw = await connectNewest();
    const openedAt = urlOf(pcw).positionMs;
    pcw.simulateDcOpen();
    await settle();

    // Then: no resync seek back into the old codec.
    expect(openedAt).toBeGreaterThanOrEqual(X + 1);
    expect(seeksOf(pcw).filter((s) => s < openedAt)).toEqual([]);
  });

  it('CLOUD-18835 R-14 resync floor: the rebuilt visible base is never DC-seeked below its open position', async () => {
    // Given: archive, visible base; the last stored server timestamp is X-500.
    const { basePcw } = await setupBaseArchive(T0);
    const X = T0 + 5_000;
    basePcw.simulateTimestamp({ timestampMs: X - 500, rtpTimestamp: 2 });
    const before = mockState.instances.length;

    // When: base 301 at X -> rebuild; the rebuilt PC's data channel opens.
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: X });
    await settle();
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(1);
    const pcw = await connectNewest();
    const openedAt = urlOf(pcw).positionMs;
    pcw.simulateDcOpen();
    await settle();

    // Then: no resync seek below the open position.
    expect(openedAt).toBeGreaterThanOrEqual(X + 1);
    expect(seeksOf(pcw).filter((s) => s < openedAt)).toEqual([]);
  });

  it('CLOUD-18835 R-15 a user seek removes the resync floor', async () => {
    // Given: a 301-rebuilt upgrade with its floor at X+1.
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    const X = T0 + 5_000;
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: X });
    await settle();
    expect(wrappersFrom(2, PRIMARY)).toHaveLength(1);
    const pcw = await connectNewest();
    paint(pcw, 'high-2');
    await settle();

    // When: the user seeks to an earlier time.
    const earlier = T0 + 1_000;
    (cc as any).updatePosition(earlier, 'user');

    // Then: the seek reaches the rebuilt PC.
    expect(pcw.sendSeek).toHaveBeenCalledWith(earlier);
  });

  it('CLOUD-18835 R-16 resync seeks between 301s keep the budget (no 3rd rebuild)', async () => {
    // Given: archive, visible base painted.
    const { cc, basePcw } = await setupBaseArchive(T0);
    const before = mockState.instances.length;
    const X = T0 + 5_000;

    // When: 301 -> f1; a 'resync' seek; f1 dies -> f2; a 'resync' seek; f2 dies.
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: X });
    await settle();
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(1);
    const f1 = await connectNewest();
    paint(f1, 'f1');
    await settle(500);
    const f1Open = urlOf(f1).positionMs;
    (cc as any).updatePosition(f1Open + 50, 'resync');
    f1.simulateStreamChange({ stream: SECONDARY, timestampMs: f1Open + 50 });
    await settle();
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(2);
    const f2 = await connectNewest();
    paint(f2, 'f2');
    await settle(500);
    const f2Open = urlOf(f2).positionMs;
    (cc as any).updatePosition(f2Open + 50, 'resync');
    f2.simulateStreamChange({ stream: SECONDARY, timestampMs: f2Open + 50 });
    await settle(60_000);

    // Then: no 3rd rebuild in the span; terminal.
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(2);
    expect((cc as any).terminalState).toEqual(expect.objectContaining({ role: 'base' }));
  });

  it('CLOUD-18835 R-16 a user seek between 301s resets the budget (a fresh rebuild is allowed)', async () => {
    // Given: archive, visible base; two codec-change rebuilds already used in the span.
    const { cc, basePcw } = await setupBaseArchive(T0);
    const before = mockState.instances.length;
    const X = T0 + 5_000;
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: X });
    await settle();
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(1);
    const f1 = await connectNewest();
    paint(f1, 'f1');
    await settle(500);
    const f1Open = urlOf(f1).positionMs;
    f1.simulateStreamChange({ stream: SECONDARY, timestampMs: f1Open });
    await settle();
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(2);
    const f2 = await connectNewest();
    paint(f2, 'f2');
    await settle(500);

    // When: a 'user' seek inside the same span, then f2 gets a 301.
    const userTarget = urlOf(f2).positionMs + 500;
    (cc as any).updatePosition(userTarget, 'user');
    f2.simulateStreamChange({ stream: SECONDARY, timestampMs: userTarget });
    await settle();

    // Then: a fresh rebuild is allowed (3rd new wrapper), not terminal.
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(3);
    expect((cc as any).terminalState ?? null).toBeNull();
  });

  // ── R-17, R-18: G3 timing (lost renegotiation, 301 after ~10 s) ─────────

  /** G3: after a user seek the upgrade provider is suspended (no ts, no frames); base packets flow. */
  async function g3SilentUpgrade() {
    const ctx = await setupArchiveUpgraded(T0);
    const T = T0 + 600_000;
    flatStats(ctx.upPcw, 300, 1_000);
    ctx.cc.updatePosition(T);
    return { ...ctx, T };
  }

  it('CLOUD-18835 R-17 G3: no early action while the upgrade is silent for 10 s after a seek', async () => {
    // Given: G3, user seek to chunk 2, upgrade silent, hidden base plays chunk 2.
    const { cc, basePcw, upPcw, T } = await g3SilentUpgrade();
    const nomedia = vi.fn();
    (cc as any).on('nomedia', nomedia);
    const failed = vi.fn();
    cc.on('upgradefailed', failed);
    const before = mockState.instances.length;

    // When: 10 s pass with no upgrade ts and no upgrade frames.
    for (let i = 1; i <= 9; i++) {
      basePcw.simulateTimestamp({ timestampMs: T + i * 1_000, rtpTimestamp: i });
      await settle(1_000);
    }
    await settle(900);

    // Then: no new wrapper, no nomedia event, the upgrade is not torn down early.
    expect(mockState.instances).toHaveLength(before);
    expect(nomedia).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(upPcw.disposed).toBe(false);
  });

  it('CLOUD-18835 R-18 G3: the late 301 reveals the base and rebuilds the upgrade at the seek target', async () => {
    // Given: G3, user seek to T, upgrade silent for 10 s. As on a real G3 server,
    // the hidden base keeps playing chunk 2 and sends post-seek DC timestamps.
    // Those are the base's progress, not the upgrade's: the upgrade session never
    // reached a timestamp after the seek, so the seek still wins for the upgrade.
    const { cc, upPcw, basePcw, base, T } = await g3SilentUpgrade();
    for (let i = 1; i <= 10; i++) {
      basePcw.simulateTimestamp({ timestampMs: T + i * 1_000, rtpTimestamp: i * 90_000 });
      await settle(1_000);
    }
    const before = mockState.instances.length;

    // When: 301 at 10 s with timestampMs = codec-change position. The chunk 2
    // start can be far before the click target T.
    const chunk2Start = T - 120_000;
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: chunk2Start });
    await settle();

    // Then: base revealed; one new stream=0 that opens at the seek target or later
    // (seekWins gives T; the visible base position is also acceptable), never back at
    // the codec-change position; the base is not rebuilt (config T).
    expect(cc.isHighRes).toBe(false);
    expect(cc.activeStream?.getVideoTracks()).toEqual([base.track]);
    const fresh = wrappersFrom(before, PRIMARY);
    expect(fresh).toHaveLength(1);
    expect(urlOf(fresh[0]).positionMs).toBeGreaterThanOrEqual(T);
    expect(urlOf(fresh[0]).positionMs).toBeLessThanOrEqual(T + 11_000);
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(0);
    expect(basePcw.disposed).toBe(false);
  });

  // ── R-19, R-20: G2 rebuild gets the live codec again ───────────────────

  /** G2: upgrade 301 after frames, the rebuilt upgrade gets 301 before its first frame. */
  async function g2UpgradeTerminal() {
    const ctx = await setupArchiveUpgraded(T0);
    const T = T0 + 600_000;
    ctx.cc.updatePosition(T);
    const start = mockState.instances.length;
    ctx.upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T });
    await settle();
    expect(wrappersFrom(start, PRIMARY)).toHaveLength(1);
    const u2 = await connectNewest();
    silentTrack(u2, 'high-2');
    await settle(500);
    u2.simulateStreamChange({ stream: PRIMARY, timestampMs: T });
    await settle();
    return { ...ctx, T, u2 };
  }

  it('CLOUD-18835 R-19 G2: rebuilt upgrade 301 before its first frame is terminal for the span', async () => {
    // Given/When: G2 codec change, the rebuilt upgrade gets 301 beforeFirstFrame.
    const { cc, base } = await g2UpgradeTerminal();
    const before = mockState.instances.length;

    // Then: Low stays on screen. 12 s is longer than today's upgrade back-off after
    // one or two failures (5 s, 10 s with Math.random = 1), so the check below
    // proves the span terminal, not only the back-off.
    await settle(12_000);
    expect(mockState.instances).toHaveLength(before);
    expect(cc.isHighRes).toBe(false);
    expect(cc.activeStream?.getVideoTracks()).toEqual([base.track]);

    // When: an automatic requestHighRes in the span.
    const failed = vi.fn();
    cc.on('upgradefailed', failed);
    cc.requestHighRes();
    await settle();

    // Then: no wrapper opens and upgradefailed is emitted.
    expect(mockState.instances).toHaveLength(before);
    expect(failed).toHaveBeenCalled();
  });

  it('CLOUD-18835 R-20 G2: a user High again opens exactly one new upgrade', async () => {
    // Given: R-19 end state (upgrade terminal for the span).
    const { cc } = await g2UpgradeTerminal();
    await settle(1_000);
    const before = mockState.instances.length;

    // When: the user sets the item resolution to High.
    cc.targetStream = TargetStream.HIGH;
    await settle();
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(1);
    await connectNewest();
    await settle(1_000);

    // Then: exactly one new stream=0 wrapper.
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(1);
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(0);
  });

  // ── R-21, R-22 ────────────────────────────────────────────────────────

  it('CLOUD-18835 R-21 a transcoded rebuild never starts another 301 cycle', async () => {
    // Given: upgraded archive; upgrade 301 -> rebuild.
    const { upPcw } = await setupArchiveUpgraded(T0);
    const before = mockState.instances.length;
    const X = T0 + 5_000;
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: X });
    await settle();
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(1);

    // And: the rebuilt upgrade reports transcoding.video = true (G1a / 6.1.0 VP8).
    const u2 = mockState.instances[mockState.instances.length - 1] as MockInstance;
    u2.setStoredTranscoding({ video: true });
    await connectNewest();
    u2.simulateTranscoding({ video: true });
    paint(u2, 'vp8');
    // The transcoded session plays on (it progressed well past its open position).
    const u2Open = urlOf(u2).positionMs;
    for (let i = 1; i <= 5; i++) {
      u2.simulateTimestamp({ timestampMs: u2Open + i * 1_000, rtpTimestamp: i * 90_000 });
      await settle(200);
    }
    await settle(1_000);

    // When: a later 301 on the transcoded session (far from its open position).
    // Without the transcoding rule this would be a firstNewCodec rebuild.
    u2.simulateStreamChange({ stream: PRIMARY, timestampMs: u2Open + 5_000 });
    await settle(2_000);

    // Then: no further rebuild.
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(1);
  });

  it('CLOUD-18835 R-22 RG4: after the upgrade rebuild paints, the CC reports the new upgrade track', async () => {
    // Given: upgraded archive; upgrade 301 -> rebuild.
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    const tracks = vi.fn();
    cc.on('track', tracks);
    const before = mockState.instances.length;
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 + 5_000 });
    await settle();
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(1);

    // When: the rebuilt upgrade connects and paints.
    const u2 = await connectNewest();
    const high2 = paint(u2, 'high-2');
    await settle();

    // Then: High is active and the last 'track' event carries the new track.
    expect(cc.isHighRes).toBe(true);
    expect(cc.activeStreamIndex).toBe(PRIMARY);
    expect(tracks).toHaveBeenLastCalledWith(expect.objectContaining({ track: high2.track }));
    expect(cc.activeStream?.getVideoTracks()).toEqual([high2.track]);
  });

  // ── R-23 ─────────────────────────────────────────────────────────────

  it('CLOUD-18835 R-23 multi-camera: budgets and terminal states are per camera', async () => {
    // Given: camera A (base never painted) and camera B (base painted), both archive.
    const a = await setupBaseArchive(T0, {
      painted: false,
      config: urlConfig({ initialPosition: T0 }, 'camA'),
    });
    const b = await setupBaseArchive(T0, { config: urlConfig({ initialPosition: T0 }, 'camB') });
    const before = mockState.instances.length;

    // When: A gets a 301 before its first frame (terminal), then B gets a 301 after frames.
    a.basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 1 });
    await settle();
    b.basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T0 + 5_000 });
    await settle();

    // Then: A is terminal, B still rebuilds B, and B is not terminal.
    expect((a.cc as any).terminalState).toEqual(expect.objectContaining({ role: 'base' }));
    expect(wrappersFrom(before, SECONDARY, 'camA')).toHaveLength(0);
    expect(wrappersFrom(before, SECONDARY, 'camB')).toHaveLength(1);
    expect((b.cc as any).terminalState ?? null).toBeNull();
  });

  // ── R-24, R-25: server-blocked (C4) ────────────────────────────────────

  it.skip('[blocked-on-server RC2] CLOUD-18835 R-24 Low pixels at chunk 2 after a stream=1 rebuild when S2 != P2', async () => {
    // blocked-on-server: RC2 (first-offer probe ignores stream=1; a stream=1 session
    // opened at chunk 2 gets the primary H265 offer). Green needs the server fix.
    // Given: config R, upgraded, user seek to chunk 2, both roles see the codec change.
    const { cc, basePcw, upPcw } = await setupArchiveUpgraded(T0);
    const T = T0 + 600_000;
    cc.updatePosition(T);
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T });
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: T });
    await settle();
    const baseRebuild = mockState.instances.find(
      (p: MockInstance, i: number) => i > 1 && urlOf(p).stream === SECONDARY,
    ) as MockInstance;
    expect(baseRebuild).toBeDefined();
    baseRebuild.simulateStateChange(PeerState.connected);
    await settle(0);

    // When: the server sends the S2 (Low) codec, the rebuilt base paints; user goes Low.
    const low2 = paint(baseRebuild, 'low-2');
    await settle(1_000);
    cc.targetStream = TargetStream.LOW;
    await settle(1_000);

    // Then: Low plays at chunk 2.
    expect(cc.isHighRes).toBe(false);
    expect(cc.activeStream?.getVideoTracks()).toEqual([low2.track]);
    expect((cc as any).terminalState ?? null).toBeNull();
  });

  it.skip('[blocked-on-server ST-2] CLOUD-18835 R-25 High H265 at chunk 2 after a codec-change rebuild on G2', async () => {
    // blocked-on-server: ST-2 (G2 init order: the rebuild gets the live-codec offer,
    // so a rebuild cannot fix the codec). Green needs the server fix.
    // Given: G2, upgraded, user seek to chunk 2, upgrade 301 after frames.
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    const T = T0 + 600_000;
    cc.updatePosition(T);
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T });
    await settle();

    // When: the server offers the archive H265 codec and the rebuilt upgrade paints.
    const u2 = await connectNewest();
    const high2 = paint(u2, 'h265');
    await settle(2_000);

    // Then: High H265 plays at chunk 2.
    expect(cc.isHighRes).toBe(true);
    expect(cc.activeStream?.getVideoTracks()).toEqual([high2.track]);
    expect((cc as any).terminalState ?? null).toBeNull();
  });
});

describe('CLOUD-18835 G4: a user seek before a 301 rebuild', () => {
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

  it('CLOUD-18835 R-26 a seek before the rebuild does not stop the nudge of a silent rebuilt session', async () => {
    // Given: archive, visible base; the user seeks once, then timestamps flow after the seek.
    const { cc, basePcw } = await setupBaseArchive(T0);
    const T = T0 + 10_000;
    cc.updatePosition(T);
    await settle(500);
    basePcw.simulateTimestamp({ timestampMs: T + 40, rtpTimestamp: 7_200 });
    await settle(500);
    const before = mockState.instances.length;
    const X = T + 5_000;

    // When: 301 at X -> rebuild at X+1 (firstNewCodec).
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: X });
    await settle();
    const f1 = await connectNewest();
    expect(urlOf(f1).positionMs).toBe(X + 1);

    // When: the rebuilt PC gets packets, but sends a 301 before any DC timestamp.
    paint(f1, 'f1');
    await settle(500);
    f1.simulateStreamChange({ stream: SECONDARY, timestampMs: X + 1 });
    await settle();

    // Then: a nudge at +2000 ms, not a rebuild at the old position.
    expect(wrappersFrom(before, SECONDARY)).toHaveLength(2);
    const f2 = await connectNewest();
    expect(urlOf(f2).positionMs).toBe(X + 1 + 2_000);
  });
});
