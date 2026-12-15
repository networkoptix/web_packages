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

    simulateCannotDecrypt(detail: { deviceId: string; timestampMs: number }): void {
      if (this.disposed) return;
      this._emitter.dispatchEvent(
        new CustomEvent('cannotdecrypt', { detail }),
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

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('CameraConnection', () => {
  beforeEach(() => {
    // performance is faked too: the upgrade backoff is timed with performance.now().
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    mockState.instances = [];
    mockMseState.instances = [];
    mockIsMseSupported.mockReturnValue(true);
    // Retry/backoff jitter at its 100% end, so delays are exact.
    vi.spyOn(Math, 'random').mockReturnValue(1);
  });

  afterEach(() => {
    vi.mocked(Math.random).mockRestore();
    vi.useRealTimers();
  });

  // ── 1. Construction ─────────────────────────────────────────────────

  it('creates low-res connection on construction', async () => {
    new CameraConnection(TEST_CONFIG);
    // Flush microtasks to let the async signalingUrl resolve.
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances).toHaveLength(1);
    expect(getMock(0).signalingUrl).toBe(
      `wss://example.com/webrtc?stream=${AvailableStreams.SECONDARY}`,
    );
    expect(getMock(0).iceServers).toEqual(TEST_CONFIG.iceServers);
  });

  // ── 2. Track forwarding (low-res) ──────────────────────────────────

  it('forwards track events from low-res connection', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    const listener = vi.fn();
    cc.on('track', listener);

    const { track, stream } = makeMockStream('low');
    lowPcw.simulateTrack(track, [stream]);

    expect(listener).toHaveBeenCalledOnce();
    // Track event carries the stable managed stream, not the raw PCW stream.
    const managed = cc.activeStream;
    expect(managed).not.toBeNull();
    expect(managed!.getVideoTracks()).toContain(track);
    expect(listener).toHaveBeenCalledWith({
      track,
      streams: [managed],
    });
  });

  // ── 3. Timestamp forwarding ────────────────────────────────────────

  it('forwards timestamp events from active connection', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    const listener = vi.fn();
    cc.on('timestamp', listener);

    const detail = { timestamp: 1000, rtpTimestamp: 500 };
    lowPcw.simulateTimestamp(detail);

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(detail);
  });

  it.each([
    ['the low-res stream', { pcwIndex: 0 }],
    ['the high-res stream before its track takes over', { pcwIndex: 1 }],
  ])('forwards undecryptable archive reported on %s', async (_name, { pcwIndex }) => {
    const { cc } = await setupWithLowConnected();
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    getMock(1).simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    const listener = vi.fn();
    cc.on('cannotdecrypt', listener);

    const detail = { deviceId: 'cam-1', timestampMs: 1_794_356_131_801 };
    getMock(pcwIndex).simulateCannotDecrypt(detail);

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(detail);
  });

  // ── 4. Buffer forwarding ───────────────────────────────────────────

  it('forwards buffer events from active connection', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    const listener = vi.fn();
    cc.on('buffer', listener);

    const data = new ArrayBuffer(16);
    lowPcw.simulateBuffer(data);

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(data);
  });

  // ── 5. requestHighRes creates high-res connection ──────────────────

  it('requestHighRes() creates high-res connection with PRIMARY stream URL', async () => {
    const { cc } = await setupWithLowConnected();

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);

    // A second MockPCW should have been created for high-res.
    expect(mockState.instances).toHaveLength(2);
    expect(getMock(1).signalingUrl).toBe(
      `wss://example.com/webrtc?stream=${AvailableStreams.PRIMARY}`,
    );
  });

  // ── 6. High-res track swap ─────────────────────────────────────────

  it('when high-res connects and receives a track, switches to high-res stream', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    // Give low a track so we can verify the swap.
    const lowMock = makeMockStream('low');
    lowPcw.simulateTrack(lowMock.track, [lowMock.stream]);

    const trackListener = vi.fn();
    cc.on('track', trackListener);

    // Request high-res.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);

    // Simulate high-res connecting.
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    // High-res is not yet active until a track arrives.
    expect(cc.isHighRes).toBe(false);

    // Simulate high-res track arrival.
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);

    expect(cc.isHighRes).toBe(true);
    const managed = cc.activeStream;
    expect(managed).not.toBeNull();
    expect(managed!.getVideoTracks()).toContain(highMock.track);
    expect(trackListener).toHaveBeenCalledWith({
      track: highMock.track,
      streams: [managed],
    });
  });

  // ── 7. releaseHighRes falls back ───────────────────────────────────

  it('releaseHighRes() disposes high-res and falls back to low', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    // Set up low track.
    const lowMock = makeMockStream('low');
    lowPcw.simulateTrack(lowMock.track, [lowMock.stream]);

    // Connect high-res with track.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);

    expect(cc.isHighRes).toBe(true);

    const trackListener = vi.fn();
    cc.on('track', trackListener);

    // Release high-res.
    cc.releaseHighRes();

    expect(cc.isHighRes).toBe(false);
    expect(highPcw.disposed).toBe(true);
    const managed = cc.activeStream;
    expect(managed).not.toBeNull();
    expect(managed!.getVideoTracks()).toContain(lowMock.track);

    // A track event should have been emitted with the low-res track.
    expect(trackListener).toHaveBeenCalledOnce();
    expect(trackListener).toHaveBeenCalledWith({
      track: lowMock.track,
      streams: [managed],
    });
  });

  // ── 7b. Managed stream identity is stable across quality switches ───

  it('activeStream is the same object before and after quality switch', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    const lowMock = makeMockStream('low');
    lowPcw.simulateTrack(lowMock.track, [lowMock.stream]);
    const streamAfterLow = cc.activeStream;

    // Upgrade to high-res.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);
    const streamAfterHigh = cc.activeStream;

    // Fall back to low.
    cc.releaseHighRes();
    const streamAfterFallback = cc.activeStream;

    // All three references must be the exact same object (no srcObject flash).
    expect(streamAfterLow).toBe(streamAfterHigh);
    expect(streamAfterHigh).toBe(streamAfterFallback);
  });

  // ── 8. High-res failure auto-fallback ──────────────────────────────

  it('when high-res fails, automatically falls back to low', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    // Set up low track.
    const lowMock = makeMockStream('low');
    lowPcw.simulateTrack(lowMock.track, [lowMock.stream]);

    // Connect high-res with track.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);
    expect(cc.isHighRes).toBe(true);

    const trackListener = vi.fn();
    cc.on('track', trackListener);

    // Simulate high-res failure.
    highPcw.simulateStateChange(PeerState.failed);

    expect(cc.isHighRes).toBe(false);
    expect(highPcw.disposed).toBe(true);
    expect(cc.activeStream).not.toBeNull();
    expect(cc.activeStream!.getVideoTracks()).toContain(lowMock.track);

    // Low-res track re-emitted.
    expect(trackListener).toHaveBeenCalledOnce();
  });

  // ── 9. updatePosition / live↔archive boundary ──────────────────────

  it('updatePosition() triggers a reconnect on the live→archive boundary', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    // Default config — currentPosition starts at 0 (live).

    cc.updatePosition(5000);

    // Crossing live→archive forces a fresh signaling handshake because the
    // server bakes positionMs into the SDP at handshake time. No DC seek.
    expect(lowPcw.sendSeek).not.toHaveBeenCalled();
    expect(lowPcw.disposed).toBe(true);
    expect(cc.state).toBe(PeerState.connecting);

    // A new PCW is created for the archive reconnect.
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBeGreaterThanOrEqual(2);
  });

  it('updatePosition() triggers a reconnect on the archive→live boundary', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000, // start in archive mode
    });

    cc.updatePosition(0); // back to live

    expect(lowPcw.sendSeek).not.toHaveBeenCalled();
    expect(lowPcw.disposed).toBe(true);
    expect(cc.state).toBe(PeerState.connecting);

    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBeGreaterThanOrEqual(2);
  });

  it('updatePosition() archive→archive uses the DC sendSeek fast path (no reconnect)', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000, // start in archive mode (no live↔archive flip on first seek)
    });

    cc.updatePosition(6000);

    // Still archive — DC seek, no reconnect.
    expect(lowPcw.sendSeek).toHaveBeenCalledWith(6000);
    expect(lowPcw.disposed).toBe(false);
    expect(mockState.instances).toHaveLength(1);
    expect(cc.state).toBe(PeerState.connected);
  });

  it('updatePosition(0) while live sends no DC seek (CLOUD-18232)', async () => {
    // A recreated consumer (e.g. the layouts timeline remounting across a
    // fullscreen transition) fans out updatePosition(0) as its initial state.
    // The server parses {"seek":0} as an absolute epoch-0 archive position —
    // NOT live — flipping every provider to archive-at-1970 and silently
    // halting the stream. Live→live must therefore send nothing.
    const { cc, lowPcw } = await setupWithLowConnected();
    // Default config — currentPosition starts at 0 (live).

    cc.updatePosition(0);

    expect(lowPcw.sendSeek).not.toHaveBeenCalled();
    expect(lowPcw.disposed).toBe(false);
    expect(mockState.instances).toHaveLength(1);
    expect(cc.state).toBe(PeerState.connected);
  });

  it('initialPosition seeds tracking — matching first updatePosition does not spuriously reconnect', async () => {
    // StreamManager passes its `_currentPosition` as `initialPosition`. If the
    // first updatePosition call from StreamManager echoes that seed, we must
    // not interpret it as a boundary flip.
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });

    cc.updatePosition(5000);

    expect(lowPcw.disposed).toBe(false);
    expect(mockState.instances).toHaveLength(1);
    expect(cc.state).toBe(PeerState.connected);
  });

  // ── 10. updateSpeed live↔archive behavior ──────────────────────────

  it('updateSpeed() in live mode stores the value but does not reconnect', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    // Live mode — currentPosition=0.

    cc.updateSpeed(2);

    // Live wire is always unlimited; the new speed is stored for the next
    // archive reconnect to pick up via the URL closure.
    expect(lowPcw.disposed).toBe(false);
    expect(mockState.instances).toHaveLength(1);
    expect(cc.state).toBe(PeerState.connected);
  });

  it('updateSpeed() in archive mode triggers a reconnect', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000, // archive
    });

    cc.updateSpeed(2);

    // Server bakes speed into SDP at handshake time, so an archive speed
    // change requires a full reconnect.
    expect(lowPcw.disposed).toBe(true);
    expect(cc.state).toBe(PeerState.connecting);

    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBeGreaterThanOrEqual(2);
  });

  it('initialSpeed seeds tracking — matching first updateSpeed is a no-op', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
      initialSpeed: 2,
    });

    cc.updateSpeed(2);

    expect(lowPcw.disposed).toBe(false);
    expect(mockState.instances).toHaveLength(1);
    expect(cc.state).toBe(PeerState.connected);
  });

  // ── 11. qualitySnapshot delegates to QualityMonitor ────────────────

  it('qualitySnapshot() returns current QualityMonitor snapshot', async () => {
    const { cc } = await setupWithLowConnected();

    const snap = cc.qualitySnapshot();

    expect(snap).toEqual({ mos: 5, focus: 0, stalled: false });
  });

  // ── 12. Dispose cleans up everything ───────────────────────────────

  it('dispose cleans up all connections and quality monitor', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    // Start high-res.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    await cc.dispose();

    expect(cc.disposed).toBe(true);
    expect(lowPcw.disposed).toBe(true);
    expect(highPcw.disposed).toBe(true);
    expect(cc.qualityMonitor.disposed).toBe(true);
  });

  // ── 13. Retries low-res connection on initial failure ──────────────

  it('retries low-res connection on failure (via withRetry)', async () => {
    const cc = new CameraConnection(TEST_CONFIG);
    // Flush microtasks to let the async signalingUrl resolve.
    await vi.advanceTimersByTimeAsync(0);
    const firstPcw = getMock(0);

    // Simulate first attempt failing.
    firstPcw.simulateStateChange(PeerState.failed);

    // Advance timer to let the retry backoff complete (max 1s for first attempt).
    await vi.advanceTimersByTimeAsync(1_500);

    // A second MockPCW should have been created for the retry.
    expect(mockState.instances.length).toBeGreaterThanOrEqual(2);
    const secondPcw = getMock(1);

    // Simulate second attempt succeeding.
    secondPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    expect(cc.state).toBe(PeerState.connected);
  });

  // ── 14. Only allows requestHighRes when PRIMARY is available ───────

  it('only allows requestHighRes when PRIMARY is in availableStreams', async () => {
    const configNoHigh: CameraConnectionConfig = {
      ...TEST_CONFIG,
      availableStreams: [AvailableStreams.SECONDARY], // no PRIMARY
    };

    const { cc } = await setupWithLowConnected(configNoHigh);

    cc.requestHighRes();

    // No high-res PCW should have been created.
    expect(mockState.instances).toHaveLength(1);
    expect(cc.isHighRes).toBe(false);
  });

  // ── 15. Retries on established low-res connection failure ──────────

  it('retries low-res when an established connection later fails', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    expect(cc.state).toBe(PeerState.connected);

    // Simulate the established low connection dropping.
    lowPcw.simulateStateChange(PeerState.failed);

    // handleLowFailure -> disposeLowInternal -> connectLow -> createConnection
    // The new PCW is created after the async signalingUrl resolves.
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBeGreaterThanOrEqual(2);

    const newLowPcw = getMock(1);
    newLowPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    expect(cc.state).toBe(PeerState.connected);
    expect(lowPcw.disposed).toBe(true);
  });

  // ── 16. Statechange events are forwarded ───────────────────────────

  it('emits statechange event when low-res connects', async () => {
    const cc = new CameraConnection(TEST_CONFIG);
    await vi.advanceTimersByTimeAsync(0);
    const lowPcw = getMock(0);

    const listener = vi.fn();
    cc.on('statechange', listener);

    lowPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    expect(listener).toHaveBeenCalledWith({
      state: PeerState.connected,
      previousState: PeerState.connecting,
    });
    expect(cc.state).toBe(PeerState.connected);
  });

  // ── 17. Disposal cascades from parent signal ───────────────────────

  it('disposes when parent signal aborts', async () => {
    const parentAc = new AbortController();
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      parentSignal: parentAc.signal,
    });
    await vi.advanceTimersByTimeAsync(0);

    const lowPcw = getMock(0);
    lowPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    parentAc.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(cc.disposed).toBe(true);
    expect(lowPcw.disposed).toBe(true);
  });

  // ── 18. Low-res events suppressed when high-res is active ──────────

  it('does not forward low-res events when high-res is active', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    // Connect and activate high-res.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);

    expect(cc.isHighRes).toBe(true);

    const tsListener = vi.fn();
    const bufferListener = vi.fn();
    cc.on('timestamp', tsListener);
    cc.on('buffer', bufferListener);

    // Low-res events should be suppressed.
    lowPcw.simulateTimestamp({ timestamp: 42, rtpTimestamp: 10 });
    lowPcw.simulateBuffer(new ArrayBuffer(8));

    expect(tsListener).not.toHaveBeenCalled();
    expect(bufferListener).not.toHaveBeenCalled();

    // High-res events should still forward.
    highPcw.simulateTimestamp({ timestamp: 99, rtpTimestamp: 20 });
    expect(tsListener).toHaveBeenCalledWith({
      timestamp: 99,
      rtpTimestamp: 20,
    });
  });

  // ── 19. setVideoElement delegates to QualityMonitor ────────────────

  it('setVideoElement() passes element to QualityMonitor', async () => {
    const { cc } = await setupWithLowConnected();
    const el = document.createElement('video');

    const spy = vi.spyOn(cc.qualityMonitor, 'setVideoElement');
    cc.setVideoElement(el);

    expect(spy).toHaveBeenCalledWith(el);
  });

  it('removeVideoElement() passes element to QualityMonitor', async () => {
    const { cc } = await setupWithLowConnected();
    const el = document.createElement('video');

    const spy = vi.spyOn(cc.qualityMonitor, 'removeVideoElement');
    cc.removeVideoElement(el);

    expect(spy).toHaveBeenCalledWith(el);
  });

  // ── 20. High-res failure during connect (never got track) ──────────

  it('high-res failure during connect falls back silently (no state flicker)', async () => {
    const { cc } = await setupWithLowConnected();
    expect(cc.state).toBe(PeerState.connected);

    const stateListener = vi.fn();
    cc.on('statechange', stateListener);

    // Request high-res — PCW connects but fails before track arrives.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    // Fail before any track is sent.
    highPcw.simulateStateChange(PeerState.failed);

    // The state should remain 'connected' (from low-res) — no flicker.
    expect(cc.state).toBe(PeerState.connected);
    expect(cc.isHighRes).toBe(false);
    // No statechange events should have been emitted for the silent fallback.
    expect(stateListener).not.toHaveBeenCalled();
  });

  // ── 21. requestHighRes is idempotent while connecting ──────────────

  it('requestHighRes is a no-op while already connecting', async () => {
    const { cc } = await setupWithLowConnected();

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(2);

    // Second call while first is still connecting — should not create another.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(2);
  });

  // ── 22. updateSpeed in archive mode tears down both base and upgrade ─

  it('updateSpeed() in archive mode reconnects both base and upgrade when high-res is active', async () => {
    // Start in archive mode so updateSpeed actually triggers a reconnect.
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });
    const lowPcw = getMock(0);

    // Activate high-res.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);
    expect(cc.isHighRes).toBe(true);

    cc.updateSpeed('unlimited');

    // Both connections are torn down so each comes back up with the new
    // speed baked into its SDP at handshake time.
    expect(lowPcw.disposed).toBe(true);
    expect(highPcw.disposed).toBe(true);
    expect(cc.isHighRes).toBe(false);
    expect(cc.state).toBe(PeerState.connecting);
  });

  // ── 23. MSE fallback: transcoding signal triggers reconnect ──────────

  it('transcoding signal triggers MSE reconnect when MSE is supported', async () => {
    const cc = new CameraConnection(TEST_CONFIG);
    await vi.advanceTimersByTimeAsync(0);
    const firstPcw = getMock(0);

    // Connect base.
    firstPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    expect(cc.state).toBe(PeerState.connected);

    const mseFallbackListener = vi.fn();
    cc.on('msefallback', mseFallbackListener);

    // Server signals transcoding — no codec check needed, the server's
    // signal is the definitive indicator.
    firstPcw.simulateTranscoding({ video: true });

    // Should emit msefallback and reconnect.
    expect(mseFallbackListener).toHaveBeenCalledOnce();
    expect(firstPcw.disposed).toBe(true);
    expect(cc.state).toBe(PeerState.connecting);

    // A new PCW should be created for the MSE connection.
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBeGreaterThanOrEqual(2);
  });

  // ── 24. MSE fallback: needsMse=true starts with MSE delivery ────────

  it('needsMse=true starts with MSE delivery method in signaling URL', async () => {
    const signalingUrlSpy = vi.fn().mockReturnValue('wss://example.com/webrtc');
    const config: CameraConnectionConfig = {
      ...TEST_CONFIG,
      signalingUrl: signalingUrlSpy,
      needsMse: true,
    };

    new CameraConnection(config);
    await vi.advanceTimersByTimeAsync(0);

    // signalingUrl should be called with 'mse' as delivery method.
    // MSE delivers native quality, so base switches to PRIMARY.
    expect(signalingUrlSpy).toHaveBeenCalledWith(
      AvailableStreams.PRIMARY,
      'mse',
      true,
      0,
    );
  });

  // ── 25. MSE fallback: requestHighRes is no-op in MSE mode ──────────

  it('requestHighRes() is a no-op when in MSE delivery mode', async () => {
    const config: CameraConnectionConfig = {
      ...TEST_CONFIG,
      needsMse: true,
    };

    const cc = new CameraConnection(config);
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);

    // No upgrade PCW should be created.
    expect(mockState.instances).toHaveLength(1);
  });

  // ── 26. MSE fallback: MseRenderer receives buffer data ──────────────

  it('MseRenderer receives buffer data and emits track', async () => {
    const config: CameraConnectionConfig = {
      ...TEST_CONFIG,
      needsMse: true,
    };

    const cc = new CameraConnection(config);
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);

    // Connect and simulate delivery method.
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    basePcw.simulateDeliveryMethod({ method: 'mse', mime: 'video/mp4; codecs="hev1"' });

    // MseRenderer should have been created.
    expect(mockMseState.instances).toHaveLength(1);
    const mseRenderer = mockMseState.instances[0];

    // Buffer data should be forwarded to MseRenderer.
    const data = new ArrayBuffer(16);
    basePcw.simulateBuffer(data);
    expect(mseRenderer.appendBuffer).toHaveBeenCalledWith(data);

    // When MseRenderer emits a stream, CameraConnection should emit a track.
    const trackListener = vi.fn();
    cc.on('track', trackListener);

    const { track, stream } = makeMockStream('mse');
    mseRenderer.simulateStream(stream);

    expect(trackListener).toHaveBeenCalledOnce();
    expect(cc.activeStream).not.toBeNull();
    expect(cc.activeStream!.getVideoTracks()).toContain(track);
  });

  // ── 27. MSE fallback: no fallback when transcoding.video is false ───

  it('transcoding signal with video:false does NOT trigger MSE fallback', async () => {
    const cc = new CameraConnection(TEST_CONFIG);
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    const mseFallbackListener = vi.fn();
    cc.on('msefallback', mseFallbackListener);

    // Server signals transcoding but video is NOT being transcoded.
    basePcw.simulateTranscoding({ video: false, audio: true });

    expect(mseFallbackListener).not.toHaveBeenCalled();
    expect(basePcw.disposed).toBe(false);
    expect(cc.state).toBe(PeerState.connected);
  });

  // ── 28. MSE fallback: no fallback when MSE is not supported ────────

  it('transcoding signal does NOT trigger MSE fallback when MSE is unsupported', async () => {
    mockIsMseSupported.mockReturnValue(false);

    const cc = new CameraConnection(TEST_CONFIG);
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    const mseFallbackListener = vi.fn();
    cc.on('msefallback', mseFallbackListener);

    basePcw.simulateTranscoding({ video: true });

    expect(mseFallbackListener).not.toHaveBeenCalled();
    expect(basePcw.disposed).toBe(false);
  });

  // ── 29. MseRenderer cleanup on dispose ──────────────────────────────

  it('MseRenderer is disposed when CameraConnection is disposed', async () => {
    const config: CameraConnectionConfig = {
      ...TEST_CONFIG,
      needsMse: true,
    };

    const cc = new CameraConnection(config);
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    basePcw.simulateDeliveryMethod({ method: 'mse', mime: 'video/mp4; codecs="hev1"' });
    expect(mockMseState.instances).toHaveLength(1);
    const mseRenderer = mockMseState.instances[0];

    await cc.dispose();

    expect(mseRenderer.dispose).toHaveBeenCalled();
  });

  // ── 30. MSE fallback: replays stored transcoding from before setBasePc ─

  it('replays stored transcoding detail when PCW connected after signaling', async () => {
    const cc = new CameraConnection(TEST_CONFIG);
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);

    // Simulate the real-world timing: transcoding is stored on the PCW
    // during signaling (before ICE connects), but the event was already
    // emitted before setBasePc registers its listener.
    basePcw.setStoredTranscoding({ video: true, audio: false });

    const mseFallbackListener = vi.fn();
    cc.on('msefallback', mseFallbackListener);

    // NOW connect — setBasePc will replay the stored transcoding detail.
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    expect(mseFallbackListener).toHaveBeenCalledOnce();
    expect(basePcw.disposed).toBe(true);
    expect(cc.state).toBe(PeerState.connecting);

    // A new PCW should be created for the MSE reconnect.
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBeGreaterThanOrEqual(2);
  });

  // ── 31. MSE fallback: needsMse + LOW target respects SECONDARY ──────

  it('needsMse=true with LOW target keeps SECONDARY base stream', async () => {
    const signalingUrlSpy = vi.fn().mockReturnValue('wss://example.com/webrtc');
    const config: CameraConnectionConfig = {
      ...TEST_CONFIG,
      signalingUrl: signalingUrlSpy,
      needsMse: true,
      targetStream: TargetStream.LOW,
    };

    new CameraConnection(config);
    await vi.advanceTimersByTimeAsync(0);

    // LOW target should keep SECONDARY even in MSE mode.
    expect(signalingUrlSpy).toHaveBeenCalledWith(
      AvailableStreams.SECONDARY,
      'mse',
      true,
      0,
    );
  });

  // ── 33. sendPause/sendResume broadcast to BOTH base and upgrade PCs ──

  it('sendPause forwards to both base and upgrade PCs while upgrade is active', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    // Activate upgrade with a real track so it becomes the active PC.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);
    expect(cc.isHighRes).toBe(true);

    cc.sendPause();

    // Both PCs must receive pause — pause/resume during a quality swap window
    // would otherwise leave one half running.
    expect(lowPcw.sendPause).toHaveBeenCalledOnce();
    expect(highPcw.sendPause).toHaveBeenCalledOnce();
  });

  it('sendResume forwards to both base and upgrade PCs while upgrade is active', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);

    cc.sendPause();
    lowPcw.sendPause.mockClear();
    highPcw.sendPause.mockClear();

    cc.sendResume();

    expect(lowPcw.sendResume).toHaveBeenCalledOnce();
    expect(highPcw.sendResume).toHaveBeenCalledOnce();
  });

  it('sendNextFrame forwards cameraId to both base and upgrade PCs', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);

    cc.sendNextFrame();

    // cameraId is the second segment of the connection key (sys1:cam1 → cam1).
    expect(lowPcw.sendNextFrame).toHaveBeenCalledWith('cam1');
    expect(highPcw.sendNextFrame).toHaveBeenCalledWith('cam1');
  });

  // ── 34. _isPaused tracks user intent regardless of PC acceptance ─────

  it('sendPause flips _isPaused even when no PC accepts the command (DC not yet open)', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    // Simulate the DC not being open yet — sendPause returns false from the wrapper.
    lowPcw.sendPause.mockReturnValue(false);

    expect(cc.sendPause()).toBe(false);
    // _isPaused MUST track user intent; otherwise dcopen-resync on the next
    // PC won't know to replay pause, and pause-survives-reconnect breaks.
    expect(cc.isPaused).toBe(true);
  });

  it('sendResume flips _isPaused back even when no PC accepts the command', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.sendPause();
    expect(cc.isPaused).toBe(true);

    lowPcw.sendResume.mockReturnValue(false);
    expect(cc.sendResume()).toBe(false);
    expect(cc.isPaused).toBe(false);
  });

  // ── 35. dcopen-resync replays paused state and position on a fresh PC ─

  it('dcopen on the initial base PCW replays pause and seeks to current archive position when paused-before-connect', async () => {
    // Scenario: connection added during global pause. StreamManager calls
    // sendPause() on the connection BEFORE the first PCW finishes connecting.
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });
    cc.sendPause();
    await vi.advanceTimersByTimeAsync(0);

    const pcw = getMock(0);
    pcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    pcw.simulateDcOpen();

    expect(pcw.sendPause).toHaveBeenCalled();
    expect(pcw.sendSeek).toHaveBeenCalledWith(5000);
  });

  it('rebuild on resume creates a fresh PC after a pause-induced base failure', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });

    cc.sendPause();

    // Server tears down media after pause. handleBaseFailure must defer.
    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(1);

    cc.sendResume();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.length).toBe(2);
    const newPcw = getMock(1);
    newPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    newPcw.simulateDcOpen();

    // _isPaused is false after resume, so resync must NOT replay pause.
    // Position is baked into signalingUrl on reconnect, so dcopen-resync
    // also skips seek when no fresh server timestamp has been observed.
    expect(newPcw.sendPause).not.toHaveBeenCalled();
    expect(newPcw.sendSeek).not.toHaveBeenCalled();
  });

  it('rebuild on resume seeks to latestServerTimestampMs when one was observed before pause', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });

    // Server emits a fresher live frame timestamp before pause.
    lowPcw.simulateTimestamp({ timestampMs: 7777, rtpTimestamp: 0 });

    cc.sendPause();

    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);

    cc.sendResume();
    await vi.advanceTimersByTimeAsync(0);
    const newPcw = getMock(1);
    newPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    newPcw.simulateDcOpen();

    // Use the most recent server timestamp, not the stale config seed.
    expect(newPcw.sendSeek).toHaveBeenCalledWith(7777);
  });

  it('base failure during pause defers rebuild — no new PCW until resume', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.sendPause();

    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);

    // Reconnect must be deferred while paused.
    expect(mockState.instances.length).toBe(1);
  });

  it('base track ended during pause defers rebuild — no new PCW until resume', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.sendPause();

    const { track, stream } = makeMockStream('low');
    lowPcw.simulateTrack(track, [stream]);
    (track as unknown as EventTarget).dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.length).toBe(1);
  });

  it('upgrade failure during pause defers rebuild — no fallback-to-base reconnect storm', async () => {
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    cc.sendPause();
    const instancesBefore = mockState.instances.length;

    highPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);

    // No fallback / new PC creation during pause.
    expect(mockState.instances.length).toBe(instancesBefore);
  });

  it('post-resume rebuild failure uses the short rearm cooldown, not the full 30s', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    let signalingShouldFail = false;
    const config = {
      ...TEST_CONFIG,
      // Reject with a non-retryable error so withRetry exhausts on the first attempt.
      signalingUrl: (stream: AvailableStreams) =>
        signalingShouldFail
          ? Promise.reject(ConnectionError.authorization)
          : `wss://example.com/webrtc?stream=${stream}`,
    };
    const { cc, lowPcw } = await setupWithLowConnected(config);

    // Pause → simulate failure → defer rebuild via the _isPaused branch.
    cc.sendPause();
    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);

    signalingShouldFail = true;
    setTimeoutSpy.mockClear();

    cc.sendResume();
    // One rejection is enough — non-retryable error exhausts withRetry instantly.
    await vi.advanceTimersByTimeAsync(0);

    // Verify scheduleBaseRearm used the post-resume short cooldown (3s),
    // not the long 30s default.
    const rearmDelays = setTimeoutSpy.mock.calls
      .map((c) => c[1])
      .filter((d): d is number => d === 3_000 || d === 30_000);
    expect(rearmDelays).toContain(3_000);
    expect(rearmDelays).not.toContain(30_000);
  });

  it('dcopen-resync skips both pause and seek when at live and not paused', async () => {
    // Live (currentPosition=0), not paused. resyncPausedState must early-return.
    const { lowPcw } = await setupWithLowConnected();

    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    const newPcw = getMock(mockState.instances.length - 1);
    newPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    newPcw.simulateDcOpen();

    expect(newPcw.sendPause).not.toHaveBeenCalled();
    expect(newPcw.sendSeek).not.toHaveBeenCalled();
  });

  it('upgrade PC also resyncs paused state when its DC opens', async () => {
    // Archive playback + paused, then activate upgrade — upgrade dcopen must resync.
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });
    cc.sendPause();

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    highPcw.simulateDcOpen();

    expect(highPcw.sendPause).toHaveBeenCalled();
    expect(highPcw.sendSeek).toHaveBeenCalledWith(5000);
  });

  // ── 36. track.ended triggers handleBaseFailure ──────────────────────

  it('emits handleBaseFailure when an active base track ends (server SRTP teardown)', async () => {
    const { lowPcw } = await setupWithLowConnected();

    const { track, stream } = makeMockStream('low');
    lowPcw.simulateTrack(track, [stream]);

    // Simulate VMS teardown: track ends without ICE flipping.
    (track as unknown as { readyState: string }).readyState = 'ended';
    track.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(0);

    // Recovery: original PCW disposed, a fresh one created.
    expect(lowPcw.disposed).toBe(true);
    expect(mockState.instances.length).toBeGreaterThanOrEqual(2);
  });

  it('detects a track that was already ended at subscription time (initial-track race)', async () => {
    // Pre-end the track BEFORE the PCW reaches connected, so the 'ended' event
    // never fires — the queueMicrotask path inside attachBaseTrackEndedListener
    // is the only thing that catches it.
    new CameraConnection(TEST_CONFIG);
    await vi.advanceTimersByTimeAsync(0);
    const firstPcw = getMock(0);

    const { track, stream } = makeMockStream('low');
    (track as unknown as { readyState: string }).readyState = 'ended';

    // Make the PCW emit a track AFTER it connects (simulating the replay path).
    // Because the track is already ended, only queueMicrotask(onEnded) recovers.
    firstPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    firstPcw.simulateTrack(track, [stream]);

    // Flush microtasks.
    await vi.advanceTimersByTimeAsync(0);

    // Recovery should have started: firstPcw disposed, a new PCW created.
    expect(firstPcw.disposed).toBe(true);
    expect(mockState.instances.length).toBeGreaterThanOrEqual(2);
  });

  it('attached upgrade-track ending triggers fallback to base', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    const lowMock = makeMockStream('low');
    lowPcw.simulateTrack(lowMock.track, [lowMock.stream]);

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);
    expect(cc.isHighRes).toBe(true);
    const upgradeFailed = vi.fn();
    cc.on('upgradefailed', upgradeFailed);

    // Server tears down the upgrade track.
    (highMock.track as unknown as { readyState: string }).readyState = 'ended';
    highMock.track.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(0);

    expect(highPcw.disposed).toBe(true);
    expect(cc.isHighRes).toBe(false);
    expect(upgradeFailed).toHaveBeenCalledOnce();
  });

  // ── 37. lostConnection placeholder suppression ──────────────────────

  it('does not emit lostConnection while upgrade PC has a live track', async () => {
    // Use a tight retry config so we can exhaust quickly.
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      lowResRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    });

    // Activate upgrade with a real live track.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);
    expect(cc.isHighRes).toBe(true);

    const errListener = vi.fn();
    cc.on('error', errListener);

    // Permanently kill base. With maxAttempts=1, exhaustion fires after one fail.
    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    // After handleBaseFailure → connectBase, a new PCW is created. Fail it too.
    const retryPcw = getMock(2);
    retryPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(50);

    // Suppression must hold: upgrade is still rendering live frames.
    expect(errListener).not.toHaveBeenCalled();
  });

  it('emits lostConnection when base fails and upgrade is not live', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      lowResRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    });

    const errListener = vi.fn();
    cc.on('error', errListener);

    // Base permanently fails; no upgrade present.
    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    const retryPcw = getMock(mockState.instances.length - 1);
    retryPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(50);

    expect(errListener).toHaveBeenCalledWith(ConnectionError.lostConnection);
  });

  // ── 38. releaseHighRes proactive base rebuild ───────────────────────

  it('releaseHighRes rebuilds base when no live base track exists and no retry is in flight', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      lowResRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    });

    // Activate upgrade with a real live track (so isHighRes=true).
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);
    expect(cc.isHighRes).toBe(true);

    // Permanently kill the base behind the upgrade so baseMediaStream stays empty
    // (no live track) and baseRetryAc settles to null after exhaustion.
    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    const retryPcw = getMock(2);
    retryPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(50);

    const instancesBeforeRelease = mockState.instances.length;

    cc.releaseHighRes();
    // releaseHighRes calls connectBase synchronously when no live base is present
    // and no retry is in flight, so the new PCW is created in a microtask.
    await vi.advanceTimersByTimeAsync(0);

    // Proactive rebuild: a fresh base PCW must be spun up rather than wait for
    // consumer timeout.
    expect(mockState.instances.length).toBeGreaterThan(instancesBeforeRelease);
  });

  it('releaseHighRes does not rebuild base when a base retry is already in flight', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    // Activate upgrade with a real live track.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);
    expect(cc.isHighRes).toBe(true);

    // Trigger one base failure — connectBase is now retrying (baseRetryAc is set,
    // not yet exhausted because default LOW_RES_RETRY has many attempts).
    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    const instancesAfterFailure = mockState.instances.length;

    cc.releaseHighRes();
    await vi.advanceTimersByTimeAsync(0);

    // No additional PCW beyond the retry already in flight — releaseHighRes
    // must not double-trigger connectBase.
    expect(mockState.instances.length).toBe(instancesAfterFailure);
  });

  // ── 39. latestServerTimestampMs cleared on playback-mode flip ───────

  it('clears latestServerTimestampMs on live→archive boundary so dcopen-resync does not seek to a stale live ts', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    // Live mode: server emits a wallclock timestamp.
    lowPcw.simulateTimestamp({ timestampMs: 1_700_000_000_000, rtpTimestamp: 0 });

    // Crossing live→archive: the field must be cleared so the new PCW does
    // not seek to a wallclock value when the user wants an archive position.
    cc.updatePosition(5000);
    await vi.advanceTimersByTimeAsync(0);
    const newPcw = getMock(mockState.instances.length - 1);
    newPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    // Not paused, latestServerTimestampMs should be undefined → no sendSeek.
    newPcw.simulateDcOpen();
    expect(newPcw.sendSeek).not.toHaveBeenCalled();
  });

  it('clears latestServerTimestampMs on archive→live boundary too', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });
    lowPcw.simulateTimestamp({ timestampMs: 5500, rtpTimestamp: 0 });

    cc.updatePosition(0); // archive→live
    await vi.advanceTimersByTimeAsync(0);
    const newPcw = getMock(mockState.instances.length - 1);
    newPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    newPcw.simulateDcOpen();
    // Live + not paused: resyncPausedState early-returns on !currentPosition.
    expect(newPcw.sendSeek).not.toHaveBeenCalled();
  });

  it('clears latestServerTimestampMs on archive→archive seek so user intent wins on resync', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });
    lowPcw.simulateTimestamp({ timestampMs: 7777, rtpTimestamp: 0 });

    // Pause so dcopen-resync will replay sendSeek against the new PCW.
    cc.sendPause();

    // archive→archive: DC sendSeek fast path; user's seek must override the
    // cached server timestamp so the next dcopen-resync lands on user intent.
    cc.updatePosition(8000);
    expect(lowPcw.sendSeek).toHaveBeenCalledWith(8000);
    lowPcw.sendSeek.mockClear();

    // Bring up an upgrade PCW; its dcopen-resync should use the new
    // currentPosition (8000), not the stale latestServerTimestampMs (7777).
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(mockState.instances.length - 1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    highPcw.simulateDcOpen();

    expect(highPcw.sendSeek).toHaveBeenCalledWith(8000);
    expect(highPcw.sendSeek).not.toHaveBeenCalledWith(7777);
  });

  // ── 40. Circuit-breaker rearm dispose-cancellation ──────────────────

  it('disposing during a scheduled rearm cancels the timer (no zombie reconnects)', async () => {
    // Tight retry budget so connectBase exhausts on a single failure → schedules rearm.
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      lowResRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    });
    await vi.advanceTimersByTimeAsync(0);
    const firstPcw = getMock(0);
    firstPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(50);
    // connectBase has now exhausted; rearm timer should be queued for ~30s.

    const instancesAtRearmTime = mockState.instances.length;

    await cc.dispose();

    // Advance well past the rearm cooldown — no new PCW must be created.
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mockState.instances.length).toBe(instancesAtRearmTime);
  });

  // ── 41. pollQuality stats collection ────────────────────────────────

  describe('pollQuality stats collection', () => {
    it('feeds RTCStats into qualityMonitor.updateStats()', async () => {
      const { cc, lowPcw } = await setupWithLowConnected();
      const updateStatsSpy = vi.spyOn(cc.qualityMonitor, 'updateStats');

      // Mock the active PC's getStats to return realistic stats
      const fakeStats = new Map();
      fakeStats.set('inbound-video', {
        type: 'inbound-rtp',
        kind: 'video',
        bytesReceived: 50000,
        jitter: 0.015,
        packetsLost: 5,
        packetsReceived: 1000,
      });
      fakeStats.set('candidate-pair-1', {
        type: 'candidate-pair',
        state: 'succeeded',
        currentRoundTripTime: 0.045,
      });

      lowPcw.getStats.mockResolvedValue(fakeStats);

      // Trigger pollQuality
      await (cc as any).pollQuality();

      expect(updateStatsSpy).toHaveBeenCalledWith({
        rtt: 0.045,
        jitter: 0.015,
        packetsLost: 5,
        packetsReceived: 1000,
        bytesReceived: 50000,
      });
    });

    it('resets the quality-monitor stats deltas whenever the active PC swaps', async () => {
      // pollQuality reads the ACTIVE pc, but the monitor keeps one prev* pair. If
      // it is not rebased on a swap, the first post-swap sample is diffed against
      // the other PC's cumulative counters and yields a bogus loss ratio.
      const { cc } = await setupWithLowConnected();
      const resetSpy = vi.spyOn(cc.qualityMonitor, 'resetStatsDeltas');

      // Upgrade path: base → upgrade.
      cc.requestHighRes();
      await vi.advanceTimersByTimeAsync(0);
      const highPcw = getMock(1);
      highPcw.simulateStateChange(PeerState.connected);
      await vi.advanceTimersByTimeAsync(0);
      const highMock = makeMockStream('high');
      highPcw.simulateTrack(highMock.track, [highMock.stream]);
      expect(cc.isHighRes).toBe(true);
      expect(resetSpy).toHaveBeenCalledTimes(1);

      // Downgrade path: upgrade → base.
      cc.releaseHighRes();
      await vi.advanceTimersByTimeAsync(0);
      expect(cc.isHighRes).toBe(false);
      expect(resetSpy).toHaveBeenCalledTimes(2);
    });
  });

  // ── 42. reconnect() only fires when the PC is in a connected state ──

  it('reconnect() is a no-op while connecting', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    // connected → reconnect() takes effect: dispose + rebuild.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(lowPcw.disposed).toBe(true);
    expect(cc.state).toBe(PeerState.connecting);
    expect(mockState.instances).toHaveLength(2);

    // connecting → no-op: tearing down the in-flight rebuild is the storm bug.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(2);
  });

  it('reconnect() is a no-op while failed', async () => {
    // Tight retry budget so a single failure exhausts withRetry → state = failed.
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      lowResRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    });
    await vi.advanceTimersByTimeAsync(0);
    const firstPcw = getMock(0);
    firstPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(50);
    expect(cc.state).toBe(PeerState.failed);

    // failed → no-op: a rebuild here would short-circuit the scheduled rearm cooldown.
    const instancesAtFailure = mockState.instances.length;
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(instancesAtFailure);
  });

  it('recovery reconnect() resumes at the latest server timestamp, not the stale seek', async () => {
    // The rebuilt SDP bakes the stale last-seek position, so the dcopen-resync must seek forward to the current playback position.
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000, // archive; original user seek
    });

    // Playback has advanced; the server has reported a fresher frame timestamp.
    lowPcw.simulateTimestamp({ timestampMs: 113000, rtpTimestamp: 0 });

    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const newPcw = getMock(1);
    newPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    newPcw.simulateDcOpen();

    expect(newPcw.sendSeek).toHaveBeenCalledWith(113000);
  });

  it('recovery reconnect() without a prior server timestamp does not seek', async () => {
    // No fresh timestamp observed yet → nothing to correct toward, so resync must not emit a spurious seek.
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialPosition: 5000,
    });

    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const newPcw = getMock(1);
    newPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    newPcw.simulateDcOpen();

    expect(newPcw.sendSeek).not.toHaveBeenCalled();
  });

  // ── CLOUD-17616: pause-aware visible-track swap ──────────────────────
  //
  // A freshly (re)connected PC streams from its SDP-baked position and plays
  // on-screen until its dcopen-resync pauses it (server `seek` === `play()`).
  // While paused that track must NOT become the visible one until the PC has
  // been paused, otherwise the camera keeps playing while the UI shows paused.

  it('defers a fresh reconnect track while paused, then reveals it once the PC is paused on dcopen', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    // A frame is on screen.
    const first = makeMockStream('first');
    lowPcw.simulateTrack(first.track, [first.stream]);
    expect(cc.activeStream!.getVideoTracks()).toContain(first.track);

    // User pauses.
    cc.sendPause();

    // A base reconnect (e.g. the live→archive seek from [Previous Chunk]) brings
    // up a fresh PC whose data channel is not open yet.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const freshPcw = getMock(1);
    freshPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    // The fresh (playing) track is NOT shown — the frozen frame stays — and the
    // fresh PC has not been paused yet.
    const freshStream = makeMockStream('fresh');
    freshPcw.simulateTrack(freshStream.track, [freshStream.stream]);
    expect(cc.activeStream!.getVideoTracks()).toContain(first.track);
    expect(cc.activeStream!.getVideoTracks()).not.toContain(freshStream.track);
    expect(freshPcw.sendPause).not.toHaveBeenCalled();

    // DC opens → resync pauses the fresh PC, then the deferred track is revealed.
    freshPcw.simulateDcOpen();
    expect(freshPcw.sendPause).toHaveBeenCalled();
    expect(cc.activeStream!.getVideoTracks()).toContain(freshStream.track);
    expect(cc.activeStream!.getVideoTracks()).not.toContain(first.track);
  });

  it('reveals a track deferred while paused when playback resumes', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    const first = makeMockStream('first');
    lowPcw.simulateTrack(first.track, [first.stream]);

    cc.sendPause();

    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const freshPcw = getMock(1);
    freshPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const fresh = makeMockStream('fresh');
    freshPcw.simulateTrack(fresh.track, [fresh.stream]);

    // Still deferred while paused (DC not open).
    expect(cc.activeStream!.getVideoTracks()).not.toContain(fresh.track);

    // Resume reveals it — playing is fine now.
    cc.sendResume();
    expect(cc.activeStream!.getVideoTracks()).toContain(fresh.track);
  });

  it('swaps immediately when the fresh PC is already paused (DC already open before the track)', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    const first = makeMockStream('first');
    lowPcw.simulateTrack(first.track, [first.stream]);

    cc.sendPause();

    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const freshPcw = getMock(1);
    freshPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    // DC opens before the track arrives → resync already paused this PC.
    freshPcw.simulateDcOpen();
    expect(freshPcw.sendPause).toHaveBeenCalled();

    const fresh = makeMockStream('fresh');
    freshPcw.simulateTrack(fresh.track, [fresh.stream]);

    // Already paused → no deferral; the (frozen) fresh track shows immediately.
    expect(cc.activeStream!.getVideoTracks()).toContain(fresh.track);
  });

  // ── Playing stream identity & codec ──────────────────────────────────

  it('activeStreamIndex reports the base stream before any upgrade', async () => {
    const { cc } = await setupWithLowConnected();
    expect(cc.activeStreamIndex).toBe(AvailableStreams.SECONDARY);
  });

  it('activeStreamIndex reports PRIMARY when constructed with initialStream PRIMARY', async () => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.PRIMARY,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cc.activeStreamIndex).toBe(AvailableStreams.PRIMARY);
  });

  it('activeStreamIndex follows the upgrade once its track is active', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    const lowMock = makeMockStream('low');
    lowPcw.simulateTrack(lowMock.track, [lowMock.stream]);

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    expect(cc.activeStreamIndex).toBe(AvailableStreams.SECONDARY);

    const highMock = makeMockStream('high');
    highPcw.simulateTrack(highMock.track, [highMock.stream]);

    expect(cc.activeStreamIndex).toBe(AvailableStreams.PRIMARY);
  });

  it('getPlayingCodec resolves the delivered codec mime from active PC stats', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    lowPcw.getStats.mockResolvedValue(
      new Map<string, unknown>([
        ['codec-video', { id: 'codec-video', type: 'codec', mimeType: 'video/H264' }],
        ['rtp-video', { id: 'rtp-video', type: 'inbound-rtp', kind: 'video', codecId: 'codec-video' }],
      ]),
    );
    await expect(cc.getPlayingCodec()).resolves.toBe('video/H264');
  });

  it('getPlayingCodec returns the MSE mime when delivering via MSE', async () => {
    const cc = new CameraConnection({ ...TEST_CONFIG, needsMse: true });
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    basePcw.simulateDeliveryMethod({ method: 'mse', mime: 'video/mp4; codecs="hev1.1.6.L93.B0"' });

    await expect(cc.getPlayingCodec()).resolves.toBe('video/mp4; codecs="hev1.1.6.L93.B0"');
  });

  it('getPlayingCodec resolves empty when stats hold no video codec', async () => {
    const { cc } = await setupWithLowConnected();
    await expect(cc.getPlayingCodec()).resolves.toBe('');
  });

  // ── 40. Independent user / data pause intents ───────────────────────

  it('setDataPaused pauses the PCs and reports paused', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    expect(cc.setDataPaused(true)).toBe(true);
    expect(cc.isPaused).toBe(true);
    expect(lowPcw.sendPause).toHaveBeenCalledOnce();
  });

  it('does NOT resume a data-paused connection when the user resumes', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.setDataPaused(true);
    lowPcw.sendPause.mockClear();
    lowPcw.sendResume.mockClear();

    // Global pause/play cycle: setPlaying(false) then setPlaying(true).
    cc.sendPause();
    cc.sendResume();

    // Still in an archive gap — the stream must stay paused.
    expect(cc.isPaused).toBe(true);
    expect(lowPcw.sendResume).not.toHaveBeenCalled();
  });

  it('does NOT resume a user-paused connection when data returns', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.setDataPaused(true);
    cc.sendPause();
    lowPcw.sendResume.mockClear();

    cc.setDataPaused(false);

    expect(cc.isPaused).toBe(true);
    expect(lowPcw.sendResume).not.toHaveBeenCalled();
  });

  it('resumes once both intents clear', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.setDataPaused(true);
    cc.sendPause();
    lowPcw.sendResume.mockClear();

    cc.sendResume();
    expect(lowPcw.sendResume).not.toHaveBeenCalled();

    cc.setDataPaused(false);
    expect(cc.isPaused).toBe(false);
    expect(lowPcw.sendResume).toHaveBeenCalledOnce();
  });

  it('emits no DC traffic for a redundant transition', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.setDataPaused(true);
    lowPcw.sendPause.mockClear();

    expect(cc.setDataPaused(true)).toBe(false);
    expect(lowPcw.sendPause).not.toHaveBeenCalled();
  });

  it('replays a data-pause onto a freshly connected PC via dcopen-resync', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.setDataPaused(true);
    lowPcw.sendPause.mockClear();

    // A fresh PC's data channel opening must re-apply the pause.
    lowPcw.simulateDcOpen();
    await vi.advanceTimersByTimeAsync(0);

    expect(lowPcw.sendPause).toHaveBeenCalled();
  });

  it('defers a deferred rebuild until BOTH pause intents clear', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.setDataPaused(true);
    cc.sendPause();

    // Base PC dies while paused (server tore down media) → rebuild is deferred,
    // not performed, per handleBaseFailure.
    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    const pcCountAfterFailure = mockState.instances.length;

    // User resumes, but the camera is still in an archive gap: no rebuild yet.
    cc.sendResume();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCountAfterFailure);

    // Data returns → effective unpause → the deferred rebuild finally runs.
    cc.setDataPaused(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBeGreaterThan(pcCountAfterFailure);
  });

  // ── Undecryptable archive hold ──────────────────────────────────────

  it('stops retrying a base that fails while held for undecryptable archive, and rebuilds on release', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({ ...TEST_CONFIG, initialPosition: 5000 });
    cc.setUndecryptablePaused(true);

    lowPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockState.instances).toHaveLength(1);

    cc.setUndecryptablePaused(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(2);
  });

  it.each([
    ['released from a hold rebuilds at once', { holdFirst: true, rebuiltAtOnce: true }],
    ['never held waits for the rearm', { holdFirst: false, rebuiltAtOnce: false }],
  ])('a base waiting on its rearm %s', async (_name, { holdFirst, rebuiltAtOnce }) => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      initialPosition: 5000,
      lowResRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    });
    await vi.advanceTimersByTimeAsync(0);
    getMock(0).simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(50);
    const instancesAtRearmTime = mockState.instances.length;

    if (holdFirst) {
      cc.setUndecryptablePaused(true);
    }
    cc.setUndecryptablePaused(false);
    await vi.advanceTimersByTimeAsync(0);
    const rebuiltBeforeRearm = mockState.instances.length > instancesAtRearmTime;
    await vi.advanceTimersByTimeAsync(31_000);

    expect(rebuiltBeforeRearm).toBe(rebuiltAtOnce);
    expect(mockState.instances.length).toBeGreaterThan(instancesAtRearmTime);
  });

  it.each([
    ['held for undecryptable archive', { hold: true, rebuilds: 1 }],
    ['not held', { hold: false, rebuilds: 2 }],
  ])('recovery reconnect() on a stream %s', async (_name, { hold, rebuilds }) => {
    const { cc } = await setupWithLowConnected({ ...TEST_CONFIG, initialPosition: 5000 });
    cc.setUndecryptablePaused(hold);

    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances).toHaveLength(rebuilds);
  });

  it('does NOT resume a connection held for undecryptable archive when the user resumes', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    cc.setUndecryptablePaused(true);
    lowPcw.sendResume.mockClear();

    cc.sendPause();
    cc.sendResume();

    expect(cc.isPaused).toBe(true);
    expect(lowPcw.sendResume).not.toHaveBeenCalled();
  });

  // ── Deferred upgrade swap vs. base teardown ──────────────────────────
  // The consumer renders the FIRST video track, so a dead track left at the head of
  // the managed stream freezes the tile while the upgrade PC still reports timestamps.

  /** Base connected and painting, upgrade connected with a still-muted track. */
  async function setupWithMutedUpgrade() {
    const { cc, lowPcw } = await setupWithLowConnected();

    const base = makeMockStream('base');
    lowPcw.simulateTrack(base.track, [base.stream]);
    expect(cc.activeStream!.getVideoTracks()).toContain(base.track);

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    const upgrade = makeMockStream('upgrade', true);
    highPcw.simulateTrack(upgrade.track, [upgrade.stream]);

    // Deliberate: no frames on the upgrade track yet, so the base keeps painting.
    expect(cc.activeStream!.getVideoTracks()).toContain(base.track);

    return { cc, base, upgrade };
  }

  it('completes the deferred swap when the upgrade track unmutes after a base teardown', async () => {
    const { cc, base, upgrade } = await setupWithMutedUpgrade();

    // Tearing the base down aborts swapAbort — the controller that carries the
    // upgrade track's pending 'unmute' listener.
    simulateTrackEnded(base.track);
    await vi.advanceTimersByTimeAsync(0);

    // The upgrade track now paints, so nothing justifies keeping the dead one.
    simulateUnmute(upgrade.track);

    expect(cc.activeStream!.getVideoTracks()).toEqual([upgrade.track]);
  });

  // A deferred swap waits for a frame that may never come, so the wait has a deadline:
  // unbounded, the tile sits on a stale frame forever with the marker still advancing.

  it('falls back to the base stream when the upgrade track never produces a frame', async () => {
    const { cc, base, upgrade } = await setupWithMutedUpgrade();

    await vi.advanceTimersByTimeAsync(10_000);

    // The base track is still live and painting — that is the picture to show.
    expect(cc.activeStream!.getVideoTracks()).toEqual([base.track]);
    expect(cc.activeStream!.getVideoTracks()).not.toContain(upgrade.track);
  });

  it('retires the outgoing track when a fresh base track never produces a frame', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    const first = makeMockStream('first');
    lowPcw.simulateTrack(first.track, [first.stream]);

    // A base reconnect (the live→archive seek on reload) brings up a fresh PC.
    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const freshPcw = getMock(1);
    freshPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    const fresh = makeMockStream('fresh', true);
    freshPcw.simulateTrack(fresh.track, [fresh.stream]);

    // Deferred by design while the fresh track has no frames yet.
    expect(cc.activeStream!.getVideoTracks()).toContain(first.track);

    await vi.advanceTimersByTimeAsync(10_000);

    // The outgoing track belongs to a disposed PC — holding it past the
    // deadline presents a dead frame as if it were live video.
    expect(cc.activeStream!.getVideoTracks()).toEqual([fresh.track]);
  });

  it('holds the frozen frame past the deadline while paused', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();

    const first = makeMockStream('first');
    lowPcw.simulateTrack(first.track, [first.stream]);

    cc.sendPause();

    cc.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    const freshPcw = getMock(1);
    freshPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    // DC open before the track → no pause-deferral, the swap runs directly.
    freshPcw.simulateDcOpen();

    const fresh = makeMockStream('fresh', true);
    freshPcw.simulateTrack(fresh.track, [fresh.stream]);

    await vi.advanceTimersByTimeAsync(10_000);

    // A paused stream sends no frames, so staying muted is not a failure —
    // dropping the outgoing track here would blank a deliberately frozen tile.
    expect(cc.activeStream!.getVideoTracks()).toContain(first.track);
  });

  // ── CLOUD-19053: upgrade failures are reported, not swallowed ─────────
  // The owner (RADASS) keeps requesting HQ every tick unless it learns the
  // upgrade failed, so the tile flips HQ↔LQ forever.

  it('reports an upgrade that never produces a first frame', async () => {
    const { cc } = await setupWithMutedUpgrade();
    const listener = vi.fn();
    cc.on('upgradefailed', listener);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(listener).toHaveBeenCalledOnce();
    expect(cc.isHighRes).toBe(false);
  });

  it('reports an upgrade PC that fails after connecting', async () => {
    const { cc } = await setupWithLowConnected();
    const listener = vi.fn();
    cc.on('upgradefailed', listener);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    highPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);

    expect(listener).toHaveBeenCalledOnce();
  });

  it('reports an upgrade whose connect attempts are exhausted', async () => {
    let upgradeShouldFail = false;
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      // Non-retryable rejection so withRetry exhausts on the first attempt.
      signalingUrl: (stream: AvailableStreams) =>
        upgradeShouldFail
          ? Promise.reject(ConnectionError.authorization)
          : `wss://example.com/webrtc?stream=${stream}`,
    });
    const listener = vi.fn();
    cc.on('upgradefailed', listener);

    upgradeShouldFail = true;
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);

    expect(listener).toHaveBeenCalledOnce();
  });

  it('does not report a deliberate releaseHighRes', async () => {
    const { cc } = await setupWithLowConnected();
    const listener = vi.fn();
    cc.on('upgradefailed', listener);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    getMock(1).simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    cc.releaseHighRes();
    await vi.advanceTimersByTimeAsync(0);

    expect(listener).not.toHaveBeenCalled();
  });

  it('does not report an upgrade failure while paused (rebuilt on resume)', async () => {
    const { cc } = await setupWithLowConnected();
    const listener = vi.fn();
    cc.on('upgradefailed', listener);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    cc.sendPause();

    highPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);

    expect(listener).not.toHaveBeenCalled();
  });

  // ── CLOUD-19053: requestHighRes backs off after a failed upgrade ──────
  // Manual HIGH and viewport-forced tiles get 'high' from RADASS every tick
  // regardless of failures, so the connection itself must not re-upgrade at once.

  /** Start an upgrade and fail its PC after it connects. Returns the upgrade PCW. */
  async function startAndFailUpgrade(cc: CameraConnection) {
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(mockState.instances.length - 1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    highPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
    return highPcw;
  }

  it('does not re-upgrade at once after a failure, and doubles the wait on repeat failures', async () => {
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      targetStream: TargetStream.HIGH,
    });
    await startAndFailUpgrade(cc);
    const pcCount = mockState.instances.length;

    // The next RADASS tick re-sends 'high' for the manual HIGH target.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(4_900);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount);

    // After the 5s window the next request retries.
    await vi.advanceTimersByTimeAsync(100);
    await startAndFailUpgrade(cc);
    expect(mockState.instances.length).toBe(pcCount + 1);

    // Second failure in a row: 10s window.
    await vi.advanceTimersByTimeAsync(9_900);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount + 1);
    await vi.advanceTimersByTimeAsync(100);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount + 2);
  });

  /** Start an upgrade that paints its first frame, then fail its PC after `holdMs`. */
  async function paintThenFailUpgrade(cc: CameraConnection, holdMs: number) {
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(mockState.instances.length - 1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const upgrade = makeMockStream(`upgrade-${mockState.instances.length}`, true);
    highPcw.simulateTrack(upgrade.track, [upgrade.stream]);
    simulateUnmute(upgrade.track);
    expect(cc.activeStream!.getVideoTracks()).toEqual([upgrade.track]);
    await vi.advanceTimersByTimeAsync(holdMs);
    highPcw.simulateStateChange(PeerState.failed);
    await vi.advanceTimersByTimeAsync(0);
  }

  it('resets the upgrade backoff once an upgrade has held HQ for a minute', async () => {
    const { cc } = await setupWithLowConnected();
    const base = makeMockStream('base');
    getMock(0).simulateTrack(base.track, [base.stream]);
    await startAndFailUpgrade(cc);
    await vi.advanceTimersByTimeAsync(5_000);

    // Retry succeeds and holds HQ for a minute, then fails.
    await paintThenFailUpgrade(cc, 60_000);

    // That failure starts again from the 5s base, not 10s.
    await vi.advanceTimersByTimeAsync(5_000);
    const pcCount = mockState.instances.length;
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount + 1);
  });

  it('selecting HIGH clears the upgrade backoff and upgrades at once', async () => {
    const { cc } = await setupWithLowConnected();
    await startAndFailUpgrade(cc);
    const pcCount = mockState.instances.length;

    cc.targetStream = TargetStream.HIGH;
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.length).toBe(pcCount + 1);
  });

  it('a seek across live/archive clears the upgrade backoff', async () => {
    const { cc } = await setupWithLowConnected();
    await startAndFailUpgrade(cc);

    // The failure was for live; the archive stream is a new attempt.
    cc.updatePosition(5_000);
    await vi.advanceTimersByTimeAsync(0);
    const pcCount = mockState.instances.length;
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.length).toBe(pcCount + 1);
  });

  it('does not report an upgrade whose connect attempts end while paused', async () => {
    let upgradeShouldFail = false;
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      signalingUrl: (stream: AvailableStreams) =>
        upgradeShouldFail
          ? Promise.reject(ConnectionError.authorization)
          : `wss://example.com/webrtc?stream=${stream}`,
    });
    const listener = vi.fn();
    cc.on('upgradefailed', listener);
    cc.sendPause();

    upgradeShouldFail = true;
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).not.toHaveBeenCalled();

    // Resume rebuilds the upgrade, as handleUpgradeFailure does while paused.
    upgradeShouldFail = false;
    const pcCount = mockState.instances.length;
    cc.sendResume();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount + 1);
  });

  it('a releaseHighRes does not clear the upgrade backoff', async () => {
    const { cc } = await setupWithLowConnected();
    await startAndFailUpgrade(cc);
    await vi.advanceTimersByTimeAsync(5_000);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);

    // RADASS releases the in-flight attempt (e.g. the tile became small).
    cc.releaseHighRes();

    // The failure count is kept, so the next failure waits 10s, not 5s.
    await startAndFailUpgrade(cc);
    await vi.advanceTimersByTimeAsync(5_000);
    const pcCount = mockState.instances.length;
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount);
    await vi.advanceTimersByTimeAsync(5_000);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount + 1);
  });
  it('keeps escalating the backoff when each upgrade paints and then fails soon after', async () => {
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      targetStream: TargetStream.HIGH,
    });
    const base = makeMockStream('base');
    getMock(0).simulateTrack(base.track, [base.stream]);

    // A first frame alone does not prove HQ works: the link drops it 3s later.
    await paintThenFailUpgrade(cc, 3_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await paintThenFailUpgrade(cc, 3_000);

    // Second failure in a row: 10s window, not the 5s base.
    await vi.advanceTimersByTimeAsync(5_000);
    const pcCount = mockState.instances.length;
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount);
    await vi.advanceTimersByTimeAsync(5_000);
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount + 1);
  });

  it('jitters the upgrade backoff, so tiles that fail together do not retry together', async () => {
    const { cc } = await setupWithLowConnected();
    vi.mocked(Math.random).mockReturnValue(0);
    await startAndFailUpgrade(cc);

    // Jitter at its 50% end: 2.5s instead of 5s.
    await vi.advanceTimersByTimeAsync(2_500);
    const pcCount = mockState.instances.length;
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances.length).toBe(pcCount + 1);
  });

  it('reports a request that the backoff skips, so the owner does not record HQ', async () => {
    const { cc } = await setupWithLowConnected();
    await startAndFailUpgrade(cc);
    const listener = vi.fn();
    cc.on('upgradefailed', listener);
    const pcCount = mockState.instances.length;

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.length).toBe(pcCount);
    expect(listener).toHaveBeenCalledOnce();
  });

  /** Pause, then fail the upgrade's connect attempts, which defers a rebuild to resume. */
  async function setupPausedUpgradeConnectFailure() {
    let upgradeShouldFail = false;
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      signalingUrl: (stream: AvailableStreams) =>
        upgradeShouldFail && stream === AvailableStreams.PRIMARY
          ? Promise.reject(ConnectionError.authorization)
          : `wss://example.com/webrtc?stream=${stream}`,
    });
    cc.sendPause();
    upgradeShouldFail = true;
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    upgradeShouldFail = false;
    return { cc, lowPcw };
  }

  it.each([
    ['a LOW directive', (cc: CameraConnection) => cc.releaseHighRes()],
    ['a LOW target', (cc: CameraConnection) => { cc.targetStream = TargetStream.LOW; }],
  ])('%s while paused cancels the upgrade rebuild deferred to resume', async (_name, goLow) => {
    const { cc } = await setupPausedUpgradeConnectFailure();

    goLow(cc);
    const pcCount = mockState.instances.length;
    cc.sendResume();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.length).toBe(pcCount);
  });

  it('an MSE fallback while paused cancels the upgrade rebuild deferred to resume', async () => {
    const { cc, lowPcw } = await setupPausedUpgradeConnectFailure();

    lowPcw.simulateTranscoding({ video: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(cc.deliveryMethod).toBe('mse');
    const pcCount = mockState.instances.length;
    cc.sendResume();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.length).toBe(pcCount);
  });

  // ── CLOUD-18232: base reconnect while upgraded, then release ─────────
  // Exiting fullscreen calls releaseHighRes. If the base PC was rebuilt while the
  // upgrade was active, the managed stream must not be left on the ended upgrade track.

  /** Base + upgrade both painting, upgrade active on the managed stream. */
  async function setupUpgraded() {
    const { cc, lowPcw } = await setupWithLowConnected();
    const base = makeMockStream('base');
    lowPcw.simulateTrack(base.track, [base.stream]);

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw = getMock(1);
    highPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const upgrade = makeMockStream('upgrade');
    highPcw.simulateTrack(upgrade.track, [upgrade.stream]);
    expect(cc.activeStream!.getVideoTracks()).toEqual([upgrade.track]);

    return { cc, base, upgrade };
  }

  it('CLOUD-18232: base reconnect while upgraded, then releaseHighRes, swaps the new base track', async () => {
    const { cc, base, upgrade } = await setupUpgraded();

    // Base SRTP torn down while upgraded → base rebuild.
    simulateTrackEnded(base.track);
    await vi.advanceTimersByTimeAsync(0);
    const freshPcw = getMock(2);
    // Production order: ontrack fires during SDP negotiation, before ICE connects.
    const fresh = makeMockStream('fresh-base');
    freshPcw.setStoredActiveStream(fresh.stream);
    freshPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    const listener = vi.fn();
    cc.on('track', listener);

    // Exit fullscreen. Disposing the upgrade PC ends its receiver track.
    cc.releaseHighRes();
    simulateTrackEnded(upgrade.track);
    await vi.advanceTimersByTimeAsync(0);

    expect(cc.activeStream?.getVideoTracks()).toEqual([fresh.track]);
    expect(fresh.track.readyState).toBe('live');
    expect(listener).toHaveBeenCalledWith({
      track: fresh.track,
      streams: [cc.activeStream],
    });
  });

  it('CLOUD-18232: releaseHighRes rebuilds a connected base that has no live track', async () => {
    const { cc, base, upgrade } = await setupUpgraded();

    simulateTrackEnded(base.track);
    await vi.advanceTimersByTimeAsync(0);
    const freshPcw = getMock(2);
    // Base PC connected but never delivered a track.
    freshPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const pcCount = mockState.instances.length;

    cc.releaseHighRes();
    simulateTrackEnded(upgrade.track);
    await vi.advanceTimersByTimeAsync(0);

    // Nothing to fall back to and no retry in flight: base must be rebuilt.
    expect(mockState.instances.length).toBe(pcCount + 1);
    expect(freshPcw.disposed).toBe(true);
  });

  it('CLOUD-18232: a base track delivered while upgraded still triggers rebuild when it ends', async () => {
    const { base } = await setupUpgraded();

    simulateTrackEnded(base.track);
    await vi.advanceTimersByTimeAsync(0);
    const freshPcw = getMock(2);
    freshPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    const fresh = makeMockStream('fresh-base');
    freshPcw.simulateTrack(fresh.track, [fresh.stream]);
    const pcCount = mockState.instances.length;

    // Base SRTP dies again while still upgraded.
    simulateTrackEnded(fresh.track);
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.length).toBe(pcCount + 1);
    expect(freshPcw.disposed).toBe(true);
  });

  it('CLOUD-18232: re-enter requestHighRes while a release is settling, then release again, swaps the new base track', async () => {
    const { cc, base, upgrade } = await setupUpgraded();

    simulateTrackEnded(base.track);
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(2); // base retry in flight

    // Exit #1: no live base, retry in flight → nothing to swap yet.
    cc.releaseHighRes();
    simulateTrackEnded(upgrade.track);
    // Enter #2: the new upgrade connects before the base retry does.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const highPcw2 = getMock(3);
    const upgrade2 = makeMockStream('upgrade2');
    highPcw2.setStoredActiveStream(upgrade2.stream);
    highPcw2.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    // Base retry connects while upgraded (track delivered before ICE).
    const fresh = makeMockStream('fresh-base');
    basePcw.setStoredActiveStream(fresh.stream);
    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    // Exit #2.
    cc.releaseHighRes();
    simulateTrackEnded(upgrade2.track);
    await vi.advanceTimersByTimeAsync(0);

    expect(cc.activeStream?.getVideoTracks()).toEqual([fresh.track]);
  });

  // ── CLOUD-18232: base failure-cycle cap survives instant reconnects ──
  // A fault that ends the base track right after every reconnect must hit the
  // cycle cap and fall into the rearm cooldown, not loop forever. 'connected'
  // alone must not reset the cap; only a stable healthy period may.

  /** End the current base track; return the PCW count delta (1 = rebuilt). */
  async function failBaseAndReconnect(track: MediaStreamTrack, i: number) {
    const before = mockState.instances.length;
    simulateTrackEnded(track);
    await vi.advanceTimersByTimeAsync(0);
    if (mockState.instances.length === before) return { rebuilt: false, track };
    const pcw = getMock(mockState.instances.length - 1);
    // Production order: ontrack before ICE connects → setBasePc replay path.
    const fresh = makeMockStream(`loop-base-${i}`);
    pcw.setStoredActiveStream(fresh.stream);
    pcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    return { rebuilt: true, track: fresh.track };
  }

  async function countRebuildsInLoop(startTrack: MediaStreamTrack) {
    let track = startTrack;
    let rebuilds = 0;
    for (let i = 0; i < 6; i++) {
      const r = await failBaseAndReconnect(track, i);
      if (!r.rebuilt) break;
      rebuilds++;
      track = r.track;
      await vi.advanceTimersByTimeAsync(100); // short, not a stable period
    }
    return rebuilds;
  }

  it('CLOUD-18232: base track ending after every reconnect stops at the cycle cap (non-upgraded)', async () => {
    const { lowPcw } = await setupWithLowConnected();
    const base = makeMockStream('base');
    lowPcw.simulateTrack(base.track, [base.stream]);

    const rebuilds = await countRebuildsInLoop(base.track);
    expect(rebuilds).toBe(3);

    // Cooldown: no new PCW before the rearm fires, one after.
    const count = mockState.instances.length;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(mockState.instances.length).toBe(count);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mockState.instances.length).toBe(count + 1);
  });

  it('CLOUD-18232: base track ending after every reconnect stops at the cycle cap (upgraded)', async () => {
    const { base } = await setupUpgraded();

    const rebuilds = await countRebuildsInLoop(base.track);
    expect(rebuilds).toBe(3);

    const count = mockState.instances.length;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(mockState.instances.length).toBe(count);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mockState.instances.length).toBe(count + 1);
  });

  it('CLOUD-18232: isolated base failures separated by healthy periods always rebuild', async () => {
    const { lowPcw } = await setupWithLowConnected();
    const base = makeMockStream('base');
    lowPcw.simulateTrack(base.track, [base.stream]);

    let track = base.track;
    for (let i = 0; i < 5; i++) {
      const r = await failBaseAndReconnect(track, i);
      expect(r.rebuilt).toBe(true);
      track = r.track;
      await vi.advanceTimersByTimeAsync(60_000); // long healthy period
    }
  });
  // ── CLOUD-18232: user-driven base rebuilds reset the failure-cycle cap ──
  // Intentional rebuilds (seek across live/archive, speed change, metadata,
  // stream switch) start a fresh base. A transient failure after each one must
  // not accumulate toward the cap that is meant for a base that keeps dying.

  it('CLOUD-18232: repeated user rebuilds with one transient failure each never give up', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    const base = makeMockStream('base');
    lowPcw.simulateTrack(base.track, [base.stream]);
    const errors = vi.fn();
    cc.on('error', errors);

    for (let i = 0; i < 6; i++) {
      // User flips live <-> archive: intentional base rebuild.
      cc.updatePosition(i % 2 === 0 ? 5000 : 0);
      await vi.advanceTimersByTimeAsync(0);
      const pcw = getMock(mockState.instances.length - 1);
      const s = makeMockStream(`seek-base-${i}`);
      pcw.setStoredActiveStream(s.stream);
      pcw.simulateStateChange(PeerState.connected);
      await vi.advanceTimersByTimeAsync(0);

      // One transient failure, recovered by an automatic rebuild.
      const r = await failBaseAndReconnect(s.track, i);
      expect(r.rebuilt).toBe(true);
      await vi.advanceTimersByTimeAsync(3_000); // short of the stable period
    }

    expect(errors).not.toHaveBeenCalled();
  });

  it('CLOUD-18232: an ended-track loop still hits the cap after a user rebuild', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    const base = makeMockStream('base');
    lowPcw.simulateTrack(base.track, [base.stream]);

    cc.updatePosition(5000);
    await vi.advanceTimersByTimeAsync(0);
    const pcw = getMock(mockState.instances.length - 1);
    const s = makeMockStream('seek-base');
    pcw.setStoredActiveStream(s.stream);
    pcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    // Automatic recovery from ended tracks is not intentional: the cap holds.
    expect(await countRebuildsInLoop(s.track)).toBe(3);
  });

  // ── CLOUD-18232: a successful connectBase releases its parent-signal link ──

  it('CLOUD-18232: successful base reconnects do not leak abort listeners on the connection signal', async () => {
    const { cc, lowPcw } = await setupWithLowConnected();
    const parent = (cc as unknown as { signal: AbortSignal }).signal;
    const live: AbortSignal[] = [];
    const origAdd = parent.addEventListener.bind(parent);
    parent.addEventListener = ((type: string, l: EventListener, opts?: AddEventListenerOptions) => {
      if (type === 'abort' && opts?.signal) live.push(opts.signal);
      return origAdd(type, l, opts);
    }) as typeof parent.addEventListener;
    const liveCount = () => live.filter((s) => !s.aborted).length;

    let prev = lowPcw;
    for (let i = 0; i < 5; i++) {
      cc.updatePosition(i % 2 === 0 ? 5000 : 0);
      await vi.advanceTimersByTimeAsync(0);
      const pcw = getMock(mockState.instances.length - 1);
      expect(pcw).not.toBe(prev);
      pcw.simulateStateChange(PeerState.connected);
      await vi.advanceTimersByTimeAsync(0);
      prev = pcw;
    }

    expect(live.length).toBe(5);
    expect(liveCount()).toBe(0);
    // The live base is untouched by releasing its retry link.
    expect(prev.disposed).toBe(false);
  });
});

