#!/usr/bin/env node
/**
 * Builds every standalone external plugin under `external-plugins/<category>/*`
 * (e.g. `dialects/`, `formats/`, `generators/`) and mirrors its `dist/` output
 * into `apps/web/public/plugins/<category>/<name>/` alongside a generated
 * `apps/web/public/plugins/index.json` discovery manifest.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const externalPluginsDir = resolve(rootDir, 'external-plugins');
const publicPluginsDir = resolve(rootDir, 'apps/web/public/plugins');

if (!existsSync(externalPluginsDir)) {
  process.exit(0);
}

rmSync(publicPluginsDir, { recursive: true, force: true });
mkdirSync(publicPluginsDir, { recursive: true });

const categories = readdirSync(externalPluginsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .sort((a, b) => a.name.localeCompare(b.name));

const builtManifests = [];

for (const category of categories) {
  const categoryDir = resolve(externalPluginsDir, category.name);
  const plugins = readdirSync(categoryDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of plugins) {
    const pluginDir = resolve(categoryDir, entry.name);
    const pkgJson = resolve(pluginDir, 'package.json');
    if (!existsSync(pkgJson)) continue;

    const relId = `${category.name}/${entry.name}`;
    console.log(`[build:plugins] Building ${relId}...`);
    execFileSync('npm', ['run', 'build'], {
      cwd: pluginDir,
      stdio: 'inherit',
    });

    const distDir = resolve(pluginDir, 'dist');
    const targetDir = resolve(publicPluginsDir, category.name, entry.name);
    mkdirSync(targetDir, { recursive: true });
    cpSync(distDir, targetDir, { recursive: true });

    if (existsSync(resolve(targetDir, 'plugin.json'))) {
      builtManifests.push(`./${relId}/plugin.json`);
    }
  }
}

writeFileSync(
  resolve(publicPluginsDir, 'index.json'),
  `${JSON.stringify({ plugins: builtManifests }, null, 2)}\n`,
  'utf8',
);
