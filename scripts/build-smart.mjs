#!/usr/bin/env node
/**
 * Smart incremental build script for KMotionXCNC (Make-like, SHA-256 content-hashed).
 *
 * - Enforces the external plugin architecture contract on every run.
 * - Rebuilds only external plugins whose own source/config or locked external
 *   npm dependencies changed, running builds in parallel.
 * - Mirrors updated plugins into `apps/web/public/plugins/` (and `apps/web/dist/plugins/`
 *   when `apps/web/dist/` already exists) and prunes removed plugins.
 * - Rebuilds `apps/web` via Vite only when `apps/web`, `packages/*`, `dialects/*`,
 *   `plugins/*`, or root config/lockfile changed (or `apps/web/dist/index.html` is missing).
 *
 * Usage:
 *   node scripts/build-smart.mjs [--plugins-only] [--force] [--dry-run] [--only=<plugin>] [-j <n>]
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { availableParallelism, cpus } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CACHE_VERSION = 1;

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const externalPluginsDir = resolve(rootDir, 'external-plugins');
const publicPluginsDir = resolve(rootDir, 'apps/web/public/plugins');
const webDir = resolve(rootDir, 'apps/web');
const webDistDir = resolve(webDir, 'dist');
const webDistPluginsDir = resolve(webDistDir, 'plugins');
const cacheDir = resolve(rootDir, '.build-cache');
const cacheFile = resolve(cacheDir, 'state.json');

const TEST_FILE_RE = /\.test\.(ts|tsx|js|mjs)$/;
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', '.build-cache']);
const IGNORED_FILES = new Set(['.DS_Store']);

function parseArgs(argv) {
  const opts = {
    pluginsOnly: false,
    force: false,
    dryRun: false,
    only: null,
    concurrency: Math.min(Math.max(2, typeof availableParallelism === 'function' ? availableParallelism() : cpus().length), 6),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--plugins-only') {
      opts.pluginsOnly = true;
    } else if (arg === '--force' || arg === '--clean') {
      opts.force = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg.startsWith('--only=')) {
      opts.only = arg.slice('--only='.length).trim();
    } else if (arg === '--only' && argv[i + 1]) {
      opts.only = argv[++i].trim();
    } else if (arg.startsWith('--concurrency=')) {
      const n = Number.parseInt(arg.slice('--concurrency='.length), 10);
      if (Number.isFinite(n) && n >= 1) opts.concurrency = n;
    } else if ((arg === '-j' || arg === '--concurrency') && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n >= 1) opts.concurrency = n;
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        [
          'Usage: node scripts/build-smart.mjs [options]',
          '  --plugins-only        Build only changed external plugins (skip apps/web)',
          '  --force               Ignore build cache and rebuild all selected targets',
          '  --dry-run             Show what would be built or skipped without building',
          '  --only=<name>         Only build matching plugin (e.g. occt-brep or dialects/heidenhain)',
          '  -j, --concurrency <n> Max parallel plugin builds (default: auto, max 6)',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

/** Recursively collects non-test `.ts`/`.tsx`/`.js`/`.mjs` files under `dir`. */
function collectSourceFiles(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && !TEST_FILE_RE.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Returns true if an `import` / `export` clause imports ONLY TypeScript types
 * (e.g. `import type { ... }` or `import { type A, type B }`).
 */
function isTypeOnlyImportClause(clause) {
  const trimmed = clause.trim();
  if (/^(?:import|export)\s+type\b/.test(trimmed)) return true;
  const braceMatch = trimmed.match(/\{([\s\S]*)\}/);
  if (!braceMatch) return false;
  const beforeBrace = trimmed.slice(0, trimmed.indexOf('{')).replace(/^(?:import|export)\s+/, '').trim();
  if (beforeBrace.length > 0) return false;
  const items = braceMatch[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 && items.every((item) => /^type\s+/.test(item));
}

/**
 * Enforces the external plugin contract for every plugin before building:
 * 1. No `sdk-bridge.ts` alias shims.
 * 2. Zero cross-plugin imports (`external-plugins/A` -> `external-plugins/B`).
 * 3. External plugins must NEVER have runtime imports from `@kmxcnc/*` (use `sdk` injection).
 *    Type-only imports (`import type ...`) are allowed when declared in `package.json`.
 */
function verifyPluginContract(pluginDir, relId, pkg) {
  const srcDir = resolve(pluginDir, 'src');
  const violations = [];

  if (existsSync(resolve(srcDir, 'sdk-bridge.ts'))) {
    violations.push('Contains forbidden sdk-bridge.ts shim (pass KmxExternalPluginSdk explicitly instead).');
  }

  const allDeclared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);

  const importRe = /((?:import|export)\s+(?:type\s+)?[\s\S]*?)\bfrom\s+['"]([^'"]+)['"]/g;
  for (const file of collectSourceFiles(srcDir)) {
    const content = readFileSync(file, 'utf8');
    let match;
    while ((match = importRe.exec(content)) !== null) {
      const clause = match[1] ?? '';
      const spec = match[2];
      if (!spec) continue;

      if (spec.startsWith('..')) {
        const resolved = resolve(dirname(file), spec);
        if (!resolved.startsWith(pluginDir)) {
          violations.push(`${file.replace(`${rootDir}/`, '')}: cross-plugin relative import "${spec}"`);
        }
      }

      if (spec.startsWith('@kmxcnc/')) {
        const pkgName = spec.split('/').slice(0, 2).join('/');
        const typeOnly = isTypeOnlyImportClause(clause);
        if (!typeOnly) {
          violations.push(
            `${file.replace(`${rootDir}/`, '')}: forbidden runtime import from "${pkgName}" — external plugins must consume host helpers via KmxExternalPluginSdk (sdk), not bundle @kmxcnc/* packages`,
          );
        } else if (!allDeclared.has(pkgName)) {
          violations.push(
            `${file.replace(`${rootDir}/`, '')}: undeclared type dependency "${pkgName}" (add it to devDependencies in ${relId}/package.json)`,
          );
        }
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `[build:plugins] Architecture contract violation in "${relId}":\n  - ${violations.join('\n  - ')}`,
    );
  }
}

/** Collects all relevant input files under `dir` recursively, sorted deterministically. */
function collectHashableFiles(dir, { excludeDirs = [] } = {}) {
  if (!existsSync(dir)) return [];
  const excludedAbs = new Set(excludeDirs.map((d) => resolve(d)));
  const out = [];

  function walk(current) {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || excludedAbs.has(full)) continue;
        walk(full);
      } else if (entry.isFile()) {
        if (IGNORED_FILES.has(entry.name) || TEST_FILE_RE.test(entry.name)) continue;
        out.push(full);
      }
    }
  }

  walk(dir);
  return out;
}

