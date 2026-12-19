import { cpSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, 'dist');

function copyManifest(): Plugin {
  return {
    name: 'copy-step-manifest',
    closeBundle() {
      mkdirSync(outDir, { recursive: true });
      cpSync(path.resolve(__dirname, 'plugin.json'), path.join(outDir, 'plugin.json'));
    },
  };
}

export default defineConfig({
  plugins: [copyManifest()],
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'src/index.ts'),
      formats: ['es'],
      fileName: () => 'format-step.mjs',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
