// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

// CLOUD-18835 GAP-B: facade terminal surface.
// - FT-1 noMedia error tuple (guard)
// - FT-2 replay of a terminal state to a late subscriber (red)
// - FT-3 recovery after a terminal clear (guard)
// - FT-4 the real Low path: updateAvailableStreams (guard)
// - FT-5 origin of the bookmark seek: static updateCameraPosition (guard)
// - FT-6 shared stall/noMedia budget in one span (red, new module)
// Constraints C1 (signaling closed after ICE) and C2 (no in-band renegotiation) are not touched.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mock StreamManager & CameraConnection ──────────────────────────────────
// Copied from tests/unit/legacy-adapter.test.ts:8-142, plus a settable
// terminalState field and an on('terminal') emitter helper.

const { mockState, MockStreamManager, MockCameraConnection } = vi.hoisted(() => {
  const mockState = {
    configureArgs: null as any,
    configureCalls: 0,
    connections: new Map<string, any>(),
    lastConnectArgs: null as any,
    positionCalls: [] as any[],
    cameraPositionCalls: [] as any[],
    speedCalls: [] as any[],
    togglePlayingCalls: 0,
    closeAllCalls: 0,
    disposed: false,
  };

  class MockCameraConnection {
    connectionKey: string;
    private _listeners = new Map<string, Array<(...args: any[]) => void>>();

    constructor(connectionKey: string) {
      this.connectionKey = connectionKey;
    }

    on(event: string, listener: (...args: any[]) => void): () => void {
      if (!this._listeners.has(event)) {
        this._listeners.set(event, []);
      }
      this._listeners.get(event)!.push(listener);
      return () => {
        const listeners = this._listeners.get(event);
        if (listeners) {
          const idx = listeners.indexOf(listener);
          if (idx >= 0) listeners.splice(idx, 1);
        }
      };
    }

    /** Test helper: emit an event to all registered listeners. */
    _emit(event: string, detail: any): void {
      const listeners = this._listeners.get(event);
      if (listeners) {
        for (const listener of [...listeners]) {
          listener(detail);
        }
      }
    }

    /** Test helper: get count of active listeners for an event. */
    _listenerCount(event: string): number {
      return this._listeners.get(event)?.length ?? 0;
    }

    /** Test helper: set terminalState and emit the CC 'terminal' event (detail or null). */
    _setTerminal(detail: { role: 'base' | 'upgrade'; cause: string; positionMs: number } | null): void {
      this.terminalState = detail;
      this._emit('terminal', detail);
    }

    updatePosition = vi.fn();
    updateSpeed = vi.fn();
    setDataPaused = vi.fn().mockReturnValue(true);
    activeStreamIndex = 1;
    activeStream: MediaStream | null = null;
    unsupportedCodec: string | null = null;
    terminalState: { role: 'base' | 'upgrade'; cause: string; positionMs: number } | null = null;
    targetStream: any = undefined;
    getPlayingCodec = vi.fn().mockResolvedValue('video/H265');
    setVideoElement = vi.fn();
    dispose = vi.fn().mockResolvedValue(undefined);
  }

  class MockStreamManager {
    static _instance: MockStreamManager | null = null;

    static configure(config: any): void {
      mockState.configureArgs = config;
      mockState.configureCalls++;
      MockStreamManager._instance = new MockStreamManager();
    }

    static getInstance(): MockStreamManager {
      if (!MockStreamManager._instance) {
        throw new Error('StreamManager not configured');
      }
      return MockStreamManager._instance;
    }

    static reset(): void {
      MockStreamManager._instance = null;
    }

    connect(config: any, videoElement?: HTMLVideoElement): MockCameraConnection {
      mockState.lastConnectArgs = { config, videoElement };
      const key = `${config.systemId}:${config.cameraId}`;
      let connection = mockState.connections.get(key);
      if (!connection) {
        connection = new MockCameraConnection(key);
        mockState.connections.set(key, connection);
      }
      return connection;
    }

    getConnection(key: string): MockCameraConnection | null {
      return mockState.connections.get(key) ?? null;
    }

    updatePosition(positionMs?: number): void {
      mockState.positionCalls.push(positionMs);
    }

    updateCameraPosition(cameraId: { id: string; systemId: string }, positionMs: number): void {
      mockState.cameraPositionCalls.push({ cameraId, positionMs });
    }

    togglePlaying(): void {
      mockState.togglePlayingCalls++;
    }

    updateSpeed(speed: number | 'unlimited'): void {
      mockState.speedCalls.push(speed);
    }

    async closeAll(): Promise<void> {
      mockState.closeAllCalls++;
      mockState.disposed = true;
    }
  }

  return { mockState, MockStreamManager, MockCameraConnection };
});