function hashFiles(files, extraTokens = []) {
  const hash = createHash('sha256');
  hash.update(`v${CACHE_VERSION}\0`);
  for (const file of files) {
    const rel = relative(rootDir, file).split('\\').join('/');
    hash.update(`F:${rel}\0`);
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  for (const token of extraTokens) {
    hash.update(`T:${token}\0`);
  }
  return hash.digest('hex');
}

function readLockfilePackages() {
  const lockPath = resolve(rootDir, 'package-lock.json');
  if (!existsSync(lockPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
    return parsed.packages ?? {};
  } catch {
    return {};
  }
}

function getLockedVersionToken(lockPackages, pkgName) {
  const entry = lockPackages[`node_modules/${pkgName}`];
  if (!entry) return `${pkgName}:untracked`;
  return `${pkgName}@${entry.version ?? ''}:${entry.integrity ?? ''}`;
}

function loadCache() {
  if (!existsSync(cacheFile)) {
    return { version: CACHE_VERSION, plugins: {}, web: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (parsed.version !== CACHE_VERSION) {
      return { version: CACHE_VERSION, plugins: {}, web: null };
    }
    return {
      version: CACHE_VERSION,
      plugins: parsed.plugins ?? {},
      web: parsed.web ?? null,
    };
  } catch {
    return { version: CACHE_VERSION, plugins: {}, web: null };
  }
}

function saveCache(state) {
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cacheFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function discoverPlugins() {
  if (!existsSync(externalPluginsDir)) return [];
  const result = [];
  const categories = readdirSync(externalPluginsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const category of categories) {
    const categoryDir = resolve(externalPluginsDir, category.name);
    const plugins = readdirSync(categoryDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of plugins) {
      const pluginDir = resolve(categoryDir, entry.name);
      const pkgJsonPath = resolve(pluginDir, 'package.json');
      if (!existsSync(pkgJsonPath)) continue;
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      result.push({
        category: category.name,
        name: entry.name,
        relId: `${category.name}/${entry.name}`,
        dir: pluginDir,
        pkg,
      });
    }
  }
  return result;
}

function computePluginHash(plugin, lockPackages) {
  const files = collectHashableFiles(plugin.dir);
  const externalDeps = [
    ...Object.keys(plugin.pkg.dependencies ?? {}),
    ...Object.keys(plugin.pkg.peerDependencies ?? {}),
  ]
    .filter((name) => !name.startsWith('@kmxcnc/'))
    .sort();

  const extraTokens = [
    getLockedVersionToken(lockPackages, 'vite'),
    ...externalDeps.map((dep) => getLockedVersionToken(lockPackages, dep)),
  ];
  return hashFiles(files, extraTokens);
}

function isPluginOutputPresent(plugin) {
  const distDir = resolve(plugin.dir, 'dist');
  const publicDir = resolve(publicPluginsDir, plugin.category, plugin.name);
  if (!existsSync(distDir) || !existsSync(publicDir)) return false;
  if (readdirSync(distDir).length === 0 || readdirSync(publicDir).length === 0) return false;
  const srcManifest = resolve(plugin.dir, 'plugin.json');
  if (existsSync(srcManifest)) {
    if (!existsSync(resolve(distDir, 'plugin.json'))) return false;
    if (!existsSync(resolve(publicDir, 'plugin.json'))) return false;
  }
  return true;
}

function computeWebHash() {
  const files = [
    ...collectHashableFiles(webDir, { excludeDirs: [publicPluginsDir] }),
    ...collectHashableFiles(resolve(rootDir, 'packages')),
    ...collectHashableFiles(resolve(rootDir, 'dialects')),
    ...collectHashableFiles(resolve(rootDir, 'plugins')),
  ];

  for (const rootFile of ['tsconfig.base.json', 'package.json', 'package-lock.json']) {
    const full = resolve(rootDir, rootFile);
    if (existsSync(full)) files.push(full);
  }

  files.sort((a, b) => a.localeCompare(b));
  return hashFiles(files);
}

function runCommandAsync(cmd, args, { cwd, inherit = false }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    if (!inherit) {
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
    }

    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr });
      } else {
        const err = new Error(`Command "${cmd} ${args.join(' ')}" failed with exit code ${code}`);
        err.stdout = stdout;
        err.stderr = stderr;
        rejectPromise(err);
      }
    });
  });
}

