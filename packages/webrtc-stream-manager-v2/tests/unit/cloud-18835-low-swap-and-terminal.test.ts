// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

/**
 * CLOUD-18835 group G5: Low swap base health check, terminal state, per-role
 * reconnect, and the ticket scenario per server line.
 *
 * Matrix: claudedocs/CLOUD-18835/01-red-test-matrix.md section 2.7 (L, T, REC, SC).
 * Contracts: same file, section 4 (names used here exactly).
 *
 * Constraints kept by every test:
 * - C1: the signaling WebSocket is closed at ICE connected. No test here needs an
 *   open socket; the only server-to-client signal after connect is the
 *   data-channel `status:301`, which the MockPCW emits as `streamchange`.
 * - C2: no test answers an in-band SDP offer.
 *
 * Server-line simulation (C3):
 * - G1a / G2: `status:301` right after the first wrong-codec packet.
 * - G3: `status:301` after 10 000 ms with no timestamps and no frames.
 * - RC2: a rebuilt `stream=1` gets `status:301` before any frame.
 *
 * Today = baseline 0334264985. "red" tests fail on an assertion today;
 * "guard" tests pass today; "blocked-on-server" tests are skipped (C4).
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
/** BASE_FIT_PACKET_WINDOW_MS (contract 4.1). */
const BASE_FIT_PACKET_WINDOW_MS = 3_000;

/** Chunk 1 (H264 primary) position. */
const CHUNK1_MS = 1_700_000_000_000;
/** Chunk 2 (H265 primary) position: the user clicks here (step 4). */
const CHUNK2_MS = CHUNK1_MS + 600_000;

function getMock(index: number): MockInstance {
  const inst = mockState.instances[index];
  if (!inst) {
    throw new Error(
      `No MockPCW at index ${index} (have ${mockState.instances.length})`,
    );
  }
  return inst;
}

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

