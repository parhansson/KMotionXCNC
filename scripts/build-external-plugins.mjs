#!/usr/bin/env node
/**
 * Builds changed standalone external plugins under `external-plugins/<category>/*`,
 * enforces plugin architecture & dependency contracts, and mirrors their `dist/`
 * outputs into `apps/web/public/plugins/` alongside `index.json`.
 *
 * Delegates to `scripts/build-smart.mjs --plugins-only`.
 */
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const smartScript = resolve(__dirname, 'build-smart.mjs');

try {
  execFileSync(process.execPath, [smartScript, '--plugins-only', ...process.argv.slice(2)], {
    stdio: 'inherit',
  });
} catch (err) {
  process.exit(typeof err?.status === 'number' ? err.status : 1);
}
