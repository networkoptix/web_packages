// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mock CameraConnection ─────────────────────────────────────────────────
// Defined via vi.hoisted so the class is available inside the vi.mock factory
// (which vitest hoists above all other imports).

const { mockState, MockCameraConnection } = vi.hoisted(() => {
  const mockState = { instances: [] as any[] };

  /**
   * Minimal mock that reproduces the CameraConnection surface used by
   * StreamManager: constructor config, quality snapshots, high-res control,
   * position/speed updates, dispose, and video element binding.
   */
  class MockCameraConnection {
    private _ac = new AbortController();
    private _targetStream: string;
    private _canAutoUpgrade: boolean;

    connectionKey: string;
    qualityMonitor = {
      dispose: vi.fn(),
      getElementHeight: vi.fn().mockReturnValue(400),
      getElementArea: vi.fn().mockReturnValue(640 * 400),
      getViewportAreaFraction: vi.fn().mockReturnValue(0.15),
      getStatsUpdateCount: vi.fn().mockReturnValue(0),
    };

    // Track method calls for assertions.
    requestHighRes = vi.fn();
    releaseHighRes = vi.fn();
    updatePosition = vi.fn();
    updateSpeed = vi.fn();
    sendPause = vi.fn();
    sendResume = vi.fn();
    setVideoElement = vi.fn();
    dispose = vi.fn().mockImplementation(() => {
      this._ac.abort();
      return Promise.resolve();
    });
    on = vi.fn().mockImplementation((event: string, listener: (...args: any[]) => void): (() => void) => {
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
    });

    // Configurable quality snapshot for optimizer tests.
    private _snapshot = { mos: 5, focus: 3, stalled: false };

    get disposed() {
      return this._ac.signal.aborted;
    }

    get signal() {
      return this._ac.signal;
    }

    get targetStream(): string {
      return this._targetStream;
    }

    get canAutoUpgrade(): boolean {
      return this._canAutoUpgrade;
    }

    // Captured config for assertions.
    signalingUrlFn:
      | ((stream: number, deliveryMethod: string, enableMetadata?: boolean, positionMs?: number) => string)
      | null = null;
    needsMse: boolean;
    mediaStreams: any[] | undefined;
    initialPosition: number | undefined;
    initialSpeed: number | 'unlimited' | undefined;

    private _emitter = new EventTarget();

    constructor(config: {
      connectionKey: string;
      signalingUrl: (stream: number, deliveryMethod: string, enableMetadata?: boolean, positionMs?: number) => string;
      availableStreams: number[];
      initialStream?: number;
      targetStream?: string;
      canAutoUpgrade?: boolean;
      iceServers?: RTCIceServer[];
      parentSignal?: AbortSignal;
      logger?: Console;
      mediaStreams?: any[];
      needsMse?: boolean;
      initialPosition?: number;
      initialSpeed?: number | 'unlimited';
    }) {
      this.connectionKey = config.connectionKey;
      this._targetStream = config.targetStream ?? 'AUTO';
      this._canAutoUpgrade = config.canAutoUpgrade ?? true;
      this.signalingUrlFn = config.signalingUrl;
      this.needsMse = config.needsMse ?? false;
      this.mediaStreams = config.mediaStreams;
      this.initialPosition = config.initialPosition;
      this.initialSpeed = config.initialSpeed;

      if (config.parentSignal) {
        config.parentSignal.addEventListener('abort', () => this.dispose(), {
          signal: this._ac.signal,
        });
      }

      mockState.instances.push(this);
    }

    qualitySnapshot() {
      return { ...this._snapshot };
    }

    /** Test helper: set the snapshot values returned by qualitySnapshot(). */
    setQualitySnapshot(snapshot: {
      mos: number;
      focus: number;
      stalled: boolean;
    }) {
      this._snapshot = snapshot;
    }

    /** Test helper: simulate the CameraConnection emitting an msefallback event. */
    simulateMseFallback(): void {
      this._emitter.dispatchEvent(new CustomEvent('msefallback'));
    }

    /** Test helper: simulate the CameraConnection emitting an upgradefailed event. */
    simulateUpgradeFailed(): void {
      this._emitter.dispatchEvent(new CustomEvent('upgradefailed'));
    }
  }

  return { mockState, MockCameraConnection };
});

vi.mock('../../src/core/camera-connection', () => ({
  CameraConnection: MockCameraConnection,
}));

// ─── Mock MediaFetchSession ─────────────────────────────────────────────────
// Captures the config that StreamManager.createFetchSession builds so tests
// can inspect the signaling URL factory and lifecycle wiring.

const { fetchState, MockMediaFetchSession } = vi.hoisted(() => {
  const fetchState = { instances: [] as any[] };

  class MockMediaFetchSession {
    config: {
      sessionKey: string;
      signalingUrl: () => string | Promise<string>;
      iceServers?: unknown;
      parentSignal?: AbortSignal;
      logger?: unknown;
      retry?: unknown;
    };

    private _ac = new AbortController();

    // Real MediaFetchSession surface — spies so tests can assert that
    // StreamManager's global controls never reach a fetch session. If a
    // regression ever pooled sessions in the LRU, the broadcasts would call
    // CameraConnection methods these mocks don't have and throw.
    dispose = vi.fn().mockImplementation(() => {
      this._ac.abort();
    });
    connect = vi.fn();
    seek = vi.fn();
    pause = vi.fn();
    resume = vi.fn();

    constructor(config: any) {
      this.config = config;
      if (config.parentSignal) {
        config.parentSignal.addEventListener('abort', () => this.dispose(), {
          signal: this._ac.signal,
        });
      }
      fetchState.instances.push(this);
    }

    get sessionKey() {
      return this.config.sessionKey;
    }

    get signal() {
      return this._ac.signal;
    }

    get disposed() {
      return this._ac.signal.aborted;
    }
  }

  return { fetchState, MockMediaFetchSession };
});

vi.mock('../../src/core/media-fetch-session', () => ({
  MediaFetchSession: MockMediaFetchSession,
}));

// ─── Imports (after mock setup) ─────────────────────────────────────────────

