/**
 * OBS MASTER V5.0 — Explicit Browser Source Animation Lifecycle & Overlay Slice Guard
 * (Checkpoints 07.7, 07.8, 07.15).
 *
 * Guarantees:
 * - Explicit deterministic lifecycle states: UNLOADED -> LOADING -> READY -> ENTERING -> VISIBLE -> UPDATING -> EXITING -> HIDDEN -> DISPOSED.
 * - Filters out-of-order revisions and redundant SSE updates for unrelated graphics so Browser Sources
 *   NEVER replay entry animations on duplicate reconnect snapshots or edits to other overlays.
 * - Strictly preserves Last Known Good State on transient Graphics Engine disconnect.
 */

import type { ComponentType, CountdownState, CustomComponentRegistry, EditorialComponentConfig } from '../types/index.ts';

export type AnimationLifecycleState =
  | 'UNLOADED'
  | 'LOADING'
  | 'READY'
  | 'ENTERING'
  | 'VISIBLE'
  | 'UPDATING'
  | 'EXITING'
  | 'HIDDEN'
  | 'DISPOSED';

export interface OverlayStationPayload {
  components?: Record<ComponentType, EditorialComponentConfig>;
  customComponents?: CustomComponentRegistry;
  countdown?: CountdownState;
  _revision?: number;
  _epoch?: string;
  _persistence?: { revision?: number; epoch?: string };
}

export interface OverlaySliceCursor {
  appliedEpoch: string | null;
  appliedRevision: number;
  lastTargetSerialized: string;
  lastCountdownSerialized: string;
}

export interface OverlayUpdateDecision {
  apply: boolean;
  reason:
    | 'APPLIED_INITIAL'
    | 'APPLIED_UPDATE'
    | 'APPLIED_EPOCH_RESET'
    | 'IGNORED_STALE_REVISION'
    | 'IGNORED_IDENTICAL_SLICE';
  targetComponentChanged: boolean;
  countdownChanged: boolean;
  nextCursor: OverlaySliceCursor;
}

export function overlayNeedsCountdown(overlayType: ComponentType): boolean {
  return overlayType === 'waiting' || overlayType === 'break';
}

export function createOverlaySliceCursor(): OverlaySliceCursor {
  return {
    appliedEpoch: null,
    appliedRevision: -1,
    lastTargetSerialized: '',
    lastCountdownSerialized: '',
  };
}

/**
 * Evaluates an incoming station state/SSE payload strictly for the single target Browser Source.
 * Unrelated changes to other graphics or identical reconnect snapshots are suppressed cleanly.
 */
