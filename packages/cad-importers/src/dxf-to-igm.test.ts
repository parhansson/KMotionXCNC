import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { flattenCurves } from '@kmxcnc/igm';
import { parseDxfToIgm } from './dxf-to-igm';

function buildDxf(blocksSection: string, entitiesSection: string): string {
  return [
    '0',
    'SECTION',
    '2',
    'HEADER',
    '9',
    '$INSUNITS',
    '70',
    '4',
    '0',
    'ENDSEC',
    '0',
    'SECTION',
    '2',
    'BLOCKS',
    blocksSection,
    '0',
    'ENDSEC',
    '0',
    'SECTION',
    '2',
    'ENTITIES',
    entitiesSection,
    '0',
    'ENDSEC',
    '0',
    'EOF',
  ]
    .filter((s) => s.length > 0)
    .join('\n');
}

describe('parseDxfToIgm', () => {
  it('expands nested INSERT blocks with translation, rotation, scale, and layer inheritance', () => {
    const blocks = [
      '0', 'BLOCK', '8', '0', '2', 'inner', '10', '0', '20', '0', '30', '0',
      '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '10', '21', '0',
      '0', 'ENDBLK',
      '0', 'BLOCK', '8', '0', '2', 'outer', '10', '0', '20', '0', '30', '0',
      '0', 'INSERT', '8', '0', '2', 'inner', '10', '5', '20', '0', '41', '2', '42', '2', '50', '90',
      '0', 'ENDBLK',
    ].join('\n');

    const entities = [
      '0', 'INSERT', '8', 'Engrave', '2', 'outer', '10', '100', '20', '50',
    ].join('\n');

    const doc = parseDxfToIgm(buildDxf(blocks, entities));
    expect(doc.layers).toHaveLength(1);
    expect(doc.layers[0]?.id).toBe('Engrave');
    expect(doc.layers[0]?.segments).toHaveLength(1);

    const seg = doc.layers[0]?.segments[0];
    expect(seg?.type).toBe('line');
    if (seg?.type === 'line') {
      // inner line (0,0)->(10,0) scaled 2x -> (0,0)->(20,0), rotated 90deg -> (0,0)->(0,20),
      // translated by (5,0) in outer -> (5,0)->(5,20), then translated by (100,50) -> (105,50)->(105,70)
      expect(seg.start.x).toBeCloseTo(105, 6);
      expect(seg.start.y).toBeCloseTo(50, 6);
      expect(seg.end.x).toBeCloseTo(105, 6);
      expect(seg.end.y).toBeCloseTo(70, 6);
    }
  });

  it('flips arc winding when INSERT has negative X scale (mirrored)', () => {
    const blocks = [
      '0', 'BLOCK', '8', '0', '2', 'arcBlock', '10', '0', '20', '0', '30', '0',
      '0', 'ARC', '8', '0', '10', '0', '20', '0', '40', '10', '50', '0', '51', '90',
      '0', 'ENDBLK',
    ].join('\n');

    const entities = [
      '0', 'INSERT', '8', 'LayerA', '2', 'arcBlock', '10', '0', '20', '0', '41', '-1', '42', '1',
    ].join('\n');

    const doc = parseDxfToIgm(buildDxf(blocks, entities));
    expect(doc.layers).toHaveLength(1);
    const seg = doc.layers[0]?.segments[0];
    expect(seg?.type).toBe('arc');
    if (seg?.type === 'arc') {
      expect(seg.clockwise).toBe(true);
      expect(seg.start.x).toBeCloseTo(-10, 6);
      expect(seg.start.y).toBeCloseTo(0, 6);
      expect(seg.end.x).toBeCloseTo(0, 6);
      expect(seg.end.y).toBeCloseTo(10, 6);
    }
  });

  it('guards against cyclic INSERT block references', () => {
    const blocks = [
      '0', 'BLOCK', '8', '0', '2', 'loopA', '10', '0', '20', '0', '30', '0',
      '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '5', '21', '0',
      '0', 'INSERT', '8', '0', '2', 'loopA', '10', '1', '20', '0',
      '0', 'ENDBLK',
    ].join('\n');

    const entities = ['0', 'INSERT', '8', '0', '2', 'loopA', '10', '0', '20', '0'].join('\n');
    const doc = parseDxfToIgm(buildDxf(blocks, entities));
    expect(doc.layers).toHaveLength(1);
    expect(doc.layers[0]?.segments).toHaveLength(1);
  });

  it('imports DarkTech_Engrave.dxf nested blocks and splines', () => {
    const fixturePath = resolve(__dirname, '../../../DarkTech_Engrave.dxf');
    if (!existsSync(fixturePath)) return;

    const dxfText = readFileSync(fixturePath, 'utf8');
    const doc = parseDxfToIgm(dxfText);

    expect(doc.layers.length).toBeGreaterThan(0);
    const allSegments = doc.layers.flatMap((l) => l.segments);
    expect(allSegments.some((s) => s.type === 'spline')).toBe(true);
    const flattened = flattenCurves(doc, { toleranceMm: 0.05 });
    const flatSegments = flattened.layers.reduce((sum, l) => sum + l.segments.length, 0);
    expect(flatSegments).toBeGreaterThan(500);
    expect(Number.isFinite(doc.bounds.min.x)).toBe(true);
    expect(Number.isFinite(doc.bounds.max.x)).toBe(true);
    expect(doc.bounds.max.x - doc.bounds.min.x).toBeGreaterThan(100);
    expect(doc.bounds.max.y - doc.bounds.min.y).toBeGreaterThan(50);
  });
});
