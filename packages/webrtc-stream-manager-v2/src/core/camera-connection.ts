// Copyright 2018-present Network Optix, Inc. Licensed under MPL 2.0: www.mozilla.org/MPL/2.0/

import { Disposable } from './disposable';
import { PeerConnectionWrapper } from './peer-connection';
import { MseRenderer, MseRecoveryError } from './mse-renderer';
import {
  QualityMonitor,
  type QualitySnapshot,
} from '../strategies/quality-monitor';
import { withRetry, classifyError, backoffDelay, type RetryConfig } from '../strategies/retry-policy';
import { linkSignal } from '../utils/abort-helpers';
import { SeekTimestampGuard } from '../utils/seek-timestamp-guard';
import { classifyStreamChange, type StreamChangeClass } from './stream-change-classifier';
import { chooseCodecChangeTarget, type CodecChangeRule } from './codec-change-target';
import { RoleSpanBudget, type BudgetRole } from './role-span-budget';
import { DecodedFrameTracker, readInboundVideo, type PcMediaHealth } from './media-health';
import { evaluateNoMedia, NO_FIRST_FRAME_RETRY_MS, type NoMediaVerdict } from './no-media-detector';
import { extractPlayingCodecMime, isMseSupported } from '../utils/codecs';
import { diagTracker } from '../utils/diag-tracker';
import { resolveInitialStream, unsupportedCodecError } from '../utils/streams';
import {
  AvailableStreams,
  PeerState,
  ConnectionError,
  KnownCodec,
  TargetStream,
  type DeliveryMethod,
  type Logger,
  type Stream,
  type TrackEventDetail,
  type TimestampEventDetail,
  type StateChangeEventDetail,
  type MetadataEventDetail,
  type CannotDecryptMediaEventDetail,
  type StreamChangeEventDetail,
} from '../types';

// ─── Config ─────────────────────────────────────────────────────────────────

/**
 * Who moved the position: the user, the app re-syncing a camera to the timeline,
 * or playback going on (a speed change, or a resume after a pause, stepping or reverse).
 */
export type PositionOrigin = 'user' | 'resync' | 'playback';

/** Why a role cannot play at a position. */
export type TerminalCause = 'codecMismatch' | 'noMedia';

/** A role that cannot play at `positionMs` until a user action. */
export interface TerminalStateDetail {
  role: BudgetRole;
  cause: TerminalCause;
  positionMs: number;
}

/** A handled `status:301` of one role. */
export interface StreamChangeDetail {
  role: BudgetRole;
  cls: StreamChangeClass;
  timestampMs?: number;
}

/** A no-media verdict on the role that is on screen. */
export interface NoMediaDetail {
  role: BudgetRole;
  verdict: NoMediaVerdict;
  /** Position the role's session opened at. */
  sessionPositionMs: number;
  /** The session's last accepted DC timestamp; null when it sent none. */
  lastMediaTimestampMs: number | null;
}

/** Media health of both PCs and the pause state, for the no-media detector and its owners. */
export interface MediaHealthSnapshot {
  base: PcMediaHealth | null;
  upgrade: PcMediaHealth | null;
  /** The role whose events are forwarded. */
  active: BudgetRole;
  /** The role whose frame is on screen; null with no track. */
  presenting: BudgetRole | null;
  paused: boolean;
  userPaused: boolean;
  dataPaused: boolean;
}

/** A rebuild of one role after a `status:301`. */
interface CodecChangeRebuild {
  rule: CodecChangeRule;
  /** Where the new session opens; the automatic resync never seeks it below this. */
  positionMs: number;
  /** performance.now() of the 301; a later user seek ends the rebuild's floor. */
  startedAtMs: number;
}

export interface CameraConnectionConfig {
  /** Unique key for this camera (e.g. "systemId:cameraId"). */
  connectionKey: string;
  /**
   * Build the signaling WebSocket URL for a given stream.
   * May return a Promise to support async operations like one-time ticket fetching.
   * Called fresh for each connection attempt (including retries) to ensure fresh tokens.
   */
  signalingUrl: (
    stream: AvailableStreams,
    deliveryMethod: DeliveryMethod,
    enableMetadata: boolean,
    positionMs: number,
  ) => string | Promise<string>;
  /** Available streams for this camera (filtered to exclude transcoding streams when possible). */
  availableStreams: AvailableStreams[];
  /**
   * Which stream to connect first as the always-on base connection.
   * Determined by StreamManager based on codec viability:
   * - SECONDARY if it won't trigger transcoding (default behavior)
   * - PRIMARY if secondary requires transcoding or only primary is available
   * Defaults to SECONDARY if not provided.
   */
  initialStream?: AvailableStreams;
  /**
   * User's target stream preference. Affects quality optimizer behavior:
   * - AUTO: optimizer decides based on quality/focus
   * - HIGH: always request high-res upgrade
   * - LOW: never request high-res upgrade
   */
  targetStream?: TargetStream;
  /**
   * Whether the quality optimizer can automatically promote this connection
   * from SECONDARY → PRIMARY. False when PRIMARY requires transcoding or when
   * base is already PRIMARY (no upgrade available). Defaults to true.
   */
  canAutoUpgrade?: boolean;
  /** ICE servers for RTCPeerConnection. */
  iceServers?: RTCIceServer[];
  /** Optional parent signal for cascade disposal. */
  parentSignal?: AbortSignal;
  /** Optional logger. */
  logger?: Logger;
  /** Full mediaStreams data for codec-aware decisions (MSE fallback). */
  mediaStreams?: Stream[];
  /** If true, skip SRTP and connect directly with MSE delivery. */
  needsMse?: boolean;
  /** If true, request analytics metadata on the data channel. Default: true. */
  enableMetadata?: boolean;
  /** Override the default retry config for the always-alive low-res base connection. */
  lowResRetry?: Partial<RetryConfig>;
  /** Override the default retry config for the on-demand high-res upgrade connection. */
  highResRetry?: Partial<RetryConfig>;
  /**
   * Initial playback position (ms). 0/undefined = live. Used to seed the
   * connection's tracking state so the first {@link updatePosition} call from
   * StreamManager doesn't spuriously detect a live↔archive flip and reconnect.
   */
  initialPosition?: number;
  /** Initial playback speed. Default: 1. See {@link initialPosition}. */
  initialSpeed?: number | 'unlimited';
}

// ─── Event types ────────────────────────────────────────────────────────────

interface CameraConnectionEventMap {
  track: TrackEventDetail;
  timestamp: TimestampEventDetail;
  buffer: ArrayBuffer;
  statechange: StateChangeEventDetail;
  error: ConnectionError;
  msefallback: undefined;
  metadata: MetadataEventDetail;
  metadatachange: { enabled: boolean };
  /** The server reached archive it can't decrypt, on either quality's stream. */
  cannotdecrypt: CannotDecryptMediaEventDetail;
  /** Raw data channel message (string or ArrayBuffer). Fired for every message. */
  datachannel: string | ArrayBuffer;
  /** The high-res upgrade failed and the connection fell back to the base
   *  stream, or high-res was requested while backing off from such a failure. */
  upgradefailed: undefined;
  streamchange: StreamChangeDetail;
  /** The visible base cannot play (detail), or a user action ended that (null). */
  terminal: TerminalStateDetail | null;
  nomedia: NoMediaDetail;
}

type CameraConnectionEvent = keyof CameraConnectionEventMap;

// ─── Retry configurations ───────────────────────────────────────────────────

/** Aggressive retry for the always-alive low-res connection. */
const LOW_RES_RETRY: RetryConfig = {
  maxAttempts: 10,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
};

/** Gentle retry for on-demand high-res connection. */
const HIGH_RES_RETRY: RetryConfig = {
  maxAttempts: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 10_000,
};

/** Quality metrics polling interval (milliseconds). */
const QUALITY_POLL_MS = 1_000;

const SAME_FOOTAGE_MS = 1_000;

const otherStream = (stream: AvailableStreams): AvailableStreams =>
  stream === AvailableStreams.PRIMARY ? AvailableStreams.SECONDARY : AvailableStreams.PRIMARY;

// ─── CameraConnection ──────────────────────────────────────────────────────

/**
 * Manages a per-camera WebRTC connection strategy with an always-alive
 * low-res connection and an on-demand high-res connection.
 *
 * Responsibilities:
 * - Permanent low-res {@link PeerConnectionWrapper} that retries aggressively
 * - Optional high-res {@link PeerConnectionWrapper} that retries gently and
 *   falls back to low-res on failure
 * - {@link QualityMonitor} for MOS / focus / stall tracking
 * - Unified event forwarding from whichever connection is currently active
 * - Smooth track swapping when transitioning between low and high resolution
 *
 * This class does **not** decide when to upgrade / downgrade — that decision
 * is made by the parent StreamManager via {@link requestHighRes} and
 * {@link releaseHighRes}.
 */
export class CameraConnection extends Disposable {
  readonly connectionKey: string;
  readonly qualityMonitor: QualityMonitor;

  private readonly config: CameraConnectionConfig;
  private readonly emitter = new EventTarget();
  private readonly lowResRetryConfig: RetryConfig;
  private readonly highResRetryConfig: RetryConfig;

  // ── Connection references ─────────────────────────────────────────────
  private basePc: PeerConnectionWrapper | null = null;
  private upgradePc: PeerConnectionWrapper | null = null;
  private baseMediaStream: MediaStream | null = null;
  private upgradeMediaStream: MediaStream | null = null;
  /** Single managed stream — tracks are swapped in-place so srcObject identity never changes. */
  private readonly managedStream = new MediaStream();
  /** Monotonic counter so stale deferred swaps become no-ops. */
  private _swapGeneration = 0;
  private _isUpgraded = false;
  private _state: PeerState = PeerState.connecting;

  /** The stream index used for the always-on base connection. */
  private baseStream: AvailableStreams;
  /** The stream index used for the on-demand upgrade connection. */
  private upgradeStream: AvailableStreams;

  // ── Retry abort controllers (one per connect* call) ───────────────────
  private baseRetryAc: AbortController | null = null;
  private upgradeRetryAc: AbortController | null = null;

  // ── Event listener cleanups per connection ────────────────────────────
  private baseCleanups: (() => void)[] = [];
  private upgradeCleanups: (() => void)[] = [];

  // ── Swap listener cleanup ──────────────────────────────────────────
  /** Owns the pending deferred-swap listener; superseded by the next swap and
   *  linked to the connection's own signal for disposal. */
  private swapAbort: AbortController | null = null;
  /** Deadline for the pending deferred swap's first frame; null when no swap is deferred. */
  private swapDeadlineTimer: ReturnType<typeof globalThis.setTimeout> | null =
    null;
  /** Deferred-swap first-frame deadline: well above a healthy sub-second unmute,
   *  below the 10s the consumer waits before declaring the connection established. */
  private static readonly SWAP_FIRST_FRAME_TIMEOUT_MS = 5_000;

  // ── Low swap (CLOUD-18835) ─────────────────────────────────────────
  /** Set while a Low switch waits for its rebuilt base; the upgrade stays on screen until then. */
  private lowSwapAc: AbortController | null = null;
  /** A hidden base is revealed at once only if it got RTP this recently, or connected this recently. */
  private static readonly BASE_FIT_PACKET_WINDOW_MS = 3_000;
  /** When the current base PC connected (performance.now()). */
  private baseConnectedAt = 0;
  /** When the current upgrade PC connected (performance.now()). */
  private upgradeConnectedAt = 0;
  /** Per PC: its inbound video counters, sampled every quality poll. */
  private readonly mediaTrackers = new WeakMap<PeerConnectionWrapper, DecodedFrameTracker>();
  /** Base PCs opened by a rebuild after a no-media verdict: they get the longer first-frame limit. */
  private readonly noMediaRetrySessions = new WeakSet<PeerConnectionWrapper>();

  // ── Upgrade retry backoff (CLOUD-19053) ────────────────────────────
  /** Consecutive failed upgrades; cleared only by an upgrade that held HQ for UPGRADE_STABLE_MS. */
  private upgradeFailures = 0;
  /** requestHighRes is a no-op until this time (performance.now()). */
  private upgradeBackoffUntil = 0;
  /** When the current upgrade painted its first frame (performance.now()); null until then. */
  private upgradePaintedAt: number | null = null;
  private static readonly UPGRADE_BACKOFF_BASE_MS = 5_000;
  private static readonly UPGRADE_BACKOFF_MAX_MS = 60_000;
  /** A first frame alone does not prove HQ works: a link can paint, then drop the stream seconds later. */
  private static readonly UPGRADE_STABLE_MS = 60_000;

  // ── MSE fallback state ─────────────────────────────────────────────
  private mseRenderer: MseRenderer | null = null;
  private _deliveryMethod: DeliveryMethod = 'srtp';

  /** Set while the target stream's codec needs server transcoding; no PC is built until a user seek or target change. */
  private _unsupportedCodec: ConnectionError | null = null;
  /** A transcoded archive offer moved the base off the stream its target picks. */
  private _onCodecFallback = false;
  /** The base already moved off a transcoded offer since it last streamed; a second one blocks. */
  private _codecSwapTried = false;
  /** The upgrade stream needs transcoding at this footage; not requested again until a user seek or target change. */
  private _upgradeNeedsTranscoding = false;
  /** Where an archive offer was last refused: the same footage gives the same offer, so a seek back there keeps the choice. */
  private _refusedAtMs: number | null = null;
  /** The base stream that footage offered transcoded, so nothing asks for it there again. */
  private _refusedBaseStream: AvailableStreams | null = null;

