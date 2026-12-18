import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

export default defineConfig({
  base: './',
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'KMXCNC — Workshop CNC Controller',
        short_name: 'KMXCNC',
        description: 'Modular browser-based CNC controller, 3D toolpath viewer, CAM pipeline, and KFLOP diagnostics.',
        theme_color: '#0f1419',
        background_color: '#0f1419',
        display: 'standalone',
        start_url: './',
        scope: './',
        icons: [
          {
            src: 'icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        navigateFallback: 'index.html',
        // NEVER cache or intercept backend API, uploads, settings, or WebSocket endpoints.
        // Leaving runtimeCaching empty ensures the Service Worker does not call
        // event.respondWith() for /api/* requests at all — the browser handles them directly.
        navigateFallbackDenylist: [
          /^\/api\//,
          /^\/upload/,
          /^\/settings\//,
          /^\/ws/,
        ],
        cleanupOutdatedCaches: true,
        skipWaiting: false,
        clientsClaim: false,
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  resolve: {
    alias: {
      '@kmxcnc/kmx-protocol': path.resolve(rootDir, 'packages/kmx-protocol/src/index.ts'),
      '@kmxcnc/cnc-core': path.resolve(rootDir, 'packages/cnc-core/src/index.ts'),
      '@kmxcnc/igm': path.resolve(rootDir, 'packages/igm/src/index.ts'),
      '@kmxcnc/cad-editor': path.resolve(rootDir, 'packages/cad-editor/src/index.ts'),
      '@kmxcnc/cam-engine': path.resolve(rootDir, 'packages/cam-engine/src/index.ts'),
      '@kmxcnc/cad-importers': path.resolve(rootDir, 'packages/cad-importers/src/index.ts'),
      '@kmxcnc/viewer-3d/theme': path.resolve(rootDir, 'packages/viewer-3d/src/theme.ts'),
      '@kmxcnc/viewer-3d/heightmap': path.resolve(
        rootDir,
        'packages/viewer-3d/src/builtin/heightmap-25d/stock-sim-heightmap.ts',
      ),
      '@kmxcnc/viewer-3d': path.resolve(rootDir, 'packages/viewer-3d/src/index.ts'),
      '@kmxcnc/plugin-sdk': path.resolve(rootDir, 'packages/plugin-sdk/src/index.ts'),
      '@kmxcnc/dialect-rs274': path.resolve(rootDir, 'dialects/rs274/src/index.ts'),
      '@kmxcnc/plugin-kflop': path.resolve(rootDir, 'plugins/kflop/src/index.ts'),
    },
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'mesh-loaders',
              test: /packages\/viewer-3d\/src\/mesh-loaders\.ts|\/node_modules\/(?:chevrotain|fflate|three\/examples\/jsm\/loaders)\//,
            },
            {
              name: 'vendor-three',
              test: /\/node_modules\/three\//,
            },
            {
              name: 'kmx-viewer-3d',
              test: /packages\/viewer-3d\/src\/(?!mesh-loaders\.ts)/,
            },
            {
              name: 'kmx-cam-engine',
              test: /packages\/cam-engine\/src\//,
            },
            {
              name: 'kmx-cad-importers',
              test: /packages\/cad-importers\/src\//,
            },
            {
              name: 'vendor-react',
              test: /\/node_modules\/react(?:-dom)?\//,
            },
            {
              name: 'vendor-dockview',
              test: /\/node_modules\/dockview-(?:react|core)\//,
            },
            {
              name: 'vendor-codemirror',
              test: /\/node_modules\/@codemirror\/(?:state|view|commands|language|search)\//,
            },
            {
              name: 'vendor-radix',
              test: /\/node_modules\/@radix-ui\/react-(?:dialog|select|switch|tabs|tooltip)\//,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
});
