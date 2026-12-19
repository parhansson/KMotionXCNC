import { cpSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, 'dist');

function copyOcctAssets(): Plugin {
  const require = createRequire(import.meta.url);
  const occtRoot = path.dirname(require.resolve('replicad-opencascadejs/package.json'));
  const wasmSrc = path.join(occtRoot, 'src/replicad_single.wasm');

  return {
    name: 'copy-occt-brep-assets',
    closeBundle() {
      mkdirSync(outDir, { recursive: true });
      cpSync(path.resolve(__dirname, 'plugin.json'), path.join(outDir, 'plugin.json'));
      cpSync(wasmSrc, path.join(outDir, 'replicad_single.wasm'));
    },
  };
}

export default defineConfig({
  plugins: [copyOcctAssets()],
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'src/index.ts'),
      formats: ['es'],
      fileName: () => 'occt-brep.mjs',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