  // ── Metadata state ────────────────────────────────────────────────
  private _metadataEnabled = true;

  // ── Reconnect cycle guard ────────────────────────────────────────────
  private baseFailureCycles = 0;
  private static readonly MAX_BASE_FAILURE_CYCLES = 3;
  /** Resets baseFailureCycles once base stays connected this long. Resetting on
   *  'connected' alone let a fault that recurs right after each reconnect loop
   *  forever past the cap (CLOUD-18232). */
  private baseStableTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private static readonly BASE_STABLE_RESET_MS = 15_000;

  // ── Circuit breaker: stop retrying after N consecutive WS failures ──
  private _consecutiveConnectFailures = 0;
  private static readonly MAX_CONSECUTIVE_CONNECT_FAILURES = 3;

  private rearmTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private static readonly BASE_REARM_COOLDOWN_MS = 30_000;
  /** Shorter cooldown for the first failure right after pause→resume; the
   *  server's previous SRTP session for this camera may still be cleaning up,
   *  and 30s of UNAVAILABLE for a known-transient case is too long. */
  private static readonly POST_RESUME_REARM_COOLDOWN_MS = 3_000;

  // ── Pause state ────────────────────────────────────────────────────
  // Two independent intents. Global pause (StreamManager.setPlaying) owns
  // _userPaused; archive-gap logic owns _dataPaused. The stream is paused when
  // EITHER holds, so neither owner can resume a stream the other still wants
  // stopped. Collapsing these into one flag lets a global play() resume a camera
  // that is still sitting in an archive gap.
  private _userPaused = false;
  private _dataPaused = false;
  /** A third intent, owned by the tile: the server refuses frames and sessions in archive it can't decrypt. */
  private _undecryptablePaused = false;
  /** Last effective state actually dispatched to the PCs; guards redundant DC traffic. */
  private _pauseApplied = false;
  /** PC died while paused (server tore down media). Rebuild on next resume. */
  private _needsBaseRebuild = false;
  private _needsUpgradeRebuild = false;
  /** Set when sendResume kicks off a base rebuild; consumed on next rearm or success. */
  private _postResumeRebuildPending = false;

  // ── Playback state (forwarded to the active data channel) ─────────────
  private currentPosition: number;
  private currentSpeed: number | 'unlimited';
  /** Live frame timestamp (ms); used to align a fresh PC to actual playback, since `currentPosition` can be seconds stale. */
  private latestServerTimestampMs: number | undefined;
  /** Position each PC's stream opened at: a seek that arrives before its data channel opens is replayed then. */
  private readonly pcOpenedAtMs = new WeakMap<PeerConnectionWrapper, number>();
  /** Per PC: drops DC timestamps the server sent before it handled our last seek, so they never become the resume point. */
  private readonly seekGuards = new WeakMap<PeerConnectionWrapper, SeekTimestampGuard>();
  /** Per PC: its last accepted DC timestamp and when it came (performance.now()). */
  private readonly lastAcceptedTimestamps = new WeakMap<PeerConnectionWrapper, { timestampMs: number; atMs: number }>();
  /** When the user last moved the position (performance.now()); null until then. */
  private lastUserSeekAt: number | null = null;
  /** When playback last resumed or the tab was shown again (performance.now()); null until then. */
  private lastResumeAt: number | null = null;

  // ── Codec change (status:301) ─────────────────────────────────────────
  /** Bounds the automatic rebuilds of each role; a user action gives a new budget. */
  private readonly roleBudget = new RoleSpanBudget();
  /** PCs whose 301 was handled: G1a and G2 send one per video packet. */
  private readonly handledStreamChanges = new WeakSet<PeerConnectionWrapper>();
  /** The 301 rebuild that opened each PC. */
  private readonly codecChangeSessions = new WeakMap<PeerConnectionWrapper, CodecChangeRebuild>();
  private _terminalState: TerminalStateDetail | null = null;

