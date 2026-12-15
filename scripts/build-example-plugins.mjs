#!/usr/bin/env node
/**
 * Builds every standalone external plugin under `examples/plugins/*`
 * and mirrors its `dist/` output into `apps/web/public/plugins/<name>/`
 * so local dev and production web builds always serve fresh external plugins.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const examplesDir = resolve(rootDir, 'examples/plugins');
const publicPluginsDir = resolve(rootDir, 'apps/web/public/plugins');

if (!existsSync(examplesDir)) {
  process.exit(0);
}

mkdirSync(publicPluginsDir, { recursive: true });

const entries = readdirSync(examplesDir, { withFileTypes: true }).filter((d) => d.isDirectory());
const builtManifests = [];

for (const entry of entries) {
  const pluginDir = resolve(examplesDir, entry.name);
  const pkgJson = resolve(pluginDir, 'package.json');
  if (!existsSync(pkgJson)) continue;

  console.log(`[build:plugins] Building ${entry.name}...`);
  execFileSync('npm', ['run', 'build'], {
    cwd: pluginDir,
    stdio: 'inherit',
  });

  const distDir = resolve(pluginDir, 'dist');
  const targetDir = resolve(publicPluginsDir, entry.name);
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  cpSync(distDir, targetDir, { recursive: true });

  if (existsSync(resolve(targetDir, 'plugin.json'))) {
    builtManifests.push(`./${entry.name}/plugin.json`);
  }
}

writeFileSync(
  resolve(publicPluginsDir, 'index.json'),
  `${JSON.stringify({ plugins: builtManifests }, null, 2)}\n`,
  'utf8',
);
