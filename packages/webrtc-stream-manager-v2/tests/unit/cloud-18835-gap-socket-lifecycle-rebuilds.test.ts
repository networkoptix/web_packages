// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

/**
 * CLOUD-18835, GAP group C (completeness critic): constraint C1 for every
 * rebuild kind. Each socket of a rebuilt wrapper closes on ICE connect or on
 * dispose. Real CameraConnection + real PeerConnectionWrapper on browser fakes
 * (WebSocket, RTCPeerConnection, RTCDataChannel). Nothing in src is mocked.
 *
 * User request: "dispose should be closed when p2p connection was established".
 * - C1: the signaling WebSocket is disposed when ICE connects. No test here
 *   needs an open socket after ICE connected.
 * - C2: no test answers, or expects an answer to, an in-band SDP offer.
 *
 * Harness: copied from cloud-18835-signaling-and-301-wire.test.ts (G1), plus a
 * peak counter of open sockets (Chrome 6-connection limit).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CameraConnection,
  type CameraConnectionConfig,
} from '../../src/core/camera-connection';
import { AvailableStreams, TargetStream } from '../../src/types';

// ─── Mock WebSocket (copied from G1) ────────────────────────────────────────

class MockWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = MockWebSocket.OPEN;
  sent: string[] = [];

  close = vi.fn(() => {
    this.readyState = MockWebSocket.CLOSED;
  });

  send = vi.fn((data: string) => {
    this.sent.push(data);
  });

  constructor(public url: string) {
    super();
  }

  simulateMessage(data: unknown): void {
    this.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify(data) }),
    );
  }
}

// ─── Mock RTCDataChannel (copied) ───────────────────────────────────────────

class MockDataChannel extends EventTarget {
  readyState = 'open';
  binaryType = 'blob';
  sent: string[] = [];

  send = vi.fn((data: string) => {
    this.sent.push(data);
  });

  close = vi.fn(() => {
    this.readyState = 'closed';
  });

  simulateMessage(data: string | ArrayBuffer): void {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

// ─── Mock RTCPeerConnection (copied, with getReceivers/addTransceiver and
//     growing inbound-rtp video counters) ────────────────────────────────────

class MockRTCPeerConnection extends EventTarget {
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  signalingState: RTCSignalingState = 'stable';
  localDescription: RTCSessionDescription | null = null;

  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null;

  config?: RTCConfiguration;

  /** Cumulative inbound video counters. `mediaFlowing` grows them per getStats call. */
  framesDecoded = 0;
  packetsReceived = 0;
  mediaFlowing = true;

  setRemoteDescription = vi.fn(async (_desc: RTCSessionDescriptionInit) => {
    /* no-op */
  });

  createAnswer = vi.fn(
    async (): Promise<RTCSessionDescriptionInit> => ({
      type: 'answer',
      sdp: 'v=0\r\n',
    }),
  );

  setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
    this.localDescription = desc as unknown as RTCSessionDescription;
  });

  addIceCandidate = vi.fn(async (_candidate: RTCIceCandidateInit) => {
    /* no-op */
  });

  getSenders = vi.fn((): RTCRtpSender[] => []);
  getReceivers = vi.fn((): RTCRtpReceiver[] => []);
  addTransceiver = vi.fn(() => ({}) as unknown as RTCRtpTransceiver);

  getStats = vi.fn(async () => {
    if (this.mediaFlowing) {
      this.framesDecoded += 10;
      this.packetsReceived += 20;
    }
    return new Map<string, unknown>([
      [
        'inbound-video',
        {
          id: 'inbound-video',
          type: 'inbound-rtp',
          kind: 'video',
          mediaType: 'video',
          timestamp: Date.now(),
          framesDecoded: this.framesDecoded,
          packetsReceived: this.packetsReceived,
          packetsLost: 0,
          jitter: 0,
          bytesReceived: this.packetsReceived * 1000,
        },
      ],
    ]) as unknown as RTCStatsReport;
  });

  close = vi.fn(() => {
    this.signalingState = 'closed';
  });

  constructor(config?: RTCConfiguration) {
    super();
    this.config = config;
  }

  simulateIceStateChange(state: RTCIceConnectionState): void {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }

  simulateConnectionStateChange(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }

  simulateTrack(track: MediaStreamTrack, streams: MediaStream[]): void {
    this.ontrack?.({ track, streams } as unknown as RTCTrackEvent);
  }

  simulateDataChannel(channel: MockDataChannel): void {
    this.ondatachannel?.({ channel } as unknown as RTCDataChannelEvent);
  }

  simulateIceCandidate(candidate: RTCIceCandidate | null): void {
    this.onicecandidate?.({ candidate } as unknown as RTCPeerConnectionIceEvent);
  }
}

