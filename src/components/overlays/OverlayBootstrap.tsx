/**
 * OBS MASTER V5.0 — Dedicated Browser Source Runtime Entry (Checkpoint 07.4).
 *
 * Strictly isolated from the desktop Editor, Mission Control, Recharts, OBS WebSocket,
 * Broadcast Guardian, and lab scenarios so OBS Browser Sources download and execute
 * ONLY the minimal overlay rendering runtime and SSE receiver.
 */

import React from 'react';
import type { ComponentType } from '../../types';
import { BroadcastOverlayRenderer } from './BroadcastOverlayRenderer';
import { INITIAL_COMPONENTS } from '../../constants/initialData';
import { CUSTOM_ID_PATTERN } from '../../utils/componentRegistry';

export interface OverlayRouteParams {
  overlayType: ComponentType | null;
  customOverlayId: string | null;
}

export function resolveOverlayRoute(search: string): OverlayRouteParams {
  const params = new URLSearchParams(search);
  const customOverlayId = params.get('overlayId');
  if (customOverlayId) {
    return { overlayType: null, customOverlayId };
  }
  const rawOverlay = params.get('overlay') as ComponentType | null;
  if (rawOverlay && Object.hasOwn(INITIAL_COMPONENTS, rawOverlay)) {
    return { overlayType: rawOverlay, customOverlayId: null };
  }
  return { overlayType: null, customOverlayId: null };
}

export const OverlayBootstrap: React.FC<{ search?: string }> = ({ search }) => {
  const route = resolveOverlayRoute(search ?? (typeof window !== 'undefined' ? window.location.search : ''));
  if (route.customOverlayId) {
    return CUSTOM_ID_PATTERN.test(route.customOverlayId)
      ? <BroadcastOverlayRenderer overlayType="banner" instanceId={route.customOverlayId} />
      : null;
  }
  if (route.overlayType) {
    return <BroadcastOverlayRenderer overlayType={route.overlayType} />;
  }
  return null;
};

export default OverlayBootstrap;
