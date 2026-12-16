import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridge = path.resolve(__dirname, 'src/sdk-bridge.ts');

export default defineConfig({
  resolve: {
    alias: {
      '@kmxcnc/igm': bridge,
      '@kmxcnc/cam-engine': bridge,
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'src/index.ts'),
      formats: ['es'],
      fileName: () => 'heidenhain.mjs',
    },
  },
});
