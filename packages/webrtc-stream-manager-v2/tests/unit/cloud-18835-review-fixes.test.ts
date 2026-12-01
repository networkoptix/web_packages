// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

/**
 * CLOUD-18835: regression tests for the review fixes of the green phase
 * (live reconnect, Low swap vs upgrade 301, terminal base vs RADASS, 301
 * classifier health, detector ownership of a new session, MSE stalls, stable
 * playback budget).
 *
 * The harness is a copy of cloud-18835-low-swap-and-terminal.test.ts.
 * C1: no test needs an open signaling socket. C2: no test answers an in-band offer.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mock PeerConnectionWrapper (copy of camera-connection.test.ts:9-173) ────
// Added: simulateStreamChange / setStoredStreamChange / streamChange / streamChangeCount.

const { mockState, MockPCW } = vi.hoisted(() => {
  const mockState = { instances: [] as any[] };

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
    private _streamChange: any = null;
    private _streamChangeCount = 0;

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

    /** First 301 detail of this wrapper, or null (contract 4.1). */
    get streamChange() {
      return this._streamChange;
    }

    /** Number of 301 messages this wrapper received (contract 4.1). */
    get streamChangeCount() {
      return this._streamChangeCount;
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
      this._emitter.dispatchEvent(new CustomEvent('timestamp', { detail }));
    }

    /** DC `status:301` (codec change). Every 301 is dispatched, so CC must dedupe (G1a/G2 send one per packet). */
    simulateStreamChange(detail: {
      stream: number;
      timestampMs?: number;
      deviceId?: string;
    }): void {
      if (this.disposed) return;
      this._streamChangeCount++;
      if (this._streamChange === null) this._streamChange = detail;
      this._emitter.dispatchEvent(new CustomEvent('streamchange', { detail }));
    }

    /** Store a 301 detail without an event (301 that arrived before CC subscribed). */
    setStoredStreamChange(detail: {
      stream: number;
      timestampMs?: number;
      deviceId?: string;
    }): void {
      this._streamChange = detail;
      this._streamChangeCount = Math.max(1, this._streamChangeCount);
    }

    simulateBuffer(data: ArrayBuffer): void {
      if (this.disposed) return;
      this._emitter.dispatchEvent(new CustomEvent('buffer', { detail: data }));
    }

    simulateTranscoding(detail: { video: boolean; audio?: boolean }): void {
      if (this.disposed) return;
      this._transcodingDetail = detail;
      this._emitter.dispatchEvent(new CustomEvent('transcoding', { detail }));
    }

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

    simulateDcOpen(): void {
      if (this.disposed) return;
      this._dataChannelOpen = true;
      this._emitter.dispatchEvent(new CustomEvent('dcopen'));
    }

    setStoredActiveStream(stream: MediaStream | null): void {
      this._activeStream = stream;
    }

    setDataChannelOpen(open: boolean): void {
      this._dataChannelOpen = open;
    }
  }

  return { mockState, MockPCW };
});

vi.mock('../../src/core/peer-connection', () => ({
  PeerConnectionWrapper: MockPCW,
}));

// ─── Mock MseRenderer (copy of camera-connection.test.ts:181-242) ────────────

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
        listener((evt as CustomEvent).detail);
      };
      this._emitter.addEventListener(event, handler);
      return () => this._emitter.removeEventListener(event, handler);
    }

    simulateStream(stream: MediaStream): void {
      this._emitter.dispatchEvent(new CustomEvent('stream', { detail: stream }));
    }

    simulateError(err: Error): void {
      this._emitter.dispatchEvent(new CustomEvent('error', { detail: err }));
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
  TargetStream,
} from '../../src/types';

// ─── Helpers ────────────────────────────────────────────────────────────────

type MockInstance = InstanceType<typeof MockPCW>;

/** ConnectionError.noMedia (contract 4.1). A string, so the test fails cleanly before the enum member exists. */
const NO_MEDIA = 'noMedia';

/** Chunk 1 (H264 primary) position. */
const CHUNK1_MS = 1_700_000_000_000;
/** Chunk 2 (H265 primary) position: the user clicks here (step 4). */
const CHUNK2_MS = CHUNK1_MS + 600_000;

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

function simulateUnmute(track: MediaStreamTrack): void {
  (track as unknown as { muted: boolean }).muted = false;
  track.dispatchEvent(new Event('unmute'));
}

/** Contract 4.4: the URL carries stream and positionMs so tests can read where a session opened. */
function urlConfig(): CameraConnectionConfig {
  return {
    connectionKey: 'sys1:cam1',
    signalingUrl: (stream, _delivery, _metadata, positionMs) =>
      `wss://example.com/webrtc?stream=${stream}&positionMs=${positionMs}`,
    availableStreams: [AvailableStreams.PRIMARY, AvailableStreams.SECONDARY],
    iceServers: [{ urls: 'stun:stun.example.com' }],
  };
}

