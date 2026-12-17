import { createRoot } from 'react-dom/client';
import './index.css';

/**
 * OBS MASTER V5.0 — Runtime Boundary Router (Checkpoint 07.4 & 07.19).
 *
 * Separates the lightweight Browser Source runtime (?overlay= / ?overlayId=)
 * from the full Desktop Control & Content Studio application BEFORE importing
 * editor, telemetry, charts, or OBS WebSocket modules.
 */
const params = new URLSearchParams(window.location.search);
const isBrowserSourceRoute = Boolean(params.get('overlay') || params.get('overlayId'));
const rootEl = document.getElementById('root')!;

if (isBrowserSourceRoute) {
  // Keep body immediately transparent before React even mounts to avoid dark flashes in OBS CEF
  document.documentElement.style.backgroundColor = 'transparent';
  document.body.style.backgroundColor = 'transparent';
  void import('./components/overlays/OverlayBootstrap.tsx').then(({ default: OverlayBootstrap }) => {
    createRoot(rootEl).render(<OverlayBootstrap search={window.location.search} />);
  });
} else {
  void import('./App.tsx').then(({ default: App }) => {
    createRoot(rootEl).render(<App />);
  });
}