describe('CameraConnection archive position on (re)connect', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockState.instances = [];
    mockMseState.instances = [];
    mockIsMseSupported.mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reconnects at its own position, not the one it opened at', async () => {
    const signalingUrl = vi.fn((stream: AvailableStreams) => `wss://example.com/webrtc?stream=${stream}`);
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      signalingUrl,
      initialPosition: 1_000_000,
    });
    expect(signalingUrl).toHaveBeenCalledWith(AvailableStreams.SECONDARY, 'srtp', true, 1_000_000);
    cc.updatePosition(1_200_000);
    signalingUrl.mockClear();

    // An archive speed change rebuilds the stream.
    cc.updateSpeed(2);
    await vi.advanceTimersByTimeAsync(0);

    expect(signalingUrl).toHaveBeenCalledWith(AvailableStreams.SECONDARY, 'srtp', true, 1_200_000);
  });

  it('applies a seek that arrived while the stream was connecting once its data channel opens', async () => {
    const cc = new CameraConnection({ ...TEST_CONFIG, initialPosition: 1_000_000 });
    await vi.advanceTimersByTimeAsync(0);
    const pcw = getMock(0);

    cc.updatePosition(1_300_000);
    pcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    pcw.simulateDcOpen();

    expect(pcw.sendSeek).toHaveBeenLastCalledWith(1_300_000);
  });

  it('does not seek a stream that opened at the wanted position', async () => {
    new CameraConnection({ ...TEST_CONFIG, initialPosition: 1_000_000 });
    await vi.advanceTimersByTimeAsync(0);
    const pcw = getMock(0);

    pcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    pcw.simulateDcOpen();

    expect(pcw.sendSeek).not.toHaveBeenCalled();
  });
});

