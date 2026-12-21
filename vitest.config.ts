import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig(({ mode }) => ({
  resolve: {
    alias: {
      '@kmxcnc/kmx-protocol': path.resolve(__dirname, 'packages/kmx-protocol/src/index.ts'),
      '@kmxcnc/cnc-core': path.resolve(__dirname, 'packages/cnc-core/src/index.ts'),
      '@kmxcnc/igm': path.resolve(__dirname, 'packages/igm/src/index.ts'),
      '@kmxcnc/cad-editor': path.resolve(__dirname, 'packages/cad-editor/src/index.ts'),
      '@kmxcnc/cam-engine': path.resolve(__dirname, 'packages/cam-engine/src/index.ts'),
      '@kmxcnc/cad-importers': path.resolve(__dirname, 'packages/cad-importers/src/index.ts'),
      '@kmxcnc/viewer-3d/theme': path.resolve(__dirname, 'packages/viewer-3d/src/theme.ts'),
      '@kmxcnc/viewer-3d/heightmap': path.resolve(
        __dirname,
        'packages/viewer-3d/src/builtin/heightmap-25d/stock-sim-heightmap.ts',
      ),
      '@kmxcnc/viewer-3d': path.resolve(__dirname, 'packages/viewer-3d/src/index.ts'),
      '@kmxcnc/plugin-sdk': path.resolve(__dirname, 'packages/plugin-sdk/src/index.ts'),
      '@kmxcnc/dialect-rs274': path.resolve(__dirname, 'dialects/rs274/src/index.ts'),
      '@kmxcnc/plugin-kflop': path.resolve(__dirname, 'plugins/kflop/src/index.ts'),
    },
  },
  test: {
    env: {
      ...(mode === 'sweep-integration' ? { KMX_SWEEP_INTEGRATION: '1' } : {}),
    },
    include: [
      'packages/**/*.test.ts',
      'dialects/**/*.test.ts',
      'plugins/**/*.test.ts',
      'external-plugins/**/*.test.ts',
      'apps/**/*.test.{ts,tsx}',
    ],
    environment: 'node',
  },
}));
