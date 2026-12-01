// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

// CLOUD-18835 G3: seek fix red tests. Harness copied from tests/unit/camera-connection.test.ts:1-342.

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

// ─── Helpers (copied from camera-connection.test.ts:272-342) ────────────────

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

/** Create a mock MediaStream with a single video track. */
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
void simulateTrackEnded;

const TEST_CONFIG: CameraConnectionConfig = {
  connectionKey: 'sys1:cam1',
  signalingUrl: (stream) => `wss://example.com/webrtc?stream=${stream}`,
  availableStreams: [AvailableStreams.PRIMARY, AvailableStreams.SECONDARY],
  iceServers: [{ urls: 'stun:stun.example.com' }],
};

async function setupWithLowConnected(config = { ...TEST_CONFIG }) {
  const cc = new CameraConnection(config);
  await vi.advanceTimersByTimeAsync(0);
  const lowPcw = getMock(0);
  lowPcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  return { cc, lowPcw };
}

// ─── Local helpers (01-red-test-matrix.md section 4.4) ──────────────────────

/** A config whose signaling URL carries the stream and the SDP-baked positionMs. */
function urlConfig(initialPosition?: number): CameraConnectionConfig {
  return {
    ...TEST_CONFIG,
    signalingUrl: (stream, _delivery, _metadata, positionMs) =>
      `wss://example.com/webrtc?stream=${stream}&positionMs=${positionMs}`,
    ...(initialPosition !== undefined ? { initialPosition } : {}),
  };
}

/** The positionMs baked into a wrapper's signaling URL. */
function urlPosition(pcw: MockInstance): number {
  const m = /positionMs=(-?\d+)/.exec(pcw.signalingUrl);
  if (!m) throw new Error(`no positionMs in ${pcw.signalingUrl}`);
  return Number(m[1]);
}

/** The stream index baked into a wrapper's signaling URL. */
function urlStream(pcw: MockInstance): number {
  const m = /stream=(\d+)/.exec(pcw.signalingUrl);
  if (!m) throw new Error(`no stream in ${pcw.signalingUrl}`);
  return Number(m[1]);
}

/** Every value a wrapper was DC-seeked to. */
function seeks(pcw: MockInstance): number[] {
  return pcw.sendSeek.mock.calls.map((c: unknown[]) => c[0] as number);
}

/**
 * Where a fresh wrapper actually resumes: its last DC seek if the resync sent
 * one, else the position baked into its signaling URL.
 */
function resumePoint(pcw: MockInstance): number {
  const s = seeks(pcw);
  return s.length ? s[s.length - 1] : urlPosition(pcw);
}

/** Bring a wrapper to ICE connected and open its data channel (dcopen resync). */
async function connectPcw(pcw: MockInstance): Promise<MockInstance> {
  pcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  pcw.simulateDcOpen();
  await vi.advanceTimersByTimeAsync(0);
  return pcw;
}

/** Connect the newest wrapper (the last one in mockState.instances). */
async function connectNewest(): Promise<MockInstance> {
  return connectPcw(getMock(mockState.instances.length - 1));
}

/** Base-only archive connection at initialPosition, with base track + DC open. */
async function setupArchiveBase(initialPosition: number) {
  const { cc, lowPcw } = await setupWithLowConnected(urlConfig(initialPosition));
  const low = makeMockStream('low', true);
  lowPcw.simulateTrack(low.track, [low.stream]);
  simulateUnmute(low.track);
  lowPcw.simulateDcOpen();
  await vi.advanceTimersByTimeAsync(0);
  return { cc, lowPcw, low };
}

/** Archive connection at initialPosition, upgraded to High (base + upgrade, both DC open). */
async function setupArchiveUpgraded(initialPosition: number) {
  const { cc, lowPcw, low } = await setupArchiveBase(initialPosition);
  cc.requestHighRes();
  await vi.advanceTimersByTimeAsync(0);
  const highPcw = getMock(1);
  highPcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  highPcw.simulateDcOpen();
  const high = makeMockStream('high', true);
  highPcw.simulateTrack(high.track, [high.stream]);
  simulateUnmute(high.track);
  await vi.advanceTimersByTimeAsync(0);
  return { cc, lowPcw, highPcw, low, high };
}