vi.mock('../../src/core/stream-manager', () => ({
  StreamManager: MockStreamManager,
}));

vi.mock('../../src/core/camera-connection', () => ({
  CameraConnection: MockCameraConnection,
}));

// ─── Imports (after mock setup) ─────────────────────────────────────────────

import { WebRTCStreamManager } from '../../src/facade/legacy-adapter';
import { AvailableStreams, TargetStream } from '../../src/types';
import type { WebRtcUrlConfig } from '../../src/types';

// ─── Helpers ────────────────────────────────────────────────────────────────

type Tuple = [MediaStream | null, string | null, WebRTCStreamManager];

/** The facade error for no media. ConnectionError.noMedia does not exist yet (FA-1). */
const NO_MEDIA = 'noMedia';

function resetMockState(): void {
  mockState.configureArgs = null;
  mockState.configureCalls = 0;
  mockState.connections.clear();
  mockState.lastConnectArgs = null;
  mockState.positionCalls = [];
  mockState.cameraPositionCalls = [];
  mockState.speedCalls = [];
  mockState.togglePlayingCalls = 0;
  mockState.closeAllCalls = 0;
  mockState.disposed = false;
  MockStreamManager.reset();
}

async function resetFacade(): Promise<void> {
  await WebRTCStreamManager.closeAll();
  WebRTCStreamManager.logger = undefined;
  WebRTCStreamManager.USE_UNRELIABLE_DATA_CHANNEL = true;
  WebRTCStreamManager.RELAY_URL = '{systemId}.relay.vmsproxy.com';
  WebRTCStreamManager.maxBehind = 5;
  WebRTCStreamManager.USE_RELAY_PREFIX = false;
  WebRTCStreamManager.position = 0;
}

function makeUrlConfig(systemId: string, cameraId: string): WebRtcUrlConfig {
  return {
    systemId,
    cameraId,
    accessToken: 'test-token',
    targetStream: TargetStream.AUTO,
  } as WebRtcUrlConfig;
}

/** Connect and subscribe; returns the received tuples and the CC mock. */
function connectAndCollect(systemId = 'sys1', cameraId = 'cam1') {
  const received: Tuple[] = [];
  const sub = WebRTCStreamManager.connect(makeUrlConfig(systemId, cameraId)).subscribe((t) =>
    received.push(t as unknown as Tuple),
  );
  const connection = mockState.connections.get(`${systemId}:${cameraId}`) as InstanceType<
    typeof MockCameraConnection
  >;
  return { received, sub, connection };
}

/** Dynamic import that maps only a missing module to {} (G2 load() pattern). */
async function load(path: string): Promise<any> {
  try {
    return await import(/* @vite-ignore */ path);
  } catch (err) {
    const message = String((err as Error)?.message ?? err);
    if (/Failed to load url|Cannot find module|Does the file exist/i.test(message)) {
      return {};
    }
    throw err;
  }
}