function streamOf(pcw: MockInstance): number {
  return Number(new URL(pcw.signalingUrl).searchParams.get('stream'));
}

function positionOf(pcw: MockInstance): number {
  return Number(new URL(pcw.signalingUrl).searchParams.get('positionMs'));
}

/** All wrappers created for a stream index, in creation order. */
function wrappers(stream: AvailableStreams): MockInstance[] {
  return mockState.instances.filter((p) => streamOf(p) === stream);
}

function newest(): MockInstance {
  return mockState.instances[mockState.instances.length - 1];
}

interface VideoCounters {
  framesDecoded: number;
  packetsReceived: number;
}

/** Contract 4.4: a getStats Map with one inbound-rtp video report. */
function videoStats({ framesDecoded, packetsReceived }: VideoCounters): Map<string, any> {
  return new Map<string, any>([
    [
      'IT01V',
      {
        id: 'IT01V',
        type: 'inbound-rtp',
        kind: 'video',
        timestamp: Date.now(),
        framesDecoded,
        packetsReceived,
        bytesReceived: packetsReceived * 1_000,
        packetsLost: 0,
        jitter: 0,
      },
    ],
  ]);
}

/** Wire a wrapper's getStats to live counters that the test changes over time. */
function wireStats(pcw: MockInstance, counters: VideoCounters): VideoCounters {
  pcw.getStats.mockImplementation(() => Promise.resolve(videoStats(counters)));
  return counters;
}

/** Advance in 1 s poll steps; `each` runs before every step (grow counters, send timestamps). */
async function stepSeconds(seconds: number, each?: (i: number) => void): Promise<void> {
  for (let i = 0; i < seconds; i++) {
    each?.(i);
    await vi.advanceTimersByTimeAsync(1_000);
  }
}

/** Contract 4.4: connect the newest wrapper (ICE connected, then data channel open). */
async function connectNewest(): Promise<MockInstance> {
  await vi.advanceTimersByTimeAsync(0);
  const pcw = newest();
  pcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  pcw.simulateDcOpen();
  await vi.advanceTimersByTimeAsync(0);
  return pcw;
}

function terminalStateOf(cc: CameraConnection): unknown {
  return (cc as unknown as { terminalState?: unknown }).terminalState;
}

function reconnectOf(cc: CameraConnection): unknown {
  return (cc as unknown as { reconnect(): unknown }).reconnect();
}

/** Record the CC events this group asserts. `terminal` is a new event; subscribed through a cast. */
function recordEvents(cc: CameraConnection) {
  const errors: string[] = [];
  const terminals: any[] = [];
  const timestamps: any[] = [];
  let upgradeFailed = 0;
  cc.on('error', (e) => errors.push(e as string));
  (cc as unknown as { on(e: string, l: (d: unknown) => void): () => void }).on(
    'terminal',
    (d) => terminals.push(d),
  );
  cc.on('timestamp', (d) => timestamps.push(d));
  cc.on('upgradefailed', () => upgradeFailed++);
  return {
    errors,
    terminals,
    timestamps,
    get upgradeFailed() {
      return upgradeFailed;
    },
    noMediaCount: () => errors.filter((e) => e === NO_MEDIA).length,
  };
}

function visibleTracks(cc: CameraConnection): MediaStreamTrack[] {
  return cc.activeStream?.getVideoTracks() ?? [];
}

/**
 * Contract 4.4: archive, base (stream=1) and upgrade (stream=0) both connected
 * and painted, the upgrade visible. Base counters grow by default (healthy hidden base).
 */
async function setupArchiveUpgraded(
  initialPosition: number,
  extra: Partial<CameraConnectionConfig> = {},
  baseCounters: VideoCounters = { framesDecoded: 1, packetsReceived: 10 },
) {
  const cc = new CameraConnection({ ...urlConfig(), initialPosition, ...extra });
  const events = recordEvents(cc);
  const base = await connectNewest();
  const baseStats = wireStats(base, { ...baseCounters });
  const baseMedia = makeMockStream('base', true);
  base.simulateTrack(baseMedia.track, [baseMedia.stream]);
  simulateUnmute(baseMedia.track);
  await vi.advanceTimersByTimeAsync(0);

  cc.requestHighRes();
  const up = await connectNewest();
  const upStats = wireStats(up, { framesDecoded: 1, packetsReceived: 10 });
  const upMedia = makeMockStream('up', true);
  up.simulateTrack(upMedia.track, [upMedia.stream]);
  simulateUnmute(upMedia.track);
  await vi.advanceTimersByTimeAsync(0);

  return {
    cc,
    events,
    base,
    up,
    baseStats,
    upStats,
    baseTrack: baseMedia.track,
    upTrack: upMedia.track,
  };
}