function simulateTrackEnded(track: MediaStreamTrack): void {
  (track as unknown as { readyState: MediaStreamTrackState }).readyState =
    'ended';
  track.dispatchEvent(new Event('ended'));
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

function updatePosition(cc: CameraConnection, positionMs: number, origin: 'user' | 'resync'): void {
  (cc as unknown as { updatePosition(p: number, o: string): void }).updatePosition(positionMs, origin);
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

/** Upgrade visible and painted; the hidden base never got a frame or a packet. */
async function setupUpgradedWithSilentBase(initialPosition: number) {
  const cc = new CameraConnection({ ...urlConfig(), initialPosition });
  const events = recordEvents(cc);
  const base = await connectNewest();
  const baseStats = wireStats(base, { framesDecoded: 0, packetsReceived: 0 });
  const baseMedia = makeMockStream('base', true);
  base.simulateTrack(baseMedia.track, [baseMedia.stream]);
  await vi.advanceTimersByTimeAsync(0);

  cc.requestHighRes();
  const up = await connectNewest();
  const upStats = wireStats(up, { framesDecoded: 1, packetsReceived: 10 });
  const upMedia = makeMockStream('up', true);
  up.simulateTrack(upMedia.track, [upMedia.stream]);
  simulateUnmute(upMedia.track);
  await vi.advanceTimersByTimeAsync(0);
  return { cc, events, base, up, baseStats, upStats, baseTrack: baseMedia.track, upTrack: upMedia.track };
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

describe('CLOUD-18835 G5: Low swap base health, terminal state, per-role reconnect, ticket scenario', () => {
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

  // ── L: Low swap base health check (CC-LOW-1..4) ──────────────────────

  describe('L: Low swap', () => {
    it('CLOUD-18835 L-1 fit base is revealed at once (guard)', async () => {
      // Given archive, upgraded, and the hidden base receives RTP every second for 5 s.
      const s = await setupArchiveUpgraded(CHUNK1_MS);
      await stepSeconds(5, () => flow(s.baseStats));
      const baseCount = wrappers(AvailableStreams.SECONDARY).length;

      // When the item goes to Low.
      s.cc.releaseHighRes();
      await vi.advanceTimersByTimeAsync(0);

      // Then the base shows at once, the upgrade is disposed, no new stream=1 opens.
      expect(visibleTracks(s.cc)).toEqual([s.baseTrack]);
      expect(s.cc.isHighRes).toBe(false);
      expect(s.up.disposed).toBe(true);
      expect(s.base.disposed).toBe(false);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(baseCount);
    });

    it('CLOUD-18835 L-2 base connected less than 3000 ms ago counts as fit (guard)', async () => {
      // Given a base that connected under BASE_FIT_PACKET_WINDOW_MS ago and has received no packet at all
      // (counters 0 from the first sample), so only the connect-age rule can make it fit.
      const s = await setupArchiveUpgraded(CHUNK1_MS, {}, { framesDecoded: 0, packetsReceived: 0 });
      await vi.advanceTimersByTimeAsync(BASE_FIT_PACKET_WINDOW_MS - 1_500);

      // When the item goes to Low.
      s.cc.releaseHighRes();
      await vi.advanceTimersByTimeAsync(0);

      // Then same result as L-1.
      expect(visibleTracks(s.cc)).toEqual([s.baseTrack]);
      expect(s.cc.isHighRes).toBe(false);
      expect(s.up.disposed).toBe(true);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(1);
    });

    /** Given an upgraded archive whose hidden base stopped receiving packets more than 3 s ago; Low requested. */
    async function setupUnfitBaseAtLowSwitch() {
      const s = await setupArchiveUpgraded(CHUNK1_MS);
      // The base packet counter is flat from now on; the upgrade plays and sends timestamps.
      let lastTs = CHUNK1_MS;
      await stepSeconds(6, (i) => {
        flow(s.upStats);
        lastTs = CHUNK1_MS + (i + 1) * 1_000;
        s.up.simulateTimestamp({ timestampMs: lastTs, rtpTimestamp: (i + 1) * 90_000 });
      });
      s.cc.targetStream = TargetStream.LOW;
      await vi.advanceTimersByTimeAsync(0);
      return { ...s, lastTs };
    }

    it('CLOUD-18835 L-3 unfit base keeps the last frame and rebuilds once', async () => {
      // Given / When: see setupUnfitBaseAtLowSwitch.
      const s = await setupUnfitBaseAtLowSwitch();

      // Then the last upgrade frame stays on screen (no swap onto the dead base track, no black).
      expect(visibleTracks(s.cc)).toContain(s.upTrack);
      // And exactly one new stream=1 session opens at the archive position.
      const bases = wrappers(AvailableStreams.SECONDARY);
      expect(bases).toHaveLength(2);
      const pos = positionOf(bases[1]);
      expect(pos).toBeGreaterThanOrEqual(CHUNK1_MS);
      expect(pos).toBeLessThanOrEqual(s.lastTs + 1_000);
    });

    it('CLOUD-18835 L-4 swap completes on the rebuilt base first frame', async () => {
      // Given an unfit base at the Low switch and its rebuild in flight.
      const s = await setupUnfitBaseAtLowSwitch();
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);

      // When the rebuilt base connects and its track presents a first frame.
      const nb = await connectNewest();
      wireStats(nb, { framesDecoded: 0, packetsReceived: 0 });
      const nbMedia = makeMockStream('base-rebuilt', true);
      nb.simulateTrack(nbMedia.track, [nbMedia.stream]);
      await vi.advanceTimersByTimeAsync(0);
      simulateUnmute(nbMedia.track);
      await vi.advanceTimersByTimeAsync(0);

      // Then only the rebuilt base track is visible and the upgrade is disposed.
      expect(visibleTracks(s.cc)).toEqual([nbMedia.track]);
      expect(s.cc.isHighRes).toBe(false);
      expect(s.up.disposed).toBe(true);
    });

    it('CLOUD-18835 L-5 no second base rebuild while one is in flight', async () => {
      // Given an unfit base at the Low switch and its rebuild in flight (not connected yet).
      const s = await setupUnfitBaseAtLowSwitch();

      // When a second Low request comes (RADASS downgrade tick).
      s.cc.releaseHighRes();
      await vi.advanceTimersByTimeAsync(0);
      s.cc.releaseHighRes();
      await vi.advanceTimersByTimeAsync(0);

      // Then there is still exactly one new stream=1 wrapper.
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);
    });

    it('CLOUD-18835 L-6 silent rebuilt base ends terminal', async () => {
      // Given an unfit base at the Low switch; its rebuild connects but never presents a frame or a packet.
      const s = await setupUnfitBaseAtLowSwitch();
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);
      const nb = await connectNewest();
      wireStats(nb, { framesDecoded: 0, packetsReceived: 0 });
      const nbMedia = makeMockStream('base-rebuilt', true);
      nb.simulateTrack(nbMedia.track, [nbMedia.stream]);

      // When up to 60 s pass (bound 9.4: about 57 s).
      await stepSeconds(60);

      // Then the camera is terminal: noMedia once, failed, one terminal event for the base.
      expect(s.events.noMediaCount()).toBe(1);
      expect(s.cc.state).toBe(PeerState.failed);
      const terminals = s.events.terminals.filter((t) => t !== null);
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ role: 'base' });
      expect(['codecMismatch', 'noMedia']).toContain(terminals[0].cause);
      expect(typeof terminals[0].positionMs).toBe('number');
      // CC-LOW-1 rebuilds the base once: the original and the one rebuild, no third session.
      expect(wrappers(AvailableStreams.SECONDARY).length).toBeLessThanOrEqual(2);

      // And no new wrapper opens in the next 120 s.
      const count = mockState.instances.length;
      await stepSeconds(120);
      expect(mockState.instances).toHaveLength(count);
      expect(s.events.noMediaCount()).toBe(1);
    });

    describe('L-9: slow first packet on the rebuilt base (review finding #3)', () => {
      it('CLOUD-18835 L-9 rebuilt base that unmutes 8 s after connect swaps to Low, not terminal', async () => {
        // Given an unfit base at the Low switch; its rebuild connects with a muted track.
        const s = await setupUnfitBaseAtLowSwitch();
        const nb = await connectNewest();
        const nbStats = wireStats(nb, { framesDecoded: 0, packetsReceived: 0 });
        const nbMedia = makeMockStream('base-rebuilt', true);
        nb.simulateTrack(nbMedia.track, [nbMedia.stream]);
        await vi.advanceTimersByTimeAsync(0);

        // When the slow archive sends nothing for 8 s while the upgrade keeps playing.
        let ts = s.lastTs;
        await stepSeconds(8, () => {
          flow(s.upStats);
          ts += 1_000;
          s.up.simulateTimestamp({ timestampMs: ts, rtpTimestamp: (ts - CHUNK1_MS) * 90 });
        });
        // Then the upgrade is still on screen and the camera is not terminal.
        expect(s.events.terminals.filter((t) => t !== null)).toHaveLength(0);
        expect(s.cc.state).not.toBe(PeerState.failed);
        expect(visibleTracks(s.cc)).toContain(s.upTrack);

        // When the first packet arrives.
        flow(nbStats);
        simulateUnmute(nbMedia.track);
        await vi.advanceTimersByTimeAsync(0);

        // Then the swap to the rebuilt base completes with no terminal event.
        expect(visibleTracks(s.cc)).toEqual([nbMedia.track]);
        expect(s.cc.isHighRes).toBe(false);
        expect(s.up.disposed).toBe(true);
        expect(s.events.terminals.filter((t) => t !== null)).toHaveLength(0);
        expect(s.events.noMediaCount()).toBe(0);
      });
    });

    it('CLOUD-18835 L-7 hidden base with RTP but flat framesDecoded is not rebuilt at Low switch (guard)', async () => {
      // Given a hidden base whose packets grow but whose framesDecoded stays flat (no sink).
      const s = await setupArchiveUpgraded(CHUNK1_MS);
      await stepSeconds(6, () => {
        flow(s.baseStats, false);
        flow(s.upStats);
      });

      // When the item goes to Low.
      s.cc.targetStream = TargetStream.LOW;
      await vi.advanceTimersByTimeAsync(0);
      await stepSeconds(3, () => flow(s.baseStats, false));

      // Then the original base is revealed and not rebuilt.
      expect(visibleTracks(s.cc)).toEqual([s.baseTrack]);
      expect(s.base.disposed).toBe(false);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(1);
    });

    it('CLOUD-18835 L-8a live reveals the base as today without fitness check (guard)', async () => {
      // Given live (position 0), upgraded, and a base with a flat packet counter for 6 s.
      const s = await setupArchiveUpgraded(0);
      await stepSeconds(6, () => flow(s.upStats));

      // When the item goes to Low.
      s.cc.releaseHighRes();
      await vi.advanceTimersByTimeAsync(0);

      // Then today's reveal: base visible at once, no rebuild.
      expect(visibleTracks(s.cc)).toEqual([s.baseTrack]);
      expect(s.cc.isHighRes).toBe(false);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(1);
    });

    it('CLOUD-18835 L-8b paused archive reveals the base as today without fitness check (guard)', async () => {
      // Given archive, upgraded, paused, and a flat base packet counter for 6 s.
      const s = await setupArchiveUpgraded(CHUNK1_MS);
      s.cc.sendPause();
      await stepSeconds(6);

      // When the item goes to Low.
      s.cc.releaseHighRes();
      await vi.advanceTimersByTimeAsync(0);

      // Then today's reveal: base (frozen frame) visible at once, no rebuild.
      expect(visibleTracks(s.cc)).toEqual([s.baseTrack]);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(1);
    });

    it('CLOUD-18835 L-8c MSE keeps today behavior without fitness check (guard)', async () => {
      // Given an MSE camera in archive with a flat packet counter on its only PC.
      const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS, needsMse: true });
      const base = await connectNewest();
      wireStats(base, { framesDecoded: 0, packetsReceived: 0 });
      base.simulateDeliveryMethod({ method: 'mse', mime: 'video/mp4; codecs="avc1.640029"' });
      await stepSeconds(6);
      const count = mockState.instances.length;

      // When a Low request and a High request come (MSE has no upgrade).
      cc.releaseHighRes();
      cc.requestHighRes();
      await stepSeconds(3);

      // Then nothing is rebuilt.
      expect(mockState.instances).toHaveLength(count);
      expect(base.disposed).toBe(false);
    });

    it('CLOUD-18835 L-9 stale swap deadline does nothing', async () => {
      // Given archive, a visible base track A that paints.
      const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS });
      const events = recordEvents(cc);
      const base1 = await connectNewest();
      const a = makeMockStream('a', true);
      base1.simulateTrack(a.track, [a.stream]);
      simulateUnmute(a.track);
      await vi.advanceTimersByTimeAsync(0);

      // And the base dies, its rebuild delivers a muted track B (swap deferred, 5 s deadline armed).
      base1.simulateStateChange(PeerState.failed);
      const base2 = await connectNewest();
      const b = makeMockStream('b', true);
      base2.simulateTrack(b.track, [b.stream]);
      await vi.advanceTimersByTimeAsync(1_000);

      // When the PC that owns the deadline is disposed (its track ends) before the deadline.
      simulateTrackEnded(b.track);
      await vi.advanceTimersByTimeAsync(0);
      expect(base2.disposed).toBe(true);
      await vi.advanceTimersByTimeAsync(20_000);

      // Then the stale deadline did not remove A for the dead B, and reported no upgrade failure.
      // CC-LOW-4 only says the deadline does nothing; the ended B may stay in the stream behind A
      // (the doSwapManagedTrack add-first rule) or be removed. What renders is A: the first track
      // and the only live one.
      expect(visibleTracks(cc)[0]).toBe(a.track);
      expect(visibleTracks(cc).filter((t) => t.readyState === 'live')).toEqual([a.track]);
      expect(events.upgradeFailed).toBe(0);
    });
  });

  // ── T: terminal state (CC-TERM-3..5) ────────────────────────────────

  describe('T: terminal state', () => {
    it('CLOUD-18835 T-1 visible base terminal', async () => {
      // Given a visible base with no frame and no packet; When a 301 arrives (beforeFirstFrame).
      const s = await setupVisibleBaseTerminal(CHUNK2_MS);

      // Then the base wrapper is disposed, noMedia once, state failed, terminalState = the event detail.
      expect(s.base.disposed).toBe(true);
      expect(s.events.noMediaCount()).toBe(1);
      expect(s.cc.state).toBe(PeerState.failed);
      const terminals = s.events.terminals.filter((t) => t !== null);
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ role: 'base' });
      expect(terminalStateOf(s.cc)).toEqual(terminals[0]);

      // And no re-arm: no new wrapper in 120 s.
      await stepSeconds(120);
      expect(mockState.instances).toHaveLength(1);
      expect(s.events.noMediaCount()).toBe(1);
    });

    it('CLOUD-18835 T-2 hidden base terminal shows only at the Low switch', async () => {
      // Given the upgrade plays and the hidden base never got a frame or a packet.
      const s = await setupUpgradedWithSilentBase(CHUNK2_MS);
      await stepSeconds(2, () => flow(s.upStats));

      // When the hidden base gets a 301 (beforeFirstFrame, RC2 on G1a/G3).
      s.base.simulateStreamChange({ stream: AvailableStreams.SECONDARY, timestampMs: CHUNK2_MS + 40 });
      await vi.advanceTimersByTimeAsync(0);

      // Then no visible change while the upgrade plays.
      expect(visibleTracks(s.cc)).toContain(s.upTrack);
      expect(s.cc.isHighRes).toBe(true);
      expect(s.events.noMediaCount()).toBe(0);
      expect(s.cc.state).toBe(PeerState.connected);

      // When the item goes to Low.
      s.cc.targetStream = TargetStream.LOW;
      await vi.advanceTimersByTimeAsync(0);

      // Then T-1 runs at once and no new stream=1 opens.
      expect(s.events.noMediaCount()).toBe(1);
      expect(s.cc.state).toBe(PeerState.failed);
      expect(s.events.terminals.filter((t) => t !== null)[0]).toMatchObject({ role: 'base' });
      expect(s.base.disposed).toBe(true);
      await stepSeconds(30);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(1);
    });

    it('CLOUD-18835 T-3 user seek leaves terminal', async () => {
      // Given a visible base terminal.
      const s = await setupVisibleBaseTerminal(CHUNK2_MS);
      expect(terminalStateOf(s.cc)).toMatchObject({ role: 'base' });
      const p = CHUNK2_MS + 120_000;

      // When the user seeks.
      updatePosition(s.cc, p, 'user');
      await vi.advanceTimersByTimeAsync(0);

      // Then exactly one new base opens at p and the terminal is cleared.
      const bases = wrappers(AvailableStreams.SECONDARY);
      expect(bases).toHaveLength(2);
      expect(positionOf(bases[1])).toBe(p);
      expect(terminalStateOf(s.cc)).toBeNull();
    });

    it('CLOUD-18835 T-4 resync seek and speed change keep terminal', async () => {
      // Given a visible base terminal.
      const s = await setupVisibleBaseTerminal(CHUNK2_MS);
      const count = mockState.instances.length;

      // When the facade sends a resync seek and the speed changes.
      updatePosition(s.cc, CHUNK2_MS + 5_000, 'resync');
      await vi.advanceTimersByTimeAsync(0);
      s.cc.updateSpeed(2);
      await stepSeconds(5);

      // Then no new wrapper opens and the terminal stays.
      expect(mockState.instances).toHaveLength(count);
      expect(s.cc.state).toBe(PeerState.failed);
      expect(terminalStateOf(s.cc)).toMatchObject({ role: 'base' });
    });

    it('CLOUD-18835 T-5a targetStream change leaves terminal', async () => {
      // Given a visible base terminal.
      const s = await setupVisibleBaseTerminal(CHUNK2_MS);
      expect(terminalStateOf(s.cc)).toMatchObject({ role: 'base' });

      // When the user changes the item resolution.
      s.cc.targetStream = TargetStream.LOW;
      await vi.advanceTimersByTimeAsync(0);

      // Then the terminal is cleared and one new base opens.
      expect(terminalStateOf(s.cc)).toBeNull();
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);
    });

    it('CLOUD-18835 T-5b live flip leaves terminal', async () => {
      // Given a visible base terminal.
      const s = await setupVisibleBaseTerminal(CHUNK2_MS);
      expect(terminalStateOf(s.cc)).toMatchObject({ role: 'base' });

      // When the user goes to live.
      updatePosition(s.cc, 0, 'user');
      await vi.advanceTimersByTimeAsync(0);

      // Then the terminal is cleared and one new live base opens.
      expect(terminalStateOf(s.cc)).toBeNull();
      const bases = wrappers(AvailableStreams.SECONDARY);
      expect(bases).toHaveLength(2);
      expect(positionOf(bases[1])).toBe(0);
    });

    it('CLOUD-18835 T-6 no timestamp events after terminal', async () => {
      // Given a visible base terminal.
      const s = await setupVisibleBaseTerminal(CHUNK2_MS);
      const before = s.events.timestamps.length;

      // When the old base PC still delivers DC timestamps and time passes.
      for (let i = 1; i <= 5; i++) {
        s.base.simulateTimestamp({ timestampMs: CHUNK2_MS + i * 1_000, rtpTimestamp: i * 90_000 });
        await vi.advanceTimersByTimeAsync(1_000);
      }

      // Then the CC emits no timestamp, so the marker cannot move (X1).
      expect(s.events.timestamps.length).toBe(before);
    });
  });

  // ── REC: per-role reconnect (CC-REC-1) ──────────────────────────────

  describe('REC: reconnect(): boolean', () => {
    it('CLOUD-18835 REC-1 reconnect returns false when disposed or not connected and opens nothing', async () => {
      // Given a CC whose base is still connecting.
      const cc1 = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS });
      await vi.advanceTimersByTimeAsync(0);
      const count1 = mockState.instances.length;
      // When reconnect() is called. Then false, nothing opens.
      expect(reconnectOf(cc1)).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockState.instances).toHaveLength(count1);

      // Given a connected CC that is disposed.
      const cc2 = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS });
      await connectNewest();
      cc2.dispose();
      const count2 = mockState.instances.length;
      // When reconnect() is called. Then false, nothing opens.
      expect(reconnectOf(cc2)).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockState.instances).toHaveLength(count2);
    });

    it('CLOUD-18835 REC-2 upgraded reconnect rebuilds only the upgrade', async () => {
      // Given archive, upgraded, base healthy and hidden.
      const s = await setupArchiveUpgraded(CHUNK1_MS);
      await stepSeconds(5, () => {
        flow(s.baseStats);
        flow(s.upStats);
      });

      // When the stall recovery calls reconnect().
      const result = reconnectOf(s.cc);
      await vi.advanceTimersByTimeAsync(0);

      // Then only the upgrade is charged: base not disposed, base revealed by the failure tail.
      expect(result).toBe(true);
      expect(s.base.disposed).toBe(false);
      expect(s.up.disposed).toBe(true);
      expect(visibleTracks(s.cc)).toEqual([s.baseTrack]);
      expect(s.cc.isHighRes).toBe(false);
      expect(s.events.upgradeFailed).toBe(1);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(1);
    });

    it('CLOUD-18835 REC-3 not upgraded reconnect rebuilds the base and returns true', async () => {
      // Given archive, visible base connected with a DC timestamp.
      const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS });
      const base = await connectNewest();
      base.simulateTimestamp({ timestampMs: CHUNK1_MS + 500, rtpTimestamp: 45_000 });

      // When reconnect() is called.
      const result = reconnectOf(cc);
      await vi.advanceTimersByTimeAsync(0);

      // Then true, the old base is disposed, one new base opens at the playback position.
      expect(result).toBe(true);
      expect(base.disposed).toBe(true);
      const bases = wrappers(AvailableStreams.SECONDARY);
      expect(bases).toHaveLength(2);
      expect(positionOf(bases[1])).toBe(CHUNK1_MS + 500);
    });

    it('CLOUD-18835 REC-4 terminal role makes reconnect return false; second stall in the span gives terminal', async () => {
      // Given archive, visible base connected.
      const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS });
      const events = recordEvents(cc);
      await connectNewest();

      // When the base stalls once: one rebuild.
      reconnectOf(cc);
      const b2 = await connectNewest();
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);
      expect(b2.disposed).toBe(false);

      // When it stalls again at the same position (same span).
      reconnectOf(cc);
      await vi.advanceTimersByTimeAsync(0);

      // Then terminal: no new wrapper, noMedia once, failed.
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);
      expect(events.noMediaCount()).toBe(1);
      expect(cc.state).toBe(PeerState.failed);

      // And reconnect() on the terminal role returns false and opens nothing.
      expect(reconnectOf(cc)).toBe(false);
      await stepSeconds(60);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);
    });
  });

  // ── SC: ticket scenario per server line ─────────────────────────────

  describe('SC: ticket scenario', () => {
    /**
     * Steps 1-5 in config T (Low is H264 in both chunks): High plays chunk 1, the user
     * clicks chunk 2, the upgrade gets a codec change; the hidden base keeps receiving.
     * `line` sets when the upgrade 301 arrives.
     */
    async function ticketConfigT(line: 'G1a' | 'G3') {
      // Steps 1-3: High at chunk 1, both PCs paint.
      const s = await setupArchiveUpgraded(CHUNK1_MS);
      s.cc.targetStream = TargetStream.HIGH;
      await stepSeconds(3, (i) => {
        flow(s.baseStats);
        flow(s.upStats);
        s.up.simulateTimestamp({ timestampMs: CHUNK1_MS + (i + 1) * 1_000, rtpTimestamp: (i + 1) * 90_000 });
      });
      const countBeforeSeek = mockState.instances.length;

      // Step 4: user click over chunk 2.
      updatePosition(s.cc, CHUNK2_MS, 'user');
      await vi.advanceTimersByTimeAsync(0);
      expect(s.up.sendSeek).toHaveBeenLastCalledWith(CHUNK2_MS);
      expect(s.base.sendSeek).toHaveBeenLastCalledWith(CHUNK2_MS);

      if (line === 'G3') {
        // G3: the renegotiation offer is lost on the closed socket (C1, C2). The upgrade is
        // silent for 10 s (no ts, no frames) while base packets flow. No rebuild meanwhile.
        await stepSeconds(10, () => flow(s.baseStats));
        expect(mockState.instances).toHaveLength(countBeforeSeek);
        s.up.simulateStreamChange({ stream: AvailableStreams.PRIMARY, timestampMs: CHUNK2_MS, deviceId: 'cam1' });
      } else {
        // G1a / G2: 301 right after the first wrong-codec packet, one per packet.
        flow(s.baseStats);
        s.upStats.packetsReceived += 1;
        await vi.advanceTimersByTimeAsync(200);
        for (let i = 0; i < 3; i++) {
          s.up.simulateStreamChange({ stream: AvailableStreams.PRIMARY, timestampMs: CHUNK2_MS, deviceId: 'cam1' });
        }
      }
      await vi.advanceTimersByTimeAsync(0);

      // Then the base (Low chunk 2) is revealed and one new stream=0 opens at the seek target.
      expect(visibleTracks(s.cc)).toContain(s.baseTrack);
      expect(s.cc.isHighRes).toBe(false);
      const ups = wrappers(AvailableStreams.PRIMARY);
      expect(ups).toHaveLength(2);
      expect(positionOf(ups[1])).toBeGreaterThanOrEqual(CHUNK2_MS);
      expect(positionOf(ups[1])).toBeLessThanOrEqual(CHUNK2_MS + 1_000);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(1);
      expect(s.events.upgradeFailed).toBe(0);
      return s;
    }

    async function lowSwitchShowsOriginalBase(s: Awaited<ReturnType<typeof ticketConfigT>>) {
      // Step 6: item resolution to Low.
      s.cc.targetStream = TargetStream.LOW;
      await vi.advanceTimersByTimeAsync(0);
      await stepSeconds(3, () => flow(s.baseStats));

      // Then the original base is visible; no new stream=1 at any step.
      expect(visibleTracks(s.cc)).toEqual([s.baseTrack]);
      expect(s.cc.isHighRes).toBe(false);
      expect(s.base.disposed).toBe(false);
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(1);
    }

    async function newUpgradePaints(s: Awaited<ReturnType<typeof ticketConfigT>>) {
      // Step 5: the new upgrade plays H265 at chunk 2.
      const nu = await connectNewest();
      const nuStats = wireStats(nu, { framesDecoded: 0, packetsReceived: 0 });
      const nuMedia = makeMockStream('up-rebuilt', true);
      nu.simulateTrack(nuMedia.track, [nuMedia.stream]);
      await vi.advanceTimersByTimeAsync(0);
      flow(nuStats);
      simulateUnmute(nuMedia.track);
      await stepSeconds(3, () => {
        flow(s.baseStats);
        flow(nuStats);
      });
      expect(s.cc.isHighRes).toBe(true);
      expect(visibleTracks(s.cc)).toEqual([nuMedia.track]);
      return nu;
    }

    it('CLOUD-18835 SC-1 ticket G3 config T: Low switch shows the original base', async () => {
      const s = await ticketConfigT('G3');
      await newUpgradePaints(s);
      await lowSwitchShowsOriginalBase(s);
    });

    it('CLOUD-18835 SC-2 ticket G1a config T: Low switch shows the original base', async () => {
      const s = await ticketConfigT('G1a');
      await newUpgradePaints(s);
      await lowSwitchShowsOriginalBase(s);
    });

    it('CLOUD-18835 SC-3 ticket G2 config T: upgrade rebuild gets 301 beforeFirstFrame; Low shows the original base', async () => {
      // Given G2: the upgrade 301 comes at once (like G1a) and the base is revealed.
      const s = await ticketConfigT('G1a');

      // When the rebuilt upgrade gets the live-codec offer: 301 at its first packet, before any frame.
      const nu = await connectNewest();
      wireStats(nu, { framesDecoded: 0, packetsReceived: 0 });
      const nuMedia = makeMockStream('up-rebuilt', true);
      nu.simulateTrack(nuMedia.track, [nuMedia.stream]);
      await vi.advanceTimersByTimeAsync(300);
      nu.simulateStreamChange({ stream: AvailableStreams.PRIMARY, timestampMs: CHUNK2_MS, deviceId: 'cam1' });
      await vi.advanceTimersByTimeAsync(0);

      // Then the upgrade is terminal for the span; Low stays on screen.
      expect(nu.disposed).toBe(true);
      expect(s.cc.isHighRes).toBe(false);
      expect(visibleTracks(s.cc)).toEqual([s.baseTrack]);
      expect(s.events.noMediaCount()).toBe(0);

      // And an automatic High request in the span opens nothing and reports upgradefailed.
      const count = mockState.instances.length;
      const failedBefore = s.events.upgradeFailed;
      s.cc.requestHighRes();
      await vi.advanceTimersByTimeAsync(0);
      expect(mockState.instances).toHaveLength(count);
      expect(s.events.upgradeFailed).toBe(failedBefore + 1);

      // Step 6.
      await lowSwitchShowsOriginalBase(s);
    });

    /** Config R: both roles see a codec change; the base rebuild at chunk 2 hits RC2. */
    async function configRBaseRebuild(line: 'G1a' | 'G3') {
      const s = await setupArchiveUpgraded(CHUNK1_MS);
      s.cc.targetStream = TargetStream.HIGH;
      await stepSeconds(3, () => {
        flow(s.baseStats);
        flow(s.upStats);
      });
      updatePosition(s.cc, CHUNK2_MS, 'user');
      if (line === 'G3') {
        // G3: the base renegotiation offer is lost on the closed socket (C1, C2); the hidden
        // base is silent (no packets) until its 301 at about 10 s. The upgrade paints meanwhile.
        await stepSeconds(10, () => flow(s.upStats));
      } else {
        // G1a: the 301 comes right after the first wrong-codec packet.
        await vi.advanceTimersByTimeAsync(200);
      }

      // The hidden base (it had frames) gets its codec-change 301: one new stream=1 at chunk 2.
      s.base.simulateStreamChange({ stream: AvailableStreams.SECONDARY, timestampMs: CHUNK2_MS, deviceId: 'cam1' });
      await vi.advanceTimersByTimeAsync(0);
      const bases = wrappers(AvailableStreams.SECONDARY);
      expect(bases).toHaveLength(2);
      const nb = await connectNewest();
      const openedAt = Date.now();
      wireStats(nb, { framesDecoded: 0, packetsReceived: 0 });
      const nbMedia = makeMockStream('base-rebuilt', true);
      nb.simulateTrack(nbMedia.track, [nbMedia.stream]);
      await vi.advanceTimersByTimeAsync(0);

      // The upgrade keeps painting meanwhile.
      const wait = line === 'G3' ? 10_000 : 300;
      for (let t = 0; t < wait; t += 100) {
        flow(s.upStats);
        await vi.advanceTimersByTimeAsync(100);
      }
      return { ...s, nb, nbTrack: nbMedia.track, openedAt };
    }

    for (const [line, boundMs] of [['G1a', 5_000], ['G3', 11_000]] as const) {
      it(`CLOUD-18835 SC-4 config R ${line}: base rebuild gets 301 beforeFirstFrame; terminal shows at the Low switch within ${boundMs} ms`, async () => {
        // Given config R: the stream=1 rebuild at chunk 2 gets the primary (RC2) offer.
        const s = await configRBaseRebuild(line);

        // When its first packet gives a 301 before any frame, and the item goes to Low.
        s.nb.simulateStreamChange({ stream: AvailableStreams.SECONDARY, timestampMs: CHUNK2_MS, deviceId: 'cam1' });
        await vi.advanceTimersByTimeAsync(0);
        s.cc.targetStream = TargetStream.LOW;
        await vi.advanceTimersByTimeAsync(0);
        const remaining = s.openedAt + boundMs - Date.now();
        if (remaining > 0) await vi.advanceTimersByTimeAsync(remaining);

        // Then the visible terminal state is reached within the bound.
        expect(s.events.noMediaCount()).toBe(1);
        expect(s.cc.state).toBe(PeerState.failed);
        expect(s.events.terminals.filter((t) => t !== null)[0]).toMatchObject({ role: 'base' });

        // And at most 2 stream=1 wrappers in the span, also later.
        await stepSeconds(120);
        expect(wrappers(AvailableStreams.SECONDARY).length).toBeLessThanOrEqual(2);
      });
    }

    it.skip('CLOUD-18835 SC-5 [blocked-on-server RC2] config R: Low plays at step 6 (blocked-on-server: RC2 first-offer probe ignores stream=1)', async () => {
      // Given config R on a fixed server: the stream=1 rebuild at chunk 2 gets an S2 offer and paints.
      const s = await configRBaseRebuild('G3');
      const nbStats = wireStats(s.nb, { framesDecoded: 0, packetsReceived: 0 });
      flow(nbStats);
      simulateUnmute(s.nbTrack);
      // The rebuilt hidden base receives RTP for a few poll steps, so the Low-switch check finds it fit.
      await stepSeconds(3, () => {
        flow(nbStats);
        flow(s.upStats);
      });

      // When the item goes to Low.
      s.cc.targetStream = TargetStream.LOW;
      await stepSeconds(3, () => flow(nbStats));

      // Then the rebuilt base plays.
      expect(visibleTracks(s.cc)).toEqual([s.nbTrack]);
      expect(s.events.noMediaCount()).toBe(0);
      expect(s.cc.state).toBe(PeerState.connected);
    });

    it.skip('CLOUD-18835 SC-6 [blocked-on-server ST-2] G2 config A/R: Low plays after a base rebuild (blocked-on-server: ST-2 G2 init order, live-codec probe)', async () => {
      // Given G2, visible base at chunk 2 gets a codec-change 301 after frames.
      const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK1_MS });
      const events = recordEvents(cc);
      const base = await connectNewest();
      const baseMedia = makeMockStream('base', true);
      base.simulateTrack(baseMedia.track, [baseMedia.stream]);
      simulateUnmute(baseMedia.track);
      updatePosition(cc, CHUNK2_MS, 'user');
      base.simulateStreamChange({ stream: AvailableStreams.SECONDARY, timestampMs: CHUNK2_MS });
      await vi.advanceTimersByTimeAsync(0);

      // When the rebuild gets the archive codec (fixed server) and paints.
      expect(wrappers(AvailableStreams.SECONDARY)).toHaveLength(2);
      const nb = await connectNewest();
      const nbMedia = makeMockStream('base-rebuilt', true);
      nb.simulateTrack(nbMedia.track, [nbMedia.stream]);
      simulateUnmute(nbMedia.track);
      await stepSeconds(3);

      // Then Low plays.
      expect(visibleTracks(cc)).toEqual([nbMedia.track]);
      expect(events.noMediaCount()).toBe(0);
    });

    it('CLOUD-18835 SC-7 G2 offline camera handshake failures stay bounded (guard)', async () => {
      // Given an offline camera on G2: every base handshake fails before connected (500, no offer).
      const cc = new CameraConnection({ ...urlConfig(), initialPosition: CHUNK2_MS });
      const events = recordEvents(cc);
      const failed = new Set<MockInstance>();

      // When 120 s pass and each new wrapper fails 1 s after it opens.
      for (let t = 0; t < 120; t++) {
        await vi.advanceTimersByTimeAsync(1_000);
        for (const p of mockState.instances) {
          if (!failed.has(p) && !p.disposed) {
            failed.add(p);
            p.simulateStateChange(PeerState.failed);
          }
        }
      }

      // Then attempts stay bounded by the retry circuit breaker (3) and the 30 s re-arm:
      // at most 3 per cycle and 1 + 120/30 cycles. An error is emitted; no timestamp events.
      expect(mockState.instances.length).toBeGreaterThanOrEqual(3);
      expect(mockState.instances.length).toBeLessThanOrEqual(3 * (1 + 120 / 30));
      expect(events.errors.length).toBeGreaterThanOrEqual(1);
      expect(events.errors.length).toBeLessThanOrEqual(1 + 120 / 30);
      expect(events.timestamps).toHaveLength(0);
      expect(cc.state).toBe(PeerState.failed);
    });

    it.todo('CLOUD-18835 SC-8 [blocked-on-server ST-2] G2 offline camera plays archive (blocked-on-server: ST-2 handshake 500 "Can\'t create encoders")');

    // Scope note: a direct cc.requestHighRes() opens stream=0 even with targetStream=LOW on
    // baseline (CC does not check the target; RADASS gates LOW at radass-controller.ts:210,
    // and its >50% viewport force-High is "matches spec", CLOUD-18725). So the CC-level guard
    // checks the automatic paths that live INSIDE CameraConnection (the ones this fix adds
    // or changes): pause/resume, base 301, reconnect(), 'resync' seeks, time passing.
    it('CLOUD-18835 SC-9 forced LOW stays forced (RG9, RADASS hazard): CC automatic paths open no stream=0 (guard)', async () => {
      // Given the user forced LOW in archive, the base plays.
      const cc = new CameraConnection({
        ...urlConfig(),
        initialPosition: CHUNK2_MS,
        targetStream: TargetStream.LOW,
      });
      const base = await connectNewest();
      const baseStats = wireStats(base, { framesDecoded: 1, packetsReceived: 10 });
      const baseMedia = makeMockStream('base', true);
      base.simulateTrack(baseMedia.track, [baseMedia.stream]);
      simulateUnmute(baseMedia.track);
      await stepSeconds(3, () => flow(baseStats));

      // When the CC's own automatic paths run: pause/resume, resync seek, a base 301,
      // stall recovery, and 60 s pass.
      cc.sendPause();
      await stepSeconds(2);
      cc.sendResume();
      updatePosition(cc, CHUNK2_MS + 5_000, 'resync');
      await stepSeconds(2, () => flow(baseStats));
      base.simulateStreamChange({ stream: AvailableStreams.SECONDARY, timestampMs: CHUNK2_MS + 6_000 });
      await vi.advanceTimersByTimeAsync(0);
      if (!newest().disposed && newest() !== base) await connectNewest();
      reconnectOf(cc);
      await vi.advanceTimersByTimeAsync(0);
      if (!newest().disposed && newest().state !== PeerState.connected) await connectNewest();
      await stepSeconds(60);

      // Then no stream=0 session ever opens and the tile is not High.
      expect(wrappers(AvailableStreams.PRIMARY)).toHaveLength(0);
      expect(cc.isHighRes).toBe(false);
      expect(cc.targetStream).toBe(TargetStream.LOW);
    });

    it('CLOUD-18835 SC-10 frame step after the Low swap goes to the visible base PC (RG12) (guard)', async () => {
      // Given archive, upgraded, and a fit base; the item goes to Low.
      const s = await setupArchiveUpgraded(CHUNK2_MS);
      await stepSeconds(4, () => flow(s.baseStats));
      s.cc.targetStream = TargetStream.LOW;
      await vi.advanceTimersByTimeAsync(0);
      s.base.sendNextFrame.mockClear();

      // When the user steps one frame.
      const sent = s.cc.sendNextFrame();

      // Then the step goes to the visible base PC.
      expect(sent).toBe(true);
      expect(s.base.sendNextFrame).toHaveBeenCalledWith('cam1');
      expect(visibleTracks(s.cc)).toEqual([s.baseTrack]);
    });
  });
});