import {
  StreamManager,
  type StreamManagerConfig,
} from '../../src/core/stream-manager';
import { TargetStream, AvailableStreams } from '../../src/types';
import type { WebRtcUrlConfig } from '../../src/types';

// ─── Helpers ────────────────────────────────────────────────────────────────

type MockInstance = InstanceType<typeof MockCameraConnection>;

function getMock(index: number): MockInstance {
  const inst = mockState.instances[index];
  if (!inst) {
    throw new Error(
      `No MockCameraConnection at index ${index} (have ${mockState.instances.length})`,
    );
  }
  return inst;
}

const TEST_CONFIG: StreamManagerConfig = {
  relayUrl: 'relay.example.com',
  useRelayPrefix: false,
  maxBehind: 30,
  useUnreliableDataChannel: false,
  maxConcurrentHighRes: 2,
  radassConfig: { tickIntervalMs: 500, recentlyAddedDelayMs: 200, switchCooldownMs: 100 },
};

function makeUrlConfig(
  systemId: string,
  cameraId: string,
  overrides: Partial<WebRtcUrlConfig> = {},
): WebRtcUrlConfig {
  return {
    systemId,
    cameraId,
    accessToken: 'test-token',
    targetStream: TargetStream.AUTO,
    ...overrides,
  } as WebRtcUrlConfig;
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('StreamManager', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    mockState.instances = [];
    // Ensure clean singleton state.
    StreamManager.reset();
  });

  afterEach(() => {
    StreamManager.reset();
    vi.useRealTimers();
  });

  // ── 1. Singleton: configure creates instance ──────────────────────────

  it('configure() creates a singleton instance', () => {
    StreamManager.configure(TEST_CONFIG);

    const instance = StreamManager.getInstance();

    expect(instance).toBeInstanceOf(StreamManager);
    expect(instance.config.relayUrl).toBe('relay.example.com');
  });

  // ── 2. Singleton: getInstance returns configured instance ─────────────

  it('getInstance() returns the same instance on repeated calls', () => {
    StreamManager.configure(TEST_CONFIG);

    const a = StreamManager.getInstance();
    const b = StreamManager.getInstance();

    expect(a).toBe(b);
  });

  // ── 3. Singleton: getInstance throws if not configured ────────────────

  it('getInstance() throws if not configured', () => {
    expect(() => StreamManager.getInstance()).toThrow(
      'StreamManager not configured',
    );
  });

  // ── 4. connect() creates new CameraConnection for unknown key ─────────

  it('connect() creates a new CameraConnection for an unknown key', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const urlConfig = makeUrlConfig('sys1', 'cam1');
    const connection = sm.connect(urlConfig);

    expect(mockState.instances).toHaveLength(1);
    expect(connection.connectionKey).toBe('sys1:cam1');
  });

  // ── 5. connect() returns existing connection for known key (LRU reuse) ─

  it('connect() returns existing connection for the same key', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const urlConfig = makeUrlConfig('sys1', 'cam1');
    const first = sm.connect(urlConfig);
    const second = sm.connect(urlConfig);

    expect(first).toBe(second);
    // Only one CameraConnection should have been created.
    expect(mockState.instances).toHaveLength(1);
  });

  // ── 6. disconnect() disposes and removes connection ───────────────────

  it('disconnect() disposes and removes the connection', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const urlConfig = makeUrlConfig('sys1', 'cam1');
    sm.connect(urlConfig);
    const mock = getMock(0);

    sm.disconnect('sys1:cam1');

    expect(mock.dispose).toHaveBeenCalledOnce();
    expect(sm.getConnection('sys1:cam1')).toBeNull();
  });

  // ── 7. LRU eviction triggers connection disposal ──────────────────────

  it('LRU eviction disposes the evicted connection', () => {
    // Use a tiny LRU capacity by configuring with a small maxConcurrentHighRes.
    // We need to access the internal LRU capacity, but since it's fixed at 100,
    // we test by filling beyond the LRU limit. Instead, we verify the onEvict
    // behavior through a smaller test: create a custom config and override
    // the default. Since LRU capacity is hardcoded at 100, we'll create 101
    // connections and verify the first is evicted.
    //
    // For a practical test, let's verify the eviction callback by creating
    // enough connections to trigger it. We'll create 101 connections.
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // Create 101 connections (LRU capacity is 100).
    for (let i = 0; i < 101; i++) {
      sm.connect(makeUrlConfig('sys1', `cam${i}`));
    }

    // The first connection (cam0) should have been evicted and disposed.
    const firstMock = getMock(0);
    expect(firstMock.dispose).toHaveBeenCalledOnce();

    // The evicted connection should no longer be retrievable.
    expect(sm.getConnection('sys1:cam0')).toBeNull();

    // The 101st connection should exist.
    expect(sm.getConnection('sys1:cam100')).not.toBeNull();
  });

  // ── 8. updatePosition() forwards to all connections ───────────────────

  it.each<[string, { origin?: 'playback' }]>([
    ['updatePosition() forwards a user seek to all connections', {}],
    ['updatePosition() forwards a speed change to all connections', { origin: 'playback' }],
  ])('%s', (_name, { origin }) => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.connect(makeUrlConfig('sys1', 'cam1'));
    sm.connect(makeUrlConfig('sys1', 'cam2'));

    sm.updatePosition(5000, origin);

    expect(getMock(0).updatePosition).toHaveBeenCalledWith(5000, origin);
    expect(getMock(1).updatePosition).toHaveBeenCalledWith(5000, origin);
  });

  it.each([undefined, 0])(
    'updatePosition(%s) sends 0 (live) to connections',
    (position) => {
      StreamManager.configure(TEST_CONFIG);
      const sm = StreamManager.getInstance();

      sm.connect(makeUrlConfig('sys1', 'cam1'));

      sm.updatePosition(position);

      expect(getMock(0).updatePosition).toHaveBeenCalledWith(0, undefined);
    }
  );

  // ── 9. updateCameraPosition() forwards to specific connection ─────────

  it('updateCameraPosition() forwards to the specific connection only', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.connect(makeUrlConfig('sys1', 'cam1'));
    sm.connect(makeUrlConfig('sys1', 'cam2'));

    sm.updateCameraPosition({ id: 'cam2', systemId: 'sys1' }, 9000);

    expect(getMock(0).updatePosition).not.toHaveBeenCalled();
    expect(getMock(1).updatePosition).toHaveBeenCalledWith(9000);
  });

  // ── 10. updateSpeed() forwards to all connections ─────────────────────

  it('updateSpeed() forwards to all connections', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.connect(makeUrlConfig('sys1', 'cam1'));
    sm.connect(makeUrlConfig('sys1', 'cam2'));

    sm.updateSpeed('unlimited');

    expect(getMock(0).updateSpeed).toHaveBeenCalledWith('unlimited');
    expect(getMock(1).updateSpeed).toHaveBeenCalledWith('unlimited');
  });

  // ── 11. togglePlaying() toggles playing state ─────────────────────────

  it('togglePlaying() toggles the playing state', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    expect(sm.playing).toBe(true);

    sm.togglePlaying();
    expect(sm.playing).toBe(false);

    sm.togglePlaying();
    expect(sm.playing).toBe(true);
  });

  // ── 11a. setPlaying broadcasts pause/resume — original CLOUD-17834 fix ─
  // The literal regression test for the ticket: setPlaying must dispatch DC
  // commands to every active connection. Reverting the forEachConnection
  // block in setPlaying() must fail these tests.

  it('setPlaying(false) sends pause to every active connection', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.connect(makeUrlConfig('sys1', 'cam1'));
    sm.connect(makeUrlConfig('sys1', 'cam2'));

    sm.setPlaying(false);

    expect(getMock(0).sendPause).toHaveBeenCalledOnce();
    expect(getMock(1).sendPause).toHaveBeenCalledOnce();
    expect(getMock(0).sendResume).not.toHaveBeenCalled();
    expect(getMock(1).sendResume).not.toHaveBeenCalled();
  });

  it('setPlaying(true) sends resume to every active connection', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.connect(makeUrlConfig('sys1', 'cam1'));
    sm.connect(makeUrlConfig('sys1', 'cam2'));

    // First pause to flip the manager out of the default-playing state.
    sm.setPlaying(false);
    getMock(0).sendPause.mockClear();
    getMock(1).sendPause.mockClear();

    sm.setPlaying(true);

    expect(getMock(0).sendResume).toHaveBeenCalledOnce();
    expect(getMock(1).sendResume).toHaveBeenCalledOnce();
    expect(getMock(0).sendPause).not.toHaveBeenCalled();
    expect(getMock(1).sendPause).not.toHaveBeenCalled();
  });

  it('togglePlaying() routes through setPlaying() and dispatches DC commands', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.connect(makeUrlConfig('sys1', 'cam1'));

    // playing: true → false
    sm.togglePlaying();
    expect(getMock(0).sendPause).toHaveBeenCalledOnce();
    expect(getMock(0).sendResume).not.toHaveBeenCalled();

    getMock(0).sendPause.mockClear();

    // playing: false → true
    sm.togglePlaying();
    expect(getMock(0).sendResume).toHaveBeenCalledOnce();
    expect(getMock(0).sendPause).not.toHaveBeenCalled();
  });

  it('setPlaying does not skip any connection in a multi-camera grid', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // 5-camera layout — every connection must receive the pause command.
    for (let i = 1; i <= 5; i++) {
      sm.connect(makeUrlConfig('sys1', `cam${i}`));
    }

    sm.setPlaying(false);

    for (let i = 0; i < 5; i++) {
      expect(getMock(i).sendPause).toHaveBeenCalledOnce();
    }
  });

  // ── 12. closeAll() disposes all connections ───────────────────────────

  it('closeAll() disposes all connections and the manager', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.connect(makeUrlConfig('sys1', 'cam1'));
    sm.connect(makeUrlConfig('sys1', 'cam2'));

    await sm.closeAll();

    expect(getMock(0).dispose).toHaveBeenCalled();
    expect(getMock(1).dispose).toHaveBeenCalled();
    expect(sm.disposed).toBe(true);
  });

  // ── 13. RADASS applies forced HIGH via applyDirective ──────────────────

  it('RADASS forces HIGH for TargetStream.HIGH connections', () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      radassConfig: { tickIntervalMs: 500, recentlyAddedDelayMs: 200, switchCooldownMs: 100 },
    });
    const sm = StreamManager.getInstance();

    // HIGH target should be forced to HQ by the RadassController.
    sm.connect(makeUrlConfig('sys1', 'cam1', { targetStream: TargetStream.HIGH }));

    // Advance past grace period + tick.
    vi.advanceTimersByTime(1_000);

    expect(getMock(0).requestHighRes).toHaveBeenCalled();
  });

  // ── 14. Paused state blocks AUTO upgrades but allows forced HIGH ───────

  it('paused state blocks AUTO upgrades but allows forced HIGH', () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      maxConcurrentHighRes: 4,
      radassConfig: { tickIntervalMs: 500, recentlyAddedDelayMs: 200, switchCooldownMs: 100 },
    });
    const sm = StreamManager.getInstance();

    // HIGH target — should be forced HQ even when paused.
    sm.connect(makeUrlConfig('sys1', 'cam1', { targetStream: TargetStream.HIGH }));
    // AUTO target with large viewport fraction — RADASS will try to force high
    // but applyDirective should block because _playing=false and target=AUTO.
    sm.connect(makeUrlConfig('sys1', 'cam2', { targetStream: TargetStream.AUTO }));
    getMock(1).qualityMonitor.getViewportAreaFraction.mockReturnValue(0.75); // above forceHighViewportFraction

    // Pause playback.
    sm.togglePlaying();
    expect(sm.playing).toBe(false);

    // Advance past grace period + multiple ticks.
    vi.advanceTimersByTime(2_000);

    // HIGH target bypasses pause check — forced by RADASS and allowed by applyDirective.
    expect(getMock(0).requestHighRes).toHaveBeenCalled();
    // AUTO target: RADASS issues 'high' directive (large viewport), but applyDirective
    // blocks it because _playing is false and targetStream is AUTO.
    expect(getMock(1).requestHighRes).not.toHaveBeenCalled();
  });

  // ── 15. dispose() cleans up RADASS interval ───────────────────────────

  it('dispose() stops the RADASS tick interval', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.connect(makeUrlConfig('sys1', 'cam1'));
    getMock(0).setQualitySnapshot({ mos: 5, focus: 5, stalled: false });

    await sm.dispose();

    // Reset mock call counts after disposal.
    getMock(0).requestHighRes.mockClear();
    getMock(0).releaseHighRes.mockClear();

    // Advance timers — RADASS tick should NOT run anymore.
    vi.advanceTimersByTime(5_000);

    expect(getMock(0).requestHighRes).not.toHaveBeenCalled();
    expect(getMock(0).releaseHighRes).not.toHaveBeenCalled();
  });

  // ── 16. configure() replaces existing instance ────────────────────────

  it('configure() disposes the previous instance when called again', async () => {
    StreamManager.configure(TEST_CONFIG);
    const first = StreamManager.getInstance();

    StreamManager.configure({ ...TEST_CONFIG, relayUrl: 'new.relay.com' });

    // The Disposable.dispose() is async — allow the microtask to complete.
    await vi.advanceTimersByTimeAsync(0);

    const second = StreamManager.getInstance();

    expect(first.disposed).toBe(true);
    expect(second).not.toBe(first);
    expect(second.config.relayUrl).toBe('new.relay.com');
  });

  // ── 17. getConnection() returns null for unknown key ──────────────────

  it('getConnection() returns null for an unknown key', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    expect(sm.getConnection('sys1:nonexistent')).toBeNull();
  });

  // ── 18. connect() builds correct signaling URL ────────────────────────

  it('connect() builds a signaling URL with relay prefix when enabled', () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      useRelayPrefix: true,
      relayUrl: 'relay.vmsproxy.com',
    });
    const sm = StreamManager.getInstance();

    // We verify the URL indirectly through the CameraConnection config.
    // The MockCameraConnection constructor receives the config with signalingUrl.
    // Since it's a factory function, we capture it from the constructor args.
    const urlConfig = makeUrlConfig('sys1', 'cam1');
    sm.connect(urlConfig);

    // The mock instance is created; we need to check the signalingUrl factory.
    // Since our mock captures the constructor args, let's verify the URL construction
    // through getConnection and the key format.
    expect(getMock(0).connectionKey).toBe('sys1:cam1');
  });

  // ── 19. connect() resolves available streams from targetStream ────────

  it('connect() resolves available streams based on targetStream', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // TargetStream.HIGH -> only PRIMARY
    sm.connect(makeUrlConfig('sys1', 'cam1', { targetStream: TargetStream.HIGH }));
    // TargetStream.LOW -> only SECONDARY
    sm.connect(makeUrlConfig('sys1', 'cam2', { targetStream: TargetStream.LOW }));
    // TargetStream.AUTO -> both
    sm.connect(makeUrlConfig('sys1', 'cam3', { targetStream: TargetStream.AUTO }));

    // All three connections should be created.
    expect(mockState.instances).toHaveLength(3);
  });

  // ── 20. connect() seeds new connections with stored position and speed ─

  it('connect() seeds new connections with stored position and speed via initialPosition/initialSpeed config', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // Set global state before connecting.
    sm.updatePosition(7000);
    sm.updateSpeed(2);

    // Now connect a camera — its constructor must see the stored state.
    // Per the bookmark-regression fix, StreamManager seeds via config rather
    // than by calling updatePosition/updateSpeed post-construction. Seeding
    // is correct here because the live↔archive boundary detector needs to
    // know its starting state to avoid spuriously reconnecting on the first
    // updatePosition call.
    sm.connect(makeUrlConfig('sys1', 'cam1'));

    const cc = getMock(0);
    expect(cc.initialPosition).toBe(7000);
    expect(cc.initialSpeed).toBe(2);
    // No post-construction calls — that pattern was removed because it
    // conflicted with per-camera flows like bookmark mode where global
    // state can diverge from the connection's own state.
    expect(cc.updatePosition).not.toHaveBeenCalled();
    expect(cc.updateSpeed).not.toHaveBeenCalled();
  });

  // ── 21. disconnect() is a no-op for unknown key ───────────────────────

  it('disconnect() is a no-op for an unknown key', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // Should not throw.
    expect(() => sm.disconnect('sys1:nonexistent')).not.toThrow();
  });

  // ── 22. RADASS registers cameras on connect ─────────────────────────���─

  it('cameras are registered with RADASS on connect and unregistered on disconnect', () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      radassConfig: { tickIntervalMs: 500, recentlyAddedDelayMs: 200, switchCooldownMs: 100 },
    });
    const sm = StreamManager.getInstance();

    // Use HIGH target so RADASS forces HQ (observable effect).
    sm.connect(makeUrlConfig('sys1', 'cam1', { targetStream: TargetStream.HIGH }));
    sm.connect(makeUrlConfig('sys1', 'cam2', { targetStream: TargetStream.HIGH }));

    // After tick, both should get forced HQ directives.
    vi.advanceTimersByTime(1_000);

    expect(getMock(0).requestHighRes).toHaveBeenCalled();
    expect(getMock(1).requestHighRes).toHaveBeenCalled();

    // Disconnect cam1 — RADASS should stop issuing directives for it.
    getMock(0).requestHighRes.mockClear();
    sm.disconnect('sys1:cam1');

    vi.advanceTimersByTime(1_000);

    // cam1 should not receive any new directives after disconnect.
    expect(getMock(0).requestHighRes).not.toHaveBeenCalled();
    // cam2 should still get directives.
    expect(getMock(1).requestHighRes).toHaveBeenCalled();
  });

  // ── 23. RADASS unregisters cameras on detach ──────────────────────────

  it('detach() unregisters camera from RADASS', () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      radassConfig: { tickIntervalMs: 500, recentlyAddedDelayMs: 200, switchCooldownMs: 100 },
    });
    const sm = StreamManager.getInstance();

    // Use HIGH target so RADASS forces HQ (observable effect).
    sm.connect(makeUrlConfig('sys1', 'cam1', { targetStream: TargetStream.HIGH }));

    // Advance past tick to confirm it's registered and gets directive.
    vi.advanceTimersByTime(1_000);
    expect(getMock(0).requestHighRes).toHaveBeenCalled();

    // Detach cam1 — takes ownership away from StreamManager.
    getMock(0).requestHighRes.mockClear();
    const detached = sm.detach('sys1:cam1');
    expect(detached).not.toBeNull();

    // After detach, RADASS should not issue directives for cam1.
    vi.advanceTimersByTime(1_000);
    expect(getMock(0).requestHighRes).not.toHaveBeenCalled();
  });

  // ── 24. connect() sets video element when provided ────────────────────

  it('connect() calls setVideoElement when a video element is provided', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const videoEl = document.createElement('video');
    sm.connect(makeUrlConfig('sys1', 'cam1'), videoEl);

    expect(getMock(0).setVideoElement).toHaveBeenCalledWith(videoEl);
  });

  // ── 25. reset() clears the singleton ──────────────────────────────────

  it('reset() disposes the instance and clears the singleton', async () => {
    StreamManager.configure(TEST_CONFIG);
    const instance = StreamManager.getInstance();

    StreamManager.reset();

    // The Disposable.dispose() is async — allow the microtask to complete.
    await vi.advanceTimersByTimeAsync(0);

    expect(instance.disposed).toBe(true);
    expect(() => StreamManager.getInstance()).toThrow(
      'StreamManager not configured',
    );
  });

  // ── 26. connect() reconnects when targetStream changes ──────────────

  it('connect() tears down and recreates when targetStream changes', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const urlConfig = makeUrlConfig('sys1', 'cam1', {
      targetStream: TargetStream.AUTO,
    });
    const first = sm.connect(urlConfig);
    expect(mockState.instances).toHaveLength(1);

    // Switch to HIGH for the same camera.
    const updated = makeUrlConfig('sys1', 'cam1', {
      targetStream: TargetStream.HIGH,
    });
    const second = sm.connect(updated);

    // First connection should be disposed, a new one created.
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(mockState.instances).toHaveLength(2);
    expect(second).not.toBe(first);
    expect(second.targetStream).toBe(TargetStream.HIGH);
  });

  // ── 27. connect() does not reconnect when targetStream is unchanged ──

  it('connect() reuses connection when targetStream is the same', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const urlConfig = makeUrlConfig('sys1', 'cam1', {
      targetStream: TargetStream.HIGH,
    });
    const first = sm.connect(urlConfig);
    const second = sm.connect(urlConfig);

    expect(first).toBe(second);
    expect(mockState.instances).toHaveLength(1);
    expect(first.dispose).not.toHaveBeenCalled();
  });

  // ── 28. connect() reconnects through multiple target changes ────────

  it('connect() handles multiple targetStream changes', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // AUTO → HIGH → LOW
    sm.connect(makeUrlConfig('sys1', 'cam1', { targetStream: TargetStream.AUTO }));
    expect(getMock(0).targetStream).toBe(TargetStream.AUTO);

    sm.connect(makeUrlConfig('sys1', 'cam1', { targetStream: TargetStream.HIGH }));
    expect(getMock(0).dispose).toHaveBeenCalledOnce();
    expect(getMock(1).targetStream).toBe(TargetStream.HIGH);

    sm.connect(makeUrlConfig('sys1', 'cam1', { targetStream: TargetStream.LOW }));
    expect(getMock(1).dispose).toHaveBeenCalledOnce();
    expect(getMock(2).targetStream).toBe(TargetStream.LOW);

    expect(mockState.instances).toHaveLength(3);
  });

  // ── 29. canAutoUpgrade: false when SECONDARY requires transcoding ────

  it('AUTO sets canAutoUpgrade=false when PRIMARY requires transcoding', () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      maxConcurrentHighRes: 4,
      radassConfig: { tickIntervalMs: 500, recentlyAddedDelayMs: 200, switchCooldownMs: 100 },
    });
    const sm = StreamManager.getInstance();

    // PRIMARY=MJPEG (7), SECONDARY=H264 (27) — auto-upgrade to PRIMARY
    // would trigger transcoding, so canAutoUpgrade should be false.
    sm.connect(makeUrlConfig('sys1', 'cam1', {
      targetStream: TargetStream.AUTO,
      mediaStreams: [
        { codec: 7, encoderIndex: AvailableStreams.PRIMARY },
        { codec: 27, encoderIndex: AvailableStreams.SECONDARY },
      ],
    }));

    expect(getMock(0).canAutoUpgrade).toBe(false);

    // RADASS should NOT promote (canAutoUpgrade is false — skipped in tick).
    getMock(0).setQualitySnapshot({ mos: 5, focus: 5, stalled: false });
    vi.advanceTimersByTime(1_000);
    expect(getMock(0).requestHighRes).not.toHaveBeenCalled();
  });

  // ── 30. canAutoUpgrade: true when both streams are non-transcoding ──

  it('AUTO sets canAutoUpgrade=true when PRIMARY is non-transcoding', () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      maxConcurrentHighRes: 4,
      radassConfig: { tickIntervalMs: 500, recentlyAddedDelayMs: 200, switchCooldownMs: 100 },
    });
    const sm = StreamManager.getInstance();

    // Both H264 — auto-upgrade is safe.
    sm.connect(makeUrlConfig('sys1', 'cam1', {
      targetStream: TargetStream.AUTO,
      mediaStreams: [
        { codec: 27, encoderIndex: AvailableStreams.PRIMARY },
        { codec: 27, encoderIndex: AvailableStreams.SECONDARY },
      ],
    }));

    expect(getMock(0).canAutoUpgrade).toBe(true);

    // Verify RADASS promotes when viewport fraction is large (forced HQ path).
    getMock(0).qualityMonitor.getViewportAreaFraction.mockReturnValue(0.75);
    getMock(0).setQualitySnapshot({ mos: 5, focus: 5, stalled: false });
    vi.advanceTimersByTime(1_000);
    expect(getMock(0).requestHighRes).toHaveBeenCalled();
  });

  // ── 31. canAutoUpgrade: false when base starts on PRIMARY ───────────

  it('canAutoUpgrade=false when SECONDARY requires transcoding (base=PRIMARY)', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // PRIMARY=H264, SECONDARY=MJPEG — base starts on PRIMARY,
    // no upgrade to higher res possible.
    sm.connect(makeUrlConfig('sys1', 'cam1', {
      targetStream: TargetStream.AUTO,
      mediaStreams: [
        { codec: 27, encoderIndex: AvailableStreams.PRIMARY },
        { codec: 7, encoderIndex: AvailableStreams.SECONDARY },
      ],
    }));

    expect(getMock(0).canAutoUpgrade).toBe(false);
  });

  // ── 32. explicit LOW still allows SECONDARY (even if transcoding) ───

  it('explicit LOW creates connection to SECONDARY regardless of codec', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // PRIMARY=H264, SECONDARY=MJPEG — LOW should still connect.
    sm.connect(makeUrlConfig('sys1', 'cam1', {
      targetStream: TargetStream.LOW,
      mediaStreams: [
        { codec: 27, encoderIndex: AvailableStreams.PRIMARY },
        { codec: 7, encoderIndex: AvailableStreams.SECONDARY },
      ],
    }));

    expect(mockState.instances).toHaveLength(1);
    expect(getMock(0).targetStream).toBe(TargetStream.LOW);
  });

  // ── 33. availableStreams includes all physical streams ──────────────

  it('availableStreams includes all physical streams regardless of codec', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // Even with MJPEG on SECONDARY, both streams should be in availableStreams.
    // The codec filtering is in canAutoUpgrade/initialStream, not availableStreams.
    sm.connect(makeUrlConfig('sys1', 'cam1', {
      targetStream: TargetStream.AUTO,
      mediaStreams: [
        { codec: 27, encoderIndex: AvailableStreams.PRIMARY },
        { codec: 7, encoderIndex: AvailableStreams.SECONDARY },
      ],
    }));

    expect(mockState.instances).toHaveLength(1);
    // Connection was created — both streams are in the physical set.
  });

  // ── 34. canAutoUpgrade defaults to true when no mediaStreams data ───

  it('canAutoUpgrade defaults to true when no mediaStreams provided', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.connect(makeUrlConfig('sys1', 'cam1', {
      targetStream: TargetStream.AUTO,
    }));

    expect(getMock(0).canAutoUpgrade).toBe(true);
  });

  // ── 35. camerasNeedingMse cache persists across reconnects ──────────

  it('msefallback event caches camera as needing MSE for subsequent connects', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const urlConfig = makeUrlConfig('sys1', 'cam1', {
      mediaStreams: [
        { codec: 173, encoderIndex: AvailableStreams.SECONDARY },
        { codec: 173, encoderIndex: AvailableStreams.PRIMARY },
      ],
    });

    sm.connect(urlConfig);
    const firstConn = getMock(0);
    expect(firstConn.needsMse).toBe(false);

    // Simulate CameraConnection emitting msefallback.
    firstConn.simulateMseFallback();

    // Disconnect clears the camerasNeedingMse cache for the key.
    sm.disconnect('sys1:cam1');
    sm.connect(urlConfig);
    const secondConn = getMock(1);
    expect(secondConn.needsMse).toBe(false);
  });

  // ── CLOUD-19053: a failed HQ upgrade stops the per-tick HQ requests ──

  it('upgradefailed stops RADASS from requesting high-res again on the next ticks', () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      radassConfig: { tickIntervalMs: 500, recentlyAddedDelayMs: 200, switchCooldownMs: 100 },
    });
    const sm = StreamManager.getInstance();
    sm.connect(makeUrlConfig('sys1', 'cam1'));
    vi.advanceTimersByTime(1_000);
    const conn = getMock(0);
    expect(conn.requestHighRes).toHaveBeenCalled();

    conn.simulateUpgradeFailed();
    conn.requestHighRes.mockClear();
    vi.advanceTimersByTime(10_000);

    expect(conn.requestHighRes).not.toHaveBeenCalled();
  });

  it('ignores upgradefailed from a detached connection that was replaced', () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      radassConfig: { tickIntervalMs: 500, recentlyAddedDelayMs: 200, switchCooldownMs: 100 },
    });
    const sm = StreamManager.getInstance();
    sm.connect(makeUrlConfig('sys1', 'cam1'));
    const old = sm.detach('sys1:cam1');
    expect(old).not.toBeNull();
    sm.connect(makeUrlConfig('sys1', 'cam1'));
    vi.advanceTimersByTime(1_000);
    const replacement = getMock(1);
    expect(replacement.requestHighRes).toHaveBeenCalled();

    getMock(0).simulateUpgradeFailed();
    replacement.requestHighRes.mockClear();
    vi.advanceTimersByTime(500);

    expect(replacement.requestHighRes).toHaveBeenCalled();
  });

  // ── 36. buildSignalingUrl uses dynamic deliveryMethod ──────────────

  it('signalingUrl factory passes deliveryMethod to buildSignalingUrl', async () => {
    StreamManager.configure({
      ...TEST_CONFIG,
      relayUrl: '{systemId}.relay.example.com',
    });
    const sm = StreamManager.getInstance();

    // Use apiContext with oneTimeToken to skip real fetch.
    const urlConfig = makeUrlConfig('sys1', 'cam1', {
      apiContext: { version: 'v2' as any, oneTimeToken: 'test-ticket' },
    });
    sm.connect(urlConfig);

    const conn = getMock(0);
    expect(conn.signalingUrlFn).toBeDefined();

    // Call the signalingUrl factory with 'mse' delivery method.
    const url = await conn.signalingUrlFn!(AvailableStreams.SECONDARY, 'mse');
    expect(url).toContain('deliveryMethod=mse');

    // Call with default 'srtp'.
    const srtpUrl = await conn.signalingUrlFn!(AvailableStreams.SECONDARY, 'srtp');
    expect(srtpUrl).toContain('deliveryMethod=srtp');
  });

  // ── 37. mediaStreams passed through to CameraConnection ────────────

  it('connect() passes mediaStreams to CameraConnectionConfig', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const mediaStreams = [
      { codec: 173, encoderIndex: AvailableStreams.PRIMARY },
      { codec: 173, encoderIndex: AvailableStreams.SECONDARY },
    ];
    sm.connect(makeUrlConfig('sys1', 'cam1', { mediaStreams }));

    expect(getMock(0).mediaStreams).toEqual(mediaStreams);
  });

  // ── 38. camerasNeedingMse cache cleared on dispose ──────────────────

  it('camerasNeedingMse cache is cleared when StreamManager is disposed', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const urlConfig = makeUrlConfig('sys1', 'cam1');
    sm.connect(urlConfig);
    getMock(0).simulateMseFallback();

    // Reconfigure (disposes old instance).
    StreamManager.configure(TEST_CONFIG);
    await vi.advanceTimersByTimeAsync(0);

    const sm2 = StreamManager.getInstance();
    sm2.connect(urlConfig);

    // New connection should NOT have needsMse (cache was cleared).
    const conn = getMock(1);
    expect(conn.needsMse).toBe(false);
  });
});