// ─── Scaffolding: every constructed PC / WS is recorded ─────────────────────

let pcs: MockRTCPeerConnection[] = [];
let sockets: MockWebSocket[] = [];
let wsCtor: ReturnType<typeof vi.fn>;
/** Highest number of sockets that were OPEN at the same time (sampled at each construction). */
let peakOpen = 0;

beforeEach(() => {
  pcs = [];
  sockets = [];
  peakOpen = 0;
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
  });
  vi.spyOn(Math, 'random').mockReturnValue(1);

  const CapturingPC = vi.fn(function (
    this: MockRTCPeerConnection,
    config?: RTCConfiguration,
  ) {
    const instance = new MockRTCPeerConnection(config);
    pcs.push(instance);
    return instance;
  }) as unknown as typeof RTCPeerConnection;
  vi.stubGlobal('RTCPeerConnection', CapturingPC);

  wsCtor = vi.fn(function (this: MockWebSocket, url: string) {
    const instance = new MockWebSocket(url);
    sockets.push(instance);
    peakOpen = Math.max(peakOpen, openSockets());
    return instance;
  });
  const CapturingWS = wsCtor as unknown as typeof WebSocket;
  Object.defineProperty(CapturingWS, 'CONNECTING', { value: 0 });
  Object.defineProperty(CapturingWS, 'OPEN', { value: 1 });
  Object.defineProperty(CapturingWS, 'CLOSING', { value: 2 });
  Object.defineProperty(CapturingWS, 'CLOSED', { value: 3 });
  vi.stubGlobal('WebSocket', CapturingWS);
});

