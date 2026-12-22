import { expect, it } from 'vitest';
import { parseIgmProject } from '@kmxcnc/igm';
import { generatedOperationLookup } from '@kmxcnc/dialect-rs274';
import sample from '../../../../doc/samples/undercut-demo.igm.json?raw';
import { collisionReview } from './collision-review';

it('only maps generated RS274 lines when the operation markers match in order', () => {
  const code = 'G21\n(Pilot)\nG1 X1\n(Groove  T4)\nG1 X2';
  const names = ['Pilot', 'Groove (T4)'];
  const lookup = generatedOperationLookup(code, names);
  expect(lookup?.(1)).toBeUndefined();
  expect(lookup?.(3)).toBe('Pilot');
  expect(lookup?.(5)).toBe('Groove (T4)');
  expect(generatedOperationLookup(`(Pilot)\n${code}`, names)).toBeUndefined();
  expect(generatedOperationLookup(code, names.reverse())).toBeUndefined();
});

it('orders repeated NC lines by visible move and seeks G0 without advancing the stock', () => {
  const { document } = parseIgmProject(sample);
  const layer = document.layers[0]!;
  const seg = layer.segments[0]!;
  const cut = { ...seg, kind: 'cut' as const };
  document.layers = [{ ...layer, visible: false, segments: [cut] },
    { ...layer, name: 'Groove', segments: [cut, { ...seg, kind: 'rapid' }, cut] }];
  const hit = { kind: 'shank-collision' as const, toolNumber: 4, detail: 'T4 neck → stock',
    position: seg.start, source: { source: 'gcode', key: '23', line: 23 } };
  const entries = collisionReview(document, [{ ...hit, moveIndex: 2 }, hit, { ...hit, moveIndex: 1 }], 0.75);
  expect(entries.map(e => e.progress)).toEqual([0.5, 0.75, undefined]);
  expect(entries[0]?.label).toBe('#2 · Groove · G0 · T4 neck → stock · L23 · 50.0%');
});
