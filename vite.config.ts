import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';
import { stationBridge } from './src/server/stationBridge.ts';

export default defineConfig(() => {
  return {
    plugins: [stationBridge(), react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    build: {
      rolldownOptions: {
        output: {
          // 07.4 / 07.19 — Purposeful coarse code splitting (zero icon micro-chunks):
          // Strictly separates lightweight Browser Source runtime from Editor, Broadcast Guardian, and Mission Control/Recharts.
          codeSplitting: {
            groups: [
              {
                name: 'mission-control',
                test: /node_modules\/(recharts|d3-|victory-vendor)|src\/components\/(spaces\/MissionControlSpace|PerformanceTab)|src\/services\/telemetry\//,
                priority: 30,
              },
              {
                name: 'overlay-runtime',
                test: /src\/components\/overlays\/|src\/hooks\/useLayerTimeline|src\/utils\/(animationEngine|animationLifecycle|layerTimeline|tickerMotion|graphicLayers|creativeStyles|socialNetwork)|node_modules\/(motion|framer-motion)/,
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
