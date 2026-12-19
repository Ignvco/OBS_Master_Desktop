/**
 * OBS MASTER V5.0 — Frame Health Engine (Checkpoint 05.6).
 *
 * Strictly separates three independent OBS subsystems with their own denominators:
 * 1. Rendering Lag: `GetStats.renderSkippedFrames / GetStats.renderTotalFrames`
 * 2. Encoding Lag (Global Output Thread): `GetStats.outputSkippedFrames / GetStats.outputTotalFrames`
 * 3. Stream Output / Network Drops: `GetStreamStatus.outputSkippedFrames / GetStreamStatus.outputTotalFrames`
 *
 * Never mixes denominators across subsystems and never treats `averageFrameRenderTime < frameBudgetMs`
 * as proof that frame spikes or drops did not occur.
 */

import type { MetricQuality } from './telemetryContract.ts';

export interface FrameSubsystemHealth {
  subsystem: 'rendering' | 'encoding' | 'stream_output';
  skippedFrames: number | null;
  totalFrames: number | null;
  cumulativeLossPercent: number | null;
  windowSkippedDelta: number | null;
  windowTotalDelta: number | null;
  windowLossPercent: number | null;
  quality: MetricQuality;
  resetDetected: boolean;
}

export interface FrameHealthSnapshot {
  /** Target FPS from OBS GetVideoSettings (null when unverified; never silently guessed). */
  targetFps: number | null;
  targetFpsVerified?: boolean;
  frameBudgetMs: number | null;
  activeFps: number | null;
  activeFpsQuality: MetricQuality;
  averageRenderTimeMs: number | null;
  renderBudgetUtilizationPercent: number | null;
  renderTimeQuality: MetricQuality;
  renderingLag: FrameSubsystemHealth;
  encodingLag: FrameSubsystemHealth;
  streamOutputDrops: FrameSubsystemHealth;
  sessionId: string;
  sampledAtMonotonicMs: number | null;
}

export interface FrameStatsInput {
  sessionId: string;
  targetFps?: number | null;
  activeFps?: number | null;
  averageFrameRenderTimeMs?: number | null;
  renderSkippedFrames?: number | null;
  renderTotalFrames?: number | null;
  outputSkippedFrames?: number | null;
  outputTotalFrames?: number | null;
  streamActive?: boolean;
  streamSkippedFrames?: number | null;
  streamTotalFrames?: number | null;
  sampledAtMonotonicMs: number;
}

interface CounterBaseline {
  sessionId: string;
  skipped: number;
  total: number;
}

function emptySubsystem(subsystem: FrameSubsystemHealth['subsystem'], quality: MetricQuality = 'UNKNOWN'): FrameSubsystemHealth {
  return {
    subsystem,
    skippedFrames: null,
    totalFrames: null,
    cumulativeLossPercent: null,
    windowSkippedDelta: null,
    windowTotalDelta: null,
    windowLossPercent: null,
    quality,
    resetDetected: false,
  };
}

export class FrameHealthEngine {
  private prevRender: CounterBaseline | null = null;
  private prevEncode: CounterBaseline | null = null;
  private prevStream: CounterBaseline | null = null;
  private readonly defaultTargetFps: number;
  private latest: FrameHealthSnapshot;

  constructor(defaultTargetFps = 30) {
    this.defaultTargetFps = defaultTargetFps;
    this.latest = this.createEmptySnapshot(defaultTargetFps, '');
  }

  private createEmptySnapshot(targetFps: number | null, sessionId: string, verified = false): FrameHealthSnapshot {
    const validTarget = typeof targetFps === 'number' && Number.isFinite(targetFps) && targetFps > 0 ? targetFps : null;
    return {
      targetFps: validTarget,
      targetFpsVerified: validTarget !== null && verified,
      frameBudgetMs: validTarget !== null ? Number((1000 / validTarget).toFixed(2)) : null,
      activeFps: null,
      activeFpsQuality: 'UNKNOWN',
      averageRenderTimeMs: null,
      renderBudgetUtilizationPercent: null,
      renderTimeQuality: 'UNKNOWN',
      renderingLag: emptySubsystem('rendering'),
      encodingLag: emptySubsystem('encoding'),
      streamOutputDrops: emptySubsystem('stream_output'),
      sessionId,
      sampledAtMonotonicMs: null,
    };
  }

  public reset(): FrameHealthSnapshot {
    this.prevRender = null;
    this.prevEncode = null;
    this.prevStream = null;
    this.latest = this.createEmptySnapshot(this.defaultTargetFps, '');
    return this.getSnapshot();
  }

