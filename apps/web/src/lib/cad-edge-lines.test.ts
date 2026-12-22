import { expect, it } from 'vitest';
import { cadEdgeLines } from './cad-edge-lines';

it('draws shared edges once and includes tangencies only on the selected perimeter', () => {
  const positions = Float32Array.from({ length: 24 }, (_, i) => i);
  const edges = {
    positions,
    segmentOffsets: new Uint32Array([0, 1, 3, 4]),
    faceOffsets: new Uint32Array([0, 1, 3, 5]),
    faceIds: new Uint32Array([1, 1, 0, 0, 2]),
    kinds: new Uint8Array([1, 2, 3]),
  };
  expect(cadEdgeLines(edges, null, false)).toBeUndefined();
  expect(cadEdgeLines(edges, null, true)?.normal).toEqual(positions.slice(0, 18));
  expect(cadEdgeLines(edges, 0, true)).toEqual({
    normal: positions.slice(0, 6), selected: positions.slice(6),
  });
  expect(cadEdgeLines(edges, 0, false)?.selected).toEqual(positions.slice(6));
});