/** Tolerance from the shared contract (SEEK_TS_TOLERANCE_MS). */
const TOL = 1500;

const T0 = 1_000_000; // archive position before the user seek
const T = 2_000_000; // user seek target

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('CLOUD-18835 G3: CameraConnection seek fix (stale pre-seek timestamps)', () => {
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

  it('CLOUD-18835 SK-1 base-only reconnect after a seek does not resume at a stale timestamp', async () => {
    // Given: base-only archive playback at T0, user seeks to T (DC seek).
    const { cc, lowPcw } = await setupArchiveBase(T0);
    cc.updatePosition(T);
    expect(lowPcw.sendSeek).toHaveBeenLastCalledWith(T);
    // And: a late pre-seek frame timestamp (T0 + 80) arrives on the base DC.
    lowPcw.simulateTimestamp({ timestampMs: T0 + 80, rtpTimestamp: 7_200 });

    // When: recovery reconnect rebuilds the base.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(2);
    expect(lowPcw.disposed).toBe(true);
    const newBase = await connectNewest();

    // Then: the new base opens at T and its dcopen resync does not seek it back
    // to the stale pre-seek position.
    expect(urlPosition(newBase)).toBe(T);
    expect(seeks(newBase).filter((p) => p < T - TOL)).toEqual([]);
    expect(Math.abs(resumePoint(newBase) - T)).toBeLessThanOrEqual(TOL);
  });

  it('CLOUD-18835 SK-2 upgraded reconnect after a seek does not resume at a stale timestamp', async () => {
    // Given: archive at T0 with base + upgrade (High shown), user seeks to T.
    const { cc, lowPcw, highPcw } = await setupArchiveUpgraded(T0);
    expect(cc.isHighRes).toBe(true);
    cc.updatePosition(T);
    expect(lowPcw.sendSeek).toHaveBeenLastCalledWith(T);
    expect(highPcw.sendSeek).toHaveBeenLastCalledWith(T);
    // And: a late pre-seek timestamp arrives on the upgrade DC.
    highPcw.simulateTimestamp({ timestampMs: T0 + 80, rtpTimestamp: 7_200 });
    lowPcw.sendSeek.mockClear();

    // When: recovery reconnect. Which roles it rebuilds is not asserted here:
    // today both PCs, after CC-REC-1 / REC-2 only the upgrade (or none, with
    // the upgrade failure tail). The seek fix must hold for every case.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const rebuilt = mockState.instances.slice(2);
    for (const pcw of rebuilt) await connectPcw(pcw);

    // Then: every rebuilt PC opens at T and is not DC-seeked back to the stale
    // pre-seek position; a kept base gets no seek back either.
    for (const pcw of rebuilt) {
      expect(urlPosition(pcw)).toBe(T);
      expect(seeks(pcw).filter((p) => p < T - TOL)).toEqual([]);
      expect(Math.abs(resumePoint(pcw) - T)).toBeLessThanOrEqual(TOL);
    }
    if (!lowPcw.disposed) {
      expect(seeks(lowPcw).filter((p) => p < T - TOL)).toEqual([]);
    }
  });

  it('CLOUD-18835 SK-2 upgraded: a new upgrade after a stale upgrade timestamp does not resume at it', async () => {
    // Given: archive at T0 with base + upgrade (High shown), user seeks to T,
    // and a late pre-seek timestamp arrives on the upgrade DC.
    const { cc, highPcw } = await setupArchiveUpgraded(T0);
    cc.updatePosition(T);
    highPcw.simulateTimestamp({ timestampMs: T0 + 80, rtpTimestamp: 7_200 });

    // When: the item goes to Low and back to High (a fresh upgrade session).
    cc.releaseHighRes();
    await vi.advanceTimersByTimeAsync(0);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const opened = mockState.instances.slice(2);
    for (const pcw of opened) await connectPcw(pcw);

    // Then: one new upgrade (stream=0) opens, and no new PC resumes at the
    // stale pre-seek position.
    expect(opened.filter((pcw) => urlStream(pcw) === 0)).toHaveLength(1);
    for (const pcw of opened) {
      expect(seeks(pcw).filter((p) => p < T - TOL)).toEqual([]);
      expect(Math.abs(resumePoint(pcw) - T)).toBeLessThanOrEqual(TOL);
    }
  });

  it('CLOUD-18835 SK-3 stale timestamp is still emitted as the CC timestamp event', async () => {
    // Given: base + upgrade archive at T0, a CC timestamp listener, a seek to T.
    const { cc, highPcw } = await setupArchiveUpgraded(T0);
    const onTs = vi.fn();
    cc.on('timestamp', onTs);
    cc.updatePosition(T);

    // When: a stale pre-seek timestamp arrives on the upgrade DC.
    const stale = { timestampMs: T0 + 80, rtpTimestamp: 7_200 };
    highPcw.simulateTimestamp(stale);

    // Then: it is still forwarded unchanged (the WGL filters decide on it).
    expect(onTs).toHaveBeenLastCalledWith(stale);
  });

  it('CLOUD-18835 SK-3 stale base timestamp is still emitted as the CC timestamp event (base only)', async () => {
    // Given: base-only archive at T0, a CC timestamp listener, a seek to T.
    const { cc, lowPcw } = await setupArchiveBase(T0);
    const onTs = vi.fn();
    cc.on('timestamp', onTs);
    cc.updatePosition(T);

    // When: a stale pre-seek timestamp arrives on the base DC.
    const stale = { timestampMs: T0 + 80, rtpTimestamp: 7_200 };
    lowPcw.simulateTimestamp(stale);

    // Then: it is forwarded unchanged.
    expect(onTs).toHaveBeenLastCalledWith(stale);
  });

  it('CLOUD-18835 SK-4 a post-seek timestamp near T is accepted as the resume point', async () => {
    // Given: base-only archive at T0, seek to T, then a post-seek timestamp T + 300.
    const { cc, lowPcw } = await setupArchiveBase(T0);
    cc.updatePosition(T);
    await vi.advanceTimersByTimeAsync(300);
    lowPcw.simulateTimestamp({ timestampMs: T + 300, rtpTimestamp: 27_000 });

    // When: recovery reconnect.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const newBase = await connectNewest();

    // Then: the rebuilt base resumes from T + 300 (by URL or by DC seek).
    expect(resumePoint(newBase)).toBe(T + 300);
  });

  it('CLOUD-18835 SK-5 two seeks in a row: only a timestamp near the last target sets the resume point', async () => {
    const T1 = 2_000_000;
    const T2 = 3_000_000;
    // Given: base-only archive at T0, seek to T1, then seek to T2.
    const { cc, lowPcw } = await setupArchiveBase(T0);
    cc.updatePosition(T1);
    cc.updatePosition(T2);
    expect(lowPcw.sendSeek).toHaveBeenLastCalledWith(T2);
    // And: late timestamps from before each seek (near T0, near T1).
    lowPcw.simulateTimestamp({ timestampMs: T0 + 80, rtpTimestamp: 7_200 });
    lowPcw.simulateTimestamp({ timestampMs: T1 + 80, rtpTimestamp: 14_400 });

    // When: recovery reconnect.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const second = await connectNewest();

    // Then: the rebuilt base is not seeked back to T0 or T1.
    expect(seeks(second).filter((p) => p < T2 - TOL)).toEqual([]);
    expect(Math.abs(resumePoint(second) - T2)).toBeLessThanOrEqual(TOL);

    // When: a timestamp near T2 arrives, then a fresh upgrade session opens.
    // (Not a 2nd reconnect(): under CC-REC-1 / PURE-6 a 2nd stall in the same
    // span is terminal and opens nothing.)
    await vi.advanceTimersByTimeAsync(200);
    second.simulateTimestamp({ timestampMs: T2 + 200, rtpTimestamp: 18_000 });
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(3);
    const upgrade = await connectNewest();
    expect(urlStream(upgrade)).toBe(0);

    // Then: the timestamp near T2 is the resume point.
    expect(resumePoint(upgrade)).toBe(T2 + 200);
  });

  it('CLOUD-18835 SK-6 seek while paused, stale timestamp, resume: the resume resync targets T', async () => {
    // Given: base-only archive at T0, user pauses, then seeks to T while paused.
    const { cc, lowPcw } = await setupArchiveBase(T0);
    cc.sendPause();
    cc.updatePosition(T);
    expect(lowPcw.sendSeek).toHaveBeenLastCalledWith(T);
    // And: a late pre-seek timestamp, then the server tears the paused base down
    // (rebuild deferred to resume).
    lowPcw.simulateTimestamp({ timestampMs: T0 + 80, rtpTimestamp: 7_200 });
    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(1);

    // When: the user resumes; the base is rebuilt and its DC opens.
    cc.sendResume();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(2);
    const newBase = await connectNewest();

    // Then: the resync seeks to T (or sends no seek, the URL is at T), not to the stale value.
    expect(urlPosition(newBase)).toBe(T);
    expect(newBase.sendSeek).not.toHaveBeenCalledWith(T0 + 80);
    expect(seeks(newBase).filter((p) => p < T - TOL)).toEqual([]);
    expect(Math.abs(resumePoint(newBase) - T)).toBeLessThanOrEqual(TOL);
  });

  it('CLOUD-18835 SK-6 seek while paused, stale timestamp, reconnect while paused: the paused resync seeks to T', async () => {
    // Given: base-only archive at T0, paused, seek to T, stale pre-seek timestamp.
    const { cc, lowPcw } = await setupArchiveBase(T0);
    cc.sendPause();
    cc.updatePosition(T);
    lowPcw.simulateTimestamp({ timestampMs: T0 + 80, rtpTimestamp: 7_200 });

    // When: recovery reconnect while paused (the paused resync always DC-seeks), then resume.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const newBase = await connectNewest();
    cc.sendResume();

    // Then: the paused resync seek targets T, not the stale value.
    expect(newBase.sendPause).toHaveBeenCalled();
    expect(seeks(newBase).filter((p) => p < T - TOL)).toEqual([]);
    expect(Math.abs(resumePoint(newBase) - T)).toBeLessThanOrEqual(TOL);
    expect(newBase.sendResume).toHaveBeenCalled();
  });

  it('CLOUD-18835 SK-7 dcopen resync of a rebuilt PC arms its guard', async () => {
    // Given: base-only archive at T0, seek to T, the seek guard has aged out and
    // playback reached T + 13000 (accepted resume point).
    const { cc, lowPcw } = await setupArchiveBase(T0);
    cc.updatePosition(T);
    await vi.advanceTimersByTimeAsync(13_000);
    const P = T + 13_000;
    lowPcw.simulateTimestamp({ timestampMs: P, rtpTimestamp: 1_080_000 });

    // When: recovery reconnect; the rebuilt PC opens at its SDP position and the
    // dcopen resync DC-seeks it forward to P.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const second = await connectNewest();
    expect(Math.abs(resumePoint(second) - P)).toBeLessThanOrEqual(TOL);
    const opened = urlPosition(second);

    // And: if the PC was DC-seeked (opened far from P), a frame from before that
    // resync seek (near the SDP position) arrives on the new PC.
    second.simulateTimestamp({ timestampMs: opened + 40, rtpTimestamp: 3_600 });

    // When: a fresh upgrade session opens. (Not a 2nd reconnect(): under
    // CC-REC-1 / PURE-6 a 2nd stall in the same span is terminal and opens
    // nothing, which would make this check vacuous.)
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(3);
    const upgrade = await connectNewest();
    expect(urlStream(upgrade)).toBe(0);

    // Then: the pre-resync timestamp did not set the resume point; the new PC
    // resumes near P, not near the old SDP position.
    expect(seeks(upgrade).filter((p) => p < P - TOL)).toEqual([]);
    expect(Math.abs(resumePoint(upgrade) - P)).toBeLessThanOrEqual(TOL);
  });

  it('CLOUD-18835 SK-8 a timestamp 12 s after the seek is accepted (anchor aged out)', async () => {
    // Given: base-only archive at T0, seek to T, then a bit more than 12 s pass
    // (12 100 ms: not the exact boundary, so '>' and '>=' fixes both pass).
    const { cc, lowPcw } = await setupArchiveBase(T0);
    cc.updatePosition(T);
    await vi.advanceTimersByTimeAsync(12_100);
    // And: a timestamp far from T, inside the pre-seek window (looks stale),
    // arrives after the anchor aged out.
    const late = T0 + 12_000;
    lowPcw.simulateTimestamp({ timestampMs: late, rtpTimestamp: 7_200 });

    // When: recovery reconnect.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const newBase = await connectNewest();

    // Then: the timestamp is accepted as the resume point.
    expect(resumePoint(newBase)).toBe(late);
  });

  it('CLOUD-18835 SK-9 resync origin sends the same DC seek on every PC as a user seek', async () => {
    // Given: base + upgrade archive at T0.
    const { cc, lowPcw, highPcw } = await setupArchiveUpgraded(T0);
    lowPcw.sendSeek.mockClear();
    highPcw.sendSeek.mockClear();
    const updatePosition = cc.updatePosition as unknown as (
      positionMs: number,
      origin?: 'user' | 'resync',
    ) => void;

    // When: a 'resync' origin position update.
    updatePosition.call(cc, T, 'resync');

    // Then: both PCs get exactly one sendSeek(T), no rebuild.
    expect(seeks(lowPcw)).toEqual([T]);
    expect(seeks(highPcw)).toEqual([T]);
    expect(mockState.instances).toHaveLength(2);

    // When: a user position update (default origin).
    cc.updatePosition(T + 5_000);

    // Then: the same DC seek shape.
    expect(seeks(lowPcw)).toEqual([T, T + 5_000]);
    expect(seeks(highPcw)).toEqual([T, T + 5_000]);
    expect(mockState.instances).toHaveLength(2);
  });

  it('CLOUD-18835 SK-10 archive to live flip rebuilds as today and live timestamps are not filtered', async () => {
    // Given: base-only archive at T0 with a CC timestamp listener.
    const { cc, lowPcw } = await setupArchiveBase(T0);
    const onTs = vi.fn();
    cc.on('timestamp', onTs);

    // When: the user goes to live.
    cc.updatePosition(0);
    await vi.advanceTimersByTimeAsync(0);

    // Then: the base is rebuilt at live (positionMs 0) with no DC seek on the old PC.
    expect(lowPcw.disposed).toBe(true);
    expect(lowPcw.sendSeek).not.toHaveBeenCalled();
    expect(mockState.instances).toHaveLength(2);
    const liveBase = await connectNewest();
    expect(urlPosition(liveBase)).toBe(0);
    expect(liveBase.sendSeek).not.toHaveBeenCalled();

    // When: live timestamps arrive (wall-clock values, far from any archive position).
    const liveTs = { timestampMs: 1_700_000_000_000, rtpTimestamp: 90_000 };
    liveBase.simulateTimestamp(liveTs);

    // Then: forwarded unchanged; a live recovery reconnect sends no seek and stays live.
    expect(onTs).toHaveBeenLastCalledWith(liveTs);
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const liveBase2 = await connectNewest();
    expect(urlPosition(liveBase2)).toBe(0);
    expect(liveBase2.sendSeek).not.toHaveBeenCalled();
  });

  it('CLOUD-18835 SK-10 live to archive flip rebuilds at the target as today', async () => {
    // Given: base-only live connection (no initialPosition).
    const { cc, lowPcw } = await setupWithLowConnected(urlConfig());
    lowPcw.simulateDcOpen();
    lowPcw.simulateTimestamp({ timestampMs: 1_700_000_000_000, rtpTimestamp: 0 });

    // When: the user seeks into archive at T.
    cc.updatePosition(T);
    await vi.advanceTimersByTimeAsync(0);

    // Then: the base is rebuilt with positionMs = T, the old PC gets no DC seek,
    // and the new PC is not DC-seeked away from T.
    expect(lowPcw.disposed).toBe(true);
    expect(lowPcw.sendSeek).not.toHaveBeenCalled();
    expect(mockState.instances).toHaveLength(2);
    const archiveBase = await connectNewest();
    expect(urlPosition(archiveBase)).toBe(T);
    expect(archiveBase.sendSeek).not.toHaveBeenCalled();

    // And: a timestamp near T on the new PC is the resume point for a recovery reconnect.
    await vi.advanceTimersByTimeAsync(100);
    archiveBase.simulateTimestamp({ timestampMs: T + 100, rtpTimestamp: 9_000 });
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(resumePoint(await connectNewest())).toBe(T + 100);
  });
});
