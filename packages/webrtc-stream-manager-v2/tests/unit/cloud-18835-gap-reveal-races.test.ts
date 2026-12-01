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

    /** Test-only (GAP-A): a late DC timestamp, dispatched even after dispose. */
    forceTimestamp(detail: { timestampMs: number; rtpTimestamp: number }): void {
      this._emitter.dispatchEvent(new CustomEvent('timestamp', { detail }));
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

// ─── CLOUD-18835 GAP-A helpers ──────────────────────────────────────────────
//
// GAP-A (completeness critic) of claudedocs/CLOUD-18835/01-red-test-matrix.md:
// CC timestamps after a reveal, Info stream index, Low switch or seek while a
// 301 rebuild is in flight, 301 while paused, mixed-kind bound, repeated
// automatic High. Harness copied from cloud-18835-status301-role-rebuild.test.ts.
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


// ─── GAP-A local helpers ────────────────────────────────────────────────────

interface Counters {
  framesDecoded: number;
  packetsReceived: number;
}

/** getStats reads live counters that the test changes over time. */
function wireCounters(pcw: MockInstance, c: Counters): Counters {
  pcw.getStats.mockImplementation(async () => videoStats(c));
  return c;
}

/** A decoding PC: packets and (by default) frames grow. */
function grow(c: Counters, frames = true): void {
  c.packetsReceived += 30;
  if (frames) c.framesDecoded += 10;
}

/** Packets grow on every getStats() call, framesDecoded stays 0 (no presented frame). */
function packetsOnly(pcw: MockInstance): void {
  let packets = 0;
  pcw.getStats.mockImplementation(async () => {
    packets += 30;
    return videoStats({ framesDecoded: 0, packetsReceived: packets });
  });
}

/** Advance in 1 s steps; `each` runs before every step. */
async function stepSeconds(seconds: number, each?: (i: number) => void | Promise<void>): Promise<void> {
  for (let i = 0; i < seconds; i++) {
    await each?.(i);
    await vi.advanceTimersByTimeAsync(1_000);
  }
}

/** Wrappers of a stream that are not disposed. */
function alive(stream: number): MockInstance[] {
  return mockState.instances.filter((p: MockInstance) => !p.disposed && urlOf(p).stream === stream);
}

/** Connect one specific wrapper (ICE connected). Robust to wrappers the fix may open in another order. */
async function connectPcw(pcw: MockInstance): Promise<MockInstance> {
  pcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  return pcw;
}

function visibleTracks(cc: CameraConnection): MediaStreamTrack[] {
  return cc.activeStream?.getVideoTracks() ?? [];
}

function terminalStateOf(cc: CameraConnection): unknown {
  return (cc as unknown as { terminalState?: unknown }).terminalState ?? null;
}

/** Record the CC events GAP-A asserts. New events are subscribed through a cast (matrix 4.2). */
function record(cc: CameraConnection) {
  const timestamps: number[] = [];
  const terminals: any[] = [];
  const nomedia: any[] = [];
  let upgradeFailed = 0;
  const anyCc = cc as unknown as { on(e: string, l: (d: any) => void): () => void };
  cc.on('timestamp', (d) => timestamps.push(d.timestampMs as number));
  anyCc.on('terminal', (d) => terminals.push(d));
  anyCc.on('nomedia', (d) => nomedia.push(d));
  cc.on('upgradefailed', () => upgradeFailed++);
  return {
    timestamps,
    terminals,
    nomedia,
    get upgradeFailed() {
      return upgradeFailed;
    },
  };
}

/**
 * Upgraded archive at T0. The hidden base decoded for 2 s, then its counters stay
 * flat for 6 s while the upgrade plays and sends DC timestamps. Then the item goes
 * to Low. The base connected more than 3 s ago and got no packet in the last 3 s,
 * so it is unfit (L-3): the fix keeps the upgrade frame and rebuilds the base once.
 */
async function setupUnfitBaseLowSwitch() {
  const start = mockState.instances.length;
  const cc = new CameraConnection(urlConfig({ initialPosition: T0 }));
  await vi.advanceTimersByTimeAsync(0);
  const basePcw = getMock(start);
  basePcw.simulateStateChange(PeerState.connected);
  await vi.advanceTimersByTimeAsync(0);
  const baseC = wireCounters(basePcw, { framesDecoded: 0, packetsReceived: 0 });
  const base = makeMockStream('base', true);
  basePcw.simulateDcOpen();
  basePcw.simulateTrack(base.track, [base.stream]);
  simulateUnmute(base.track);
  await stepSeconds(2, () => grow(baseC));

  cc.requestHighRes();
  await vi.advanceTimersByTimeAsync(0);
  const upPcw = await connectNewest();
  const upC = wireCounters(upPcw, { framesDecoded: 1, packetsReceived: 10 });
  const high = makeMockStream('high', true);
  upPcw.simulateDcOpen();
  upPcw.simulateTrack(high.track, [high.stream]);
  simulateUnmute(high.track);
  await vi.advanceTimersByTimeAsync(0);
  expect(cc.isHighRes).toBe(true);

  let lastTs = T0;
  await stepSeconds(6, (i) => {
    grow(upC);
    lastTs = T0 + (i + 1) * 1_000;
    upPcw.simulateTimestamp({ timestampMs: lastTs, rtpTimestamp: (i + 1) * 90_000 });
  });
  const before = mockState.instances.length;
  cc.targetStream = TargetStream.LOW;
  await settle();
  return { cc, basePcw, base, upPcw, high, lastTs, before };
}

/** G2 (R-19): upgrade 301 after frames; the rebuilt upgrade gets 301 before its first frame. */
async function g2UpgradeTerminal() {
  const ctx = await setupArchiveUpgraded(T0);
  const T = T0 + 600_000;
  ctx.cc.updatePosition(T);
  const start = mockState.instances.length;
  ctx.upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T });
  await settle();
  const rebuilt = wrappersFrom(start, PRIMARY);
  expect(rebuilt, 'precondition R-1: one stream=0 rebuild').toHaveLength(1);
  const u2 = await connectPcw(rebuilt[0]);
  silentTrack(u2, 'high-2');
  await settle(500);
  u2.simulateStreamChange({ stream: PRIMARY, timestampMs: T });
  await settle();
  return { ...ctx, T, u2 };
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('CLOUD-18835 GAP-A: reveal timestamps, stream index, races during a 301 rebuild', () => {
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

  // ── GR-1 ──────────────────────────────────────────────────────────────

  it('CLOUD-18835 GR-1 after a 301 reveal the CC timestamp event follows the base, not the old upgrade', async () => {
    // Given: upgraded archive, both PCs painted (G3 9.3: the marker must follow base frames).
    const { cc, basePcw, upPcw, base } = await setupArchiveUpgraded(T0);
    const ev = record(cc);
    const X = T0 + 5_000;
    const before = mockState.instances.length;

    // When: the upgrade DC sends 301 after frames; the base is revealed (R-2 path).
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: X });
    await settle();
    expect(visibleTracks(cc), 'precondition R-2: base revealed').toEqual([base.track]);
    const rebuilt = wrappersFrom(before, PRIMARY);
    expect(rebuilt, 'precondition R-1: one stream=0 rebuild').toHaveLength(1);
    ev.timestamps.length = 0;

    // When: the base sends DC timestamps, and the disposed old upgrade sends late ones.
    basePcw.simulateTimestamp({ timestampMs: X + 100, rtpTimestamp: 10 });
    upPcw.forceTimestamp({ timestampMs: X - 300, rtpTimestamp: 11 });
    basePcw.simulateTimestamp({ timestampMs: X + 140, rtpTimestamp: 12 });

    // Then: only the base timestamps are emitted.
    expect(ev.timestamps).toEqual([X + 100, X + 140]);

    // When: the new upgrade connects but has not painted yet (no track yet).
    const u2 = await connectPcw(rebuilt[0]);
    u2.simulateDcOpen();
    await settle();
    ev.timestamps.length = 0;
    basePcw.simulateTimestamp({ timestampMs: X + 400, rtpTimestamp: 13 });
    upPcw.forceTimestamp({ timestampMs: X - 200, rtpTimestamp: 14 });

    // Then: the base still drives the CC timestamp event.
    expect(ev.timestamps).toEqual([X + 400]);

    // When: the new upgrade paints and sends timestamps. 1 s lets a stats-based
    // first-frame check run once, so a fix that activates on a decoded frame passes too.
    paint(u2, 'high-2');
    await settle(1_000);
    ev.timestamps.length = 0;
    u2.simulateTimestamp({ timestampMs: X + 600, rtpTimestamp: 15 });
    basePcw.simulateTimestamp({ timestampMs: X + 610, rtpTimestamp: 16 });

    // Then: the painted upgrade (now on screen) drives it; the hidden base does not.
    expect(ev.timestamps).toEqual([X + 600]);
  });

  // ── GR-2 ──────────────────────────────────────────────────────────────

  it('CLOUD-18835 GR-2 after the deferred Low swap the CC timestamp event follows the rebuilt base only', async () => {
    // Given: unfit base at the Low switch (L-3), its rebuild in flight.
    const s = await setupUnfitBaseLowSwitch();
    const ev = record(s.cc);
    const rebuilt = wrappersFrom(s.before, SECONDARY);
    expect(rebuilt, 'precondition L-3: one base rebuild').toHaveLength(1);

    // When: the rebuilt base connects and presents its first frame (L-4).
    const nb = await connectPcw(rebuilt[0]);
    const nbC = wireCounters(nb, { framesDecoded: 0, packetsReceived: 0 });
    const nbMedia = makeMockStream('base-2', true);
    nb.simulateDcOpen();
    nb.simulateTrack(nbMedia.track, [nbMedia.stream]);
    await vi.advanceTimersByTimeAsync(0);
    grow(nbC);
    simulateUnmute(nbMedia.track);
    await vi.advanceTimersByTimeAsync(0);
    expect(visibleTracks(s.cc), 'precondition L-4: swap done').toEqual([nbMedia.track]);
    expect(s.upPcw.disposed).toBe(true);
    ev.timestamps.length = 0;

    // When: the rebuilt base, the disposed upgrade and the old unfit base all send timestamps.
    const open = urlOf(nb).positionMs;
    nb.simulateTimestamp({ timestampMs: open + 40, rtpTimestamp: 3_600 });
    s.upPcw.forceTimestamp({ timestampMs: s.lastTs + 1_000, rtpTimestamp: 7_200 });
    s.basePcw.forceTimestamp({ timestampMs: s.lastTs + 2_000, rtpTimestamp: 9_000 });
    nb.simulateTimestamp({ timestampMs: open + 80, rtpTimestamp: 7_200 });

    // Then: only the rebuilt base timestamps are emitted.
    expect(ev.timestamps).toEqual([open + 40, open + 80]);
  });

  // ── GR-3 ──────────────────────────────────────────────────────────────

  it('CLOUD-18835 GR-3 activeStreamIndex follows the track on screen during and after the deferred Low swap', async () => {
    // Given / When: unfit base at the Low switch; the upgrade frame is kept, base rebuild in flight.
    const s = await setupUnfitBaseLowSwitch();

    // Then: the Info panel stream (RG4, CLOUD-17972) is still the upgrade.
    expect(visibleTracks(s.cc), 'precondition L-3: upgrade frame kept').toContain(s.high.track);
    expect(s.cc.activeStreamIndex).toBe(PRIMARY);

    // When: the rebuilt base paints and the swap completes.
    const rebuilt = wrappersFrom(s.before, SECONDARY);
    expect(rebuilt, 'precondition L-3: one base rebuild').toHaveLength(1);
    const nb = await connectPcw(rebuilt[0]);
    const nbMedia = paint(nb, 'base-2');
    await settle(1_000);

    // Then: SECONDARY.
    expect(visibleTracks(s.cc), 'precondition L-4: swap done').toEqual([nbMedia.track]);
    expect(s.cc.activeStreamIndex).toBe(SECONDARY);
  });

  it('CLOUD-18835 GR-3 activeStreamIndex is SECONDARY after a 301 reveal and PRIMARY once the rebuilt upgrade paints', async () => {
    // Given: upgraded archive, both PCs painted.
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    expect(cc.activeStreamIndex).toBe(PRIMARY);
    const before = mockState.instances.length;

    // When: upgrade 301 after frames (R-2 reveal).
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 + 5_000 });
    await settle();

    // Then: the base plays, so the index is SECONDARY.
    expect(cc.activeStreamIndex).toBe(SECONDARY);

    // When: the rebuilt upgrade connects, delivers its track and paints.
    // Review note: the index while the rebuilt track is still muted is NOT asserted.
    // Today the upgrade becomes active on its 'track' event (00-analysis section 6,
    // ACT), for every upgrade, and the minimal fix set does not change ACT.
    const rebuilt = wrappersFrom(before, PRIMARY);
    expect(rebuilt, 'precondition R-1: one stream=0 rebuild').toHaveLength(1);
    const u2 = await connectPcw(rebuilt[0]);
    const media = silentTrack(u2, 'high-2');
    await settle();
    feedFrames(u2);
    simulateUnmute(media.track);
    await settle(1_000);

    // Then: PRIMARY.
    expect(visibleTracks(cc)).toEqual([media.track]);
    expect(cc.activeStreamIndex).toBe(PRIMARY);
  });

  // ── GR-4 ──────────────────────────────────────────────────────────────

  async function lowDuringUpgradeRebuild(phase: 'beforeConnect' | 'beforeFirstFrame') {
    // Given: upgraded archive; upgrade 301 after frames -> one stream=0 rebuild in flight.
    const { cc, upPcw, base } = await setupArchiveUpgraded(T0);
    const ev = record(cc);
    const before = mockState.instances.length;
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 + 5_000 });
    await settle();
    const inflight = wrappersFrom(before, PRIMARY);
    expect(inflight, 'precondition R-1: one stream=0 rebuild').toHaveLength(1);
    const u2 = inflight[0];
    if (phase === 'beforeFirstFrame') {
      // The new wrapper connects and delivers a track, but no frame.
      await connectPcw(u2);
      silentTrack(u2, 'high-2');
      await settle();
    } else {
      expect(u2.state).toBe('connecting');
    }

    // When: the user forces Low (CLOUD-17948).
    cc.targetStream = TargetStream.LOW;
    await settle();

    // Then: the in-flight stream=0 wrapper is disposed.
    expect(u2.disposed).toBe(true);
    // A late connect of the disposed wrapper changes nothing (MockPCW drops it).
    u2.simulateStateChange(PeerState.connected);
    await settle(30_000);

    // Then: no stream=0 wrapper alive 30 s later; base visible; no terminal, no failed.
    expect(alive(PRIMARY)).toHaveLength(0);
    expect(cc.isHighRes).toBe(false);
    expect(visibleTracks(cc)).toEqual([base.track]);
    expect(ev.upgradeFailed).toBeLessThanOrEqual(1);
    expect(terminalStateOf(cc)).toBeNull();
    expect(cc.state).not.toBe(PeerState.failed);
  }

  it('CLOUD-18835 GR-4 forced Low before the 301-rebuilt upgrade connects cancels it', async () => {
    await lowDuringUpgradeRebuild('beforeConnect');
  });

  it('CLOUD-18835 GR-4 forced Low after the 301-rebuilt upgrade connects but before its first frame cancels it', async () => {
    await lowDuringUpgradeRebuild('beforeFirstFrame');
  });

  // ── GR-5 ──────────────────────────────────────────────────────────────

  it('CLOUD-18835 GR-5 a user seek during the 301 rebuild handshake is not blocked by the resync floor', async () => {
    // Given: upgraded archive, the upgrade played up to near X.
    const { cc, upPcw } = await setupArchiveUpgraded(T0);
    const X = T0 + 5_000;
    upPcw.simulateTimestamp({ timestampMs: X - 500, rtpTimestamp: 2 });
    const before = mockState.instances.length;

    // When: 301 at X -> a stream=0 rebuild opens above X (in flight, ICE not connected).
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: X });
    await settle();
    const fresh = wrappersFrom(before, PRIMARY);
    expect(fresh, 'precondition R-1: one stream=0 rebuild').toHaveLength(1);
    expect(fresh[0].state).toBe('connecting');

    // When: the user seeks backward to T' below that open position, during the handshake.
    const Tp = T0 + 1_000;
    (cc as unknown as { updatePosition(p: number, o: string): void }).updatePosition(Tp, 'user');
    await settle();

    // And: the (one) live stream=0 PC connects and its data channel opens.
    const live = alive(PRIMARY);
    expect(live).toHaveLength(1);
    const pcw = live[0];
    if (pcw.state !== PeerState.connected) {
      pcw.simulateStateChange(PeerState.connected);
      await settle(0);
    }
    pcw.simulateDcOpen();
    await settle();

    // Then: it resumes at T' (URL positionMs, or T' is the last DC seek).
    const seeks = seeksOf(pcw);
    const atTp = urlOf(pcw).positionMs === Tp || seeks[seeks.length - 1] === Tp;
    expect(
      atTp,
      `expected resume at ${Tp}: url positionMs=${urlOf(pcw).positionMs} seeks=${JSON.stringify(seeks)}`,
    ).toBe(true);
  });

  // ── GR-6 ──────────────────────────────────────────────────────────────

  it('CLOUD-18835 GR-6 a 301 while paused plays nothing and gives exactly one rebuild at T on resume', async () => {
    // Given: upgraded archive, user seek to T, then the user pauses.
    const { cc, upPcw, basePcw } = await setupArchiveUpgraded(T0);
    const ev = record(cc);
    const T = T0 + 600_000;
    cc.updatePosition(T);
    await settle();
    cc.sendPause();
    await settle();
    basePcw.sendResume.mockClear();
    const before = mockState.instances.length;

    // When: the upgrade DC sends 301 after frames (older timestampMs, seek wins).
    upPcw.simulateStreamChange({ stream: PRIMARY, timestampMs: T0 + 3_000 });
    await settle();

    // And: every wrapper made while paused connects and opens its data channel.
    const handled = new Set<MockInstance>();
    const pausedMedia = new Map<MockInstance, MediaStreamTrack>();
    const connectPausedWrappers = async () => {
      for (const p of wrappersFrom(before)) {
        if (handled.has(p) || p.disposed) continue;
        handled.add(p);
        p.simulateStateChange(PeerState.connected);
        await vi.advanceTimersByTimeAsync(0);
        p.sendPause.mockClear();
        p.simulateDcOpen();
        // Paused: the track arrives muted (a paused PC sends no frame).
        pausedMedia.set(p, silentTrack(p, `paused-${handled.size}`).track);
        await vi.advanceTimersByTimeAsync(0);
        // Then: it is paused at or after dcopen.
        expect(p.sendPause, 'a wrapper made while paused gets sendPause at dcopen').toHaveBeenCalled();
      }
    };
    await connectPausedWrappers();
    await stepSeconds(30, connectPausedWrappers);

    // Then: no PC was resumed while paused, and no nomedia fired.
    for (const p of handled) expect(p.sendResume).not.toHaveBeenCalled();
    expect(basePcw.sendResume).not.toHaveBeenCalled();
    expect(ev.nomedia).toEqual([]);

    // When: the user resumes. A wrapper made while paused now paints; any new
    // wrapper (rebuild deferred to the resume) connects and paints.
    cc.sendResume();
    await vi.advanceTimersByTimeAsync(0);
    for (const [p, track] of pausedMedia) {
      if (p.disposed) continue;
      feedFrames(p);
      simulateUnmute(track);
    }
    await settle();
    await stepSeconds(5, async () => {
      for (const p of wrappersFrom(before)) {
        if (p.disposed || handled.has(p)) continue;
        handled.add(p);
        p.simulateStateChange(PeerState.connected);
        await vi.advanceTimersByTimeAsync(0);
        paint(p, `resumed-${handled.size}`);
      }
    });

    // Then: exactly one alive stream=0 wrapper, opened at T, and only one rebuild in total.
    const zero = alive(PRIMARY);
    expect(zero).toHaveLength(1);
    expect(zero[0]).not.toBe(upPcw);
    expect(urlOf(zero[0]).positionMs).toBe(T);
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(1);
  });

  // ── GR-7 ──────────────────────────────────────────────────────────────

  it('CLOUD-18835 GR-7 codecChange then noFirstFrame on one role in one span ends terminal within 3 stream=1 wrappers', async () => {
    // Given: archive, visible base painted (not upgraded).
    const { cc, basePcw } = await setupBaseArchive(T0);
    const ev = record(cc);
    const before = mockState.instances.length;
    const X = T0 + 5_000;

    // Every new stream=1 wrapper connects, opens its DC and gets packets but no frames.
    const handled = new Set<MockInstance>([basePcw]);
    const driveNewBases = async () => {
      for (const p of mockState.instances as MockInstance[]) {
        if (handled.has(p) || p.disposed || urlOf(p).stream !== SECONDARY) continue;
        handled.add(p);
        p.simulateStateChange(PeerState.connected);
        await vi.advanceTimersByTimeAsync(0);
        packetsOnly(p);
        const media = makeMockStream(`packets-only-${handled.size}`, true);
        p.simulateDcOpen();
        p.simulateTrack(media.track, [media.stream]);
        await vi.advanceTimersByTimeAsync(0);
      }
    };

    // When: the visible base gets 301 after frames -> rebuild; the rebuild decodes nothing.
    basePcw.simulateStreamChange({ stream: SECONDARY, timestampMs: X });
    await settle();
    expect(wrappersFrom(before, SECONDARY), 'precondition R-4: one base rebuild').toHaveLength(1);
    await stepSeconds(120, driveNewBases);

    // Then: terminal for the base, state failed, at most 3 stream=1 wrappers in the span.
    expect(ev.terminals.filter((t) => t !== null)).toContainEqual(expect.objectContaining({ role: 'base' }));
    expect(terminalStateOf(cc)).toEqual(expect.objectContaining({ role: 'base' }));
    expect(cc.state).toBe(PeerState.failed);
    const allBases = mockState.instances.filter((p: MockInstance) => urlOf(p).stream === SECONDARY);
    expect(allBases.length).toBeLessThanOrEqual(3);

    // And: no new wrapper in the next 120 s.
    const count = mockState.instances.length;
    await stepSeconds(120, driveNewBases);
    expect(mockState.instances).toHaveLength(count);
  });

  // ── GR-8 ──────────────────────────────────────────────────────────────

  it('CLOUD-18835 GR-8 RADASS requestHighRes every second for 60 s after a G2 upgrade terminal opens nothing', async () => {
    // Given: R-19 end state (G2: the rebuilt upgrade got 301 before its first frame).
    // The base gets no DC timestamps here, so the position stays inside the span.
    const { cc, base } = await g2UpgradeTerminal();
    await settle(1_000);
    const ev = record(cc);
    const before = mockState.instances.length;

    // When: the RADASS tick calls requestHighRes() once per second for 60 s (CLOUD-18725).
    await stepSeconds(60, () => cc.requestHighRes());

    // Then: no new stream=0 wrapper, the base stays visible and connected, no new terminal event.
    expect(wrappersFrom(before, PRIMARY)).toHaveLength(0);
    expect(cc.isHighRes).toBe(false);
    expect(visibleTracks(cc)).toEqual([base.track]);
    expect(cc.state).toBe(PeerState.connected);
    expect(ev.terminals).toEqual([]);
  });
});
