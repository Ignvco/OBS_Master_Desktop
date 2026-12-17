import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';
import { stationBridge } from './src/server/stationBridge.ts';

export default defineConfig(({ command }) => {
  // 09A.2 — Production & certification builds unconditionally disable lab simulations
  // regardless of inherited shell variables or local .env files.
  const allowLabSimulations =
    command !== 'build'
    && process.env.OBS_MASTER_CERT_BUILD !== '1'
    && process.env.VITE_OBS_LAB_SIMULATIONS === 'true';

  return {
    define: {
      'import.meta.env.VITE_OBS_LAB_SIMULATIONS': JSON.stringify(allowLabSimulations ? 'true' : 'false'),
      __OBS_MASTER_ALLOW_LAB_SIMULATIONS__: JSON.stringify(allowLabSimulations),
    },
    plugins: [stationBridge(), react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    build: {
      modulePreload: {
        // Never preload heavy editor, Mission Control, or lab chunks into index.html (critical for OBS Browser Sources!)
        resolveDependencies: (_filename, deps) =>
          deps.filter(
            (d) =>
              !d.includes('mission-control')
              && !d.includes('studio-workspace')
              && !d.includes('lab-scenarios'),
          ),
      },
      rolldownOptions: {
        output: {
          // 07.4 / 07.19 — Strict runtime boundary splitting (zero micro-chunks, zero cross-leaks):
          // Browser Sources load ONLY: index + react-vendor + overlay-runtime (~400 kB vs 1,319 kB!).
          codeSplitting: {
            groups: [
              {
                name: 'react-vendor',
                test: /node_modules\/(react|react-dom|scheduler)\/|vite\/preload-helper/,
                priority: 40,
              },
              {
                name: 'overlay-runtime',
                test: /src\/(components\/overlays\/|hooks\/useLayerTimeline|services\/(storage|sharedStation)|constants\/initialData|utils\/(animationEngine|animationLifecycle|layerTimeline|layerStack|tickerMotion|graphicLayers|creativeStyles|socialNetwork|socialPill|componentRegistry))|node_modules\/(motion|framer-motion)/,
                priority: 30,
              },
              {
                name: 'mission-control',
                test: /node_modules\/(recharts|d3-|victory-vendor|es-toolkit|decimal\.js-light)|src\/components\/(spaces\/MissionControlSpace|PerformanceTab)|src\/services\/telemetry\//,
                priority: 25,
              },
              {
                name: 'lab-scenarios',
                test: /src\/services\/guardian\/guardianLabScenarios/,
                priority: 20,
              },
              {
                name: 'studio-workspace',
                test: /src\/App\.tsx|src\/components\/(spaces\/(ContentStudioSpace|BroadcastControlSpace|PreflightRundownSpace|AssetLibrarySpace)|guardian\/|common\/|studio\/)|src\/services\/(obsWebSocket|obsProtocol|obsCredentials|obsStateReconciler|guardian\/|libraryService)/,
                priority: 15,
              },
            ],
          },
        },
      },
    },
    server: {
      host: 'localhost',
      port: 3000,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
    preview: { host: 'localhost', port: 3000 },
  };
});
