import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Plugin } from 'vite';

/** Serve and emit the assets from the installed PDF.js version, including licenses. */
export function pdfStandardFonts(): Plugin {
  const require = createRequire(import.meta.url);
  const directory = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');
  const files = new Map(
    readdirSync(directory).map((name) => [name, readFileSync(path.join(directory, name))]),
  );
  return {
    name: 'pdf-standard-fonts',
    configureServer(server) {
      server.middlewares.use('/standard_fonts', (req, res) => {
        const name = (req.url ?? '').split('?')[0]!.slice(1);
        const data = files.get(name);
        if (!data) {
          res.statusCode = 404;
          res.end('Unknown standard font');
          return;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.statusCode = 405;
          res.setHeader('Allow', 'GET, HEAD');
          res.end();
          return;
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(req.method === 'HEAD' ? undefined : data);
      });
    },
    generateBundle() {
      for (const [name, source] of files) {
        this.emitFile({ type: 'asset', fileName: `standard_fonts/${name}`, source });
      }
    },
  };
}