/** Grow a counter set as a decoding, receiving PC does. */
function flow(c: VideoCounters, frames = true): void {
  c.packetsReceived += 30;
  if (frames) c.framesDecoded += 10;
}

/**
 * Visible base (not upgraded) in archive that never got a frame or a packet,
 * then a DC 301 on it: 301 `beforeFirstFrame` -> base terminal (CC-301-4, CC-TERM-3).
 */
async function setupVisibleBaseTerminal(initialPosition: number) {
  const cc = new CameraConnection({ ...urlConfig(), initialPosition });
  const events = recordEvents(cc);
  const base = await connectNewest();
  wireStats(base, { framesDecoded: 0, packetsReceived: 0 });
  const baseMedia = makeMockStream('base', true);
  base.simulateTrack(baseMedia.track, [baseMedia.stream]);
  await stepSeconds(2);
  base.simulateStreamChange({
    stream: AvailableStreams.SECONDARY,
    timestampMs: initialPosition + 40,
    deviceId: 'cam1',
  });
  await vi.advanceTimersByTimeAsync(0);
  return { cc, events, base, baseTrack: baseMedia.track };
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('CLOUD-18835 review fixes', () => {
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

  it('CLOUD-18835 RF-1 live upgraded reconnect rebuilds the base and the upgrade', async () => {
    // Given live, upgraded, both roles playing.
    const s = await setupArchiveUpgraded(0);
    await stepSeconds(3, () => {
      flow(s.baseStats);
      flow(s.upStats);
    });

    // When the live resume calls reconnect() for a fresh live handshake.
    const result = reconnectOf(s.cc);
    await vi.advanceTimersByTimeAsync(0);

    // Then both old sessions are disposed and one new session of each role opens.
    expect(result).toBe(true);
    expect(s.base.disposed).toBe(true);
    expect(s.up.disposed).toBe(true);
    expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);
    expect(wrappers(AvailableStreams.PRIMARY)).toHaveLength(2);
    expect(s.events.upgradeFailed).toBe(0);
  });

  it('CLOUD-18835 RF-2 an upgrade 301 while a Low switch waits for its base opens no stream=0 session', async () => {
    // Given archive, upgraded, the hidden base gets no packets, and the item goes to Low:
    // the base is rebuilt behind the upgrade frame.
    const s = await setupArchiveUpgraded(CHUNK1_MS);
    let lastTs = CHUNK1_MS;
    await stepSeconds(6, (i) => {
      flow(s.upStats);
      lastTs = CHUNK1_MS + (i + 1) * 1_000;
      s.up.simulateTimestamp({ timestampMs: lastTs, rtpTimestamp: (i + 1) * 90_000 });
    });
    s.cc.targetStream = TargetStream.LOW;
    await vi.advanceTimersByTimeAsync(0);
    expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);

    // When the upgrade gets a 301 before the rebuilt base paints.
    s.up.simulateStreamChange({ stream: AvailableStreams.PRIMARY, timestampMs: lastTs + 500, deviceId: 'cam1' });
    await vi.advanceTimersByTimeAsync(0);

    // Then no new stream=0 session opens and the last upgrade frame stays on screen.
    expect(wrappers(AvailableStreams.PRIMARY)).toHaveLength(1);
    expect(visibleTracks(s.cc)).toContain(s.upTrack);

    // When the rebuilt base connects and paints, Then Low shows and nothing opens High again.
    const nb = await connectNewest();
    wireStats(nb, { framesDecoded: 0, packetsReceived: 0 });
    const nbMedia = makeMockStream('base-rebuilt', true);
    nb.simulateTrack(nbMedia.track, [nbMedia.stream]);
    await vi.advanceTimersByTimeAsync(0);
    simulateUnmute(nbMedia.track);
    await stepSeconds(10);
    expect(visibleTracks(s.cc)).toEqual([nbMedia.track]);
    expect(s.cc.isHighRes).toBe(false);
    expect(wrappers(AvailableStreams.PRIMARY)).toHaveLength(1);
  });

  it('CLOUD-18835 RF-3 requestHighRes after a visible base goes terminal opens nothing', async () => {
    // Given a visible base that went terminal (301 before its first frame).
    const { cc, events } = await setupVisibleBaseTerminal(CHUNK2_MS);
    expect(terminalStateOf(cc)).not.toBeNull();
    const before = mockState.instances.length;

    // When the RADASS tick calls requestHighRes() once per second for 30 s.
    await stepSeconds(30, () => cc.requestHighRes());

    // Then no session opens, each request is reported failed, and the terminal state stays.
    expect(mockState.instances).toHaveLength(before);
    expect(events.upgradeFailed).toBeGreaterThan(0);
    expect(cc.isHighRes).toBe(false);
    expect(cc.state).toBe(PeerState.failed);
    expect(terminalStateOf(cc)).not.toBeNull();
  });

  it('CLOUD-18835 RF-4 a base 301 after packets is afterFrames although its track is muted', async () => {
    // Given archive, visible base that got packets and frames; its track is muted when the 301 comes.
    const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS });
    const events = recordEvents(cc);
    const base = await connectNewest();
    const stats = wireStats(base, { framesDecoded: 0, packetsReceived: 0 });
    const media = makeMockStream('base', true);
    base.simulateTrack(media.track, [media.stream]);
    await stepSeconds(3, () => flow(stats));

    // When the 301 comes.
    const changeMs = CHUNK1_MS + 2_000;
    base.simulateStreamChange({ stream: AvailableStreams.SECONDARY, timestampMs: changeMs, deviceId: 'cam1' });
    await vi.advanceTimersByTimeAsync(0);

    // Then the base is rebuilt past the codec change, with no terminal state.
    const bases = wrappers(AvailableStreams.SECONDARY);
    expect(bases).toHaveLength(2);
    expect(positionOf(bases[1])).toBe(changeMs + 1);
    expect(events.terminals).toEqual([]);
    expect(events.noMediaCount()).toBe(0);
  });

  it('CLOUD-18835 RF-5 the detector owns a rebuilt base before its first sample and with no RTP', async () => {
    // Given archive, a visible base that is rebuilt by reconnect().
    const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS });
    await connectNewest();
    reconnectOf(cc);

    // When the rebuilt base connects (not sampled yet), Then the detector owns it.
    const nb = await connectNewest();
    const media = makeMockStream('base-rebuilt', true);
    nb.simulateTrack(media.track, [media.stream]);
    await vi.advanceTimersByTimeAsync(0);
    expect(cc.noMediaDetectorActive()).toBe(true);

    // When it is sampled with no inbound-rtp report (no packet yet), Then the detector still owns it.
    await stepSeconds(2);
    expect(cc.mediaHealth.base?.decodeCounter).toBe('noReport');
    expect(cc.noMediaDetectorActive()).toBe(true);
  });

  it('CLOUD-18835 RF-6 MSE base stalls are rebuilt with no stall budget', async () => {
    // Given archive over MSE, visible base connected.
    const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS, needsMse: true });
    const events = recordEvents(cc);
    await connectNewest();

    // When the stale-stream recovery calls reconnect() three times at one position.
    for (let i = 0; i < 3; i++) {
      expect(reconnectOf(cc)).toBe(true);
      await connectNewest();
    }

    // Then each stall is rebuilt and the camera never goes terminal.
    expect(wrappers(AvailableStreams.PRIMARY).length + wrappers(AvailableStreams.SECONDARY).length).toBe(4);
    expect(events.terminals).toEqual([]);
    expect(events.noMediaCount()).toBe(0);
    expect(terminalStateOf(cc)).toBeNull();
  });

  it('CLOUD-18835 RF-7 codec-change rebuilds that play do not reach the role failure cap', async () => {
    // Given archive, visible base that plays and sends DC timestamps.
    const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS });
    const events = recordEvents(cc);
    let pcw = await connectNewest();
    let stats = wireStats(pcw, { framesDecoded: 0, packetsReceived: 0 });
    let media = makeMockStream('base-0', false);
    pcw.simulateTrack(media.track, [media.stream]);
    let ts = CHUNK1_MS;

    // When the codec changes 7 times, once a minute, and every rebuild plays through.
    for (let change = 1; change <= 7; change++) {
      await stepSeconds(60, () => {
        flow(stats);
        ts += 1_000;
        pcw.simulateTimestamp({ timestampMs: ts, rtpTimestamp: (ts - CHUNK1_MS) * 90 });
      });
      pcw.simulateStreamChange({ stream: AvailableStreams.SECONDARY, timestampMs: ts, deviceId: 'cam1' });
      pcw = await connectNewest();
      stats = wireStats(pcw, { framesDecoded: 0, packetsReceived: 0 });
      media = makeMockStream(`base-${change}`, false);
      pcw.simulateTrack(media.track, [media.stream]);
    }

    // Then every change got its rebuild and the base never went terminal.
    expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(8);
    expect(events.terminals).toEqual([]);
    expect(events.noMediaCount()).toBe(0);
    expect(terminalStateOf(cc)).toBeNull();
  });
});