async function runPool(items, concurrency, worker) {
  let index = 0;
  const errors = [];

  async function next() {
    while (index < items.length) {
      const current = items[index++];
      try {
        await worker(current);
      } catch (err) {
        errors.push({ item: current, err });
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return errors;
}

function mirrorDir(srcDir, destDir) {
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(dirname(destDir), { recursive: true });
  cpSync(srcDir, destDir, { recursive: true });
}

function pruneStalePlugins(basePluginsDir, validRelIds) {
  if (!existsSync(basePluginsDir)) return false;
  let pruned = false;
  for (const catEntry of readdirSync(basePluginsDir, { withFileTypes: true })) {
    if (!catEntry.isDirectory()) continue;
    const catDir = resolve(basePluginsDir, catEntry.name);
    for (const pluginEntry of readdirSync(catDir, { withFileTypes: true })) {
      if (!pluginEntry.isDirectory()) continue;
      const relId = `${catEntry.name}/${pluginEntry.name}`;
      if (!validRelIds.has(relId)) {
        rmSync(resolve(catDir, pluginEntry.name), { recursive: true, force: true });
        pruned = true;
      }
    }
    if (readdirSync(catDir).length === 0) {
      rmSync(catDir, { recursive: true, force: true });
    }
  }
  return pruned;
}

function writeIfChanged(filePath, content) {
  if (existsSync(filePath) && readFileSync(filePath, 'utf8') === content) {
    return false;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  return true;
}

function formatDuration(ms) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

async function main() {
  const startAll = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  const cache = loadCache();
  const lockPackages = readLockfilePackages();

  const allPlugins = discoverPlugins();

  // Always enforce the architecture contract on every plugin (fast, ~5-10ms).
  for (const plugin of allPlugins) {
    verifyPluginContract(plugin.dir, plugin.relId, plugin.pkg);
  }

  let selectedPlugins = allPlugins;
  if (opts.only) {
    selectedPlugins = allPlugins.filter(
      (p) => p.relId === opts.only || p.name === opts.only,
    );
    if (selectedPlugins.length === 0) {
      throw new Error(
        `No plugin matched --only="${opts.only}". Available: ${allPlugins.map((p) => p.relId).join(', ')}`,
      );
    }
  }

  const pluginHashes = new Map();
  const toBuild = [];
  const upToDate = [];

  for (const plugin of selectedPlugins) {
    const hash = computePluginHash(plugin, lockPackages);
    pluginHashes.set(plugin.relId, hash);
    const cached = cache.plugins[plugin.relId];
    const fresh = !opts.force && cached?.hash === hash && isPluginOutputPresent(plugin);
    if (fresh) {
      upToDate.push(plugin);
    } else {
      toBuild.push(plugin);
    }
  }

  const shouldConsiderWeb = !opts.pluginsOnly && !opts.only;
  let webHash = null;
  let shouldBuildWeb = false;
  if (shouldConsiderWeb) {
    webHash = computeWebHash();
    const webOutputExists = existsSync(resolve(webDistDir, 'index.html'));
    shouldBuildWeb = opts.force || cache.web?.hash !== webHash || !webOutputExists;
  }

  if (opts.dryRun) {
    console.log(
      `[build] Dry run: ${toBuild.length} plugin(s) to build, ${upToDate.length} up to date.`,
    );
    for (const p of toBuild) console.log(`  build plugin: ${p.relId}`);
    if (shouldConsiderWeb) {
      console.log(`  apps/web: ${shouldBuildWeb ? 'BUILD' : 'up to date (skip)'}`);
    }
    return;
  }

  // Build changed plugins in parallel.
  const builtPlugins = [];
  if (toBuild.length > 0) {
    mkdirSync(publicPluginsDir, { recursive: true });
    console.log(
      `[build:plugins] Building ${toBuild.length}/${selectedPlugins.length} plugin(s) (concurrency=${Math.min(opts.concurrency, toBuild.length)})...`,
    );

    const errors = await runPool(toBuild, opts.concurrency, async (plugin) => {
      const t0 = performance.now();
      await runCommandAsync('npm', ['run', 'build'], { cwd: plugin.dir });

      const distDir = resolve(plugin.dir, 'dist');
      const srcManifest = resolve(plugin.dir, 'plugin.json');
      const distManifest = resolve(distDir, 'plugin.json');
      if (existsSync(srcManifest) && !existsSync(distManifest)) {
        cpSync(srcManifest, distManifest);
      }

      const targetPublicDir = resolve(publicPluginsDir, plugin.category, plugin.name);
      mirrorDir(distDir, targetPublicDir);

      cache.plugins[plugin.relId] = { hash: pluginHashes.get(plugin.relId) };
      builtPlugins.push(plugin);
      console.log(`[build:plugins] Built ${plugin.relId} (${formatDuration(performance.now() - t0)})`);
    });

    if (errors.length > 0) {
      // Persist progress for plugins that succeeded before failing.
      saveCache(cache);
      for (const { item, err } of errors) {
        console.error(`\n[build:plugins] FAILED ${item.relId}: ${err.message}`);
        if (err.stdout) process.stderr.write(err.stdout);
        if (err.stderr) process.stderr.write(err.stderr);
      }
      process.exit(1);
    }
  } else {
    console.log(`[build:plugins] All ${selectedPlugins.length} plugin(s) up to date.`);
  }

  // Prune removed plugins and update index.json (when not running --only).
  const validRelIds = new Set(allPlugins.map((p) => p.relId));
  let prunedAny = false;
  if (!opts.only) {
    mkdirSync(publicPluginsDir, { recursive: true });
    prunedAny = pruneStalePlugins(publicPluginsDir, validRelIds);

    for (const cachedKey of Object.keys(cache.plugins)) {
      if (!validRelIds.has(cachedKey)) {
        delete cache.plugins[cachedKey];
      }
    }

    const builtManifests = allPlugins
      .filter((p) => existsSync(resolve(publicPluginsDir, p.category, p.name, 'plugin.json')))
      .map((p) => `./${p.relId}/plugin.json`);

    const indexJsonContent = `${JSON.stringify({ plugins: builtManifests }, null, 2)}\n`;
    writeIfChanged(resolve(publicPluginsDir, 'index.json'), indexJsonContent);
  }

  // Build apps/web if needed, otherwise mirror any updated plugins directly into apps/web/dist/plugins/.
  if (shouldConsiderWeb && shouldBuildWeb) {
    const tWeb = performance.now();
    console.log('[build:web] Building @kmxcnc/web...');
    await runCommandAsync('npm', ['run', 'build', '--workspace=@kmxcnc/web'], {
      cwd: rootDir,
      inherit: true,
    });
    cache.web = { hash: webHash };
    console.log(`[build:web] Built @kmxcnc/web (${formatDuration(performance.now() - tWeb)})`);
  } else {
    if (shouldConsiderWeb) {
      console.log('[build:web] @kmxcnc/web up to date (skipped vite build).');
    }
    // Keep existing apps/web/dist/plugins/ in sync when only plugins changed.
    if (existsSync(resolve(webDistDir, 'index.html'))) {
      const distIndexMissing = !existsSync(resolve(webDistPluginsDir, 'index.json'));
      if (distIndexMissing) {
        mirrorDir(publicPluginsDir, webDistPluginsDir);
      } else {
        for (const plugin of builtPlugins) {
          mirrorDir(
            resolve(publicPluginsDir, plugin.category, plugin.name),
            resolve(webDistPluginsDir, plugin.category, plugin.name),
          );
        }
        if (prunedAny) {
          pruneStalePlugins(webDistPluginsDir, validRelIds);
        }
        const publicIndex = resolve(publicPluginsDir, 'index.json');
        if (existsSync(publicIndex)) {
          writeIfChanged(resolve(webDistPluginsDir, 'index.json'), readFileSync(publicIndex, 'utf8'));
        }
      }
    }
  }

  saveCache(cache);
  console.log(`[build] Done in ${formatDuration(performance.now() - startAll)}.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