  private evaluateSubsystem(
    subsystem: FrameSubsystemHealth['subsystem'],
    sessionId: string,
    skipped: number | null | undefined,
    total: number | null | undefined,
    prevRef: CounterBaseline | null,
    active = true,
  ): { health: FrameSubsystemHealth; nextBaseline: CounterBaseline | null } {
    if (!active) {
      return { health: emptySubsystem(subsystem, 'UNKNOWN'), nextBaseline: null };
    }
    if (
      typeof skipped !== 'number' || !Number.isFinite(skipped) || skipped < 0
      || typeof total !== 'number' || !Number.isFinite(total) || total < 0
    ) {
      return { health: emptySubsystem(subsystem, 'UNKNOWN'), nextBaseline: prevRef };
    }
    // Denominator zero -> never divide by zero or report fabricated 0% loss without frames
    if (total === 0) {
      return {
        health: {
          subsystem,
          skippedFrames: skipped,
          totalFrames: 0,
          cumulativeLossPercent: null,
          windowSkippedDelta: null,
          windowTotalDelta: null,
          windowLossPercent: null,
          quality: 'WARMING_UP',
          resetDetected: false,
        },
        nextBaseline: { sessionId, skipped, total },
      };
    }

    const cumulativeLossPercent = Number(((skipped / total) * 100).toFixed(3));
    const nextBaseline: CounterBaseline = { sessionId, skipped, total };

    if (!prevRef || prevRef.sessionId !== sessionId) {
      return {
        health: {
          subsystem,
          skippedFrames: skipped,
          totalFrames: total,
          cumulativeLossPercent,
          windowSkippedDelta: null,
          windowTotalDelta: null,
          windowLossPercent: null,
          quality: 'VALID',
          resetDetected: false,
        },
        nextBaseline,
      };
    }

    const dSkipped = skipped - prevRef.skipped;
    const dTotal = total - prevRef.total;
    if (dSkipped < 0 || dTotal < 0) {
      // Counter reset detected
      return {
        health: {
          subsystem,
          skippedFrames: skipped,
          totalFrames: total,
          cumulativeLossPercent,
          windowSkippedDelta: null,
          windowTotalDelta: null,
          windowLossPercent: null,
          quality: 'VALID',
          resetDetected: true,
        },
        nextBaseline,
      };
    }

    const windowLossPercent = dTotal > 0 ? Number(((dSkipped / dTotal) * 100).toFixed(3)) : null;
    return {
      health: {
        subsystem,
        skippedFrames: skipped,
        totalFrames: total,
        cumulativeLossPercent,
        windowSkippedDelta: dSkipped,
        windowTotalDelta: dTotal,
        windowLossPercent,
        quality: 'VALID',
        resetDetected: false,
      },
      nextBaseline,
    };
  }

  public ingest(input: FrameStatsInput): FrameHealthSnapshot {
    const explicitNull = input.targetFps === null;
    const validInputTarget = typeof input.targetFps === 'number' && Number.isFinite(input.targetFps) && input.targetFps > 0;
    const targetFps: number | null = explicitNull
      ? null
      : validInputTarget
        ? input.targetFps!
        : this.defaultTargetFps;
    const targetFpsVerified = validInputTarget;
    const frameBudgetMs = targetFps !== null ? Number((1000 / targetFps).toFixed(2)) : null;

    const rEval = this.evaluateSubsystem('rendering', input.sessionId, input.renderSkippedFrames, input.renderTotalFrames, this.prevRender, true);
    this.prevRender = rEval.nextBaseline;

    const eEval = this.evaluateSubsystem('encoding', input.sessionId, input.outputSkippedFrames, input.outputTotalFrames, this.prevEncode, true);
    this.prevEncode = eEval.nextBaseline;

    const sEval = this.evaluateSubsystem(
      'stream_output',
      input.sessionId,
      input.streamSkippedFrames,
      input.streamTotalFrames,
      this.prevStream,
      Boolean(input.streamActive),
    );
    this.prevStream = sEval.nextBaseline;

    const activeFpsValid = typeof input.activeFps === 'number' && Number.isFinite(input.activeFps) && input.activeFps >= 0;
    const renderTimeValid = typeof input.averageFrameRenderTimeMs === 'number' && Number.isFinite(input.averageFrameRenderTimeMs) && input.averageFrameRenderTimeMs >= 0;
    const avgRenderMs = renderTimeValid ? Number(input.averageFrameRenderTimeMs!.toFixed(2)) : null;

    this.latest = {
      targetFps,
      targetFpsVerified,
      frameBudgetMs,
      activeFps: activeFpsValid ? Number(input.activeFps!.toFixed(1)) : null,
      activeFpsQuality: activeFpsValid ? 'VALID' : 'UNKNOWN',
      averageRenderTimeMs: avgRenderMs,
      renderBudgetUtilizationPercent:
        avgRenderMs !== null && frameBudgetMs !== null && frameBudgetMs > 0
          ? Number(((avgRenderMs / frameBudgetMs) * 100).toFixed(1))
          : null,
      renderTimeQuality: renderTimeValid ? 'VALID' : 'UNKNOWN',
      renderingLag: rEval.health,
      encodingLag: eEval.health,
      streamOutputDrops: sEval.health,
      sessionId: input.sessionId,
      sampledAtMonotonicMs: input.sampledAtMonotonicMs,
    };

    return this.getSnapshot();
  }

  public getSnapshot(): FrameHealthSnapshot {
    return {
      ...this.latest,
      renderingLag: { ...this.latest.renderingLag },
      encodingLag: { ...this.latest.encodingLag },
      streamOutputDrops: { ...this.latest.streamOutputDrops },
    };
  }
}
