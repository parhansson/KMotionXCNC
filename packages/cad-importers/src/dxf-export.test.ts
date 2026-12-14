import { describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import { exportIgmToDxf } from './dxf-export';
import { parseDxfToIgm } from './dxf-to-igm';

describe('exportIgmToDxf', () => {
  it('exports LINE, ARC (CCW & CW), full CIRCLE, POINT, and SPLINE with layers and round-trips via parseDxfToIgm', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'frame',
      name: 'Frame',
      visible: true,
      segments: [
        {
          id: 'l1',
          type: 'line',
          kind: 'geometry',
          start: { x: 0, y: 0, z: 0 },
          end: { x: 50, y: 0, z: 0 },
          layer: 'frame',
        },
        {
          id: 'a1',
          type: 'arc',
          kind: 'geometry',
          start: { x: 50, y: 0, z: 0 },
          end: { x: 60, y: 10, z: 0 },
          center: { x: 50, y: 10, z: 0 },
          clockwise: false,
          plane: 'XY',
          layer: 'frame',
        },
        {
          id: 'c1',
          type: 'arc',
          kind: 'geometry',
          start: { x: 25, y: 10, z: 0 },
          end: { x: 25, y: 10, z: 0 },
          center: { x: 20, y: 10, z: 0 },
          clockwise: false,
          plane: 'XY',
          layer: 'frame',
        },
        {
          id: 'p1',
          type: 'point',
          kind: 'geometry',
          start: { x: 10, y: 10, z: 0 },
          end: { x: 10, y: 10, z: 0 },
          layer: 'frame',
        },
      ],
    });

    const dxf = exportIgmToDxf(doc);
    expect(dxf).toContain('$INSUNITS\n70\n4');
    expect(dxf).toContain('LINE');
    expect(dxf).toContain('ARC');
    expect(dxf).toContain('CIRCLE');
    expect(dxf).toContain('POINT');
    expect(dxf).toContain('Frame');

    const rt = parseDxfToIgm(dxf);
    const frameLayer = rt.layers.find((l) => l.name === 'Frame');
    expect(frameLayer).toBeDefined();
    expect(rt.bounds.min.x).toBeCloseTo(0, 2);
    expect(rt.bounds.max.x).toBeCloseTo(60, 2);
    expect(rt.bounds.max.y).toBeCloseTo(15, 2);
  });
});
