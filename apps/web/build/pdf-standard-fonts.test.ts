import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { build, createServer } from 'vite';
import { expect, it } from 'vitest';
import { pdfStandardFonts } from './pdf-standard-fonts';

it('serves the installed PDF.js font assets and licenses without SPA fallback', async () => {
  const require = createRequire(import.meta.url);
  const directory = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');
  const server = await createServer({
    configFile: false,
    plugins: [pdfStandardFonts()],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: '127.0.0.1', port: 0 },
  });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const base = `http://127.0.0.1:${address.port}/standard_fonts`;
    for (const name of readdirSync(directory)) {
      const response = await fetch(`${base}/${name}`);
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(readFileSync(path.join(directory, name)));
    }
    expect((await fetch(`${base}/missing.ttf`)).status).toBe(404);
    expect((await fetch(`${base}/LiberationSans-Regular.ttf`, { method: 'HEAD' })).status).toBe(200);
  } finally {
    await server.close();
  }
});

it('emits every font and license at the filenames expected by PDF.js', async () => {
  const require = createRequire(import.meta.url);
  const directory = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      pdfStandardFonts(),
      {
        name: 'test-entry',
        resolveId: (id) => id === 'font-test-entry' ? id : null,
        load: (id) => id === 'font-test-entry' ? 'export const test = true;' : null,
      },
    ],
    build: { write: false, rollupOptions: { input: 'font-test-entry' } },
  });
  if ('close' in result || Array.isArray(result)) throw new Error('Expected single build output');
  for (const name of readdirSync(directory)) {
    const asset = result.output.find((item) => item.fileName === `standard_fonts/${name}`);
    expect(asset?.type).toBe('asset');
    if (asset?.type !== 'asset') throw new Error(`Missing ${name}`);
    expect(Buffer.from(asset.source)).toEqual(readFileSync(path.join(directory, name)));
  }
});