const BUDGET = '../../src/core/role-span-budget';

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('CLOUD-18835 GAP-B facade terminal surface', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMockState();
  });

  afterEach(async () => {
    await resetFacade();
    resetMockState();
    vi.useRealTimers();
  });

  it('CLOUD-18835 FT-1 a CC noMedia error gives the tuple [null, noMedia, instance] and mediaStream$.value', () => {
    // Given a subscribed facade connection
    const { received, sub, connection } = connectAndCollect();
    expect(received).toHaveLength(0);

    // When the CC emits 'error' with 'noMedia'
    connection._emit('error', NO_MEDIA);

    // Then the observable gets [null, 'noMedia', instance] (the UNAVAILABLE tile path)
    expect(received).toHaveLength(1);
    const [stream, error, instance] = received[0];
    expect(stream).toBeNull();
    expect(error).toBe(NO_MEDIA);
    expect(instance).toBeInstanceOf(WebRTCStreamManager);
    // And mediaStream$.value is that same tuple
    expect(instance.mediaStream$.value).toBe(received[0]);
    sub.unsubscribe();
  });

  it('CLOUD-18835 FT-2 a late subscriber to a terminal connection gets [null, noMedia], never the stale stream', () => {
    // Given a connection that played a stream and then went terminal (noMedia)
    const first = connectAndCollect();
    const staleStream = { id: 'stale-before-terminal' } as unknown as MediaStream;
    first.connection.activeStream = staleStream;
    first.connection._emit('track', { streams: [staleStream] });
    first.connection._setTerminal({ role: 'base', cause: 'noMedia', positionMs: 1_700_000_000_000 });
    first.connection._emit('error', NO_MEDIA);

    // When a new subscriber connects to the same camera (second cell, or the player made again)
    const late = connectAndCollect();
    expect(late.connection).toBe(first.connection);

    // Then it gets [null, 'noMedia', instance] and no [stream, null] tuple of the stale activeStream
    expect(late.received.length).toBeGreaterThanOrEqual(1);
    expect(late.received.some(([s, e]) => s !== null && e === null)).toBe(false);
    const last = late.received[late.received.length - 1];
    expect(last[0]).toBeNull();
    expect(last[1]).toBe(NO_MEDIA);
    expect(last[2].mediaStream$.value).toEqual([null, NO_MEDIA, last[2]]);

    first.sub.unsubscribe();
    late.sub.unsubscribe();
  });

  it('CLOUD-18835 FT-3 after a terminal clear and a new track the facade emits [stream, null, instance]', () => {
    // Given a subscribed connection that went terminal
    const { received, sub, connection } = connectAndCollect();
    connection._setTerminal({ role: 'base', cause: 'noMedia', positionMs: 1_700_000_000_000 });
    connection._emit('error', NO_MEDIA);
    expect(received[received.length - 1][1]).toBe(NO_MEDIA);

    // When the terminal clears (user seek, T-3) and the rebuilt base fires 'track'
    connection._setTerminal(null);
    const fresh = { id: 'rebuilt-base' } as unknown as MediaStream;
    connection.activeStream = fresh;
    connection._emit('track', { streams: [fresh] });

    // Then the facade emits [stream, null, instance] so the player recovers
    const last = received[received.length - 1];
    expect(last[0]).toBe(fresh);
    expect(last[1]).toBeNull();
    expect(last[2].mediaStream$.value).toBe(last);

    // And a late subscriber after the clear also gets the fresh stream
    const late = connectAndCollect();
    const lateLast = late.received[late.received.length - 1];
    expect(lateLast[0]).toBe(fresh);
    expect(lateLast[1]).toBeNull();

    sub.unsubscribe();
    late.sub.unsubscribe();
  });

  it('CLOUD-18835 FT-4 updateAvailableStreams([SECONDARY], resumeAtMs) sets LOW and does not seek; the blocked-codec branch seeks with the user origin', () => {
    // Given a facade instance whose connection plays (unsupportedCodec null)
    const { received, sub, connection } = connectAndCollect();
    const stream = { id: 'high' } as unknown as MediaStream;
    connection._emit('track', { streams: [stream] });
    const instance = received[0][2];
    const resumeAtMs = 1_700_000_123_456;

    // When the player sends step 6 (switch to Low) as VP:594-605 does
    instance.updateAvailableStreams([AvailableStreams.SECONDARY], resumeAtMs);

    // Then the target is LOW and no seek is made (the Low swap is a target change only;
    // the CC owns the reveal, CC-LOW-*). Overlaps legacy-adapter.test.ts "leaves the position
    // of a playing camera alone"; kept here with the LOW target check.
    expect(connection.targetStream).toBe(TargetStream.LOW);
    expect(connection.updatePosition).not.toHaveBeenCalled();

    // Given the blocked-codec state (documents LA:513-515)
    connection.unsupportedCodec = 'transcodingRequired';
    connection.updatePosition.mockClear();

    // When the same call comes
    instance.updateAvailableStreams([AvailableStreams.SECONDARY], resumeAtMs);

    // Then it seeks to resumeAtMs with the default ('user') origin, never 'resync'.
    // Reason: it runs before the target change and is user intent. A 'resync' seek is
    // ignored by a terminal CC (T-4), so routing it through the facade instance
    // updatePosition() (which passes 'resync' after FA-2) would lose resumeAtMs.
    expect(connection.updatePosition).toHaveBeenCalledTimes(1);
    const args = connection.updatePosition.mock.calls[0];
    expect(args[0]).toBe(resumeAtMs);
    expect(args[1] === undefined || args[1] === 'user').toBe(true);
    expect(connection.targetStream).toBe(TargetStream.LOW);
    sub.unsubscribe();
  });

  it('CLOUD-18835 FT-5 bookmark seek: static updateCameraPosition reaches connection.updatePosition(p) with no resync origin', async () => {
    // Given a configured facade (mocked StreamManager)
    const { sub } = connectAndCollect('sys1', 'cam1');
    const camera = { id: 'cam1', systemId: 'sys1' };
    const p = 1_700_000_222_000;

    // When the bookmark path seeks one camera (WGL:1703)
    WebRTCStreamManager.updateCameraPosition(camera, p);

    // Then the facade forwards camera and position unchanged to StreamManager
    expect(mockState.cameraPositionCalls).toEqual([{ cameraId: camera, positionMs: p }]);
    sub.unsubscribe();

    // Given the real StreamManager (stream-manager.ts:511-520) with one connection
    const actual = await vi.importActual<typeof import('../../src/core/stream-manager')>(
      '../../src/core/stream-manager',
    );
    const sm = new actual.StreamManager({ relayUrl: '{systemId}.relay.example.com' } as any);
    const cc = new MockCameraConnection('sys1:cam1');
    (sm as any).connections.set('sys1:cam1', cc);

    try {
      // When updateCameraPosition is called
      sm.updateCameraPosition(camera, p);

      // Then the connection gets updatePosition(p) and no 'resync' origin (user path, CC-POS-1)
      expect(cc.updatePosition).toHaveBeenCalledTimes(1);
      const args = cc.updatePosition.mock.calls[0];
      expect(args[0]).toBe(p);
      expect(args[1]).not.toBe('resync');
    } finally {
      try {
        (sm as any).dispose?.();
      } catch {
        // Cleanup only.
      }
    }
  });

  it('CLOUD-18835 FT-6 stall then noMedia in one base span share one budget: retry, then terminal', async () => {
    // Given the RoleSpanBudget module (new, G2)
    const mod = await load(BUDGET);
    expect(typeof mod.RoleSpanBudget).toBe('function');
    const b = new mod.RoleSpanBudget();
    const p = 100_000;
    const t = 0;

    // When a stall is recorded for the base role, then retry
    expect(b.record('base', 'stall', p, t)).toBe('retry');

    // When a noMedia follows in the same span (1000 ms away, 15 s later), then terminal
    // (CC-TERM-1: "no-media or stall 1, then 0" is one shared budget)
    expect(b.record('base', 'noMedia', p + 1000, t + 15_000)).toBe('terminal');
    expect(b.isTerminalAt('base', p)).toBe(true);

    // And the sharing is symmetric: noMedia then stall in one upgrade span, then retry, terminal
    // (BG-3 covers only same-kind pairs; this is the cross-kind case.)
    const q = 300_000;
    expect(b.record('upgrade', 'noMedia', q, t)).toBe('retry');
    expect(b.record('upgrade', 'stall', q + 2000, t + 13_000)).toBe('terminal');
    expect(b.isTerminalAt('upgrade', q)).toBe(true);
  });
});