  constructor(config: CameraConnectionConfig) {
    super();
    this.currentPosition = config.initialPosition ?? 0;
    this.currentSpeed = config.initialSpeed ?? 1;
    config.logger?.info?.(`[WEBRTC-DIAG] [${config.connectionKey}] CameraConnection constructor`, { initialStream: config.initialStream, availableStreams: config.availableStreams, canAutoUpgrade: config.canAutoUpgrade, needsMse: config.needsMse, t: performance.now() });

    this.config = config;
    this.connectionKey = config.connectionKey;
    this.qualityMonitor = new QualityMonitor();

    // Merge user-provided retry overrides once at construction time.
    this.lowResRetryConfig = config.lowResRetry
      ? { ...LOW_RES_RETRY, ...config.lowResRetry }
      : LOW_RES_RETRY;
    this.highResRetryConfig = config.highResRetry
      ? { ...HIGH_RES_RETRY, ...config.highResRetry }
      : HIGH_RES_RETRY;

    // Determine base/upgrade streams from initialStream config.
    // Base = always-on connection, Upgrade = on-demand quality boost.
    const initial = config.initialStream ?? AvailableStreams.SECONDARY;
    this.baseStream = initial;
    this.upgradeStream =
      initial === AvailableStreams.SECONDARY
        ? AvailableStreams.PRIMARY
        : AvailableStreams.SECONDARY;

    // If this camera is known to need MSE, skip SRTP attempt and
    // start on PRIMARY for full resolution (MSE has no transcoding cost).
    // Respect explicit LOW target — the user chose low quality intentionally.
    if (config.needsMse) {
      this._deliveryMethod = 'mse';
      if (this.mseCanUsePrimary(config.targetStream)) {
        this.baseStream = AvailableStreams.PRIMARY;
      }
    }

    this._unsupportedCodec = this.liveCodecError(this.baseStream);
    if (this._unsupportedCodec) {
      this._state = PeerState.failed;
    }

    if (config.enableMetadata === false) {
      this._metadataEnabled = false;
    }

    if (config.parentSignal) {
      this.linkTo(config.parentSignal);
    }

    // Register disposal cleanup — runs when our AbortController aborts.
    this.onDispose(() => {
      this.disposeUpgradeInternal();
      this.disposeBaseInternal();
      this.qualityMonitor.dispose();
    });

    // Start the always-alive base connection.
    this.connectBase();

    // 1-second quality polling (auto-cleared on dispose via Disposable).
    this.setInterval(() => { this.pollQuality().catch(() => {}); }, QUALITY_POLL_MS);
    // A hidden tab decodes nothing: frames from before it is shown again prove nothing now.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.lastResumeAt = performance.now();
    }, { signal: this.signal });
  }

  // ── Public getters ────────────────────────────────────────────────────

  /**
   * The currently active {@link MediaStream} (from whichever connection
   * is active: base or upgrade). Returns `null` if no track has been received
   * yet or during a reconnection gap.
   */
  get activeStream(): MediaStream | null {
    return this.managedStream.getVideoTracks().length > 0
      ? this.managedStream
      : null;
  }

  /** Whether the upgrade connection is currently the active stream. */
  get isHighRes(): boolean {
    return this._isUpgraded;
  }

  /**
   * Encoder index of the stream currently being played: the base stream until
   * the upgrade track becomes active, then the upgrade stream.
   */
  get activeStreamIndex(): AvailableStreams {
    return this._isUpgraded ? this.upgradeStream : this.baseStream;
  }

  /**
   * Codec mime of the video actually being delivered: the MSE mime when in
   * MSE mode, otherwise the negotiated codec from the active peer connection's
   * stats. Resolves to `''` when it cannot be determined (e.g. no connection
   * or stats not ready yet).
   */
  async getPlayingCodec(): Promise<string> {
    if (this.mseRenderer && !this.mseRenderer.disposed) {
      return this.mseRenderer.mimeType;
    }
    const pc = this.activePc;
    if (!pc) return '';
    try {
      return extractPlayingCodecMime(await pc.getStats());
    } catch {
      // getStats can fail while the PC is closing — report unknown.
      return '';
    }
  }

  /** The user's target stream preference for this connection. */
  get targetStream(): TargetStream {
    return this.config.targetStream ?? TargetStream.AUTO;
  }

  /**
   * Change the target stream preference at runtime.
   * - HIGH: immediately requests high-res upgrade.
   * - LOW: immediately releases high-res.
   * - AUTO: lets the quality optimizer decide.
   */
  set targetStream(target: TargetStream) {
    if (this.config.targetStream === target) return;
    this.config.targetStream = target;
    this.forgetRefusedOffers();

    const stream = resolveInitialStream(
      target,
      this.config.availableStreams,
      this.config.mediaStreams,
    );
    const unsupported = this.liveCodecError(stream);
    if (unsupported) {
      this.blockUnsupportedCodec(unsupported);
      return;
    }
    // A hidden base that cannot play here keeps its budget: the Low switch shows that at once.
    if (this._terminalState) {
      this.resetRoleBudgets();
    } else {
      this.roleBudget.clear('upgrade');
    }
    if (this._unsupportedCodec) {
      this._unsupportedCodec = null;
      this.setBaseStream(
        this._deliveryMethod === 'mse' && this.mseCanUsePrimary(target)
          ? AvailableStreams.PRIMARY
          : stream,
      );
      this.updateState(PeerState.connecting);
      this.connectBase();
      return;
    }

    // MSE cameras have no upgrade concept — the base connection itself
    // must be reconnected with the appropriate stream.
    if (this._deliveryMethod === 'mse') {
      this.reconnectBaseForTarget(target);
      return;
    }

    // HIGH upgrades from any base; in archive a transcoded offer may have moved the base off LOW's or AUTO's stream.
    if (this.currentPosition && target !== TargetStream.HIGH && this.baseStream !== stream) {
      this.rebuildBase(stream);
      return;
    }

    if (target === TargetStream.HIGH) {
      // An explicit user choice: try HQ now, not after the failure backoff.
      this.resetUpgradeBackoff();
      this.requestHighRes();
    } else if (target === TargetStream.LOW) {
      this.releaseHighRes();
    }
  }

  /** The error reported instead of playing, while the target stream's codec needs server transcoding. */
  get unsupportedCodec(): ConnectionError | null {
    return this._unsupportedCodec;
  }

  /** Whether the footage at the position was offered transcoded on `stream`, which this connection then refused. */
  footageRefused(stream: AvailableStreams): boolean {
    return (
      stream === this._refusedBaseStream ||
      (this._upgradeNeedsTranscoding && stream === this.upgradeStream)
    );
  }

  /** Whether the quality optimizer can auto-promote this connection to PRIMARY. */
  get canAutoUpgrade(): boolean {
    return (this.config.canAutoUpgrade ?? true) && !this._upgradeNeedsTranscoding;
  }

  /** The current media delivery method (srtp or mse). */
  get deliveryMethod(): DeliveryMethod {
    return this._deliveryMethod;
  }

  /** Whether analytics metadata is enabled on the data channel. */
  get metadataEnabled(): boolean {
    return this._metadataEnabled;
  }

  /** Current lifecycle state of the active connection. */
  get state(): PeerState {
    return this._state;
  }

  /** Set while the visible base cannot play; a user seek, a target change or a live flip clears it. */
  get terminalState(): TerminalStateDetail | null {
    return this._terminalState;
  }

  /** The last sampled counters of each PC (null before its first sample) and the pause state. */
  get mediaHealth(): MediaHealthSnapshot {
    return {
      base: this.healthOf(this.basePc),
      upgrade: this.healthOf(this.upgradePc),
      active: this._isUpgraded ? 'upgrade' : 'base',
      presenting: this.presentingRole,
      paused: this.isPaused,
      userPaused: this._userPaused,
      dataPaused: this._dataPaused,
    };
  }

  /**
   * Whether the no-media detector owns recovery for this camera: archive over
   * SRTP, a decode counter on the PC on screen, and no terminal state. A PC not
   * sampled yet, or with no RTP at all, is the detector's too: its first-frame
   * limit judges it. Other stall recovery should then leave the camera alone.
   */
  noMediaDetectorActive(): boolean {
    if (!this.currentPosition || this._deliveryMethod === 'mse' || this._terminalState) return false;
    // A rebuilt base that is not on screen yet (deferred swap) is the session the detector judges next.
    const pcw = this.presentingRole === 'upgrade' ? this.upgradePc : this.basePc;
    if (!pcw) return false;
    const health = this.healthOf(pcw);
    return health === null || health.decodeCounter !== 'absent';
  }

  // ── Public event API ──────────────────────────────────────────────────

  on(
    event: 'track',
    listener: (detail: TrackEventDetail) => void,
  ): () => void;
  on(
    event: 'timestamp',
    listener: (detail: TimestampEventDetail) => void,
  ): () => void;
  on(event: 'buffer', listener: (data: ArrayBuffer) => void): () => void;
  on(
    event: 'statechange',
    listener: (detail: StateChangeEventDetail) => void,
  ): () => void;
  on(
    event: 'error',
    listener: (error: ConnectionError) => void,
  ): () => void;
  on(event: 'msefallback', listener: () => void): () => void;
  on(
    event: 'metadata',
    listener: (detail: MetadataEventDetail) => void,
  ): () => void;
  on(
    event: 'metadatachange',
    listener: (detail: { enabled: boolean }) => void,
  ): () => void;
  on(
    event: 'cannotdecrypt',
    listener: (detail: CannotDecryptMediaEventDetail) => void,
  ): () => void;
  on(
    event: 'datachannel',
    listener: (data: string | ArrayBuffer) => void,
  ): () => void;
  on(event: 'upgradefailed', listener: () => void): () => void;
  on(
    event: 'streamchange',
    listener: (detail: StreamChangeDetail) => void,
  ): () => void;
  on(
    event: 'terminal',
    listener: (detail: TerminalStateDetail | null) => void,
  ): () => void;
  on(
    event: 'nomedia',
    listener: (detail: NoMediaDetail) => void,
  ): () => void;
  on(
    event: CameraConnectionEvent,
    listener: (...args: never[]) => void,
  ): () => void {
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent).detail;
      if (detail !== undefined) {
        (listener as (d: unknown) => void)(detail);
      } else {
        (listener as () => void)();
      }
    };

    this.emitter.addEventListener(event, handler);
    return () => this.emitter.removeEventListener(event, handler);
  }

  // ── Public control ────────────────────────────────────────────────────

  /** The peer connection currently forwarding events (upgrade if active, else base). */
  private get activePc(): PeerConnectionWrapper | null {
    return this._isUpgraded ? this.upgradePc : this.basePc;
  }

  /** The role whose track renders: the first one of the managed stream (a deferred swap keeps the old one first). */
  private get presentingRole(): BudgetRole | null {
    const shown = this.managedStream.getVideoTracks()[0];
    if (!shown) return null;
    if (this.upgradeMediaStream?.getVideoTracks().includes(shown)) return 'upgrade';
    if (this.baseMediaStream?.getVideoTracks().includes(shown)) return 'base';
    return null;
  }

  /**
   * Start the upgrade connection. Only proceeds if:
   * - The upgrade stream is PRIMARY (upgrading to higher resolution)
   * - PRIMARY is in `availableStreams`
   * - Upgrade is not already active or connecting
   *
   * When the base connection already started on PRIMARY (because secondary
   * requires transcoding), this is a no-op since there's nothing higher
   * to upgrade to.
   */
  requestHighRes(): void {
    if (this.disposed) return;
    // MSE delivers native quality — no upgrade concept.
    if (this._deliveryMethod === 'mse') return;
    // Upgrade is only meaningful SECONDARY → PRIMARY (higher resolution).
    // When base is already PRIMARY, there's nothing higher to switch to.
    if (this.upgradeStream !== AvailableStreams.PRIMARY) return;
    if (!this.config.availableStreams.includes(AvailableStreams.PRIMARY)) return;
    // Viewport-forced HIGH reaches here in Auto: never open a PRIMARY the server must transcode (CLOUD-19169).
    if (unsupportedCodecError(AvailableStreams.PRIMARY, this.config.mediaStreams)) return;
    if (this._upgradeNeedsTranscoding) return;
    if (this._isUpgraded) {
      // High is wanted again: a Low switch that waits for its base is dropped.
      this.cancelLowSwap();
      return;
    }
    if (this.upgradeRetryAc) return;
    // A codec change the upgrade could not get past, or a terminal base that its
    // failure would rebuild: no upgrade here until a user action.
    if (
      this._terminalState ||
      this.roleBudget.isTerminalAt('upgrade', this.latestServerTimestampMs ?? this.currentPosition)
    ) {
      this.emit('upgradefailed', undefined);
      return;
    }
    // A failed upgrade is not retried at once: callers re-request every RADASS
    // tick (manual HIGH, viewport-forced), which would flip HQ/LQ forever.
    // Reported, so an owner that just decided 'high' does not count it as HQ.
    if (performance.now() < this.upgradeBackoffUntil) {
      this.emit('upgradefailed', undefined);
      return;
    }

    this.connectUpgrade();
  }

  /**
   * Tear down the upgrade connection and fall back to the base stream.
   * If the base stream has a track, a new `track` event is emitted immediately.
   * In archive a hidden base is revealed only while it gets RTP; otherwise it is
   * rebuilt once behind the upgrade, and a base that cannot play here goes
   * terminal (CLOUD-18835).
   */
  releaseHighRes(): void {
    if (this.disposed) return;
    // A Low switch already waits for its rebuilt base.
    if (this.lowSwapAc) return;
    // Archive only: live reveals the base as today.
    if (this._isUpgraded && this.currentPosition) {
      const positionMs = this.latestServerTimestampMs ?? this.currentPosition;
      // A hidden base that got a 301 before its first frame: show that now, not a new session.
      if (this.roleBudget.isTerminalAt('base', positionMs)) {
        this.disposeUpgradeInternal();
        this.enterTerminal('base', positionMs, 'codecMismatch');
        return;
      }
      // A paused base shows its frozen frame as today.
      if (!this.isPaused && !this.isBaseFit()) {
        this.rebuildBaseBehindUpgrade(positionMs);
        return;
      }
    }
    this.fallBackToBase();
  }

  /** Reveal the base and dispose the upgrade, with no base health check. */
  private fallBackToBase(): void {
    if (this.disposed) return;
    // Low is now wanted: a failure while paused must not rebuild HQ on resume.
    this._needsUpgradeRebuild = false;
    if (!this.upgradePc && !this.upgradeRetryAc) return;

    const wasUpgraded = this._isUpgraded;

    // Swap base onto the managed stream BEFORE disposing upgrade — otherwise the element stalls between tracks.
    // Only a `live` track is a usable fallback; an `ended` one would leave the consumer on a dead stream.
    const baseTrack = wasUpgraded && this.baseMediaStream
      ? this.baseMediaStream.getVideoTracks().find((t) => t.readyState === 'live')
      : undefined;
    if (baseTrack) {
      // Existing base track — already paused/frozen when paused, not a fresh
      // stream — so reveal it immediately as the inter-track fallback.
      this.doSwapManagedTrack(baseTrack, this.basePc ?? undefined);
    }
    this.swapManagedAudioTrack(
      this.baseMediaStream?.getAudioTracks().find((t) => t.readyState === 'live'),
    );

    this.disposeUpgradeInternal();

    if (wasUpgraded) {
      if (baseTrack) {
        this.emit('track', {
          track: baseTrack,
          streams: [this.managedStream],
        } as TrackEventDetail);
      } else if (!this.baseRetryAc) {
        // No live base track and no retry in flight: rebuild base now rather than wait for consumer timeout.
        this.disposeBaseInternal();
        this.connectBase();
      }
      this.updateState(this.basePc?.state ?? PeerState.connecting);
    }
  }

  /** Whether the hidden base can show at once: a live track that got RTP lately, or a PC too new to judge. */
  private isBaseFit(): boolean {
    const pcw = this.basePc;
    if (!pcw || !this.baseMediaStream?.getVideoTracks().some((t) => t.readyState === 'live')) {
      return false;
    }
    const now = performance.now();
    if (now - this.baseConnectedAt < CameraConnection.BASE_FIT_PACKET_WINDOW_MS) return true;
    const lastPacketAt = this.healthOf(pcw)?.lastPacketAt ?? null;
    return lastPacketAt !== null && now - lastPacketAt <= CameraConnection.BASE_FIT_PACKET_WINDOW_MS;
  }

  /**
   * Rebuild an unfit hidden base once. The upgrade frame stays on screen until
   * the new base paints ({@link awaitLowSwapFrame}), so the tile never shows a
   * dead track.
   */
  private rebuildBaseBehindUpgrade(positionMs: number): void {
    if (this.roleBudget.record('base', 'noMedia', positionMs, performance.now()) === 'terminal') {
      this.disposeUpgradeInternal();
      this.enterTerminal('base', positionMs, 'noMedia');
      return;
    }
    this.lowSwapAc = new AbortController();
    // Recovery, not a user action: open at the playback position, not the last user seek.
    this.currentPosition = positionMs;
    // A base reconnect in flight is the rebuild; it reads currentPosition on its next attempt.
    if (this.baseRetryAc) return;
    this.disposeBaseInternal();
    // A rebuild after a no-media verdict: it gets the retry first-frame limit.
    this.connectBase(undefined, true);
  }

  /**
   * The base rebuilt for a Low switch shows on its first frame; a base that stays
   * silent for the retry limit is terminal. The upgrade stays on screen meanwhile.
   */
  private awaitLowSwapFrame(track: MediaStreamTrack, pcw: PeerConnectionWrapper): void {
    const ac = this.lowSwapAc;
    if (!ac) return;
    if (!track.muted) {
      this.fallBackToBase();
      return;
    }
    const isCurrent = () => !ac.signal.aborted && this.basePc === pcw;
    track.addEventListener('unmute', () => { if (isCurrent()) this.fallBackToBase(); }, { once: true, signal: ac.signal });
    const armDeadline = () => {
      this.setTimeout(() => {
        if (!isCurrent()) return;
        // A paused stream sends no frames by design.
        if (this.isPaused) {
          armDeadline();
          return;
        }
        const positionMs = this.latestServerTimestampMs ?? this.currentPosition;
        this.emit('nomedia', {
          role: 'base',
          verdict: 'noFirstFrame',
          sessionPositionMs: this.pcOpenedAtMs.get(pcw) ?? this.currentPosition,
          lastMediaTimestampMs: this.lastAcceptedTimestamps.get(pcw)?.timestampMs ?? null,
        });
        this.enterTerminal('base', positionMs, 'noMedia');
      }, NO_FIRST_FRAME_RETRY_MS);
    };
    armDeadline();
  }

  private cancelLowSwap(): void {
    this.lowSwapAc?.abort();
    this.lowSwapAc = null;
  }

  private forEachPc(callback: (pcw: PeerConnectionWrapper) => void): void {
    if (this.basePc) callback(this.basePc);
    if (this.upgradePc) callback(this.upgradePc);
  }

  /**
   * Seek to a playback position. Within archive (or live→live), forwards a
   * `seek` over the data channel. On a live↔archive boundary flip, performs
   * a full reconnect because the server bakes `positionMs` into the SDP at
   * handshake time and cannot switch modes mid-stream. Every origin sends the
   * same seek; a resync keeps the roles' rebuild budgets and terminal state.
   */
  updatePosition(positionMs: number, origin: PositionOrigin = 'user'): void {
    const wasLive = !this.currentPosition;
    const willBeLive = !positionMs;
    const fromMs = this.latestServerTimestampMs ?? this.currentPosition;
    this.currentPosition = positionMs;
    // User's seek is authoritative; clear so dcopen-resync doesn't override it.
    this.latestServerTimestampMs = undefined;
    const userAction = origin !== 'resync';
    if (userAction) this.lastUserSeekAt = performance.now();
    const flip = wasLive !== willBeLive;
    // Paused, it stays on its footage while reverse or stepping shows other footage elsewhere.
    const leftPausedFootage =
      origin === 'playback' && this.isPaused && Math.abs(positionMs - fromMs) >= SAME_FOOTAGE_MS;
    const otherFootage = origin === 'user' || flip || leftPausedFootage;
    const chooseAgain = otherFootage && this.choosesStreamsAgainAt(positionMs, flip);
    if (otherFootage) this._upgradeNeedsTranscoding = false;
    if (chooseAgain) this.chooseStreamsAgain();
    // A live flip leaves the terminal span, whatever its origin.
    if (userAction || flip) this.resetRoleBudgets();
    if (chooseAgain) return;
    if (flip) {
      this.reconnectForPlaybackChange();
      return;
    }
    // Live→live: nothing to seek. The server parses {"seek":0} as an absolute
    // epoch-0 archive position (only negative values map to DATETIME_NOW), so
    // sending it would silently flip every provider to archive-at-1970 and
    // halt the stream (CLOUD-18232).
    if (willBeLive) return;
    this.forEachPc((pcw) => this.sendGuardedSeek(pcw, fromMs, positionMs));
  }

  /** Where a blocked connection reopens if the next target change unblocks it; nothing reconnects now. */
  setResumePosition(positionMs: number): void {
    this.currentPosition = positionMs;
    this.latestServerTimestampMs = undefined;
  }

  /** DC seek that arms the PC's guard, so frames the server sent before the seek do not count as the new position. */
  private sendGuardedSeek(pcw: PeerConnectionWrapper, fromMs: number, targetMs: number): void {
    let guard = this.seekGuards.get(pcw);
    if (!guard) {
      guard = new SeekTimestampGuard();
      this.seekGuards.set(pcw, guard);
    }
    const rate = typeof this.currentSpeed === 'number' ? this.currentSpeed : 1;
    guard.arm(fromMs, targetMs, rate, performance.now());
    pcw.sendSeek(targetMs);
  }

  /** False for a stale pre-seek timestamp of this PC. */
  private acceptTimestamp(pcw: PeerConnectionWrapper, timestampMs: number): boolean {
    const now = performance.now();
    if (!(this.seekGuards.get(pcw)?.accept(timestampMs, now) ?? true)) return false;
    this.lastAcceptedTimestamps.set(pcw, { timestampMs, atMs: now });
    return true;
  }

  /** Whether this connection is currently paused, for any reason. */
  get isPaused(): boolean {
    return this._userPaused || this._dataPaused || this._undecryptablePaused;
  }

  /**
   * Intent flags are set unconditionally, even when no PC accepts the command,
   * so dcopen-resync can match state on a fresh PC mid-reconnect.
   */
  sendPause(): boolean {
    this._userPaused = true;
    return this.applyPauseState();
  }

  sendResume(): boolean {
    this._userPaused = false;
    return this.applyPauseState();
  }

  /** Pause/resume driven by archive data availability, independent of user pause. */
  setDataPaused(paused: boolean): boolean {
    this._dataPaused = paused;
    return this.applyPauseState();
  }

  /** Pause/resume while the archive at the position can't be decrypted; paused, the connection stops retrying. */
  setUndecryptablePaused(paused: boolean): boolean {
    const released = this._undecryptablePaused && !paused;
    this._undecryptablePaused = paused;
    // A seek releases it, off the refused position: rebuild there now, not when the rearm fires.
    if (released && this.rearmTimer !== null) {
      this.clearTimeout(this.rearmTimer);
      this.rearmTimer = null;
      this._needsBaseRebuild = true;
    }
    return this.applyPauseState();
  }

  /**
   * Dispatch the effective pause state to the PCs, but only when it actually
   * changed. The guard is what stops a global resume from un-pausing a camera
   * that is still data-paused (and vice versa).
   */
  private applyPauseState(): boolean {
    const effective = this.isPaused;
    if (effective === this._pauseApplied) return false;
    this._pauseApplied = effective;

    let sent = false;
    if (effective) {
      this.forEachPc((pcw) => { if (pcw.sendPause()) sent = true; });
      return sent;
    }

    // A paused stream sent no frames: the no-media clock starts again here.
    this.lastResumeAt = performance.now();
    // CLOUD-17616: reveal any track deferred while paused — playing is fine now.
    this.revealPendingVisibleTrack();
    if (this._needsBaseRebuild) {
      this._needsBaseRebuild = false;
      if (!this.basePc && !this.baseRetryAc) {
        this._postResumeRebuildPending = true;
        this.connectBase();
      }
    }
    if (this._needsUpgradeRebuild) {
      this._needsUpgradeRebuild = false;
      if (!this.upgradePc && !this.upgradeRetryAc) {
        this.connectUpgrade();
      }
    }
    this.forEachPc((pcw) => { if (pcw.sendResume()) sent = true; });
    return sent;
  }

  sendNextFrame(): boolean {
    const cameraId = this.connectionKey.split(':')[1];
    let sent = false;
    this.forEachPc((pcw) => { if (pcw.sendNextFrame(cameraId)) sent = true; });
    return sent;
  }

  /**
   * Update playback speed. The server bakes `speed` into the SDP at handshake
   * time, so an archive speed change requires a full reconnect. In live mode
   * the wire is always unlimited, so the value is just stored for the next
   * archive reconnect to pick up.
   */
  updateSpeed(speed: number | 'unlimited'): void {
    if (speed === this.currentSpeed) return;
    this.currentSpeed = speed;
    // A terminal base stays down until a user action; its next session opens at this speed.
    if (!this.currentPosition || this._terminalState || this._unsupportedCodec) return;
    this.reconnectForPlaybackChange();
  }

  /**
   * Rebuild the visible role for recovery; returns whether anything was rebuilt.
   * In archive a stalled upgrade falls back to the base and is not retried at
   * once: a base rebuilt at a codec change would get the wrong codec
   * (CLOUD-18835). A base that stalls twice at one position is terminal.
   * Live rebuilds both roles, as a fresh live handshake needs.
   */
  reconnect(): boolean {
    if (this.disposed) return false;
    // Only recover a connected-but-stalled PC; other states are owned by connectBase's retry/rearm.
    if (this._state !== PeerState.connected) return false;
    // Silent on purpose: a rebuilt session there would be refused.
    if (this._undecryptablePaused) return false;
    if (!this.currentPosition) {
      // Recovery, not a user action: keep the last server timestamp.
      this.reconnectForPlaybackChange(true);
      return true;
    }
    if (this._isUpgraded) {
      this.handleUpgradeFailure();
      return true;
    }
    const positionMs = this.latestServerTimestampMs ?? this.currentPosition;
    // MSE has no codec change to stall at: its stalls are rebuilt with no bound, as before.
    // A base already terminal here is not counted again: an upgrade in flight decides.
    if (
      this._deliveryMethod !== 'mse' &&
      (this.roleBudget.isTerminalAt('base', positionMs) ||
        this.roleBudget.record('base', 'stall', positionMs, performance.now()) === 'terminal')
    ) {
      this.enterTerminal('base', positionMs, 'noMedia');
      return false;
    }
    // Recovery, not a user action: open at the playback position and keep the last server timestamp, not the stale seek.
    this.currentPosition = positionMs;
    this.disposeBaseInternal();
    this.updateState(PeerState.connecting);
    this.connectBase();
    return true;
  }

  /** Enable analytics metadata on the data channel. Reconnects the base connection. */
  enableMetadata(): void {
    if (this.disposed || this._metadataEnabled) return;
    this._metadataEnabled = true;
    this.emit('metadatachange', { enabled: true });
    this.reconnectBaseForMetadata();
  }

  /** Disable analytics metadata on the data channel. Reconnects the base connection. */
  disableMetadata(): void {
    if (this.disposed || !this._metadataEnabled) return;
    this._metadataEnabled = false;
    this.emit('metadatachange', { enabled: false });
    this.reconnectBaseForMetadata();
  }

  /** Add a video element for viewport-based focus tracking. The most focused element is measured. */
  setVideoElement(el: HTMLVideoElement): void {
    this.qualityMonitor.setVideoElement(el);
  }

  /** Stop using `el` for focus tracking, e.g. when its tile leaves (CLOUD-18785). */
  removeVideoElement(el: HTMLVideoElement): void {
    this.qualityMonitor.removeVideoElement(el);
  }

  /** Return a synchronous quality snapshot for the global optimizer. */
  qualitySnapshot(): QualitySnapshot {
    return this.qualityMonitor.snapshot();
  }

  // ── Private: event emission ───────────────────────────────────────────

  private emit<K extends CameraConnectionEvent>(
    event: K,
    detail: CameraConnectionEventMap[K],
  ): void {
    this.emitter.dispatchEvent(new CustomEvent(event, { detail }));
  }

  private updateState(newState: PeerState): void {
    if (this.disposed || newState === this._state) return;
    const previousState: PeerState | null = this._state;
    this._state = newState;
    this.emit('statechange', { state: newState, previousState });
  }

  // ── Private: base connection lifecycle ────────────────────────────────

  /**
   * Start (or restart) the base connection with aggressive retry.
   * The base stream is determined by {@link CameraConnectionConfig.initialStream}
   * and may be either PRIMARY or SECONDARY depending on codec viability.
   * A `rebuild` after a `status:301` opens at its position, not at `currentPosition`.
   * A session opened `afterNoMedia` gets the longer first-frame limit.
   * Fire-and-forget — errors are caught and emitted as events.
   */
  private async connectBase(rebuild?: CodecChangeRebuild, afterNoMedia = false): Promise<void> {
    if (this.disposed || this._unsupportedCodec) return;
    // Reset circuit breaker per reconnect cycle so each cycle gets fresh attempts.
    this._consecutiveConnectFailures = 0;
    const _diagStart = performance.now();
    this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] connectBase begin`, { baseStream: this.baseStream, deliveryMethod: this._deliveryMethod, t: _diagStart });

    const retryAc = new AbortController();
    this.baseRetryAc = retryAc;
    linkSignal(this.signal, retryAc);

    try {
      let _diagRetryAttempt = 0;
      const pcw = await withRetry(
        async () => {
          _diagRetryAttempt++;
          const dt = diagTracker.get(this.connectionKey);
          if (dt) dt.baseRetryAttempts = _diagRetryAttempt;
          diagTracker.phaseStart(this.connectionKey, `baseRetry#${_diagRetryAttempt}`);
          this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] connectBase retry attempt #${_diagRetryAttempt}`, { elapsed: (performance.now() - _diagStart).toFixed(1) + 'ms' });
          const _diagTicketStart = performance.now();
          const openedAtMs = rebuild?.positionMs ?? this.currentPosition;
          const signalingUrl = await this.config.signalingUrl(
            this.baseStream,
            this._deliveryMethod,
            this._metadataEnabled,
            openedAtMs,
          );
          this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] connectBase signalingUrl built`, { signalingUrlLength: signalingUrl.length, ticketFetchMs: (performance.now() - _diagTicketStart).toFixed(1) + 'ms', elapsed: (performance.now() - _diagStart).toFixed(1) + 'ms' });
          try {
            const pc = await this.createConnection(signalingUrl, retryAc.signal);
            this.pcOpenedAtMs.set(pc, openedAtMs);
            if (rebuild) this.codecChangeSessions.set(pc, rebuild);
            if (afterNoMedia) this.noMediaRetrySessions.add(pc);
            this._consecutiveConnectFailures = 0;
            return pc;
          } catch (err) {
            this._consecutiveConnectFailures++;
            throw err;
          }
        },
        {
          ...this.lowResRetryConfig,
          // Circuit breaker: after N consecutive failures, stop retrying.
          // Prevents 100+ second stuck states when the server permanently
          // rejects connections (e.g. WS 500 for cameras that can't stream).
          classifyFn: (err) => {
            if (this._consecutiveConnectFailures >= CameraConnection.MAX_CONSECUTIVE_CONNECT_FAILURES) {
              return 'non-retryable';
            }
            return classifyError(err);
          },
        },
        retryAc.signal,
      );

      // Guard: disposed or superseded by a newer connectBase call.
      if (this.disposed || this.baseRetryAc !== retryAc) {
        pcw.dispose();
        return;
      }

      diagTracker.phaseEnd(this.connectionKey, `baseRetry#${_diagRetryAttempt}`);
      this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] connectBase withRetry resolved (PC connected)`, { elapsed: (performance.now() - _diagStart).toFixed(1) + 'ms' });
      // CLOUD-18232: retry is done; clear it so releaseHighRes can tell "retry in flight" from "connected".
      // Abort to drop the linkSignal listener on this.signal; nothing still listens on retryAc.
      this.baseRetryAc = null;
      retryAc.abort();
      this.setBasePc(pcw);
    } catch {
      this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] connectBase withRetry FAILED (all retries exhausted)`, { elapsed: (performance.now() - _diagStart).toFixed(1) + 'ms' });
      if (!this.disposed && this.baseRetryAc === retryAc) {
        // Let releaseHighRes detect "no retry running" and force-rebuild base.
        this.baseRetryAc = null;
        retryAc.abort(); // drop the linkSignal listener on this.signal
        if (this.isPaused) {
          // Pause caused server to drop the SRTP session; defer until resume.
          this._needsBaseRebuild = true;
          return;
        }
        const dt = diagTracker.get(this.connectionKey);
        if (dt) {
          dt.errors.push('base_retries_exhausted');
          dt.finalState = 'failed';
        }
        this.config.logger?.error?.(
          `[${this.connectionKey}] Base connection (stream=${this.baseStream}) failed after all retries`,
        );
        this.emitLostConnectionIfNoFallback();
        this.scheduleBaseRearm();
      }
    }
  }

  /**
   * Wire up event forwarding from a connected base PeerConnectionWrapper.
   * Events are only forwarded when the base stream is the active stream
   * (i.e. upgrade is not active).
   */
  private setBasePc(pcw: PeerConnectionWrapper): void {
    this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] setBasePc wiring up event forwarding`, { pcwState: pcw.state, t: performance.now() });
    // Clean up any stale base event listeners / PCW (defensive).
    this.cleanupBasePc();

    this.basePc = pcw;
    this.baseConnectedAt = performance.now();

    this.baseCleanups.push(
      pcw.on('track', (detail) => {
        this.baseMediaStream = detail.streams[0] ?? null;
        // MSE delivers via DataChannel → MseRenderer; the RTP track is a
        // placeholder. Skip forwarding AND the ended listener — its end would
        // tear down a healthy MseRenderer. Replay path below is already gated.
        if (this._deliveryMethod === 'mse') return;
        // Prevents audio tracks from replacing the video track.
        if (detail.track.kind === 'audio') {
          if (!this._isUpgraded) this.swapManagedAudioTrack(detail.track);
          return;
        }
        // CLOUD-18232: watch the base track even while upgraded, or its death goes unnoticed.
        this.attachBaseTrackEndedListener(detail.track, pcw);
        if (!this._isUpgraded) {
          this.swapManagedTrack(detail.track, pcw);
          this.emit('track', {
            track: detail.track,
            streams: [this.managedStream],
          } as TrackEventDetail);
        } else {
          this.awaitLowSwapFrame(detail.track, pcw);
        }
      }),
      pcw.on('timestamp', (detail) => {
        this._codecSwapTried = false;
        // Check every timestamp, also while hidden, so the guard sees this PC's whole stream.
        const fresh =
          typeof detail.timestampMs === 'number' && this.acceptTimestamp(pcw, detail.timestampMs);
        if (!this._isUpgraded) {
          if (fresh) {
            this.latestServerTimestampMs = detail.timestampMs;
          }
          this.emit('timestamp', detail);
        }
      }),
      pcw.on('buffer', (data) => {
        // Feed MSE renderer if active.
        if (this.mseRenderer) {
          this.mseRenderer.appendBuffer(data);
        }
        if (!this._isUpgraded) {
          this.emit('buffer', data);
        }
      }),
      pcw.on('statechange', (detail) => {
        if (detail.state === PeerState.connected) {
          this.startBaseStableTimer(pcw);
          this._postResumeRebuildPending = false;
        } else {
          this.clearBaseStableTimer();
        }
        if (!this._isUpgraded) {
          this.updateState(detail.state);
        }
        if (detail.state === PeerState.failed) {
          this.handleBaseFailure();
        }
      }),
      pcw.on('dcopen', () => this.resyncPausedState(pcw)),
      pcw.on('streamchange', (detail) => this.handleStreamChange('base', pcw, detail)),
      pcw.on('metadata', (detail) => {
        // Metadata is UNCONDITIONAL — always forwarded from base,
        // regardless of whether the upgrade connection is active.
        this.emit('metadata', detail);
      }),
      pcw.on('cannotdecrypt', (detail) => this.emit('cannotdecrypt', detail)),
      pcw.on('transcoding', (detail) => {
        if (detail.video && this.refuseTranscodedFootage('base', pcw)) return;
        if (detail.video && this.blockTranscodedNativeStream(pcw)) return;
        if (detail.video && this.shouldFallbackToMse()) {
          this.reconnectWithMse();
        }
      }),
      pcw.on('datachannel', (data) => {
        this.emit('datachannel', data);
      }),
    );

    // Replay stored transcoding detail (arrives during signaling, before
    // ICE connects and before setBasePc is called — same pattern as
    // activeStream and deliveryMethod replay).
    if (pcw.transcoding?.video && this.refuseTranscodedFootage('base', pcw)) return;
    if (pcw.transcoding?.video && this.blockTranscodedNativeStream(pcw)) return;
    if (pcw.transcoding?.video && this.shouldFallbackToMse()) {
      this.reconnectWithMse();
      return;
    }

    // Wire MSE renderer when in MSE delivery mode.
    if (this._deliveryMethod === 'mse') {
      this.baseCleanups.push(
        pcw.on('deliverymethod', (detail) => {
          if (detail.method === 'mse' && detail.mime && !this.mseRenderer) {
            this.initMseRenderer(detail.mime);
          }
        }),
      );
      // Check if deliveryMethod was already received before listener registration.
      if (pcw.deliveryMethod?.method === 'mse' && pcw.deliveryMethod.mime) {
        this.initMseRenderer(pcw.deliveryMethod.mime);
      }
    }

    // Replay stored track if it was received before listeners were added.
    // (ontrack fires during SDP negotiation, before ICE connects.)
    // Skip in MSE mode — the SRTP track is a placeholder; real track
    // comes from MseRenderer's captureStream() (same guard as on('track')).
    // CLOUD-18232: store the stream and watch the track even while upgraded —
    // releaseHighRes falls back to baseMediaStream. Only swap+emit is gated.
    if (pcw.activeStream && this._deliveryMethod !== 'mse') {
      this.baseMediaStream = pcw.activeStream;
      const track = pcw.activeStream.getVideoTracks()[0];
      if (track) {
        this.attachBaseTrackEndedListener(track, pcw);
      }
      if (!this._isUpgraded) {
        this.swapManagedAudioTrack(pcw.activeStream.getAudioTracks()[0]);
      }
      if (track && !this._isUpgraded) {
        this.swapManagedTrack(track, pcw);
        this.emit('track', {
          track,
          streams: [this.managedStream],
        } as TrackEventDetail);
      } else if (track) {
        this.awaitLowSwapFrame(track, pcw);
      }
    }

    if (pcw.state === PeerState.connected) {
      this.startBaseStableTimer(pcw);
      this._postResumeRebuildPending = false;
    }
    if (pcw.dataChannelOpen) {
      this.resyncPausedState(pcw);
    }
    if (!this._isUpgraded) {
      this.updateState(pcw.state);
    }
  }

  /** Reset the failure-cycle count only after base stays connected for a stable period. */
  private startBaseStableTimer(pcw: PeerConnectionWrapper): void {
    this.clearBaseStableTimer();
    this.baseStableTimer = this.setTimeout(() => {
      this.baseStableTimer = null;
      if (this.basePc === pcw) this.baseFailureCycles = 0;
    }, CameraConnection.BASE_STABLE_RESET_MS);
  }

  /** CLOUD-18232: a user-driven rebuild starts a fresh base, so earlier failures do not count toward the cap.
   *  Not for automatic recovery (handleBaseFailure, reconnect()): the cap must stop a base that keeps dying. */
  private resetBaseFailureCycles(): void {
    this.baseFailureCycles = 0;
    this.clearBaseStableTimer();
  }

  private clearBaseStableTimer(): void {
    if (this.baseStableTimer !== null) {
      this.clearTimeout(this.baseStableTimer);
      this.baseStableTimer = null;
    }
  }

  /** Align a fresh PCW to current playback. Pause is replayed in any mode; seek only applies in archive. */
  private resyncPausedState(pcw: PeerConnectionWrapper): void {
    if (this.isPaused) {
      pcw.sendPause();
    }
    // Seek only applies in archive (a position is set).
    const target = this.latestServerTimestampMs ?? this.currentPosition;
    const openedAtMs = this.pcOpenedAtMs.get(pcw);
    // A 301 rebuild opened past the codec change: a seek back would replay the old codec.
    const floorMs = this.codecChangeSessionOf(pcw)?.positionMs;
    if (
      this.currentPosition &&
      (floorMs === undefined || target >= floorMs) &&
      (this.isPaused ||
        this.latestServerTimestampMs !== undefined ||
        target !== openedAtMs)
    ) {
      this.sendGuardedSeek(pcw, openedAtMs ?? this.currentPosition, target);
    }
    // CLOUD-17616: pause has now been (re)applied to this PC, so a track this PC
    // deferred while paused will show a frozen frame, not live-playing video.
    if (this.isPaused) {
      this.revealPendingVisibleTrack(pcw);
    }
  }

  /**
   * After the circuit breaker trips, sit out a cooldown then re-enter
   * `connectBase` once. Recovers from transient outages (network blip,
   * server overload) without hammering. The connection's lifetime
   * AbortController auto-clears the timer on dispose.
   */
  private scheduleBaseRearm(): void {
    if (this.disposed) return;
    if (this.rearmTimer !== null) return;
    if (this.basePc || this.baseRetryAc) return;

    const cooldownMs = this._postResumeRebuildPending
      ? CameraConnection.POST_RESUME_REARM_COOLDOWN_MS
      : CameraConnection.BASE_REARM_COOLDOWN_MS;
    this._postResumeRebuildPending = false;

    this.config.logger?.info?.(
      `[WEBRTC-DIAG] [${this.connectionKey}] scheduling base rearm in ${cooldownMs}ms`,
    );
    this.rearmTimer = this.setTimeout(() => {
      this.rearmTimer = null;
      if (this.disposed || this.basePc || this.baseRetryAc) {
        this.config.logger?.info?.(
          `[WEBRTC-DIAG] [${this.connectionKey}] base rearm skipped (disposed=${this.disposed} basePc=${!!this.basePc} retryAc=${!!this.baseRetryAc})`,
        );
        return;
      }
      if (this.isPaused) {
        this.config.logger?.info?.(
          `[WEBRTC-DIAG] [${this.connectionKey}] base rearm deferred (paused)`,
        );
        this._needsBaseRebuild = true;
        return;
      }
      this.config.logger?.info?.(
        `[WEBRTC-DIAG] [${this.connectionKey}] base rearm firing, retrying connectBase`,
      );
      this._consecutiveConnectFailures = 0;
      this.baseFailureCycles = 0;
      this.connectBase();
    }, cooldownMs);
  }

  /** Suppress the error if upgrade is still delivering live frames — the user is watching working video. */
  private emitLostConnectionIfNoFallback(): void {
    const upgradeIsLive = this._isUpgraded
      && !!this.upgradeMediaStream
      && this.upgradeMediaStream.getVideoTracks().some((t) => t.readyState === 'live');
    if (upgradeIsLive) return;
    this.emit('error', ConnectionError.lostConnection);
    this.updateState(PeerState.failed);
  }

  /**
   * Called when an established base connection fails. Tears down the
   * old connection and starts a fresh retry cycle.
   *
   * While paused, server stops media → ICE consent times out and/or the
   * server ends the SRTP track. That's expected pause behavior, not a
   * fault: defer rebuild until {@link sendResume}.
   */
  private handleBaseFailure(): void {
    if (this.disposed) return;
    this.clearBaseStableTimer();
    if (this.isPaused) {
      this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] handleBaseFailure deferred (paused)`);
      this._needsBaseRebuild = true;
      this.disposeBaseInternal();
      return;
    }
    this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] handleBaseFailure`, { cycle: this.baseFailureCycles + 1, maxCycles: CameraConnection.MAX_BASE_FAILURE_CYCLES, t: performance.now() });

    this.baseFailureCycles++;
    if (this.baseFailureCycles > CameraConnection.MAX_BASE_FAILURE_CYCLES) {
      const dt = diagTracker.get(this.connectionKey);
      if (dt) {
        dt.errors.push(`base_failure_cycles_exceeded(${this.baseFailureCycles})`);
        dt.finalState = 'failed';
      }
      this.config.logger?.error?.(
        `[${this.connectionKey}] Base connection exceeded ${CameraConnection.MAX_BASE_FAILURE_CYCLES} reconnect cycles, giving up`,
      );
      // Without disposeBaseInternal here, scheduleBaseRearm bails on its
      // `if (this.basePc) return` guard. Defensive — unreachable today.
      this.disposeBaseInternal();
      this.emitLostConnectionIfNoFallback();
      this.scheduleBaseRearm();
      return;
    }

    this.disposeBaseInternal();
    if (!this._isUpgraded) {
      this.updateState(PeerState.connecting);
    }
    this.connectBase();
  }

  // ── Private: upgrade connection lifecycle ─────────────────────────────

  /**
   * Start the upgrade connection with gentle retry. On failure, silently
   * falls back to base (no error event). A `rebuild` after a `status:301`
   * opens at its position.
   */
  private async connectUpgrade(rebuild?: CodecChangeRebuild): Promise<void> {
    if (this.disposed || this._unsupportedCodec) return;
    // MSE delivers native quality — no upgrade concept.
    if (this._deliveryMethod === 'mse') return;
    const _diagStart = performance.now();
    this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] connectUpgrade begin`, { upgradeStream: this.upgradeStream, t: _diagStart });

    const retryAc = new AbortController();
    this.upgradeRetryAc = retryAc;
    linkSignal(this.signal, retryAc);

    try {
      let _diagUpgradeAttempt = 0;
      const pcw = await withRetry(
        async () => {
          _diagUpgradeAttempt++;
          const dt = diagTracker.get(this.connectionKey);
          if (dt) dt.upgradeRetryAttempts = _diagUpgradeAttempt;
          // Only request metadata on the upgrade connection when it carries the
          // SECONDARY stream (rare — happens when base started on PRIMARY because
          // secondary requires transcoding). Normally the base/SECONDARY connection
          // is the persistent metadata source and the upgrade/PRIMARY doesn't need it.
          const needsMetadata =
            this._metadataEnabled && this.upgradeStream === AvailableStreams.SECONDARY;
          const openedAtMs = rebuild?.positionMs ?? this.currentPosition;
          const signalingUrl = await this.config.signalingUrl(
            this.upgradeStream,
            this._deliveryMethod,
            needsMetadata,
            openedAtMs,
          );
          const pc = await this.createConnection(signalingUrl, retryAc.signal);
          this.pcOpenedAtMs.set(pc, openedAtMs);
          if (rebuild) this.codecChangeSessions.set(pc, rebuild);
          return pc;
        },
        this.highResRetryConfig,
        retryAc.signal,
      );

      if (this.disposed || this.upgradeRetryAc !== retryAc) {
        pcw.dispose();
        return;
      }

      this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] connectUpgrade withRetry resolved (PC connected)`, { elapsed: (performance.now() - _diagStart).toFixed(1) + 'ms' });
      this.setUpgradePc(pcw);
    } catch {
      this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] connectUpgrade FAILED`, { elapsed: (performance.now() - _diagStart).toFixed(1) + 'ms' });
      // Upgrade failure is non-fatal — stay on base silently.
      if (!this.disposed && this.upgradeRetryAc === retryAc) {
        this.config.logger?.warn?.(
          `[${this.connectionKey}] Upgrade connection (stream=${this.upgradeStream}) failed, staying on base`,
        );
        this.handleUpgradeFailure();
      }
    }
  }

  /**
   * Wire up event forwarding from a connected upgrade PeerConnectionWrapper.
   *
   * The upgrade becomes the active stream only when the first track is received
   * (smooth swap — the base stream continues until the upgrade track is ready).
   */
  private setUpgradePc(pcw: PeerConnectionWrapper): void {
    this.upgradePc = pcw;
    this.upgradeConnectedAt = performance.now();

    this.upgradeCleanups.push(
      pcw.on('track', (detail) => {
        this.upgradeMediaStream = detail.streams[0] ?? null;
        // Prevents audio tracks from replacing the video track.
        if (detail.track.kind === 'audio') {
          this.swapManagedAudioTrack(detail.track);
          return;
        }
        this.attachUpgradeTrackEndedListener(detail.track, pcw);
        // Activate upgrade on first track (smooth swap from base).
        this.setUpgraded(true);
        this.swapManagedTrack(detail.track, pcw);
        this.emit('track', {
          track: detail.track,
          streams: [this.managedStream],
        } as TrackEventDetail);
      }),
      pcw.on('timestamp', (detail) => {
        const fresh =
          typeof detail.timestampMs === 'number' && this.acceptTimestamp(pcw, detail.timestampMs);
        if (this._isUpgraded) {
          if (fresh) {
            this.latestServerTimestampMs = detail.timestampMs;
          }
          this.emit('timestamp', detail);
        }
      }),
      pcw.on('buffer', (data) => {
        if (this._isUpgraded) {
          this.emit('buffer', data);
        }
      }),
      pcw.on('statechange', (detail) => {
        // On failure, fall back silently (no 'failed' state emitted).
        if (detail.state === PeerState.failed) {
          this.handleUpgradeFailure();
          return;
        }
        if (this._isUpgraded) {
          this.updateState(detail.state);
        }
      }),
      pcw.on('dcopen', () => this.resyncPausedState(pcw)),
      pcw.on('streamchange', (detail) => this.handleStreamChange('upgrade', pcw, detail)),
      pcw.on('metadata', (detail) => {
        // Metadata from upgrade (HIGH stream) — the server only delivers
        // metadata on the high-quality stream, so this is the primary source.
        this.emit('metadata', detail);
      }),
      pcw.on('cannotdecrypt', (detail) => this.emit('cannotdecrypt', detail)),
      pcw.on('transcoding', (detail) => {
        if (detail.video) this.refuseTranscodedFootage('upgrade', pcw);
      }),
      pcw.on('datachannel', (data) => {
        this.emit('datachannel', data);
      }),
    );

    // Before its stored track is shown: the offer came during signaling.
    if (pcw.transcoding?.video && this.refuseTranscodedFootage('upgrade', pcw)) return;

    // Replay stored track if it was received before listeners were added.
    if (pcw.activeStream) {
      this.upgradeMediaStream = pcw.activeStream;
      this.setUpgraded(true);
      const track = pcw.activeStream.getVideoTracks()[0];
      this.swapManagedAudioTrack(pcw.activeStream.getAudioTracks()[0]);
      if (track) {
        this.attachUpgradeTrackEndedListener(track, pcw);
        this.swapManagedTrack(track, pcw);
        this.emit('track', {
          track,
          streams: [this.managedStream],
        } as TrackEventDetail);
      }
    }

    if (pcw.dataChannelOpen) {
      this.resyncPausedState(pcw);
    }
  }

  /**
   * Upgrade failed (connect attempts exhausted, PC failed, track ended, or no
   * first frame) — fall back to base via {@link releaseHighRes} and tell the
   * owner, so it can back off instead of requesting HQ again at once
   * (CLOUD-19053). This failure is not reported while paused: the rebuild on
   * resume is automatic, and its own failure is reported then. (A request
   * that the backoff skips in {@link requestHighRes} is reported even while
   * paused.)
   */
  private handleUpgradeFailure(): void {
    if (this.disposed) return;
    if (this.isPaused) {
      this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] handleUpgradeFailure deferred (paused)`);
      this._needsUpgradeRebuild = true;
      this.disposeUpgradeInternal();
      return;
    }
    this.fallBackToBase();
    this.reportUpgradeFailure();
  }

  /** Back off the next upgrade (5s doubling to 60s, jittered) and tell the owner. */
  private reportUpgradeFailure(): void {
    const delay = backoffDelay(
      this.upgradeFailures,
      CameraConnection.UPGRADE_BACKOFF_BASE_MS,
      CameraConnection.UPGRADE_BACKOFF_MAX_MS,
    );
    this.upgradeFailures++;
    this.upgradeBackoffUntil = performance.now() + delay;
    this.emit('upgradefailed', undefined);
  }

  private resetUpgradeBackoff(): void {
    this.upgradeFailures = 0;
    this.upgradeBackoffUntil = 0;
  }

  // ── Private: codec change (status:301) ──────────────────────────────

  /**
   * The server sends `status:301` on the data channel when the codec of this
   * PC's stream changes (CLOUD-18835). Its renegotiation offer goes to the
   * signaling socket, which is closed once ICE connects, so only this role is
   * rebuilt, at a position past the change and within the role's budget. A
   * session that never got media would get the same codec again: the role is
   * terminal for its span.
   */
  private handleStreamChange(
    role: BudgetRole,
    pcw: PeerConnectionWrapper,
    detail: StreamChangeEventDetail,
  ): void {
    if (this.disposed || pcw !== (role === 'base' ? this.basePc : this.upgradePc)) return;
    if (this.handledStreamChanges.has(pcw)) return;
    this.handledStreamChanges.add(pcw);

    const media = role === 'base' ? this.baseMediaStream : this.upgradeMediaStream;
    const track = media?.getVideoTracks()[0];
    const cls = classifyStreamChange({
      live: !this.currentPosition,
      mse: this._deliveryMethod === 'mse',
      trackMuted: track ? track.muted : null,
      health: this.healthOf(pcw),
    });
    this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] status 301`, { role, cls, timestampMs: detail.timestampMs, t: performance.now() });
    this.emit('streamchange', { role, cls, timestampMs: detail.timestampMs });
    // A transcoded session (G1a VP8) has no codec change of its own.
    if (cls === 'ignored' || pcw.transcoding?.video) return;

    const now = performance.now();
    const openedAtMs = this.pcOpenedAtMs.get(pcw) ?? this.currentPosition;
    const accepted = this.lastAcceptedTimestamps.get(pcw);
    const session = this.codecChangeSessionOf(pcw);
    const target = cls === 'beforeFirstFrame'
      ? { rule: 'handOff' as const }
      : chooseCodecChangeTarget({
        live: !this.currentPosition,
        timestampMs: detail.timestampMs,
        currentPositionMs: this.currentPosition,
        lastUserSeekAtMs: this.lastUserSeekAt,
        lastAcceptedTimestampAtMs: accepted?.atMs ?? null,
        sessionStartedAtMs: this.codecChangeSessions.get(pcw)?.startedAtMs ?? null,
        previous: session
          ? { rule: session.rule, openedAtMs: session.positionMs, lastTimestampMs: accepted?.timestampMs ?? null }
          : null,
      });
    if (target.rule === 'handOff') {
      this.roleBudget.record(role, 'codecMismatch', openedAtMs, now);
      this.enterTerminal(role, openedAtMs, 'codecMismatch');
      return;
    }
    // No usable position: a rebuild at the old-codec time would loop.
    if (target.rule === 'skip' || target.positionMs === undefined) return;

    const rebuild: CodecChangeRebuild = { rule: target.rule, positionMs: target.positionMs, startedAtMs: now };
    if (this.roleBudget.record(role, 'codecChange', rebuild.positionMs, now) === 'terminal') {
      this.enterTerminal(role, rebuild.positionMs, 'codecMismatch');
      return;
    }
    if (role === 'upgrade') {
      // Low is wanted: the Low switch that waits for its base removes this upgrade.
      if (this.lowSwapAc) return;
      // Low shows while the new upgrade opens. Not an upgrade failure: no back-off.
      this.fallBackToBase();
      if (this.targetStream !== TargetStream.LOW) this.connectUpgrade(rebuild);
      return;
    }
    this.disposeBaseInternal();
    if (!this._isUpgraded) {
      // The visible base plays on from the new codec.
      this.currentPosition = rebuild.positionMs;
      this.latestServerTimestampMs = undefined;
      this.updateState(PeerState.connecting);
    }
    this.connectBase(rebuild);
  }

  /** The 301 rebuild that opened this PC, unless a user seek since then moved it elsewhere. */
  private codecChangeSessionOf(pcw: PeerConnectionWrapper): CodecChangeRebuild | undefined {
    const rebuild = this.codecChangeSessions.get(pcw);
    if (!rebuild) return undefined;
    if (this.lastUserSeekAt !== null && this.lastUserSeekAt >= rebuild.startedAtMs) return undefined;
    return rebuild;
  }

  /**
   * The role cannot play at this position. The upgrade falls back to the base.
   * A visible base goes down: no PC, `noMedia`, `failed`, until a user action
   * ({@link resetRoleBudgets}). A hidden base changes nothing on screen, unless
   * a Low switch waits for it.
   */
  private enterTerminal(role: BudgetRole, positionMs: number, cause: TerminalCause): void {
    if (role === 'upgrade') {
      this.fallBackToBase();
      this.reportUpgradeFailure();
      return;
    }
    if (this.lowSwapAc) this.disposeUpgradeInternal();
    if (this.upgradePc || this.upgradeRetryAc) return;
    // A track deferred while paused came from this base: a resume must not reveal it.
    this._pendingVisibleTrack = null;
    this._pendingVisiblePcw = null;
    // A PC that failed while paused must not open on resume under the terminal tile.
    this._needsBaseRebuild = false;
    this._needsUpgradeRebuild = false;
    this.disposeBaseInternal();
    this._terminalState = { role, cause, positionMs };
    this.emit('terminal', this._terminalState);
    this.emit('error', ConnectionError.noMedia);
    this.updateState(PeerState.failed);
  }

  /** A user action gives every role a new budget and ends the terminal state; a terminal base opens again. */
  private resetRoleBudgets(): void {
    this.roleBudget.clear();
    if (!this._terminalState) return;
    this._terminalState = null;
    this.emit('terminal', null);
    if (!this.basePc && !this.baseRetryAc) {
      this.updateState(PeerState.connecting);
      this.connectBase();
    }
  }

  // ── Private: connection factory ───────────────────────────────────────

  /**
   * Create a {@link PeerConnectionWrapper} and return a Promise that
   * resolves when the connection reaches `connected` state.
   *
   * Rejects with {@link ConnectionError.lostConnection} on `failed` state
   * or `AbortError` if the signal is aborted.
   */
  private createConnection(
    signalingUrl: string,
    signal: AbortSignal,
  ): Promise<PeerConnectionWrapper> {
    return new Promise<PeerConnectionWrapper>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }

      const pcw = new PeerConnectionWrapper({
        signalingUrl,
        iceServers: this.config.iceServers,
        logger: this.config.logger,
      });

      let settled = false;

      const settle = (): void => {
        settled = true;
        signal.removeEventListener('abort', onAbort);
      };

      const unsubState = pcw.on(
        'statechange',
        (detail: StateChangeEventDetail) => {
          if (settled) return;
          if (detail.state === PeerState.connected) {
            settle();
            unsubState();
            resolve(pcw);
          } else if (detail.state === PeerState.failed) {
            settle();
            unsubState();
            pcw.dispose();
            reject(ConnectionError.lostConnection);
          }
        },
      );

      function onAbort(): void {
        if (settled) return;
        settle();
        unsubState();
        pcw.dispose();
        reject(new DOMException('aborted', 'AbortError'));
      }

      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ── Private: managed stream ──────────────────────────────────────────

  /**
   * Track deferred by {@link swapManagedTrack} because the connection was paused
   * when it arrived, together with the PC it came from. Revealed once that PC has
   * been paused server-side ({@link resyncPausedState}) or on resume
   * ({@link sendResume}). CLOUD-17616.
   */
  private _pendingVisibleTrack: MediaStreamTrack | null = null;
  private _pendingVisiblePcw: PeerConnectionWrapper | null = null;

  /**
   * Make `newTrack` the visible track in the managed stream.
   *
   * CLOUD-17616: a freshly (re)connected or quality-upgraded PC streams from its
   * SDP-baked position and plays on-screen until its dcopen-resync pauses it (see
   * {@link resyncPausedState}). While paused that would show live-playing video even
   * though the UI is paused. So when the connection is paused and the source PC has
   * not been paused yet — its data channel is not open, so neither resyncPausedState
   * nor sendPause has reached it — hold the current frozen frame and defer the swap.
   * The deferred track is revealed once the PC is paused or playback resumes. The
   * deferral is skipped when there is no current track to fall back on (avoids a
   * blank tile), and for callers that pass no `pcw` (existing-base fallbacks, which
   * are already frozen when paused).
   */
  private swapManagedTrack(
    newTrack: MediaStreamTrack,
    pcw?: PeerConnectionWrapper,
  ): void {
    const pcAlreadyPaused = pcw?.dataChannelOpen ?? false;
    if (
      this.isPaused &&
      !pcAlreadyPaused &&
      this.managedStream.getVideoTracks().length > 0
    ) {
      this._pendingVisibleTrack = newTrack;
      this._pendingVisiblePcw = pcw ?? null;
      return;
    }
    this.doSwapManagedTrack(newTrack, pcw);
  }

  /**
   * Reveal a track deferred by {@link swapManagedTrack}. When triggered by a
   * specific PC's resync, only reveal that PC's track — another PC's stream may
   * still be playing. With no PC (resume), reveal unconditionally.
   */
  private revealPendingVisibleTrack(pcw?: PeerConnectionWrapper): void {
    if (!this._pendingVisibleTrack) return;
    if (pcw && this._pendingVisiblePcw && this._pendingVisiblePcw !== pcw) return;
    const track = this._pendingVisibleTrack;
    // Captured before the swap clears the pending state.
    const owner = this._pendingVisiblePcw ?? pcw;
    this.doSwapManagedTrack(track, owner ?? undefined);
    this.emit('track', {
      track,
      streams: [this.managedStream],
    } as TrackEventDetail);
  }

  /**
   * Replace the video track on the managed stream so consumers keeping a
   * reference to it (via `srcObject`) see a seamless switch with no flash.
   *
   * The new track is added immediately (the browser continues rendering the
   * existing track since it's still first in the list). Old tracks are only
   * removed once the new track is producing frames (`muted === false`),
   * guaranteeing zero black-frame gaps. A generation counter ensures that
   * stale deferred removals (from a previous call) are silently discarded.
   */
  private doSwapManagedTrack(
    newTrack: MediaStreamTrack,
    pcw?: PeerConnectionWrapper,
  ): void {
    // A real swap supersedes any deferred one.
    this._pendingVisibleTrack = null;
    this._pendingVisiblePcw = null;
    const gen = ++this._swapGeneration;
    this.clearSwapDeadline();

    // Cancels the previous swap's 'unmute' listener. Owned by the swap, not by a PC:
    // a teardown cancelling it would strand the outgoing track on screen forever.
    this.swapAbort?.abort();
    this.swapAbort = new AbortController();
    linkSignal(this.signal, this.swapAbort);

    // Add new track immediately — old track keeps rendering until removed.
    if (!this.managedStream.getVideoTracks().includes(newTrack)) {
      this.managedStream.addTrack(newTrack);
    }

    const removeOld = () => {
      if (gen !== this._swapGeneration) return; // Superseded by a newer swap.
      this.clearSwapDeadline();
      // The upgrade painted its first frame; failures are forgotten only if it then holds.
      if (pcw && pcw === this.upgradePc && this.upgradePaintedAt === null) {
        this.upgradePaintedAt = performance.now();
      }
      for (const old of this.managedStream.getVideoTracks()) {
        if (old !== newTrack) {
          this.managedStream.removeTrack(old);
        }
      }
    };

    if (!newTrack.muted) {
      // Track already producing frames — safe to remove old immediately.
      removeOld();
    } else {
      // Defer old-track removal until the new track has its first frame.
      // The signal ensures the listener is cleaned up on dispose or next swap.
      newTrack.addEventListener('unmute', removeOld, { once: true, signal: this.swapAbort.signal });
      // ...but not forever: a PC can report timestamps while never sending decodable
      // media, parking the consumer on the outgoing frame indefinitely.
      const armDeadline = () => {
        this.swapDeadlineTimer = this.setTimeout(onDeadline, CameraConnection.SWAP_FIRST_FRAME_TIMEOUT_MS);
      };
      const onDeadline = () => {
        this.swapDeadlineTimer = null;
        if (gen !== this._swapGeneration || !newTrack.muted) return;
        // Its PC is gone: a newer session owns the tile, and the outgoing frame is still the best one.
        if (pcw?.disposed || newTrack.readyState === 'ended') return;
        if (this.isPaused) {
          // A paused stream sends no frames by design, so a muted track proves
          // nothing here. Keep waiting rather than blanking the frozen tile.
          armDeadline();
          return;
        }
        if (pcw && pcw === this.upgradePc) {
          // The base is still live behind the upgrade: drop back to it so the
          // tile shows moving video rather than a frame frozen at the promotion.
          this.handleUpgradeFailure();
          return;
        }
        removeOld();
      };
      armDeadline();
    }
  }

  /** Cancel the pending deferred swap's first-frame deadline, if one is armed. */
  private clearSwapDeadline(): void {
    if (this.swapDeadlineTimer !== null) {
      this.clearTimeout(this.swapDeadlineTimer);
      this.swapDeadlineTimer = null;
    }
  }

  private _currentAudioTrack: MediaStreamTrack | null = null;

  /** Plain swap for the audio track — no flicker-free handoff needed, unlike {@link doSwapManagedTrack}. */
  private swapManagedAudioTrack(newTrack: MediaStreamTrack | undefined): void {
    if (!newTrack || newTrack === this._currentAudioTrack) return;
    if (this._currentAudioTrack) {
      this.managedStream.removeTrack(this._currentAudioTrack);
    }
    this.managedStream.addTrack(newTrack);
    this._currentAudioTrack = newTrack;
  }

  // ── Private: cleanup helpers ──────────────────────────────────────────

  /** Server-side SRTP teardown can end the track without flipping ICE/connection state, so 'ended' is the trigger. */
  private attachBaseTrackEndedListener(
    track: MediaStreamTrack,
    pcw: PeerConnectionWrapper,
  ): void {
    const onEnded = () => {
      if (!this.disposed && this.basePc === pcw) {
        this.handleBaseFailure();
      }
    };
    track.addEventListener('ended', onEnded, { once: true });
    this.baseCleanups.push(() =>
      track.removeEventListener('ended', onEnded),
    );
    // Track may already have ended between signaling (when the track event
    // fired) and ICE-connected (when setBasePc subscribes), so the 'ended'
    // event is gone. Check readyState and schedule a microtask so recovery
    // doesn't reenter disposeBaseInternal mid-setBasePc.
    if (track.readyState === 'ended') {
      queueMicrotask(onEnded);
    }
  }

  /** Symmetric upgrade-side helper, routed to handleUpgradeFailure. */
  private attachUpgradeTrackEndedListener(
    track: MediaStreamTrack,
    pcw: PeerConnectionWrapper,
  ): void {
    const onEnded = () => {
      if (!this.disposed && this.upgradePc === pcw) {
        this.handleUpgradeFailure();
      }
    };
    track.addEventListener('ended', onEnded, { once: true });
    this.upgradeCleanups.push(() =>
      track.removeEventListener('ended', onEnded),
    );
    if (track.readyState === 'ended') {
      queueMicrotask(onEnded);
    }
  }

  /** Remove event listeners and dispose the base PCW (if present). */
  private cleanupBasePc(): void {
    for (const cleanup of this.baseCleanups) cleanup();
    this.baseCleanups = [];
    if (this.basePc && !this.basePc.disposed) {
      this.basePc.dispose();
    }
    this.basePc = null;
  }

  /** Full teardown of base: abort retry, cleanup PCW, clear stream, dispose MseRenderer. */
  private disposeBaseInternal(): void {
    this.clearBaseStableTimer();
    this.baseRetryAc?.abort();
    this.baseRetryAc = null;
    if (this.rearmTimer !== null) {
      this.clearTimeout(this.rearmTimer);
      this.rearmTimer = null;
    }
    this.cleanupBasePc();
    this.baseMediaStream = null;
    if (this.mseRenderer && !this.mseRenderer.disposed) {
      this.mseRenderer.dispose();
    }
    this.mseRenderer = null;
  }

  /** Full teardown of upgrade: abort retry, cleanup PCW, clear stream. */
  private disposeUpgradeInternal(): void {
    // An upgrade that held HQ long enough proved the link carries it: forget past failures.
    if (
      this.upgradePaintedAt !== null &&
      performance.now() - this.upgradePaintedAt >= CameraConnection.UPGRADE_STABLE_MS
    ) {
      this.resetUpgradeBackoff();
    }
    this.upgradePaintedAt = null;
    // A Low switch waits for its base only while the upgrade is on screen.
    this.cancelLowSwap();
    this.upgradeRetryAc?.abort();
    this.upgradeRetryAc = null;
    for (const cleanup of this.upgradeCleanups) cleanup();
    this.upgradeCleanups = [];
    if (this.upgradePc && !this.upgradePc.disposed) {
      this.upgradePc.dispose();
    }
    this.upgradePc = null;
    this.upgradeMediaStream = null;
    this.setUpgraded(false);
  }

  /**
   * Flip the active peer connection between base and upgrade.
   *
   * `pollQuality()` reads `activePc.getStats()`, but the QualityMonitor keeps a
   * single packets-lost/received baseline. Base and upgrade PCs carry
   * independent cumulative counters, so the first sample after a swap would be
   * diffed against the other PC's series and yield a meaningless — typically
   * falsely healthy — MOS right at the switch boundary, which is exactly what
   * RADASS reads to decide whether to promote again (CLOUD-18327).
   */
  private setUpgraded(upgraded: boolean): void {
    if (this._isUpgraded === upgraded) return;
    this._isUpgraded = upgraded;
    this.qualityMonitor.resetStatsDeltas();
  }

  // ── Private: MSE fallback ────────────────────────────────────────────

  /**
   * Whether the current stream should fall back from SRTP to MSE delivery.
   * Triggered reactively when the server reports transcoding — the server's
   * signal is the definitive indicator, so no codec matching is needed here.
   */
  private shouldFallbackToMse(): boolean {
    if (this._deliveryMethod === 'mse') return false;
    return isMseSupported();
  }

  /** MSE prefers PRIMARY unless LOW was chosen explicitly or PRIMARY's codec would need transcoding. */
  private mseCanUsePrimary(target: TargetStream | undefined): boolean {
    return (
      target !== TargetStream.LOW &&
      this.config.availableStreams.includes(AvailableStreams.PRIMARY) &&
      !unsupportedCodecError(AvailableStreams.PRIMARY, this.config.mediaStreams)
    );
  }

  /** Live codecs are the camera's current ones; archive footage may have been recorded with others. */
  private liveCodecError(stream: AvailableStreams): ConnectionError | null {
    return this.currentPosition ? null : unsupportedCodecError(stream, this.config.mediaStreams);
  }

  private preferredBaseStream(): AvailableStreams {
    if (this._deliveryMethod === 'mse' && this.mseCanUsePrimary(this.targetStream)) {
      return AvailableStreams.PRIMARY;
    }
    return resolveInitialStream(this.targetStream, this.config.availableStreams, this.config.mediaStreams);
  }

  private setBaseStream(stream: AvailableStreams): void {
    this.baseStream = stream;
    this.upgradeStream = otherStream(stream);
  }

  /** Open the base on `stream` where playback is now; the upgrade goes, RADASS asks for it again. */
  private rebuildBase(stream: AvailableStreams): void {
    if (this.currentPosition && this.latestServerTimestampMs) {
      this.currentPosition = this.latestServerTimestampMs;
      this.latestServerTimestampMs = undefined;
    }
    this.setBaseStream(stream);
    this.disposeUpgradeInternal();
    this.disposeBaseInternal();
    this.updateState(PeerState.connecting);
    this.connectBase();
  }

  private forgetRefusedOffers(): void {
    this._onCodecFallback = false;
    this._codecSwapTried = false;
    this._upgradeNeedsTranscoding = false;
    this._refusedAtMs = null;
    this._refusedBaseStream = null;
  }

  private choosesStreamsAgainAt(positionMs: number, flip: boolean): boolean {
    // Live has the camera's current codecs: the live check decides again.
    if (flip && !positionMs) return true;
    if (!positionMs || (!this._unsupportedCodec && !this._onCodecFallback)) return false;
    return this._refusedAtMs === null || Math.abs(positionMs - this._refusedAtMs) >= SAME_FOOTAGE_MS;
  }

  private chooseStreamsAgain(): void {
    this._unsupportedCodec = null;
    this.forgetRefusedOffers();
    const stream = this.preferredBaseStream();
    const unsupported = this.liveCodecError(stream);
    if (unsupported) {
      this.blockUnsupportedCodec(unsupported);
      return;
    }
    if (stream !== this.baseStream) this.disposeUpgradeInternal();
    this.setBaseStream(stream);
    this.reconnectForPlaybackChange();
  }

  /** In archive an offer has the codec of the footage at its position, whatever the live one. */
  private refuseTranscodedFootage(role: BudgetRole, pcw: PeerConnectionWrapper): boolean {
    if (!this.currentPosition || this._deliveryMethod === 'mse') return false;
    if (pcw !== (role === 'base' ? this.basePc : this.upgradePc)) return false;
    const stream = role === 'base' ? this.baseStream : this.upgradeStream;
    // A browser without WebRTC H.265 gets it transcoded whatever the footage: MSE delivers it natively.
    if (this.config.mediaStreams?.find((s) => s.encoderIndex === stream)?.codec === KnownCodec.H265) return false;
    // A user seek since its 301 rebuild moved the base: blockTranscodedNativeStream opens it there.
    if (this.codecChangeSessions.has(pcw) && !this.codecChangeSessionOf(pcw)) return false;
    // The offer has the codec of where the session opened; a seek during the handshake moved off that footage.
    if (this.movedSinceOpened(pcw)) {
      if (role === 'base') {
        this.chooseStreamsAgain();
      } else {
        this.disposeUpgradeInternal();
        this.connectUpgrade();
      }
      return true;
    }
    if (role === 'base') {
      this.refuseTranscodedBase(pcw);
    } else if (this.targetStream === TargetStream.HIGH) {
      this.blockUnsupportedCodec(ConnectionError.transcodingDisabled);
    } else {
      // Not a link failure: no backoff, and no upgrade at this footage.
      this._upgradeNeedsTranscoding = true;
      this.fallBackToBase();
    }
    return true;
  }

  private movedSinceOpened(pcw: PeerConnectionWrapper): boolean {
    const openedAtMs = this.pcOpenedAtMs.get(pcw);
    return (
      !this.codecChangeSessions.has(pcw) &&
      openedAtMs !== undefined &&
      Math.abs(this.currentPosition - openedAtMs) >= SAME_FOOTAGE_MS
    );
  }

  private refuseTranscodedBase(pcw: PeerConnectionWrapper): void {
    const other = otherStream(this.baseStream);
    const target = this.targetStream;
    const otherFitsTarget =
      target === TargetStream.AUTO ||
      (target === TargetStream.HIGH && other === AvailableStreams.PRIMARY);
    if (this._codecSwapTried || !otherFitsTarget || !this.config.availableStreams.includes(other)) {
      this.blockUnsupportedCodec(ConnectionError.transcodingDisabled);
      return;
    }
    this._codecSwapTried = true;
    this._refusedAtMs = this.pcOpenedAtMs.get(pcw) ?? this.currentPosition;
    this._refusedBaseStream = this.baseStream;
    this.rebuildBase(other);
    this._onCodecFallback = other !== this.preferredBaseStream();
  }

  /** Stop streaming and report `error` until a user seek or a target change could play again. */
  private blockUnsupportedCodec(error: ConnectionError): void {
    this._unsupportedCodec = error;
    this._refusedAtMs = this.currentPosition ? (this.latestServerTimestampMs ?? this.currentPosition) : null;
    this._pendingVisibleTrack = null;
    this._pendingVisiblePcw = null;
    this.disposeUpgradeInternal();
    this.disposeBaseInternal();
    this.emit('error', error);
    this.updateState(PeerState.failed);
  }

  /**
   * CLOUD-18468: H264 always passes through SRTP, so a server that transcodes an H264 base
   * stream does it for another reason (e.g. it stitches a panoramic camera). MSE delivery
   * would be transcoded too, so report the stream as not supported instead.
   * A 301 rebuild in archive is an exception (CLOUD-18835): it opened where the
   * recorded codec is another one. The upgrade and the base stop, as above, but
   * the base is terminal there and a user seek recovers.
   *
   * @returns `true` when the stream was blocked.
   */
  private blockTranscodedNativeStream(pcw: PeerConnectionWrapper): boolean {
    if (this._deliveryMethod === 'mse') return false;
    const codec = this.config.mediaStreams?.find((s) => s.encoderIndex === this.baseStream)?.codec;
    if (codec !== KnownCodec.H264) return false;
    const rebuild = this.codecChangeSessions.get(pcw);
    if (rebuild && this.currentPosition) {
      // A user seek since the rebuild moved the base: open a plain base there, as a seek does.
      // A hidden base follows the upgrade, which that seek already moved.
      if (!this.codecChangeSessionOf(pcw)) {
        this.disposeBaseInternal();
        if (!this._isUpgraded) this.updateState(PeerState.connecting);
        this.connectBase();
        return true;
      }
      // HQ stops too, as for a stream that is not supported; enterTerminal disposes the base.
      this.disposeUpgradeInternal();
      this.enterTerminal('base', rebuild.positionMs, 'codecMismatch');
      return true;
    }
    this.blockUnsupportedCodec(ConnectionError.transcodingDisabled);
    return true;
  }

  /** Tear down SRTP connections and reconnect with MSE delivery. */
  private reconnectWithMse(): void {
    if (this.disposed) return;

    this._deliveryMethod = 'mse';
    // MSE has no upgrade, so a rebuild deferred to resume is moot.
    this._needsUpgradeRebuild = false;
    this.emit('msefallback', undefined);

    // MSE delivers the native stream without transcoding, so switch to
    // PRIMARY for full resolution (no reason to stay on low-res SECONDARY).
    if (this.mseCanUsePrimary(this.config.targetStream)) {
      this.baseStream = AvailableStreams.PRIMARY;
    }

    // Tear down current connections.
    this.resetBaseFailureCycles();
    this.disposeBaseInternal();
    if (this.upgradePc || this.upgradeRetryAc) {
      this.disposeUpgradeInternal();
    }

    // Reconnect with MSE delivery method.
    this.updateState(PeerState.connecting);
    this.connectBase();
  }

  /**
   * Reconnect the base connection with a different stream for MSE cameras.
   * MSE cameras have no upgrade/downgrade concept — the base connection
   * itself must be torn down and rebuilt with the desired stream.
   */
  private reconnectBaseForTarget(target: TargetStream): void {
    if (this.disposed) return;

    const newStream = this.mseCanUsePrimary(target)
      ? AvailableStreams.PRIMARY
      : AvailableStreams.SECONDARY;

    // Skip reconnect if the base stream is already correct.
    if (this.baseStream === newStream) return;

    this.baseStream = newStream;
    this.resetBaseFailureCycles();
    this.disposeBaseInternal();
    this.updateState(PeerState.connecting);
    this.connectBase();
  }

  /**
   * Reconnect the base connection to toggle analytics metadata.
   * Follows the same pattern as {@link reconnectBaseForTarget}.
   *
   * Metadata is carried by the SECONDARY stream. In the normal case (base=SECONDARY),
   * only the base needs reconnecting. When the upgrade carries SECONDARY (rare: base
   * started on PRIMARY because secondary requires transcoding), the upgrade also
   * needs reconnecting so its metadata flag updates.
   */
  private reconnectBaseForMetadata(): void {
    // A terminal base stays down until a user action; its next session opens with this flag.
    if (this.disposed || this._terminalState) return;

    // Only reconnect upgrade if it carries SECONDARY (the metadata stream).
    const upgradeNeedsReconnect =
      this._isUpgraded && this.upgradeStream === AvailableStreams.SECONDARY;
    if (upgradeNeedsReconnect) {
      this.disposeUpgradeInternal();
    }

    this.resetBaseFailureCycles();
    this.disposeBaseInternal();
    this.updateState(PeerState.connecting);
    this.connectBase();

    if (upgradeNeedsReconnect) {
      this.connectUpgrade();
    }
  }

  /**
   * Reconnect base (and upgrade if active) when URL-baked playback params
   * change — i.e. a live↔archive boundary flip or an archive speed change.
   * The server bakes `positionMs` and `speed` into the SDP at handshake time
   * and cannot switch them mid-stream.
   */
  private reconnectForPlaybackChange(preserveServerTimestamp = false): void {
    if (this.disposed) return;

    // A user seek/speed change supersedes the prior server timestamp; clear it so the resync honors the new intent.
    if (!preserveServerTimestamp) {
      this.latestServerTimestampMs = undefined;
      // Past upgrade failures were for the old position/mode, not this one.
      this.resetUpgradeBackoff();
      // User action, not recovery: start a fresh failure budget.
      this.resetBaseFailureCycles();
    }

    const upgradeNeedsReconnect =
      this._isUpgraded || this.upgradeRetryAc !== null;
    if (upgradeNeedsReconnect) {
      this.disposeUpgradeInternal();
    }

    this.disposeBaseInternal();
    this.updateState(PeerState.connecting);
    this.connectBase();

    if (upgradeNeedsReconnect) {
      this.connectUpgrade();
    }
  }

  /**
   * Reconnect the base PC to recover from a fatal MSE error.
   * Disposes the broken MseRenderer and tears down the base PC — connectBase()
   * will create a new signaling session which triggers a fresh MseRenderer.
   */
  private reconnectMse(): void {
    if (this.disposed) return;

    // Dispose the broken MseRenderer so initMseRenderer() can create a fresh one.
    if (this.mseRenderer && !this.mseRenderer.disposed) {
      this.mseRenderer.dispose();
    }
    this.mseRenderer = null;

    this.disposeBaseInternal();
    this.updateState(PeerState.connecting);
    this.connectBase();
  }

  /** Create and wire an MseRenderer for the given MIME type. */
  private initMseRenderer(mime: string): void {
    if (this.mseRenderer || this.disposed) return;

    this.mseRenderer = new MseRenderer({ mime });
    // Cascade disposal: when CameraConnection aborts, dispose MseRenderer.
    const renderer = this.mseRenderer;
    this.signal.addEventListener('abort', () => {
      if (!renderer.disposed) renderer.dispose();
    });

    this.mseRenderer.on('stream', (stream) => {
      this.baseMediaStream = stream;
      if (!this._isUpgraded) {
        const track = stream.getVideoTracks()[0];
        if (track) {
          this.swapManagedTrack(track, this.basePc ?? undefined);
          this.emit('track', {
            track,
            streams: [this.managedStream],
          } as TrackEventDetail);
        }
      }
    });

    this.mseRenderer.on('error', (err) => {
      this.config.logger?.error?.(
        `[${this.connectionKey}] MseRenderer error:`,
        err,
      );

      // Fatal MSE error — the SourceBuffer is detached and the pipeline
      // cannot recover. Dispose the renderer and reconnect the base PC
      // to reinitialize the MediaSource from scratch.
      if (err instanceof MseRecoveryError) {
        this.config.logger?.warn?.(
          `[${this.connectionKey}] MSE pipeline broken, reconnecting base`,
        );
        this.reconnectMse();
      }
    });
  }

  // ── Private: quality polling ──────────────────────────────────────────

  private async pollQuality(): Promise<void> {
    if (this.disposed) return;

    // Update viewport-based focus score (synchronous).
    this.qualityMonitor.updateFocus();

    // Collect RTCStats from the active peer connection.
    const pc = this.activePc;
    if (!pc) return;

    let stats: RTCStatsReport;
    try {
      stats = await pc.getStats();
    } catch {
      // getStats can fail if the PC is closing — not actionable.
      return;
    }

    let bytesReceived = 0;
    let jitter = 0;
    let rtt = 0;
    let packetsLost = 0;
    let packetsReceived = 0;

    for (const report of stats.values()) {
      if (report.type === 'inbound-rtp' && (report as any).kind === 'video') {
        bytesReceived = (report as any).bytesReceived ?? 0;
        jitter = (report as any).jitter ?? 0;
        packetsLost = (report as any).packetsLost ?? 0;
        packetsReceived = (report as any).packetsReceived ?? 0;
      }
      if (
        report.type === 'candidate-pair' &&
        (report as any).state === 'succeeded'
      ) {
        rtt = (report as any).currentRoundTripTime ?? 0;
      }
    }

    this.qualityMonitor.updateStats({
      rtt,
      jitter,
      packetsLost,
      packetsReceived,
      bytesReceived,
    });
    this.sampleMedia(pc, stats);

    // The hidden base too: the Low switch reveals it only while it gets RTP.
    const hiddenBase = this._isUpgraded ? this.basePc : null;
    if (hiddenBase) {
      try {
        this.sampleMedia(hiddenBase, await hiddenBase.getStats());
      } catch {
        // getStats can fail if the PC is closing — not actionable.
      }
    }
    this.checkNoMedia();
  }

  private healthOf(pcw: PeerConnectionWrapper | null): PcMediaHealth | null {
    return (pcw && this.mediaTrackers.get(pcw)?.snapshot()) ?? null;
  }

  /**
   * Judge the role on screen from its decode counter (CLOUD-18835): DC
   * timestamps do not prove that frames are decoded. A silent upgrade falls
   * back to the base. A silent base is rebuilt once at the playback position,
   * and the next verdict in that span is terminal.
   */
  private checkNoMedia(): void {
    if (this.disposed || this._deliveryMethod === 'mse' || this._terminalState) return;
    const role = this.presentingRole;
    const pcw = role === 'upgrade' ? this.upgradePc : role === 'base' ? this.basePc : null;
    if (!role || !pcw) return;

    const now = performance.now();
    // A resume restarts the clock like a user seek does.
    const restartAt =
      this.lastResumeAt !== null && (this.lastUserSeekAt === null || this.lastResumeAt > this.lastUserSeekAt)
        ? this.lastResumeAt
        : this.lastUserSeekAt;
    const health = this.healthOf(pcw);
    const verdict = evaluateNoMedia({
      nowMs: now,
      role,
      live: !this.currentPosition,
      paused: this._userPaused,
      dataPaused: this._dataPaused,
      hidden: document.visibilityState === 'hidden',
      health,
      sessionOpenedAtMs: role === 'upgrade' ? this.upgradeConnectedAt : this.baseConnectedAt,
      openedByRetry: this.noMediaRetrySessions.has(pcw),
      lastUserSeekAtMs: restartAt,
      rate: typeof this.currentSpeed === 'number' ? this.currentSpeed : 1,
    });
    if (!verdict) {
      // Frames decoded since the last sample: a role that plays long enough gets a new budget.
      if (health && health.lastDecodedAt !== null && health.lastDecodedAt === health.sampledAt) {
        this.roleBudget.noteStable(role, now);
      }
      return;
    }

    const positionMs = this.latestServerTimestampMs ?? this.currentPosition;
    // A verdict already counted, while an upgrade is pending: the upgrade decides, no new failure.
    if (role === 'base' && this.roleBudget.isTerminalAt('base', positionMs)) {
      this.enterTerminal('base', positionMs, 'noMedia');
      return;
    }

    this.config.logger?.info?.(`[WEBRTC-DIAG] [${this.connectionKey}] no media`, { role, verdict, t: now });
    this.emit('nomedia', {
      role,
      verdict,
      sessionPositionMs: this.pcOpenedAtMs.get(pcw) ?? this.currentPosition,
      lastMediaTimestampMs: this.lastAcceptedTimestamps.get(pcw)?.timestampMs ?? null,
    });
    if (role === 'upgrade') {
      this.handleUpgradeFailure();
      return;
    }
    if (this.roleBudget.record('base', 'noMedia', positionMs, now) === 'terminal') {
      this.enterTerminal('base', positionMs, 'noMedia');
      return;
    }
    // Recovery, not a user action: open at the playback position.
    this.currentPosition = positionMs;
    this.disposeBaseInternal();
    this.updateState(PeerState.connecting);
    this.connectBase(undefined, true);
  }

  /** Feed a PC's inbound video counters to its tracker; a new PC starts a fresh record. */
  private sampleMedia(pcw: PeerConnectionWrapper, stats: RTCStatsReport): void {
    let tracker = this.mediaTrackers.get(pcw);
    if (!tracker) {
      tracker = new DecodedFrameTracker();
      this.mediaTrackers.set(pcw, tracker);
    }
    tracker.sample(readInboundVideo(stats), performance.now());
  }
}