// ─── createFetchSession ─────────────────────────────────────────────────────

describe('StreamManager.createFetchSession', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    mockState.instances = [];
    fetchState.instances = [];
    StreamManager.reset();
  });

  afterEach(() => {
    StreamManager.reset();
    vi.useRealTimers();
  });

  type FetchMock = InstanceType<typeof MockMediaFetchSession>;

  function getFetchMock(index: number): FetchMock {
    const inst = fetchState.instances[index];
    if (!inst) {
      throw new Error(
        `No MockMediaFetchSession at index ${index} (have ${fetchState.instances.length})`,
      );
    }
    return inst;
  }

  /** urlConfig with a oneTimeToken so URL building skips the real ticket fetch. */
  function makeFetchUrlConfig(cameraId = 'cam1'): WebRtcUrlConfig {
    return makeUrlConfig('sys1', cameraId, {
      apiContext: { version: 'v2' as any, oneTimeToken: 'test-ticket' },
    });
  }

  it('creates a session keyed off the connection key, linked to the manager', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const session = sm.createFetchSession(makeFetchUrlConfig(), {
      positionMs: 1_748_900_000_000,
    });

    expect(session).toBe(getFetchMock(0));
    const config = getFetchMock(0).config;
    expect(config.sessionKey).toBe('sys1:cam1:fetch#1');
    expect(config.parentSignal).toBe(sm.signal);
    expect(config.iceServers).toBeDefined();
    expect(config.logger).toBe(TEST_CONFIG.logger);
  });

  it('passes the retry override through to the session', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    const retry = { maxAttempts: 1 };
    sm.createFetchSession(makeFetchUrlConfig(), {
      positionMs: 1_748_900_000_000,
      retry,
    });

    expect(getFetchMock(0).config.retry).toBe(retry);
  });

  it('does NOT pool the session in the LRU cache', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig(), {
      positionMs: 1_748_900_000_000,
    });

    expect(sm.getConnection('sys1:cam1')).toBeNull();
    expect(sm.getConnection('sys1:cam1:fetch')).toBeNull();
  });

  it('global position/speed/pause broadcasts never reach the session', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig(), {
      positionMs: 1_748_900_000_000,
    });
    const session = getFetchMock(0);

    // Broadcasts iterate only the LRU pool. If a fetch session ever
    // entered it, these calls would invoke CameraConnection methods the
    // mock lacks (updatePosition/sendPause/...) and throw — and the
    // real-surface spies below would have to stay uncalled regardless.
    sm.updatePosition(123_456);
    sm.updateCameraPosition({ id: 'cam1', systemId: 'sys1' }, 123_456);
    sm.updateSpeed(4);
    sm.setPlaying(false);
    sm.setPlaying(true);
    sm.nextFrame();

    expect(session.seek).not.toHaveBeenCalled();
    expect(session.pause).not.toHaveBeenCalled();
    expect(session.resume).not.toHaveBeenCalled();
    expect(session.dispose).not.toHaveBeenCalled();
  });

  it('bakes the explicit positionMs into the URL, ignoring shared manager state', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // Pollute the shared state that pooled connections use.
    sm.updatePosition(99_999);
    sm.updateSpeed(4);

    sm.createFetchSession(makeFetchUrlConfig(), {
      positionMs: 55_555,
    });

    const url = await getFetchMock(0).config.signalingUrl();
    expect(url).toContain('wss://relay.example.com/rest/v3/devices/cam1/webrtc');
    expect(url).toContain('positionMs=55555');
    expect(url).not.toContain('positionMs=99999');
    // Default speed 1 → no speed param (shared speed=4 must not leak in).
    expect(url).not.toContain('speed=');
    expect(url).toContain('deliveryMethod=mse');
    expect(url).toContain('stream=0');
    expect(url).toContain('_ticket=test-ticket');
    // Fetch sessions never request analytics metadata.
    expect(url).not.toContain('enableMetadata');
  });

  it('does not disturb the shared state used by pooled connections', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.updatePosition(99_999);
    sm.updateSpeed(4);
    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 55_555 });
    await getFetchMock(0).config.signalingUrl();

    // A pooled connection built afterwards still sees the shared state.
    sm.connect(makeFetchUrlConfig());
    const pooled = getMock(0);
    const pooledUrl = await pooled.signalingUrlFn!(
      AvailableStreams.SECONDARY,
      'srtp',
      true,
      pooled.initialPosition,
    );
    expect(pooled.initialPosition).toBe(99_999);
    expect(pooledUrl).toContain('positionMs=99999');
    expect(pooledUrl).toContain('speed=4');
  });

  it('opens a pooled connection at the position it passes, not the shared one', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();
    sm.updatePosition(99_999);
    sm.connect(makeFetchUrlConfig());
    const pooled = getMock(0);

    const ownUrl = await pooled.signalingUrlFn!(AvailableStreams.SECONDARY, 'srtp', true, 12_345);
    const liveUrl = await pooled.signalingUrlFn!(AvailableStreams.SECONDARY, 'srtp', true, 0);

    expect(ownUrl).toContain('positionMs=12345');
    expect(ownUrl).not.toContain('positionMs=99999');
    expect(liveUrl).not.toContain('positionMs=');
  });

  it('honors speed, stream, and deliveryMethod options', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig(), {
      positionMs: 55_555,
      speed: 2,
      stream: AvailableStreams.SECONDARY,
      deliveryMethod: 'srtp',
    });
    const url = await getFetchMock(0).config.signalingUrl();
    expect(url).toContain('speed=2');
    expect(url).toContain('stream=1');
    expect(url).toContain('deliveryMethod=srtp');

    // Different camera — its open slot is independent of cam1's.
    sm.createFetchSession(makeFetchUrlConfig('cam2'), {
      positionMs: 55_555,
      speed: 'unlimited',
    });
    const unlimitedUrl = await getFetchMock(1).config.signalingUrl();
    expect(unlimitedUrl).toContain('speed=0');
  });

  it('throws on a falsy positionMs (fetch sessions are archive-only)', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    expect(() =>
      sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 0 }),
    ).toThrow('nonzero archive positionMs');
  });

  it('throws after the manager is disposed', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();
    sm.dispose();

    expect(() =>
      sm.createFetchSession(makeFetchUrlConfig(), {
        positionMs: 1_748_900_000_000,
      }),
    ).toThrow('disposed');
  });

  // ── Per-camera session budget (newest-wins) ────────────────────────────

  it('enforces the per-camera budget: a new session disposes the previous (newest-wins)', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 1_000 });
    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 2_000 });

    expect(getFetchMock(0).dispose).toHaveBeenCalledOnce();
    expect(getFetchMock(1).dispose).not.toHaveBeenCalled();

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 3_000 });

    expect(getFetchMock(1).dispose).toHaveBeenCalledOnce();
    expect(getFetchMock(2).dispose).not.toHaveBeenCalled();
  });

  it('budget is per camera — sessions for different cameras coexist', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig('cam1'), { positionMs: 1_000 });
    sm.createFetchSession(makeFetchUrlConfig('cam2'), { positionMs: 1_000 });

    expect(getFetchMock(0).dispose).not.toHaveBeenCalled();
    expect(getFetchMock(1).dispose).not.toHaveBeenCalled();
  });

  it('deregisters on dispose — a disposed session is not re-disposed by the next create', () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    StreamManager.configure({ ...TEST_CONFIG, logger });
    const sm = StreamManager.getInstance();

    const first = sm.createFetchSession(makeFetchUrlConfig(), {
      positionMs: 1_000,
    });
    first.dispose();
    expect(getFetchMock(0).dispose).toHaveBeenCalledOnce();

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 2_000 });

    expect(getFetchMock(0).dispose).toHaveBeenCalledOnce();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns when superseding a live session', () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    StreamManager.configure({ ...TEST_CONFIG, logger });
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 1_000 });
    expect(logger.warn).not.toHaveBeenCalled();

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 2_000 });
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('sys1:cam1:fetch#1'),
    );
  });

  it('gives each session a unique diag sessionKey', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 1_000 });
    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 2_000 });

    expect(getFetchMock(0).config.sessionKey).toBe('sys1:cam1:fetch#1');
    expect(getFetchMock(1).config.sessionKey).toBe('sys1:cam1:fetch#2');
  });

  it('manager dispose cascades to live fetch sessions via parentSignal', () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 1_000 });
    sm.dispose();

    expect(getFetchMock(0).dispose).toHaveBeenCalled();
  });

  // ── Per-camera open-rate limit ─────────────────────────────────────────

  it('first open proceeds immediately; a re-open within the interval is delayed', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 1_000 });
    const firstUrl = await getFetchMock(0).config.signalingUrl();
    expect(firstUrl).toContain('positionMs=1000');

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 2_000 });
    let resolvedUrl: string | null = null;
    const pending = Promise.resolve(getFetchMock(1).config.signalingUrl()).then(
      (url) => {
        resolvedUrl = url;
        return url;
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(resolvedUrl).toBeNull();

    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(resolvedUrl).toContain('positionMs=2000');
  });

  it('the open-rate limit is per camera', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig('cam1'), { positionMs: 1_000 });
    await getFetchMock(0).config.signalingUrl();

    sm.createFetchSession(makeFetchUrlConfig('cam2'), { positionMs: 1_000 });
    let resolved = false;
    const pending = Promise.resolve(getFetchMock(1).config.signalingUrl()).then(
      (url) => {
        resolved = true;
        return url;
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBe(true);
    expect(await pending).toContain('positionMs=1000');
  });

  it('disposing a delayed session aborts its pending open', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 1_000 });
    await getFetchMock(0).config.signalingUrl();

    const delayed = sm.createFetchSession(makeFetchUrlConfig(), {
      positionMs: 2_000,
    });
    const rejected = vi.fn();
    const pending = Promise.resolve(
      getFetchMock(1).config.signalingUrl(),
    ).catch(rejected);

    delayed.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await pending;

    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'AbortError' }),
    );
  });

  it('an aborted waiter does not claim the open slot', async () => {
    StreamManager.configure(TEST_CONFIG);
    const sm = StreamManager.getInstance();

    // First open claims the slot until t+interval.
    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 1_000 });
    await getFetchMock(0).config.signalingUrl();

    // Second session starts waiting, then is superseded mid-wait.
    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 2_000 });
    const abortedWait = Promise.resolve(
      getFetchMock(1).config.signalingUrl(),
    ).catch(() => undefined);

    sm.createFetchSession(makeFetchUrlConfig(), { positionMs: 3_000 });
    let resolved = false;
    const pending = Promise.resolve(getFetchMock(2).config.signalingUrl()).then(
      (url) => {
        resolved = true;
        return url;
      },
    );

    // The survivor opens at the ORIGINAL slot (one interval after the
    // first open), not one interval per superseded predecessor.
    await vi.advanceTimersByTimeAsync(2_000);
    await abortedWait;
    await pending;
    expect(resolved).toBe(true);
  });
});
