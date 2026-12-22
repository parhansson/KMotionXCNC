// Standalone browser benchmark. Serve only the engine, native renderer and harness.
// No application profile or machine connection.
import { build } from 'vite';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

// Optional local baseline bundle for interleaved comparisons on the same host.
const engine = await readFile(process.argv[2] ?? new URL('../apps/web/public/plugins/simulators/webgpu-raymarch/webgpu-raymarch.mjs', import.meta.url));
const baseline = process.env.RAYMARCH_BASELINE ? await readFile(process.env.RAYMARCH_BASELINE) : null;
const harness = await readFile(new URL('./raymarch-browser.mjs', import.meta.url));
const [{ output }] = await build({
  configFile: false, publicDir: false, logLevel: 'error',
  build: { write: false, lib: {
    entry: 'scripts/raymarch-host.mjs', formats: ['es'],
  } },
});
if (output.length !== 1) throw new Error('Expected one renderer module');
const chrome = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const profile = await mkdtemp(join(tmpdir(), 'kmx-raymarch-'));
const route = `/${randomUUID()}/`;
const { promise, resolve, reject } = Promise.withResolvers();
const server = createServer(async (req, res) => {
  if (req.url === route) {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<script type="module">
      import('./bench.mjs').then(m => m.run(${Boolean(baseline)})).catch(e => ({error:String(e), stack:e.stack}))
        .then(data => fetch('./result', {method:'POST', body:JSON.stringify(data)}));
    </script>`);
  } else if (baseline && req.url === route + 'baseline.mjs') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(baseline);
  } else if (req.url === route + 'renderer.mjs') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(output[0].code);
  } else if (req.url === route + 'engine.mjs' || req.url === route + 'bench.mjs') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(req.url.endsWith('engine.mjs') ? engine : harness);
  } else if (req.url === route + 'result' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1e6) throw new Error('Invalid benchmark output');
      }
      res.end();
      resolve(JSON.parse(body));
    } catch (e) { reject(e); }
  } else res.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const child = spawn(chrome, ['--headless', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${profile}`, `http://127.0.0.1:${server.address().port}${route}`], { stdio: 'ignore' });
child.on('error', reject);
child.on('exit', code => reject(new Error(`Chrome exited early: ${code}`)));
const timeout = setTimeout(() => reject(new Error('WebGPU benchmark timed out')), 120000);
try {
  const result = await promise;
  if (result.error) throw new Error(`${result.error}\n${result.stack}`);
  console.log(JSON.stringify({ sha256: createHash('sha256').update(engine).digest('hex'),
    baselineSha256: baseline && createHash('sha256').update(baseline).digest('hex'),
    hostSha256: createHash('sha256').update(output[0].code).digest('hex'), ...result }, null, 2));
} finally {
  clearTimeout(timeout);
  server.close();
  if (child.pid && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
