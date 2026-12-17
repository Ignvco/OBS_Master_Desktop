import React, { useEffect, useState, useRef, useMemo } from 'react';
import { ComponentType, EditorialComponentConfig, CountdownState } from '../../types';
import { StorageService } from '../../services/storage';
import { GraphicComponentRenderer } from './GraphicComponentRenderers';
import { BrandLogoLayer } from './BrandLogoLayer';
import { INITIAL_COMPONENTS } from '../../constants/initialData';
import { componentMotionProps, motionReplayKey } from '../../utils/animationEngine';
import { SharedStation } from '../../services/sharedStation';
import { motion as Motion, AnimatePresence } from 'motion/react';
import { useLayerTimeline } from '../../hooks/useLayerTimeline';
import {
  AnimationLifecycleController,
  createOverlaySliceCursor,
  evaluateOverlayUpdate,
  overlayNeedsCountdown,
  type AnimationLifecycleState,
  type OverlayStationPayload,
} from '../../utils/animationLifecycle';

interface BroadcastOverlayRendererProps {
  overlayType: ComponentType;
  instanceId?: string;
}

export const BroadcastOverlayRenderer: React.FC<BroadcastOverlayRendererProps> = ({ overlayType, instanceId }) => {
  const needsCountdown = overlayNeedsCountdown(overlayType);
  const [targetConfig, setTargetConfig] = useState<EditorialComponentConfig | undefined>(() => {
    if (instanceId) return StorageService.loadCustomComponents()[instanceId];
    return StorageService.loadComponents()[overlayType];
  });
  const [countdown, setCountdown] = useState<CountdownState>(() =>
    needsCountdown ? StorageService.loadCountdown() : { durationSeconds: 0, remainingSeconds: 0, isRunning: false, isPaused: false, message: '', style: 'minimal' },
  );
  const lifecycleRef = useRef<AnimationLifecycleController | null>(null);
  if (!lifecycleRef.current) {
    lifecycleRef.current = new AnimationLifecycleController();
    lifecycleRef.current.transition('LOADING');
  }
  const [lifecycleState, setLifecycleState] = useState<AnimationLifecycleState>('LOADING');

  // Ensure body is transparent for OBS Browser Source
  useEffect(() => {
    document.body.style.backgroundColor = 'transparent';
    document.documentElement.style.backgroundColor = 'transparent';
    const ctrl = lifecycleRef.current!;
    ctrl.transition('READY');
    setLifecycleState('READY');
    return () => {
      ctrl.dispose();
      document.body.style.backgroundColor = '';
      document.documentElement.style.backgroundColor = '';
    };
  }, []);

  // Scoped SSE + initial state sync:
  // - Strictly filters updates to THIS overlay (unrelated graphics edits never trigger re-renders).
  // - Rejects stale revisions & suppresses duplicate reconnect snapshots (zero unwanted entry replays).
  // - Strictly preserves Last Known Good State on transient disconnect.
  useEffect(() => {
    let alive = true;
    let cursor = createOverlaySliceCursor();
    const applyIfNewer = (state: OverlayStationPayload) => {
      const decision = evaluateOverlayUpdate(cursor, state, overlayType, instanceId);
      cursor = decision.nextCursor;
      if (!decision.apply) return;
      if (decision.targetComponentChanged) {
        const nextComp = instanceId ? state.customComponents?.[instanceId] : state.components?.[overlayType];
        setTargetConfig(nextComp);
      }
      if (decision.countdownChanged && state.countdown) {
        setCountdown(state.countdown);
      }
    };
    void SharedStation.read().then((state) => {
      if (!alive || !state) return;
      applyIfNewer(state);
    }).catch(() => console.warn('OBS overlay: conservando último estado válido (motor gráfico no disponible)'));
    const stop = SharedStation.watch((state) => {
      if (!alive) return;
      applyIfNewer(state);
    });
    return () => {
      alive = false;
      stop();
    };
  }, [overlayType, instanceId]);

  const config = useMemo(() => {
    if (targetConfig && overlayType === 'logo-bug' && !targetConfig.branding) {
      return { ...targetConfig, branding: INITIAL_COMPONENTS['logo-bug'].branding };
    }
    return targetConfig;
  }, [targetConfig, overlayType]);

  // Avoid a conditional hook call if the initial persisted record is incomplete.
  const stableConfig = config ?? INITIAL_COMPONENTS[overlayType];

  // Explicit animation lifecycle transitions (Checkpoint 07.8)
  useEffect(() => {
    const ctrl = lifecycleRef.current;
    if (!ctrl) return;
    const nextState = ctrl.onVisibilityChange(
      Boolean(stableConfig.visibleInOBS),
      stableConfig.animation.entryDurationMs,
      stableConfig.animation.exitDurationMs,
      (settled) => setLifecycleState(settled),
    );
    setLifecycleState(nextState);
  }, [stableConfig.visibleInOBS, stableConfig.animationReplay, stableConfig.animation.entryDurationMs, stableConfig.animation.exitDurationMs]);

  // Optimized deadline-based countdown:
  // Runs ONLY when this overlay renders a countdown (`waiting` / `break`), is visible, and is actively running.
  // Updates React state ONLY when the displayed whole second changes (0 Hz idle CPU for all other overlays!).
  const [displayedRemainingSeconds, setDisplayedRemainingSeconds] = useState<number>(() => countdown.remainingSeconds);
  const countdownActive = Boolean(
    needsCountdown
    && stableConfig.visibleInOBS
    && countdown.isRunning
    && !countdown.isPaused
    && countdown.deadlineMs,
  );

  useEffect(() => {
    if (!needsCountdown) return;
    const computeRemaining = () =>
      countdown.isRunning && !countdown.isPaused && countdown.deadlineMs
        ? Math.max(0, Math.ceil((countdown.deadlineMs - Date.now()) / 1000))
        : countdown.remainingSeconds;
    setDisplayedRemainingSeconds(computeRemaining());
    if (!countdownActive) return;
    const id = window.setInterval(() => {
      const next = computeRemaining();
      setDisplayedRemainingSeconds((prev) => (prev === next ? prev : next));
    }, 250);
    return () => window.clearInterval(id);
  }, [needsCountdown, countdownActive, countdown.isRunning, countdown.isPaused, countdown.deadlineMs, countdown.remainingSeconds]);

  const effectiveCountdown = useMemo(
    () => (needsCountdown ? { ...countdown, remainingSeconds: displayedRemainingSeconds } : countdown),
    [needsCountdown, countdown, displayedRemainingSeconds],
  );

  const graphicRoot = useRef<HTMLDivElement>(null);
  useLayerTimeline(graphicRoot, stableConfig, stableConfig.animationReplay ?? 0, stableConfig.visibleInOBS);
  const { initial: enter, animate, exit, transition } = useMemo(
    () => componentMotionProps(stableConfig.animation),
    [stableConfig.animation],
  );

  if (instanceId && !targetConfig) return null;

  return (
    <div
      data-stdq-lifecycle={lifecycleState}
      className="fixed inset-0 w-[1920px] h-[1080px] overflow-hidden pointer-events-none bg-transparent select-none"
    >
      <AnimatePresence>
        {stableConfig.visibleInOBS && (
          <Motion.div
            key={motionReplayKey(stableConfig.id || stableConfig.type, stableConfig.animationReplay)}
            className="absolute"
            style={{
              left: `${stableConfig.geometry.x}px`,
              top: `${stableConfig.geometry.y}px`,
            }}
            initial={enter}
            animate={animate}
            exit={exit}
            transition={transition}
          >
            <div
              style={{
                transform: `scale(${stableConfig.geometry.scale}) rotate(${stableConfig.geometry.rotation}deg)`,
                transformOrigin: 'top left',
              }}
            >
              <div
                ref={graphicRoot}
                className="relative"
                style={{ width: stableConfig.geometry.width, height: stableConfig.geometry.height }}
              >
                <GraphicComponentRenderer config={stableConfig} countdown={effectiveCountdown} />
                {!Array.isArray(stableConfig.layerOrder) && <BrandLogoLayer config={stableConfig} />}
              </div>
            </div>
          </Motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