afterEach(() => {
  vi.mocked(Math.random).mockRestore();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function getPC(index = pcs.length - 1): MockRTCPeerConnection {
  const pc = pcs[index];
  if (!pc) throw new Error(`No RTCPeerConnection at ${index} (have ${pcs.length})`);
  return pc;
}

function getWS(index = sockets.length - 1): MockWebSocket {
  const ws = sockets[index];
  if (!ws) throw new Error(`No WebSocket at ${index} (have ${sockets.length})`);
  return ws;
}

/** Constructed signaling sockets that are still OPEN. */
function openSockets(): number {
  return sockets.filter((ws) => ws.readyState === MockWebSocket.OPEN).length;
}

/** Open sockets whose URL asks for the given stream. */
function openSocketsFor(stream: number): number {
  return sockets.filter(
    (ws) => ws.readyState === MockWebSocket.OPEN && ws.url.includes(`stream=${stream}&`),
  ).length;
}

/** Every socket is closed (readyState CLOSED and close() was called). */
function expectAllClosed(list: MockWebSocket[] = sockets): void {
  list.forEach((ws, i) => {
    expect(ws.readyState, `socket #${i} ${ws.url}`).toBe(MockWebSocket.CLOSED);
    expect(ws.close, `socket #${i} ${ws.url}`).toHaveBeenCalled();
  });
}

function positionOf(ws: MockWebSocket): number {
  return Number(new URL(ws.url).searchParams.get('positionMs'));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const OFFER = { sdp: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n' } };

/** A video track/stream pair; `muted=false` means frames are already decoded. */
function makeMockStream(id: string, muted = false) {
  const trackTarget = new EventTarget();
  const track = Object.assign(trackTarget, {
    kind: 'video',
    id: `track-${id}`,
    muted,
    readyState: 'live' as MediaStreamTrackState,
    stop: vi.fn(),
  }) as unknown as MediaStreamTrack;
  const stream = {
    id,
    getVideoTracks: () => [track],
    getAudioTracks: () => [],
    getTracks: () => [track],
  } as unknown as MediaStream;
  return { track, stream };
}

/**
 * Drive one PC through offer/answer, data channel, track and ICE connected.
 * Mirrors the real order: SDP via WS, then DC + track, then ICE connected
 * (which disposes the socket). `silent` = muted track and flat counters.
 */
async function connectPc(index: number, id: string, opts: { silent?: boolean } = {}) {
  const pc = getPC(index);
  const ws = getWS(index);
  if (opts.silent) pc.mediaFlowing = false;
  ws.simulateMessage(OFFER);
  await flush();
  const dc = new MockDataChannel();
  pc.simulateDataChannel(dc);
  const media = makeMockStream(id, !!opts.silent);
  pc.simulateTrack(media.track, [media.stream]);
  pc.simulateIceStateChange('connected');
  await vi.advanceTimersByTimeAsync(0);
  return { pc, ws, dc, ...media };
}

/** Deliver the offer only: the wrapper is in its handshake (socket open, ICE not connected). */
async function offerOnly(index: number) {
  getWS(index).simulateMessage(OFFER);
  await flush();
}

function sendTs(dc: MockDataChannel, timestampMs: number, rtp: number): void {
  dc.simulateMessage(JSON.stringify({ timestampMs, rtpTimestamp: rtp }));
}

/** A 6.1.x codec-change status message on the data channel. */
function send301(dc: MockDataChannel, timestampMs: number): void {
  dc.simulateMessage(JSON.stringify({ deviceId: 'cam1', timestampMs, status: 301 }));
}

/** Two QUALITY_POLL_MS ticks: room for a getStats-based classification (as C1-6). */
const FIX_GRACE_MS = 2_000;

// ─── CameraConnection setups ────────────────────────────────────────────────

const T0 = 1_700_000_000_000;
const SECONDARY = AvailableStreams.SECONDARY; // 1, base
const PRIMARY = AvailableStreams.PRIMARY; // 0, upgrade

function urlConfig(): CameraConnectionConfig['signalingUrl'] {
  return (stream, _delivery, _metadata, positionMs) =>
    `wss://example.com/webrtc?stream=${stream}&positionMs=${positionMs}`;
}

function ccConfig(initialPosition = T0): CameraConnectionConfig {
  return {
    connectionKey: 'sys1:cam1',
    signalingUrl: urlConfig(),
    availableStreams: [AvailableStreams.PRIMARY, AvailableStreams.SECONDARY],
    initialStream: AvailableStreams.SECONDARY,
    iceServers: [{ urls: 'stun:stun.example.com' }],
    initialPosition,
    enableMetadata: false,
  };
}

function terminalStateOf(cc: CameraConnection): unknown {
  return (cc as unknown as { terminalState?: unknown }).terminalState;
}

/** Archive at T0, base (stream=1) connected and visible, painting for 2 s. */
async function setupVisibleBase() {
  const cc = new CameraConnection(ccConfig());
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(1);
  expect(getWS(0).url).toContain(`stream=${SECONDARY}&`);
  const base = await connectPc(0, 'low');
  for (let i = 1; i <= 4; i++) {
    sendTs(base.dc, T0 + i * 500, i * 45_000);
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(cc.isHighRes).toBe(false);
  expect(openSockets()).toBe(0);
  return { cc, base };
}

/** Archive at T0: base and upgrade connected, upgrade visible, both painting. */
async function setupArchiveUpgraded() {
  const cc = new CameraConnection(ccConfig());
  await vi.advanceTimersByTimeAsync(0);
  expect(getWS(0).url).toContain(`stream=${SECONDARY}&`);
  const base = await connectPc(0, 'low');

  cc.requestHighRes();
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(2);
  expect(getWS(1).url).toContain(`stream=${PRIMARY}&`);
  const upgrade = await connectPc(1, 'high');
  expect(cc.isHighRes).toBe(true);

  for (let i = 1; i <= 4; i++) {
    sendTs(base.dc, T0 + i * 500, i * 45_000);
    sendTs(upgrade.dc, T0 + i * 500, i * 45_000);
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(openSockets()).toBe(0);
  return { cc, base, upgrade };
}

/** Visible base with a muted track and flat counters (no frame, no packet). */
async function setupSilentVisibleBase() {
  const cc = new CameraConnection(ccConfig());
  await vi.advanceTimersByTimeAsync(0);
  const base = await connectPc(0, 'low', { silent: true });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(openSockets()).toBe(0);
  return { cc, base };
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('CLOUD-18835 GAP-C: C1 for every rebuild kind (real CC + real PCW)', () => {
  // ── SL-1: visible base 301 rebuild ─────────────────────────────────────

  it('CLOUD-18835 SL-1 visible base 301 after frames: one stream=1 socket opens and closes on its ICE connect', async () => {
    // Given a visible base in archive that painted frames (its socket closed on connect)
    const { cc, base } = await setupVisibleBase();
    const baseSendsAtConnect = base.ws.send.mock.calls.length;

    // When the base DC reports a codec change after frames
    send301(base.dc, T0 + 5_000);
    await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);

    // Then exactly one new socket opens, for the base stream (stream=1)
    expect(sockets).toHaveLength(2);
    const rebuiltWs = getWS(1);
    expect(rebuiltWs.url).toContain(`stream=${SECONDARY}&`);
    expect(openSockets()).toBe(1);

    // When that wrapper's ICE connects
    await connectPc(1, 'low-rebuilt');
    await vi.advanceTimersByTimeAsync(1_000);

    // Then its socket closes, the old one stays closed and got nothing, 0 sockets are open
    expect(rebuiltWs.close).toHaveBeenCalledTimes(1);
    expect(rebuiltWs.readyState).toBe(MockWebSocket.CLOSED);
    expect(base.ws.readyState).toBe(MockWebSocket.CLOSED);
    expect(base.ws.send).toHaveBeenCalledTimes(baseSendsAtConnect);
    expect(sockets).toHaveLength(2);
    expect(openSockets()).toBe(0);
    expect(peakOpen).toBeLessThanOrEqual(2);
    cc.dispose();
    expect(openSockets()).toBe(0);
  });

  // ── SL-2: Low switch with an unfit base ────────────────────────────────

  it('CLOUD-18835 SL-2 Low switch with an unfit base: the base rebuild socket closes on ICE connect; 0 open after the swap', async () => {
    // Given base + upgrade in archive; the hidden base stops receiving packets for more than 3 s
    const { cc, upgrade } = await setupArchiveUpgraded();
    getPC(0).mediaFlowing = false;
    for (let i = 1; i <= 6; i++) {
      sendTs(upgrade.dc, T0 + 2_000 + i * 1_000, (i + 4) * 90_000);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(sockets).toHaveLength(2);

    // When the item goes to Low
    cc.targetStream = TargetStream.LOW;
    await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);

    // Then the base rebuild opens exactly one stream=1 socket
    expect(sockets).toHaveLength(3);
    const rebuiltWs = getWS(2);
    expect(rebuiltWs.url).toContain(`stream=${SECONDARY}&`);
    expect(openSockets()).toBe(1);

    // When the rebuilt base's ICE connects (it paints at once)
    await connectPc(2, 'low-rebuilt');
    await vi.advanceTimersByTimeAsync(1_000);

    // Then its socket closes
    expect(rebuiltWs.close).toHaveBeenCalledTimes(1);
    expect(rebuiltWs.readyState).toBe(MockWebSocket.CLOSED);

    // And after the swap completes, Low is shown and 0 sockets are open, no extra socket
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cc.isHighRes).toBe(false);
    expect(sockets).toHaveLength(3);
    expect(openSockets()).toBe(0);
    expectAllClosed();
    expect(peakOpen).toBeLessThanOrEqual(2);
    cc.dispose();
  });

  // ── SL-3: nudge chain and terminal state ───────────────────────────────

  it('CLOUD-18835 SL-3 nudge chain to terminal: every chain socket is closed; terminal opens no socket in 120 s', async () => {
    // Given a visible base in archive that painted frames
    const { cc, base } = await setupVisibleBase();

    // When the base gets a 301 after frames -> first rebuild
    send301(base.dc, T0 + 5_000);
    await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);
    expect(sockets).toHaveLength(2);
    expect(getWS(1).url).toContain(`stream=${SECONDARY}&`);
    const r1 = await connectPc(1, 'r1');
    await vi.advanceTimersByTimeAsync(500);
    expect(r1.ws.readyState).toBe(MockWebSocket.CLOSED);
    expect(openSockets()).toBe(0);

    // When the rebuilt session dies at its open position -> one nudge rebuild
    send301(r1.dc, positionOf(r1.ws));
    await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);
    expect(sockets).toHaveLength(3);
    expect(getWS(2).url).toContain(`stream=${SECONDARY}&`);
    expect(openSockets()).toBe(1);
    const r2 = await connectPc(2, 'r2');
    await vi.advanceTimersByTimeAsync(500);
    expect(r2.ws.readyState).toBe(MockWebSocket.CLOSED);

    // When the nudge session dies at its open position too -> handOff, terminal
    send301(r2.dc, positionOf(r2.ws));
    await vi.advanceTimersByTimeAsync(60_000);

    // Then the chain made at most 2 rebuild sockets, all are closed, 0 open, terminal is visible
    expect(sockets.length).toBeLessThanOrEqual(3);
    expectAllClosed();
    expect(openSockets()).toBe(0);
    expect(terminalStateOf(cc)).toEqual(expect.objectContaining({ role: 'base' }));
    expect(peakOpen).toBeLessThanOrEqual(2);

    // And no socket is made in the next 120 s
    const count = sockets.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveLength(count);
    expect(openSockets()).toBe(0);
    cc.dispose();
  });

  // ── SL-4: wrapper disposed during its handshake ─────────────────────────

  describe('SL-4: a wrapper disposed during its handshake closes its socket', () => {
    it('CLOUD-18835 SL-4a user seek while a base 301 rebuild is in its handshake', async () => {
      // Given a visible base whose 301 started a rebuild that is still in its handshake
      const { cc, base } = await setupVisibleBase();
      send301(base.dc, T0 + 5_000);
      await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);
      expect(sockets).toHaveLength(2);
      await offerOnly(1);
      expect(getWS(1).readyState).toBe(MockWebSocket.OPEN);

      // When the user seeks before that rebuild's ICE connects
      cc.updatePosition(T0 + 120_000);
      await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);

      // Then at most one base handshake socket is open; every older socket is closed
      expect(openSocketsFor(SECONDARY)).toBeLessThanOrEqual(1);
      expectAllClosed(sockets.slice(0, -1));
      expect(peakOpen).toBeLessThanOrEqual(2);

      // When the newest wrapper connects, then 0 sockets are open
      await connectPc(sockets.length - 1, 'low-after-seek');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(openSockets()).toBe(0);
      expectAllClosed();
      cc.dispose();
    });

    it('CLOUD-18835 SL-4b Low switch while an upgrade 301 rebuild is in its handshake', async () => {
      // Given base + upgrade; the upgrade 301 started an upgrade rebuild still in its handshake
      const { cc, upgrade } = await setupArchiveUpgraded();
      send301(upgrade.dc, T0 + 5_000);
      await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);
      expect(sockets).toHaveLength(3);
      const rebuiltWs = getWS(2);
      expect(rebuiltWs.url).toContain(`stream=${PRIMARY}&`);
      await offerOnly(2);
      expect(rebuiltWs.readyState).toBe(MockWebSocket.OPEN);

      // When the item goes to Low (base is fit: counters keep growing)
      cc.targetStream = TargetStream.LOW;
      await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);

      // Then the in-flight upgrade socket is closed and 0 sockets are open
      expect(rebuiltWs.close).toHaveBeenCalled();
      expect(rebuiltWs.readyState).toBe(MockWebSocket.CLOSED);
      expect(openSocketsFor(PRIMARY)).toBe(0);
      expect(openSockets()).toBe(0);
      expect(peakOpen).toBeLessThanOrEqual(2);
      cc.dispose();
    });

    it('CLOUD-18835 SL-4c repeated 301s while a base rebuild is in its handshake open no second socket', async () => {
      // Given a visible base whose first 301 started a rebuild in its handshake
      const { cc, base } = await setupVisibleBase();
      send301(base.dc, T0 + 5_000);
      await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);
      expect(sockets).toHaveLength(2);
      await offerOnly(1);

      // When the old base DC sends more 301s (G1a/G2 send one per packet)
      for (let i = 1; i <= 3; i++) {
        send301(base.dc, T0 + 5_000 + i * 40);
        await vi.advanceTimersByTimeAsync(500);
      }
      await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);

      // Then no second rebuild socket is made (R-10: one rebuild per wrapper; a 301 from
      // the replaced wrapper does nothing), only the one base handshake is open, and
      // every older socket is closed
      expect(sockets).toHaveLength(2);
      expect(openSocketsFor(SECONDARY)).toBe(1);
      expectAllClosed(sockets.slice(0, -1));
      expect(peakOpen).toBeLessThanOrEqual(2);

      // When the newest wrapper connects, then 0 sockets are open
      await connectPc(sockets.length - 1, 'low-rebuilt');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(openSockets()).toBe(0);
      cc.dispose();
    });

    it('CLOUD-18835 SL-4d Low switch during the first upgrade handshake closes its socket (guard)', async () => {
      // Given a connected base and an upgrade in its handshake
      const cc = new CameraConnection(ccConfig());
      await vi.advanceTimersByTimeAsync(0);
      await connectPc(0, 'low');
      cc.requestHighRes();
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(2);
      await offerOnly(1);
      const upWs = getWS(1);
      expect(upWs.readyState).toBe(MockWebSocket.OPEN);

      // When the item goes to Low before the upgrade ICE connects
      cc.targetStream = TargetStream.LOW;
      await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);

      // Then the upgrade socket is closed and 0 sockets are open
      expect(upWs.close).toHaveBeenCalled();
      expect(upWs.readyState).toBe(MockWebSocket.CLOSED);
      expect(openSockets()).toBe(0);
      expect(peakOpen).toBeLessThanOrEqual(2);
      cc.dispose();
    });

    it('CLOUD-18835 SL-4e dispose during the base handshake closes its socket (guard)', async () => {
      // Given a base in its handshake
      const cc = new CameraConnection(ccConfig());
      await vi.advanceTimersByTimeAsync(0);
      await offerOnly(0);
      expect(getWS(0).readyState).toBe(MockWebSocket.OPEN);

      // When the camera connection is disposed
      cc.dispose();
      await vi.advanceTimersByTimeAsync(0);

      // Then the socket is closed and no socket is made later
      expectAllClosed();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sockets).toHaveLength(1);
      expect(openSockets()).toBe(0);
    });

    it('CLOUD-18835 SL-4f archive to live flip during the upgrade handshake closes the old sockets (guard)', async () => {
      // Given a connected base and an upgrade in its handshake (archive)
      const cc = new CameraConnection(ccConfig());
      await vi.advanceTimersByTimeAsync(0);
      await connectPc(0, 'low');
      cc.requestHighRes();
      await vi.advanceTimersByTimeAsync(0);
      await offerOnly(1);
      const oldUpWs = getWS(1);
      const before = sockets.length;

      // When the user goes to live (full rebuild of the session)
      cc.updatePosition(0);
      await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);

      // Then the old sockets are closed; only sockets of the new session can be open
      expectAllClosed(sockets.slice(0, before));
      expect(oldUpWs.close).toHaveBeenCalled();
      expect(openSockets()).toBeLessThanOrEqual(2);
      expect(peakOpen).toBeLessThanOrEqual(2);
      cc.dispose();
      expect(openSockets()).toBe(0);
    });
  });

  // ── SL-5: ICE 'failed' before 'connected' on a rebuilt wrapper ──────────

  describe('SL-5: a rebuilt wrapper whose ICE fails before connect closes its socket', () => {
    it('CLOUD-18835 SL-5a base failure rebuild: ICE failed before connect closes its socket; the retry closes on connect (guard)', async () => {
      // Given a visible base whose PC fails after connect -> today's base rebuild
      const { cc, base } = await setupVisibleBase();
      base.pc.simulateIceStateChange('failed');
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(2);
      const b1Ws = getWS(1);
      expect(b1Ws.url).toContain(`stream=${SECONDARY}&`);

      // When the rebuilt wrapper's ICE goes to failed before connected
      await offerOnly(1);
      getPC(1).simulateIceStateChange('failed');
      await vi.advanceTimersByTimeAsync(0);

      // Then its socket is closed
      expect(b1Ws.close).toHaveBeenCalled();
      expect(b1Ws.readyState).toBe(MockWebSocket.CLOSED);

      // When the CC retries and the retry connects
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sockets.length).toBeGreaterThanOrEqual(3);
      expect(openSockets()).toBeLessThanOrEqual(1);
      await connectPc(sockets.length - 1, 'low-retry');
      await vi.advanceTimersByTimeAsync(1_000);

      // Then every socket is closed
      expectAllClosed();
      expect(peakOpen).toBeLessThanOrEqual(2);
      cc.dispose();
    });

    it('CLOUD-18835 SL-5b upgrade handshakes that all fail before connect leave no open socket (guard)', async () => {
      // Given a connected base and an upgrade request
      const cc = new CameraConnection(ccConfig());
      await vi.advanceTimersByTimeAsync(0);
      await connectPc(0, 'low');
      cc.requestHighRes();
      await vi.advanceTimersByTimeAsync(0);

      // When every upgrade attempt fails ICE before connected, until the CC gives up
      for (let round = 0; round < 6; round++) {
        const idx = sockets.length - 1;
        if (getWS(idx).readyState === MockWebSocket.OPEN && getPC(idx).iceConnectionState === 'new') {
          await offerOnly(idx);
          getPC(idx).simulateIceStateChange('failed');
        }
        await vi.advanceTimersByTimeAsync(15_000);
        expect(openSockets()).toBeLessThanOrEqual(1);
      }

      // Then every socket is closed and the CC stays on the base
      expect(sockets.length).toBeGreaterThanOrEqual(3);
      expectAllClosed();
      expect(cc.isHighRes).toBe(false);
      expect(peakOpen).toBeLessThanOrEqual(2);
      cc.dispose();
    });

    it('CLOUD-18835 SL-5c base 301 rebuild: ICE failed before connect closes its socket; retry or terminal leaves 0 open', async () => {
      // Given a visible base whose 301 started a rebuild
      const { cc, base } = await setupVisibleBase();
      send301(base.dc, T0 + 5_000);
      await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);
      expect(sockets).toHaveLength(2);
      const b1Ws = getWS(1);
      expect(b1Ws.url).toContain(`stream=${SECONDARY}&`);

      // When the rebuilt wrapper's ICE goes to failed before connected
      await offerOnly(1);
      getPC(1).simulateIceStateChange('failed');
      await vi.advanceTimersByTimeAsync(0);

      // Then its socket is closed
      expect(b1Ws.close).toHaveBeenCalled();
      expect(b1Ws.readyState).toBe(MockWebSocket.CLOSED);

      // When the CC handles the failure (retry or terminal) for up to 15 s
      await vi.advanceTimersByTimeAsync(15_000);
      expect(openSockets()).toBeLessThanOrEqual(1);
      expectAllClosed(sockets.slice(0, -1));
      if (openSockets() === 1) {
        // A retry is in flight: when it connects, its socket closes.
        await connectPc(sockets.length - 1, 'low-retry');
        await vi.advanceTimersByTimeAsync(1_000);
      }

      // Then 0 sockets are open
      expect(openSockets()).toBe(0);
      expectAllClosed();
      expect(peakOpen).toBeLessThanOrEqual(2);
      cc.dispose();
    });
  });

  // ── SL-6: user seek clears a visible-base terminal ──────────────────────

  it('CLOUD-18835 SL-6 user seek clears a visible-base terminal: the reopened stream=1 socket closes on ICE connect', async () => {
    // Given a visible base with no frame and no packet whose 301 (beforeFirstFrame) made it terminal
    const { cc, base } = await setupSilentVisibleBase();
    send301(base.dc, T0 + 40);
    await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);
    expect(terminalStateOf(cc)).toEqual(expect.objectContaining({ role: 'base' }));
    expect(openSockets()).toBe(0);
    const before = sockets.length;

    // When the user seeks
    const p = T0 + 120_000;
    cc.updatePosition(p);
    await vi.advanceTimersByTimeAsync(FIX_GRACE_MS);

    // Then exactly one new stream=1 socket opens at the seek position
    expect(sockets).toHaveLength(before + 1);
    const reopenedWs = getWS(before);
    expect(reopenedWs.url).toContain(`stream=${SECONDARY}&`);
    expect(positionOf(reopenedWs)).toBe(p);
    expect(openSockets()).toBe(1);

    // When its ICE connects
    await connectPc(before, 'low-reopened');
    await vi.advanceTimersByTimeAsync(1_000);

    // Then its socket closes and 0 sockets are open
    expect(reopenedWs.close).toHaveBeenCalledTimes(1);
    expect(reopenedWs.readyState).toBe(MockWebSocket.CLOSED);
    expect(openSockets()).toBe(0);
    expectAllClosed();
    expect(peakOpen).toBeLessThanOrEqual(2);
    cc.dispose();
  });
});
