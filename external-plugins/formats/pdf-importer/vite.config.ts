import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridge = path.resolve(__dirname, 'src/sdk-bridge.ts');
const outDir = path.resolve(__dirname, 'dist');

function copyPdfAssets(): Plugin {
  const require = createRequire(import.meta.url);
  const pdfjsRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const standardFontsDir = path.join(pdfjsRoot, 'standard_fonts');
  const workerSrc = path.join(pdfjsRoot, 'legacy/build/pdf.worker.min.mjs');

  return {
    name: 'copy-pdf-plugin-assets',
    closeBundle() {
      mkdirSync(outDir, { recursive: true });
      // Remove Vite's fallback bundled worker copy; this plugin always loads `./pdf.worker.js` via `sdk.pluginBaseUrl`.
      rmSync(path.join(outDir, 'assets'), { recursive: true, force: true });
      cpSync(path.resolve(__dirname, 'plugin.json'), path.join(outDir, 'plugin.json'));
      cpSync(workerSrc, path.join(outDir, 'pdf.worker.js'));
      const fontsOut = path.join(outDir, 'standard_fonts');
      mkdirSync(fontsOut, { recursive: true });
      for (const name of readdirSync(standardFontsDir)) {
        writeFileSync(path.join(fontsOut, name), readFileSync(path.join(standardFontsDir, name)));
      }
    },
  };
}

export default defineConfig({
  plugins: [copyPdfAssets()],
  resolve: {
    alias: {
      '@kmxcnc/igm': bridge,
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'src/index.ts'),
      formats: ['es'],
      fileName: () => 'pdf-importer.mjs',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