describe('CameraConnection codec that needs transcoding', () => {
  const H264_MAIN_MJPEG_SUB = [
    { codec: KnownCodec.H264, encoderIndex: AvailableStreams.PRIMARY },
    { codec: KnownCodec.MJPEG, encoderIndex: AvailableStreams.SECONDARY },
  ];
  const MJPEG_MAIN_H264_SUB = [
    { codec: KnownCodec.MJPEG, encoderIndex: AvailableStreams.PRIMARY },
    { codec: KnownCodec.H264, encoderIndex: AvailableStreams.SECONDARY },
  ];
  // Live codecs: archive footage may have been recorded with others.
  const H264_BOTH = [
    { codec: KnownCodec.H264, encoderIndex: AvailableStreams.PRIMARY },
    { codec: KnownCodec.H264, encoderIndex: AvailableStreams.SECONDARY },
  ];
  const ARCHIVE_MS = 1_700_000_000_000;

  /** The PC connects with an offer the server transcodes. */
  async function connectTranscoded(pcw: ReturnType<typeof getMock>): Promise<void> {
    pcw.setStoredTranscoding({ video: true });
    pcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    mockState.instances = [];
    mockMseState.instances = [];
    mockIsMseSupported.mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('never connects when the base stream is MJPEG', async () => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.SECONDARY,
      mediaStreams: [
        { codec: KnownCodec.MJPEG, encoderIndex: AvailableStreams.PRIMARY },
        { codec: KnownCodec.MJPEG, encoderIndex: AvailableStreams.SECONDARY },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances).toHaveLength(0);
    expect(cc.unsupportedCodec).toBe(ConnectionError.mjpegDisabled);
    expect(cc.state).toBe(PeerState.failed);
  });

  it('reports transcodingDisabled for a non-MJPEG codec that needs transcoding', async () => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      availableStreams: [AvailableStreams.PRIMARY],
      initialStream: AvailableStreams.PRIMARY,
      mediaStreams: [{ codec: 12, encoderIndex: AvailableStreams.PRIMARY }],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances).toHaveLength(0);
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
  });

  it('stops and reports the codec when LOW selects an MJPEG secondary', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.PRIMARY,
      mediaStreams: H264_MAIN_MJPEG_SUB,
    });
    const errors = vi.fn();
    cc.on('error', errors);

    cc.targetStream = TargetStream.LOW;
    await vi.advanceTimersByTimeAsync(0);

    expect(lowPcw.disposed).toBe(true);
    expect(mockState.instances).toHaveLength(1);
    expect(errors).toHaveBeenCalledWith(ConnectionError.mjpegDisabled);
    expect(cc.unsupportedCodec).toBe(ConnectionError.mjpegDisabled);
    expect(cc.state).toBe(PeerState.failed);
  });

  it('does not open an MJPEG upgrade when HIGH selects an MJPEG primary', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.SECONDARY,
      canAutoUpgrade: false,
      mediaStreams: MJPEG_MAIN_H264_SUB,
    });

    cc.targetStream = TargetStream.HIGH;
    await vi.advanceTimersByTimeAsync(0);

    expect(lowPcw.disposed).toBe(true);
    expect(mockState.instances).toHaveLength(1);
    expect(cc.unsupportedCodec).toBe(ConnectionError.mjpegDisabled);
  });

  it('does not open an MJPEG upgrade when RADASS asks for high in Auto (CLOUD-19169)', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.SECONDARY,
      canAutoUpgrade: false,
      targetStream: TargetStream.AUTO,
      mediaStreams: MJPEG_MAIN_H264_SUB,
    });

    // The viewport-forced 'high' directive calls requestHighRes() directly.
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances).toHaveLength(1);
    expect(lowPcw.disposed).toBe(false);
    expect(cc.unsupportedCodec).toBeNull();
  });

  it('stays down through live seeks, resume and metadata changes while blocked', async () => {
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.PRIMARY,
      mediaStreams: H264_MAIN_MJPEG_SUB,
    });
    cc.targetStream = TargetStream.LOW;
    await vi.advanceTimersByTimeAsync(0);

    cc.updatePosition(0);
    cc.sendPause();
    cc.sendResume();
    cc.disableMetadata();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mockState.instances).toHaveLength(1);
  });

  it('tries again after a seek into the archive, which may hold other codecs', async () => {
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.PRIMARY,
      mediaStreams: H264_MAIN_MJPEG_SUB,
    });
    cc.targetStream = TargetStream.LOW;
    await vi.advanceTimersByTimeAsync(0);

    cc.updatePosition(ARCHIVE_MS);
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances).toHaveLength(2);
    expect(getMock(1).signalingUrl).toContain(`stream=${AvailableStreams.SECONDARY}`);
    expect(cc.unsupportedCodec).toBeNull();
  });

  type TranscodedBaseCase = {
    targetStream: TargetStream;
    initialStream: AvailableStreams;
    /** Streams of the PCs opened after the first, each one offered transcoded. */
    reopened: AvailableStreams[];
  };

  it.each<[string, TranscodedBaseCase]>([
    [
      'shows transcodingDisabled when the LOW stream of the footage needs transcoding',
      { targetStream: TargetStream.LOW, initialStream: AvailableStreams.SECONDARY, reopened: [] },
    ],
    [
      'shows transcodingDisabled when the HIGH base of the footage needs transcoding',
      { targetStream: TargetStream.HIGH, initialStream: AvailableStreams.PRIMARY, reopened: [] },
    ],
    [
      'opens the other stream once in AUTO, then shows transcodingDisabled',
      { targetStream: TargetStream.AUTO, initialStream: AvailableStreams.SECONDARY, reopened: [AvailableStreams.PRIMARY] },
    ],
  ])('%s', async (_name, { targetStream, initialStream, reopened }) => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      targetStream,
      initialStream,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    const errors = vi.fn();
    cc.on('error', errors);
    await vi.advanceTimersByTimeAsync(0);

    for (let i = 0; i <= reopened.length; i++) {
      expect(errors).not.toHaveBeenCalled();
      await connectTranscoded(getMock(i));
    }

    expect(mockState.instances.slice(1).map((p) => p.signalingUrl)).toEqual(
      reopened.map((stream) => `wss://example.com/webrtc?stream=${stream}`),
    );
    expect(errors).toHaveBeenCalledWith(ConnectionError.transcodingDisabled);
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
    expect(cc.state).toBe(PeerState.failed);
  });

  it('shows transcodingDisabled when a HIGH upgrade of the footage needs transcoding', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      targetStream: TargetStream.HIGH,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    const errors = vi.fn();
    cc.on('error', errors);

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    await connectTranscoded(getMock(1));

    expect(errors).toHaveBeenCalledWith(ConnectionError.transcodingDisabled);
    expect(lowPcw.disposed).toBe(true);
    expect(getMock(1).disposed).toBe(true);
    expect(mockState.instances).toHaveLength(2);
  });

  it('keeps an AUTO tile on its base when the upgrade footage needs transcoding, until a user seek', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      targetStream: TargetStream.AUTO,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    const failed = vi.fn();
    const errors = vi.fn();
    cc.on('upgradefailed', failed);
    cc.on('error', errors);

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    await connectTranscoded(getMock(1));
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);

    // Not a link failure: RADASS would back off from every upgrade.
    expect(failed).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(getMock(1).disposed).toBe(true);
    expect(lowPcw.disposed).toBe(false);
    expect(mockState.instances).toHaveLength(2);
    expect(cc.canAutoUpgrade).toBe(false);
    expect(cc.footageRefused(AvailableStreams.PRIMARY)).toBe(true);

    cc.updatePosition(ARCHIVE_MS + 60_000);

    expect(cc.canAutoUpgrade).toBe(true);
    expect(cc.footageRefused(AvailableStreams.PRIMARY)).toBe(false);
  });

  it.each<[string, { paused: boolean; offsetMs: number; upgrades: boolean }]>([
    ['keeps an AUTO tile off the refused upgrade through a speed change', { paused: false, offsetMs: 60_000, upgrades: false }],
    ['tries the upgrade again where playback resumes a paused tile on other footage', { paused: true, offsetMs: 60_000, upgrades: true }],
    ['keeps the upgrade refused where playback resumes a paused tile on that footage', { paused: true, offsetMs: 500, upgrades: false }],
  ])('%s', async (_name, { paused, offsetMs, upgrades }) => {
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      targetStream: TargetStream.AUTO,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    await connectTranscoded(getMock(1));
    if (paused) cc.sendPause();

    cc.updatePosition(ARCHIVE_MS + offsetMs, 'playback');

    expect(cc.canAutoUpgrade).toBe(upgrades);
  });

  it('reports the base stream the footage refused while the other plays, until a seek to other footage', async () => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      targetStream: TargetStream.AUTO,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    await vi.advanceTimersByTimeAsync(0);
    await connectTranscoded(getMock(0));
    getMock(1).simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    getMock(1).simulateTimestamp({ timestampMs: ARCHIVE_MS + 1_000 });

    expect(cc.footageRefused(AvailableStreams.SECONDARY)).toBe(true);
    expect(cc.footageRefused(AvailableStreams.PRIMARY)).toBe(false);

    cc.updatePosition(ARCHIVE_MS + 60_000);

    expect(cc.footageRefused(AvailableStreams.SECONDARY)).toBe(false);
  });

  it.each<[string, { offsetMs: number; pcs: number; stream: AvailableStreams }]>([
    [
      'keeps the stream a refused offer moved AUTO to for a seek to the same footage',
      { offsetMs: 500, pcs: 2, stream: AvailableStreams.PRIMARY },
    ],
    [
      'chooses the target stream again for a seek to other footage',
      { offsetMs: 60_000, pcs: 3, stream: AvailableStreams.SECONDARY },
    ],
  ])('%s', async (_name, { offsetMs, pcs, stream }) => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      targetStream: TargetStream.AUTO,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    await vi.advanceTimersByTimeAsync(0);
    await connectTranscoded(getMock(0));
    getMock(1).simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    cc.updatePosition(ARCHIVE_MS + offsetMs);
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances).toHaveLength(pcs);
    expect(getMock(pcs - 1).signalingUrl).toContain(`stream=${stream}`);
    expect(cc.unsupportedCodec).toBeNull();
  });

  it.each<[string, { offsetMs: number; pcs: number; unsupported: ConnectionError | null }]>([
    [
      'refuses an offer when a seek during the handshake stayed on that footage',
      { offsetMs: 500, pcs: 1, unsupported: ConnectionError.transcodingDisabled },
    ],
    [
      'opens again where a seek during the handshake went instead of refusing that footage',
      { offsetMs: 60_000, pcs: 2, unsupported: null },
    ],
  ])('%s', async (_name, { offsetMs, pcs, unsupported }) => {
    const signalingUrl = vi.fn((stream: AvailableStreams) => `wss://example.com/webrtc?stream=${stream}`);
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      signalingUrl,
      targetStream: TargetStream.LOW,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    await vi.advanceTimersByTimeAsync(0);

    cc.updatePosition(ARCHIVE_MS + offsetMs);
    await connectTranscoded(getMock(0));
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances).toHaveLength(pcs);
    expect(signalingUrl.mock.lastCall?.[3]).toBe(pcs > 1 ? ARCHIVE_MS + offsetMs : ARCHIVE_MS);
    expect(cc.unsupportedCodec).toBe(unsupported);
  });

  it('opens the upgrade again where a seek during its handshake went', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      targetStream: TargetStream.AUTO,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });

    cc.requestHighRes();
    await vi.advanceTimersByTimeAsync(0);
    cc.updatePosition(ARCHIVE_MS + 60_000);
    await connectTranscoded(getMock(1));
    await vi.advanceTimersByTimeAsync(0);

    expect(getMock(1).disposed).toBe(true);
    expect(lowPcw.disposed).toBe(false);
    expect(mockState.instances).toHaveLength(3);
    expect(getMock(2).signalingUrl).toContain(`stream=${AvailableStreams.PRIMARY}`);
    expect(cc.canAutoUpgrade).toBe(true);
  });

  /** A move to `offsetMs` past the footage; `paused` as during stepping or reverse. */
  type PlaybackMove = { origin: 'user' | 'playback'; paused?: boolean; offsetMs?: number };

  it.each<[string, PlaybackMove & { stream: AvailableStreams }]>([
    ['chooses the target stream again for a user seek before a speed change', { origin: 'user', stream: AvailableStreams.SECONDARY }],
    ['keeps the stream a refused offer moved AUTO to through a speed change', { origin: 'playback', stream: AvailableStreams.PRIMARY }],
    [
      'chooses the target stream again where playback resumes a paused tile on other footage',
      { origin: 'playback', paused: true, stream: AvailableStreams.SECONDARY },
    ],
    [
      'keeps the stream a refused offer moved AUTO to where playback resumes a paused tile on that footage',
      { origin: 'playback', paused: true, offsetMs: 500, stream: AvailableStreams.PRIMARY },
    ],
  ])('%s', async (_name, { origin, paused = false, offsetMs = 60_000, stream }) => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      targetStream: TargetStream.AUTO,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    await vi.advanceTimersByTimeAsync(0);
    await connectTranscoded(getMock(0));
    getMock(1).simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    if (paused) cc.sendPause();

    cc.updatePosition(ARCHIVE_MS + offsetMs, origin);
    cc.updateSpeed(2);
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.at(-1)!.signalingUrl).toContain(`stream=${stream}`);
    expect(cc.unsupportedCodec).toBeNull();
  });

  it.each<[string, PlaybackMove & { retries: boolean }]>([
    ['tries a blocked footage again after a user seek with a speed change', { origin: 'user', retries: true }],
    ['keeps a blocked footage down through a speed change', { origin: 'playback', retries: false }],
    [
      'tries other footage again where playback resumes a paused blocked tile',
      { origin: 'playback', paused: true, retries: true },
    ],
    [
      'keeps a blocked footage down where playback resumes a paused tile on it',
      { origin: 'playback', paused: true, offsetMs: 500, retries: false },
    ],
  ])('%s', async (_name, { origin, paused = false, offsetMs = 60_000, retries }) => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      targetStream: TargetStream.LOW,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    await vi.advanceTimersByTimeAsync(0);
    await connectTranscoded(getMock(0));
    if (paused) cc.sendPause();

    cc.updatePosition(ARCHIVE_MS + offsetMs, origin);
    cc.updateSpeed(2);
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.instances.length > 1).toBe(retries);
    expect(cc.unsupportedCodec).toBe(retries ? null : ConnectionError.transcodingDisabled);
    expect(cc.state).toBe(retries ? PeerState.connecting : PeerState.failed);
  });

  it('opens the LOW stream when LOW is chosen after a refused offer moved AUTO off it', async () => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      targetStream: TargetStream.AUTO,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: H264_BOTH,
    });
    await vi.advanceTimersByTimeAsync(0);
    await connectTranscoded(getMock(0));
    getMock(1).simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);

    cc.targetStream = TargetStream.LOW;
    await vi.advanceTimersByTimeAsync(0);

    expect(getMock(1).disposed).toBe(true);
    expect(mockState.instances).toHaveLength(3);
    expect(getMock(2).signalingUrl).toContain(`stream=${AvailableStreams.SECONDARY}`);
  });

  it('falls back to MSE for an H.265 base that is transcoded in archive', async () => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      targetStream: TargetStream.AUTO,
      initialStream: AvailableStreams.SECONDARY,
      initialPosition: ARCHIVE_MS,
      mediaStreams: [
        { codec: KnownCodec.H265, encoderIndex: AvailableStreams.PRIMARY },
        { codec: KnownCodec.H265, encoderIndex: AvailableStreams.SECONDARY },
      ],
    });
    const mseFallback = vi.fn();
    cc.on('msefallback', mseFallback);
    await vi.advanceTimersByTimeAsync(0);

    await connectTranscoded(getMock(0));

    expect(mseFallback).toHaveBeenCalledOnce();
    expect(cc.unsupportedCodec).toBeNull();
  });

  it('reconnects on the playable stream once the target allows it again', async () => {
    const signalingUrl = vi.fn((stream: AvailableStreams) => `wss://example.com/webrtc?stream=${stream}`);
    const { cc } = await setupWithLowConnected({
      ...TEST_CONFIG,
      signalingUrl,
      initialStream: AvailableStreams.PRIMARY,
      mediaStreams: H264_MAIN_MJPEG_SUB,
    });
    cc.targetStream = TargetStream.LOW;
    await vi.advanceTimersByTimeAsync(0);
    signalingUrl.mockClear();

    cc.targetStream = TargetStream.AUTO;
    await vi.advanceTimersByTimeAsync(0);

    expect(cc.unsupportedCodec).toBeNull();
    expect(mockState.instances).toHaveLength(2);
    expect(signalingUrl).toHaveBeenCalledWith(AvailableStreams.PRIMARY, 'srtp', true, 0);
  });

  it('resumes archive at its own position, not where the stream stopped', async () => {
    const signalingUrl = vi.fn((stream: AvailableStreams) => `wss://example.com/webrtc?stream=${stream}`);
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      signalingUrl,
      initialStream: AvailableStreams.PRIMARY,
      mediaStreams: H264_MAIN_MJPEG_SUB,
      initialPosition: 1_000_000,
    });
    lowPcw.simulateTimestamp({ timestampMs: 1_005_000, rtpTimestamp: 1 });
    cc.targetStream = TargetStream.LOW;
    // Playback moves on while blocked; the player keeps telling the connection.
    cc.updatePosition(1_060_000);
    signalingUrl.mockClear();

    cc.targetStream = TargetStream.AUTO;
    await vi.advanceTimersByTimeAsync(0);
    const freshPcw = getMock(1);
    freshPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    freshPcw.simulateDcOpen();

    expect(signalingUrl).toHaveBeenCalledWith(AvailableStreams.PRIMARY, 'srtp', true, 1_060_000);
    expect(freshPcw.sendSeek).not.toHaveBeenCalled();
  });

  // CLOUD-18468: a stitched panoramic camera reports H.264 on both streams, but the server
  // transcodes the stitched picture. MSE gets a transcoded stream too, so it is no fallback.
  it('stops and reports transcodingDisabled when the server transcodes an H.264 stream', async () => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.SECONDARY,
      mediaStreams: [
        { codec: KnownCodec.H264, encoderIndex: AvailableStreams.PRIMARY },
        { codec: KnownCodec.H264, encoderIndex: AvailableStreams.SECONDARY },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);
    const basePcw = getMock(0);
    // The wrapper found a transcoded video codec in the SDP offer, before ICE connected.
    basePcw.setStoredTranscoding({ video: true });
    const errors = vi.fn();
    const mseFallback = vi.fn();
    cc.on('error', errors);
    cc.on('msefallback', mseFallback);

    basePcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mseFallback).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith(ConnectionError.transcodingDisabled);
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
    expect(cc.state).toBe(PeerState.failed);
    expect(basePcw.disposed).toBe(true);
    expect(mockState.instances).toHaveLength(1);
  });

  it('blocks a transcoded H.264 stream again after a resolution change', async () => {
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.SECONDARY,
      mediaStreams: [
        { codec: KnownCodec.H264, encoderIndex: AvailableStreams.PRIMARY },
        { codec: KnownCodec.H264, encoderIndex: AvailableStreams.SECONDARY },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);
    getMock(0).setStoredTranscoding({ video: true });
    getMock(0).simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(0);
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
    const mseFallback = vi.fn();
    cc.on('msefallback', mseFallback);

    cc.targetStream = TargetStream.HIGH;
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.instances).toHaveLength(2);
    const retryPcw = getMock(1);
    retryPcw.setStoredTranscoding({ video: true });
    retryPcw.simulateStateChange(PeerState.connected);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mseFallback).not.toHaveBeenCalled();
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
    expect(cc.state).toBe(PeerState.failed);
    expect(retryPcw.disposed).toBe(true);
    expect(mockState.instances).toHaveLength(2);
  });

  it('stops when the transcoding report for an H.264 stream comes after the connection', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.SECONDARY,
      mediaStreams: [
        { codec: KnownCodec.H264, encoderIndex: AvailableStreams.PRIMARY },
        { codec: KnownCodec.H264, encoderIndex: AvailableStreams.SECONDARY },
      ],
    });
    const mseFallback = vi.fn();
    cc.on('msefallback', mseFallback);

    lowPcw.simulateTranscoding({ video: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(mseFallback).not.toHaveBeenCalled();
    expect(cc.unsupportedCodec).toBe(ConnectionError.transcodingDisabled);
    expect(lowPcw.disposed).toBe(true);
    expect(mockState.instances).toHaveLength(1);
  });

  it('still falls back to MSE when the server transcodes an H.265 stream', async () => {
    const { cc, lowPcw } = await setupWithLowConnected({
      ...TEST_CONFIG,
      initialStream: AvailableStreams.SECONDARY,
      mediaStreams: [
        { codec: KnownCodec.H265, encoderIndex: AvailableStreams.PRIMARY },
        { codec: KnownCodec.H265, encoderIndex: AvailableStreams.SECONDARY },
      ],
    });
    const mseFallback = vi.fn();
    cc.on('msefallback', mseFallback);

    lowPcw.simulateTranscoding({ video: true });

    expect(mseFallback).toHaveBeenCalledOnce();
    expect(cc.unsupportedCodec).toBeNull();
  });

  it('keeps an MSE camera on its playable secondary when the primary is MJPEG', async () => {
    const signalingUrl = vi.fn((stream: AvailableStreams) => `wss://example.com/webrtc?stream=${stream}`);
    const cc = new CameraConnection({
      ...TEST_CONFIG,
      signalingUrl,
      needsMse: true,
      initialStream: AvailableStreams.SECONDARY,
      mediaStreams: [
        { codec: KnownCodec.MJPEG, encoderIndex: AvailableStreams.PRIMARY },
        { codec: KnownCodec.H265, encoderIndex: AvailableStreams.SECONDARY },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(cc.unsupportedCodec).toBeNull();
    expect(signalingUrl).toHaveBeenCalledWith(AvailableStreams.SECONDARY, 'mse', true, 0);
  });
});
