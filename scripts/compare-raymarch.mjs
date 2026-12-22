// node scripts/compare-raymarch.mjs before*.json -- after*.json
import { readFileSync } from 'node:fs';

const files = process.argv.slice(2);
const split = files.indexOf('--');
if (split < 1 || split === files.length - 1) throw new Error('Expected before.json ... -- after.json ...');
const load = file => JSON.parse(readFileSync(file, 'utf8'));
const before = files.slice(0, split).map(load);
const after = files.slice(split + 1).map(load);
const all = [...before, ...after];
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor(sorted.length / 2)] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2;
};
const pair = fn => [before, after].map(runs => median(runs.map(fn)).toFixed(2)).join(' → ');
const environment = run => JSON.stringify([run.browser, run.gpu,
  run.frames.map(f => [f.path, f.resolution, f.size]),
  run.results.map(r => [r.path, r.resolution, r.inputSegments])]);
if (new Set(all.map(environment)).size !== 1) throw new Error('Incompatible environments or workloads');
for (const runs of [before, after]) {
  if (new Set(runs.map(r => r.sha256 + r.hostSha256)).size !== 1)
    throw new Error('Mixed builds within a group');
}
const table = before[0].results.map(({ path, resolution }, i) => {
  const rows = all.map(run => run.results[i]);
  const mismatch = ['volume', 'bricks', 'positions', 'indices', 'vertices', 'triangles'].filter(
    key => new Set(rows.map(r => r[key])).size !== 1);
  for (const key of ['segments', 'uploadBytes', 'sparseBytes']) {
    const signature = r => JSON.stringify([...r.full, ...r.scrub].map(s => s[key]));
    if (new Set(rows.map(signature)).size !== 1) mismatch.push(key);
  }
  if (rows.some(r => !r.volume)) mismatch.push('missing volume');
  if (mismatch.length) process.exitCode = 1;
  const timing = (key, mode = 'full') => rows.some(r => r[mode].some(s => s[key] == null))
    ? 'n/a' : pair(run => median(run.results[i][mode].map(s => s[key])));
  return { path, resolution, prepMs: timing('prepMs'), gpuMs: timing('gpuMs'), totalMs: timing('totalMs'),
    scrubMs: timing('totalMs', 'scrub'), mismatch: mismatch.join(', ') };
});
console.table(table);
console.table(before[0].frames.map(({ path, resolution }, i) => ({
  path, resolution, fps: pair(run => run.frames[i].fps),
})));