describe('CLOUD-18835 RF-4: a base rebuilt behind the upgrade opens at the playback position', () => {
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

  it('CLOUD-18835 RF-4 unfit base rebuild opens at the upgrade timestamp, not the last user seek', async () => {
    // Given archive, upgraded, and a user seek to T0.
    const s = await setupArchiveUpgraded(CHUNK1_MS);
    const t0 = CHUNK1_MS + 5_000;
    updatePosition(s.cc, t0, 'user');
    await vi.advanceTimersByTimeAsync(0);

    // And the upgrade plays on to T1 (past a codec change) while the hidden base gets no packets.
    let t1 = t0;
    await stepSeconds(60, (i) => {
      flow(s.upStats);
      t1 = t0 + (i + 1) * 1_000;
      s.up.simulateTimestamp({ timestampMs: t1, rtpTimestamp: (i + 1) * 90_000 });
    });

    // When the item goes to Low with an unfit base.
    s.cc.releaseHighRes();
    await vi.advanceTimersByTimeAsync(0);
    const bases = wrappers(AvailableStreams.SECONDARY);
    expect(bases).toHaveLength(2);
    const rebuilt = await connectNewest();

    // Then the new base session opens at T1, not at T0.
    expect(rebuilt).toBe(bases[1]);
    expect(positionOf(rebuilt)).toBe(t1);
    // And its dcopen sends no seek that moves it from where it opened (no cross-codec seek).
    for (const [target] of rebuilt.sendSeek.mock.calls) expect(target).toBe(t1);
  });
});