export function evaluateOverlayUpdate(
  cursor: OverlaySliceCursor,
  payload: OverlayStationPayload,
  overlayType: ComponentType,
  instanceId?: string,
): OverlayUpdateDecision {
  const epoch = typeof payload._epoch === 'string'
    ? payload._epoch
    : typeof payload._persistence?.epoch === 'string'
      ? payload._persistence.epoch
      : null;
  const rev = typeof payload._revision === 'number'
    ? payload._revision
    : typeof payload._persistence?.revision === 'number'
      ? payload._persistence.revision
      : null;

  let nextEpoch = cursor.appliedEpoch;
  let nextRev = cursor.appliedRevision;
  let epochReset = false;

  if (epoch !== null && cursor.appliedEpoch !== null && epoch !== cursor.appliedEpoch) {
    nextEpoch = epoch;
    nextRev = rev ?? -1;
    epochReset = true;
  } else {
    if (epoch !== null && cursor.appliedEpoch === null) {
      nextEpoch = epoch;
    }
    if (rev !== null) {
      if (rev < cursor.appliedRevision) {
        return {
          apply: false,
          reason: 'IGNORED_STALE_REVISION',
          targetComponentChanged: false,
          countdownChanged: false,
          nextCursor: cursor,
        };
      }
      nextRev = rev;
    }
  }

  const target = instanceId
    ? payload.customComponents?.[instanceId]
    : payload.components?.[overlayType];
  const targetSerialized = target !== undefined ? JSON.stringify(target) : cursor.lastTargetSerialized;
  const targetComponentChanged = target !== undefined && targetSerialized !== cursor.lastTargetSerialized;

  const needsCountdown = overlayNeedsCountdown(overlayType);
  const countdownSerialized = needsCountdown && payload.countdown !== undefined
    ? JSON.stringify(payload.countdown)
    : cursor.lastCountdownSerialized;
  const countdownChanged = needsCountdown && payload.countdown !== undefined && countdownSerialized !== cursor.lastCountdownSerialized;

  if (!targetComponentChanged && !countdownChanged) {
    return {
      apply: false,
      reason: 'IGNORED_IDENTICAL_SLICE',
      targetComponentChanged: false,
      countdownChanged: false,
      nextCursor: {
        appliedEpoch: nextEpoch,
        appliedRevision: nextRev,
        lastTargetSerialized: cursor.lastTargetSerialized,
        lastCountdownSerialized: cursor.lastCountdownSerialized,
      },
    };
  }

  const isInitial = cursor.lastTargetSerialized === '' && cursor.lastCountdownSerialized === '';
  return {
    apply: true,
    reason: epochReset ? 'APPLIED_EPOCH_RESET' : isInitial ? 'APPLIED_INITIAL' : 'APPLIED_UPDATE',
    targetComponentChanged,
    countdownChanged,
    nextCursor: {
      appliedEpoch: nextEpoch,
      appliedRevision: nextRev,
      lastTargetSerialized: targetSerialized,
      lastCountdownSerialized: countdownSerialized,
    },
  };
}

/**
 * Deterministic Animation Lifecycle FSM (Checkpoint 07.8).
 * Tracks active timer handles so obsolete transitions are always cancelled cleanly with zero leaks.
 */
export class AnimationLifecycleController {
  private state: AnimationLifecycleState = 'UNLOADED';
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;

  public getState(): AnimationLifecycleState {
    return this.state;
  }

  public getGeneration(): number {
    return this.generation;
  }

  public transition(next: AnimationLifecycleState): AnimationLifecycleState {
    if (this.state === 'DISPOSED' && next !== 'DISPOSED') {
      return this.state;
    }
    this.state = next;
    return this.state;
  }

  public onVisibilityChange(
    visible: boolean,
    entryDurationMs: number,
    exitDurationMs: number,
    onSettled?: (state: AnimationLifecycleState) => void,
  ): AnimationLifecycleState {
    if (this.state === 'DISPOSED') return 'DISPOSED';
    this.clearTimer();
    const gen = ++this.generation;
    if (visible) {
      if (this.state === 'VISIBLE' || this.state === 'ENTERING') {
        this.state = 'UPDATING';
        this.activeTimer = setTimeout(() => {
          if (gen !== this.generation || this.state === 'DISPOSED') return;
          this.state = 'VISIBLE';
          onSettled?.('VISIBLE');
        }, 16);
        return this.state;
      }
      this.state = 'ENTERING';
      const settleMs = Math.max(0, Math.min(5000, entryDurationMs));
      this.activeTimer = setTimeout(() => {
        if (gen !== this.generation || this.state === 'DISPOSED') return;
        this.state = 'VISIBLE';
        onSettled?.('VISIBLE');
      }, settleMs);
      return this.state;
    } else {
      if (this.state === 'HIDDEN' || this.state === 'UNLOADED' || this.state === 'READY') {
        this.state = 'HIDDEN';
        return this.state;
      }
      this.state = 'EXITING';
      const settleMs = Math.max(0, Math.min(5000, exitDurationMs));
      this.activeTimer = setTimeout(() => {
        if (gen !== this.generation || this.state === 'DISPOSED') return;
        this.state = 'HIDDEN';
        onSettled?.('HIDDEN');
      }, settleMs);
      return this.state;
    }
  }

  public dispose(): void {
    this.clearTimer();
    this.generation += 1;
    this.state = 'DISPOSED';
  }

  private clearTimer(): void {
    if (this.activeTimer !== null) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
  }
}
