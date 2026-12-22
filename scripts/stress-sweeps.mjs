// Each order gets a fresh process. All jobs within an order share one WASM heap.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
for (const order of ['forward', 'reverse']) {
  const child = spawn(process.execPath, [vitest, 'run', '--mode', 'sweep-integration',
    'sweep-stress.test.ts', '--silent=false'], {
    env: { ...process.env, KMX_STRESS_ORDER: order }, stdio: 'inherit',
    detached: process.platform !== 'win32',
  });
  // Synchronous OCCT calls can block Vitest's own timeout.
  const timer = setTimeout(() => {
    console.error(`OCCT ${order} exceeded 180s`);
    if (process.platform === 'win32') child.kill();
    else process.kill(-child.pid, 'SIGKILL');
  }, 180000);
  try {
    const [code] = await once(child, 'exit');
    if (code !== 0) process.exitCode = 1;
  } finally { clearTimeout(timer); }
}
