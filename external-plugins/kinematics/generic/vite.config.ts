import { defineConfig } from 'vite';
import { manifest } from './src/manifest';

export default defineConfig({
  plugins: [{
    name: 'simulation-kinematics-manifest',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'plugin.json', source: JSON.stringify(manifest, null, 2) });
    },
  }],
  build: {
    lib: { entry: 'src/index.ts', formats: ['es'], fileName: () => 'generic.mjs' },
  },
});
