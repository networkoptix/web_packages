// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

/**
 * CLOUD-18835, test group G1 (see claudedocs/CLOUD-18835/01-red-test-matrix.md):
 * signaling socket disposal (C1), no in-band offer handling (C2), 301 wire format.
 *
 * Real PeerConnectionWrapper / SignalingChannel / CameraConnection on browser
 * fakes (WebSocket, RTCPeerConnection, RTCDataChannel). Nothing in src is mocked.
 *
 * Constraints these tests protect:
 * - C1: the signaling WebSocket is disposed when ICE connects. No test needs an
 *   open socket after connect.
 * - C2: an SDP offer that arrives after connect is never answered.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  PeerConnectionWrapper,
  type PeerConnectionConfig,
} from '../../src/core/peer-connection';
import {
  CameraConnection,
  type CameraConnectionConfig,
} from '../../src/core/camera-connection';
import {
  AvailableStreams,
  PeerState,
  TargetStream,
  isConfirmationMessage,
  isStreamChangeMessage,
} from '../../src/types';

// ─── Mock WebSocket (copied from peer-connection.test.ts) ───────────────────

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

// ─── Mock RTCPeerConnection (copied, plus getReceivers/addTransceiver and
//     per-PC inbound-rtp video stats for the real CameraConnection) ─────────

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

beforeEach(() => {
  pcs = [];
  sockets = [];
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

/** Parsed payloads of everything sent on a socket. */
function sentPayloads(ws: MockWebSocket): Record<string, unknown>[] {
  return ws.send.mock.calls.map(([raw]) => JSON.parse(raw as string));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const OFFER = { sdp: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n' } };
const OFFER_2 = { sdp: { type: 'offer', sdp: 'v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\n' } };

const PCW_CONFIG: PeerConnectionConfig = {
  signalingUrl: 'wss://example.com/webrtc?stream=0',
  iceServers: [{ urls: 'stun:stun.example.com' }],
};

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
 * (which disposes the socket).
 */
async function connectPc(index: number, id: string) {
  const pc = getPC(index);
  const ws = getWS(index);
  ws.simulateMessage(OFFER);
  await flush();
  const dc = new MockDataChannel();
  pc.simulateDataChannel(dc);
  const media = makeMockStream(id, false);
  pc.simulateTrack(media.track, [media.stream]);
  pc.simulateIceStateChange('connected');
  await vi.advanceTimersByTimeAsync(0);
  return { pc, ws, dc, ...media };
}

/** A wrapper that completed offer/answer, has an open DC and ICE connected. */
async function makeConnectedWrapper() {
  const wrapper = new PeerConnectionWrapper(PCW_CONFIG);
  const pc = getPC();
  const ws = getWS();
  ws.simulateMessage(OFFER);
  await flush();
  const dc = new MockDataChannel();
  pc.simulateDataChannel(dc);
  pc.simulateIceStateChange('connected');
  await flush();
  return { wrapper, pc, ws, dc };
}

/** A wrapper with only a DC attached (enough for DC-message tests). */
function makeDcWrapper() {
  const wrapper = new PeerConnectionWrapper(PCW_CONFIG);
  const pc = getPC();
  const dc = new MockDataChannel();
  pc.simulateDataChannel(dc);
  return { wrapper, pc, dc };
}

/** New PCW getters from the shared contract (section 4.1), read through a cast. */
interface StreamChangeGetters {
  streamChange: Record<string, unknown> | null | undefined;
  streamChangeCount: number | undefined;
}
function scGetters(wrapper: PeerConnectionWrapper): StreamChangeGetters {
  return wrapper as unknown as StreamChangeGetters;
}

// ─── C1: signaling socket disposal ──────────────────────────────────────────

describe('CLOUD-18835 G1: signaling socket disposal (C1)', () => {
  it('CLOUD-18835 C1-1 closes the signaling WebSocket when ICE reaches connected', async () => {
    // Given a wrapper that finished offer/answer
    const wrapper = new PeerConnectionWrapper(PCW_CONFIG);
    const ws = getWS();
    ws.simulateMessage(OFFER);
    await flush();
    expect(ws.close).not.toHaveBeenCalled();

    // When ICE reaches connected
    getPC().simulateIceStateChange('connected');
    await flush();

    // Then the socket is closed once and the wrapper is connected
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(ws.readyState).toBe(MockWebSocket.CLOSED);
    expect(wrapper.state).toBe(PeerState.connected);
    wrapper.dispose();
    expect(ws.close).toHaveBeenCalledTimes(1);
  });

  it('CLOUD-18835 C1-2 closes the signaling WebSocket when ICE reaches completed', async () => {
    // Given a wrapper that finished offer/answer
    const wrapper = new PeerConnectionWrapper(PCW_CONFIG);
    const ws = getWS();
    ws.simulateMessage(OFFER);
    await flush();

    // When ICE reaches completed
    getPC().simulateIceStateChange('completed');
    await flush();

    // Then the socket is closed once
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(ws.readyState).toBe(MockWebSocket.CLOSED);
    expect(wrapper.state).toBe(PeerState.connected);
  });

  it('CLOUD-18835 C1-3 opens no new socket after connect', async () => {
    // Given a connected wrapper (socket already closed)
    const { wrapper, ws, dc } = await makeConnectedWrapper();
    expect(wsCtor).toHaveBeenCalledTimes(1);
    const sendsAtConnect = ws.send.mock.calls.length;

    // When every DC command is sent and the DC delivers a 301
    wrapper.sendSeek(1_234_000);
    wrapper.sendPause();
    wrapper.sendResume();
    wrapper.sendNextFrame('cam1');
    dc.simulateMessage(JSON.stringify({ deviceId: 'cam1', timestampMs: 1_234_000, status: 301 }));
    await vi.advanceTimersByTimeAsync(15_000);

    // Then commands go over the DC, no socket is constructed and the closed one gets nothing
    expect(dc.send).toHaveBeenCalledTimes(4);
    expect(wsCtor).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    expect(ws.send).toHaveBeenCalledTimes(sendsAtConnect);
    expect(openSockets()).toBe(0);
  });

  it('CLOUD-18835 C1-4 dispose before connect closes the socket', () => {
    // Given a wrapper that is not connected yet
    const wrapper = new PeerConnectionWrapper(PCW_CONFIG);
    const ws = getWS();
    expect(ws.readyState).toBe(MockWebSocket.OPEN);

    // When it is disposed
    wrapper.dispose();

    // Then its socket is closed
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(openSockets()).toBe(0);
  });
});

// ─── C1 integration: real CameraConnection + real PeerConnectionWrapper ─────

const T0 = 1_700_000_000_000;

function urlConfig(): CameraConnectionConfig['signalingUrl'] {
  return (stream, _delivery, _metadata, positionMs) =>
    `wss://example.com/webrtc?stream=${stream}&positionMs=${positionMs}`;
}

function ccConfig(): CameraConnectionConfig {
  return {
    connectionKey: 'sys1:cam1',
    signalingUrl: urlConfig(),
    availableStreams: [AvailableStreams.PRIMARY, AvailableStreams.SECONDARY],
    initialStream: AvailableStreams.SECONDARY,
    iceServers: [{ urls: 'stun:stun.example.com' }],
    initialPosition: T0,
    enableMetadata: false,
  };
}

/** Archive at T0: base (stream=1) and upgrade (stream=0) connected, upgrade visible. */
async function setupArchiveUpgraded() {
  const cc = new CameraConnection(ccConfig());
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(1);
  expect(getWS(0).url).toContain('stream=1');
  const base = await connectPc(0, 'low');

  cc.requestHighRes();
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(2);
  expect(getWS(1).url).toContain('stream=0');
  const upgrade = await connectPc(1, 'high');
  expect(cc.isHighRes).toBe(true);

  // Both PCs deliver DC timestamps and decoded frames for a while.
  for (let i = 1; i <= 4; i++) {
    base.dc.simulateMessage(JSON.stringify({ timestampMs: T0 + i * 500, rtpTimestamp: i * 45_000 }));
    upgrade.dc.simulateMessage(JSON.stringify({ timestampMs: T0 + i * 500, rtpTimestamp: i * 45_000 }));
    await vi.advanceTimersByTimeAsync(500);
  }
  return { cc, base, upgrade };
}

describe('CLOUD-18835 G1: zero open sockets through the ticket flow (C1 integration)', () => {
  it('CLOUD-18835 C1-5 integration keeps zero open sockets through seek and Low switch', async () => {
    // Given base and upgrade connected in archive
    const { cc, base, upgrade } = await setupArchiveUpgraded();
    expect(openSockets()).toBe(0);
    expect(base.ws.close).toHaveBeenCalledTimes(1);
    expect(upgrade.ws.close).toHaveBeenCalledTimes(1);
    const sendsAtConnect = sockets.map((ws) => ws.send.mock.calls.length);

    // When the user seeks
    cc.updatePosition(T0 + 60_000);
    await vi.advanceTimersByTimeAsync(0);
    base.dc.simulateMessage(JSON.stringify({ timestampMs: T0 + 60_040, rtpTimestamp: 900_000 }));
    upgrade.dc.simulateMessage(JSON.stringify({ timestampMs: T0 + 60_040, rtpTimestamp: 900_000 }));
    await vi.advanceTimersByTimeAsync(1_000);

    // Then the seek went over the DC and no socket is open
    expect(upgrade.dc.sent).toContain(`{"seek":${T0 + 60_000}.0}`);
    expect(openSockets()).toBe(0);

    // When the item goes to Low (base is fit: packets and frames keep growing)
    cc.targetStream = TargetStream.LOW;
    await vi.advanceTimersByTimeAsync(1_000);

    // Then still zero open sockets and the closed sockets got nothing new
    expect(cc.isHighRes).toBe(false);
    expect(openSockets()).toBe(0);
    expect(sockets).toHaveLength(2);
    expect(sockets.map((ws) => ws.send.mock.calls.length)).toEqual(sendsAtConnect);
    cc.dispose();
    expect(openSockets()).toBe(0);
  });

  it('CLOUD-18835 C1-6 integration 301 rebuild opens exactly one new socket that closes on its ICE connect', async () => {
    // Given base + upgrade connected in archive, upgrade has decoded frames
    const { cc, upgrade } = await setupArchiveUpgraded();
    expect(sockets).toHaveLength(2);
    const upgradeSendsAtConnect = upgrade.ws.send.mock.calls.length;

    // When the upgrade DC reports a codec change (6.1.x status 301)
    upgrade.dc.simulateMessage(
      JSON.stringify({ deviceId: 'cam1', timestampMs: T0 + 5_000, status: 301 }),
    );
    // Two QUALITY_POLL_MS ticks: room for a getStats-based classification
    // (two samples) without tying the test to one rebuild timing.
    await vi.advanceTimersByTimeAsync(2_000);

    // Then exactly one new socket is constructed (the rebuilt upgrade, stream=0)
    expect(sockets).toHaveLength(3);
    const rebuiltWs = getWS(2);
    expect(rebuiltWs.url).toContain('stream=0');
    expect(openSockets()).toBe(1);

    // When the new wrapper's ICE connects
    await connectPc(2, 'high-rebuilt');
    await vi.advanceTimersByTimeAsync(1_000);

    // Then that socket closes, the old one stays closed and got nothing, no socket is open
    expect(rebuiltWs.close).toHaveBeenCalledTimes(1);
    expect(rebuiltWs.readyState).toBe(MockWebSocket.CLOSED);
    expect(upgrade.ws.readyState).toBe(MockWebSocket.CLOSED);
    expect(upgrade.ws.send).toHaveBeenCalledTimes(upgradeSendsAtConnect);
    expect(sockets).toHaveLength(3);
    expect(openSockets()).toBe(0);
    cc.dispose();
  });
});

// ─── C2: no in-band offer handling ──────────────────────────────────────────

describe('CLOUD-18835 G1: no in-band SDP offer handling (C2)', () => {
  it('CLOUD-18835 C2-1 ignores an SDP offer delivered after the socket was disposed', async () => {
    // Given a connected wrapper (socket disposed on ICE connected)
    const { wrapper, pc, ws } = await makeConnectedWrapper();
    expect(pc.setRemoteDescription).toHaveBeenCalledTimes(1);
    const sendsAtConnect = ws.send.mock.calls.length;
    const stateListener = vi.fn();
    wrapper.on('statechange', stateListener);

    // When the fake socket still dispatches a renegotiation offer (VMS-62289 shape)
    ws.simulateMessage(OFFER_2);
    await flush();
    await vi.advanceTimersByTimeAsync(0);

    // Then the offer is not applied or answered, state stays connected, nothing is sent
    expect(pc.setRemoteDescription).toHaveBeenCalledTimes(1);
    expect(pc.createAnswer).toHaveBeenCalledTimes(1);
    expect(pc.setLocalDescription).toHaveBeenCalledTimes(1);
    expect(wrapper.state).toBe(PeerState.connected);
    expect(stateListener).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledTimes(sendsAtConnect);
  });

  it('CLOUD-18835 C2-2 never sends an SDP answer after connect', async () => {
    // Given a connected wrapper
    const { ws } = await makeConnectedWrapper();
    const sendsAtConnect = ws.send.mock.calls.length;

    // When later signaling messages arrive (offer, ICE, transcoding + offer)
    ws.simulateMessage(OFFER_2);
    ws.simulateMessage({ ice: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMid: '0' } });
    ws.simulateMessage({ transcoding: { video: true }, ...OFFER_2 });
    await flush();
    await vi.advanceTimersByTimeAsync(0);

    // Then nothing with an sdp member is sent after connect
    const later = sentPayloads(ws).slice(sendsAtConnect);
    expect(later.some((p) => 'sdp' in p)).toBe(false);
    expect(ws.send).toHaveBeenCalledTimes(sendsAtConnect);
  });

  it('CLOUD-18835 C2-3 never sends an error message on the signaling socket (RG13)', async () => {
    // Given / When: (a) connect, DC 301, then ICE failure
    const a = await makeConnectedWrapper();
    a.dc.simulateMessage(JSON.stringify({ timestamp: -1, status: 301 }));
    a.pc.simulateIceStateChange('failed');
    await flush();

    // (b) ICE candidate then signaling error before connect
    new PeerConnectionWrapper(PCW_CONFIG);
    const bPc = getPC();
    const bWs = getWS();
    bWs.simulateMessage(OFFER);
    await flush();
    bPc.simulateIceCandidate({ candidate: 'candidate:2', toJSON: () => ({}) } as unknown as RTCIceCandidate);
    bWs.dispatchEvent(new Event('error'));
    await flush();

    // (c) ICE failure before connect, after the answer
    new PeerConnectionWrapper(PCW_CONFIG);
    const cWs = getWS();
    cWs.simulateMessage(OFFER);
    await flush();
    getPC().simulateIceStateChange('failed');
    await flush();

    // (d) setRemoteDescription rejects
    new PeerConnectionWrapper(PCW_CONFIG);
    getPC().setRemoteDescription.mockRejectedValueOnce(new Error('bad sdp'));
    getWS().simulateMessage(OFFER);
    await flush();

    // Then no payload on any socket has an error member
    const all = sockets.flatMap((ws) => sentPayloads(ws));
    expect(all.length).toBeGreaterThan(0);
    expect(all.some((p) => 'error' in p)).toBe(false);
  });
});

// ─── 301 wire format ────────────────────────────────────────────────────────

describe('CLOUD-18835 G1: status 301 wire format', () => {
  it('CLOUD-18835 W301-1 carries timestampMs and deviceId of a 301 into streamchange', () => {
    // Given a wrapper with a data channel
    const { wrapper, dc } = makeDcWrapper();
    const listener = vi.fn();
    wrapper.on('streamchange', listener);

    // When the server sends a 6.1.x 301
    dc.simulateMessage(JSON.stringify({ deviceId: 'd1', timestampMs: 1_234_000, status: 301 }));

    // Then streamchange carries timestampMs and deviceId
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ timestampMs: 1_234_000, deviceId: 'd1' }),
    );
  });

  it('CLOUD-18835 W301-2 drops unusable 301 fields', () => {
    // JSON cannot carry NaN/Infinity; on the wire they arrive as null.
    const badTimestamps: Array<[string, Record<string, unknown>]> = [
      ['zero', { timestampMs: 0 }],
      ['negative', { timestampMs: -1 }],
      ['NaN (null on the wire)', { timestampMs: null }],
      ['string', { timestampMs: '1234000' }],
      ['missing', {}],
    ];
    for (const [label, fields] of badTimestamps) {
      // Given a fresh wrapper (one 301 per wrapper)
      const { wrapper, dc } = makeDcWrapper();
      const listener = vi.fn();
      wrapper.on('streamchange', listener);

      // When a 301 with an unusable timestampMs arrives
      dc.simulateMessage(JSON.stringify({ status: 301, deviceId: 'd1', ...fields }));

      // Then streamchange is emitted without timestampMs
      expect(listener, label).toHaveBeenCalledTimes(1);
      const detail = listener.mock.calls[0][0] as Record<string, unknown>;
      expect(detail.timestampMs, label).toBeUndefined();
      expect(typeof detail.stream, label).toBe('number');
      wrapper.dispose();
    }

    // Given a fresh wrapper, when deviceId is not a string, then it is left out
    const { wrapper, dc } = makeDcWrapper();
    const listener = vi.fn();
    wrapper.on('streamchange', listener);
    dc.simulateMessage(JSON.stringify({ status: 301, deviceId: 42 }));
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0][0] as Record<string, unknown>).deviceId).toBeUndefined();
  });

  it('CLOUD-18835 W301-3 emits only the first 301 of a wrapper', () => {
    // Given a wrapper with a data channel (G1a/G2 send a 301 per packet)
    const { wrapper, dc } = makeDcWrapper();
    const listener = vi.fn();
    wrapper.on('streamchange', listener);

    // When two 301s arrive
    dc.simulateMessage(JSON.stringify({ deviceId: 'd1', timestampMs: 1_000_000, status: 301 }));
    dc.simulateMessage(JSON.stringify({ deviceId: 'd1', timestampMs: 2_000_000, status: 301 }));

    // Then one event, both counted, the stored detail is the first one
    expect(listener).toHaveBeenCalledTimes(1);
    const sc = scGetters(wrapper);
    expect(sc.streamChangeCount).toBe(2);
    expect(sc.streamChange).toEqual(listener.mock.calls[0][0]);
    expect(sc.streamChange).toEqual(expect.objectContaining({ timestampMs: 1_000_000 }));
  });

  it('CLOUD-18835 W301-4 stops when a streamchange listener disposes the wrapper', () => {
    // Given a wrapper whose streamchange listener disposes it
    const { wrapper, dc } = makeDcWrapper();
    const listener = vi.fn(() => wrapper.dispose());
    wrapper.on('streamchange', listener);

    // When a 301 arrives, then a later one
    dc.simulateMessage(JSON.stringify({ deviceId: 'd1', timestampMs: 1_000_000, status: 301 }));
    dc.simulateMessage(JSON.stringify({ deviceId: 'd1', timestampMs: 2_000_000, status: 301 }));

    // Then the later 301 is not counted and emits nothing
    expect(wrapper.disposed).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(scGetters(wrapper).streamChangeCount).toBe(1);
  });

  it('CLOUD-18835 W301-5 keeps 301 distinct from confirmation and timestamp', () => {
    // Type guards
    expect(isConfirmationMessage({ timestamp: -1, status: 301 })).toBe(false);
    expect(isStreamChangeMessage({ status: 301, timestampMs: 5 })).toBe(true);
    expect(isStreamChangeMessage({ timestamp: -1, status: 301 })).toBe(true);

    // Given a wrapper with a data channel
    const { wrapper, dc } = makeDcWrapper();
    const onTs = vi.fn();
    const onConfirm = vi.fn();
    const onChange = vi.fn();
    wrapper.on('timestamp', onTs);
    wrapper.on('confirmation', onConfirm);
    wrapper.on('streamchange', onChange);

    // When a 301 with a timestampMs arrives
    dc.simulateMessage(JSON.stringify({ deviceId: 'd1', timestampMs: 5, status: 301 }));

    // Then it is a stream change only
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onTs).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
