import { expect, it } from 'vitest';
import { buildToolProfile, centerPlungeWarning } from './tool-profile';
import type { IgmTool } from './types';

const tool: IgmTool = { number: 1, type: 'bullnose', diameter: 6, length: 20, cornerRadius: 1 };

it('distinguishes unknown and non-cutting centres without changing the swept head', () => {
  const cutter: IgmTool = { ...tool, type: 'tslot', headHeight: 2, neckDiameter: 3,
    neckLength: 4, shankDiameter: 8, holder: { stickoutMm: 15,
      segments: [{ bottomDiameter: 12, topDiameter: 16, height: 5 }] } };
  const parts = buildToolProfile(cutter, 2);
  expect(parts.map(p => p.role)).toEqual(['cutting', 'neck', 'shank', 'holder']);
  expect(parts[0]!.surfaces).toEqual({ peripheral: true, center: 'unknown' });
  expect(parts[1]!.edges[1]!.to).toEqual({ r: 1.5, z: 6 });
  expect(parts[2]!.edges[1]!.to).toEqual({ r: 4, z: 15 });
  for (const centerCutting of [false, true]) {
    const [head] = buildToolProfile({ ...cutter, centerCutting }, 2);
    expect(head!.surfaces?.center).toBe(centerCutting ? 'cutting' : 'non-cutting');
    expect(head!.edges).toEqual(parts[0]!.edges);
  }
  const move = { type: 'line', kind: 'cut', layer: 'path',
    start: { x: 0, y: 0, z: 2 }, end: { x: 0, y: 0, z: -6 } } as const;
  expect(centerPlungeWarning(cutter, move)).toMatch(/unknown/);
  expect(centerPlungeWarning({ ...cutter, centerCutting: false }, move)).toMatch(/not center-cutting/);
  expect(centerPlungeWarning({ ...cutter, centerCutting: true }, move)).toBeUndefined();
  expect(centerPlungeWarning(cutter, { ...move, kind: 'rapid' })).toBeUndefined();
  expect(centerPlungeWarning(cutter, move, { type: 'box',
    min: { x: 5, y: -5, z: -10 }, max: { x: 20, y: 5, z: 0 } })).toBeUndefined();
});

it.each(['tslot', 'dovetail'] as const)('keeps the %s neck separate from the cutting head', type => {
  const cutter = { ...tool, type, headHeight: 2, neckDiameter: 3 };
  const parts = buildToolProfile(cutter, 2);
  expect(parts.map(p => p.role)).toEqual(['cutting', 'neck']);
  expect(parts[0]!.edges[1]!.to).toEqual({ r: type === 'tslot' ? 3 : 1.5, z: 2 });
  expect(parts[1]!.edges[1]!.to).toEqual({ r: 1.5, z: 20 });
  for (const neckDiameter of [0, NaN, 6, 8, undefined]) {
    expect(() => buildToolProfile({ ...cutter, neckDiameter }, 2)).toThrow(/neck/i);
  }
  expect(() => buildToolProfile(cutter, 20)).toThrow(/head/i);
});

it('keeps cutting, shank and tapered holder loops closed and separate', () => {
  const parts = buildToolProfile({ ...tool, holder: { stickoutMm: 15, segments: [
    { bottomDiameter: 10, topDiameter: 16, height: 5 },
    { bottomDiameter: 16, topDiameter: 16, height: 4 },
  ] } }, 8);
  expect(parts.map(p => p.role)).toEqual(['cutting', 'shank', 'holder', 'holder']);
  expect(parts.map(p => Math.max(...p.edges.map(e => e.to.z)))).toEqual([8, 15, 20, 24]);
  expect(parts[2]!.edges[1]).toEqual({ kind: 'line', from: { r: 5, z: 15 }, to: { r: 8, z: 20 } });
  for (const { edges } of parts) {
    edges.forEach((edge, i) => {
      expect(edge.to).toEqual(edges[(i + 1) % edges.length]!.from);
      expect(edge.to).not.toEqual(edge.from);
    });
  }
});

it('preserves the bullnose quarter circle and both limiting profiles', () => {
  expect(buildToolProfile(tool, 8)[0]!.edges[1]).toEqual({
    kind: 'arc', from: { r: 2, z: 0 }, center: { r: 2, z: 1 }, to: { r: 3, z: 1 }, clockwise: false,
  });
  for (const type of ['flat', 'ball'] as const) {
    expect(buildToolProfile({ ...tool, cornerRadius: type === 'flat' ? 0 : 3 }, 3))
      .toEqual(buildToolProfile({ ...tool, type }, 3));
  }
});

it('uses included angles and avoids a zero-length side for an exactly fitting cone', () => {
  const cone = buildToolProfile({ ...tool, type: 'vbit', length: 3 }, 3);
  expect(cone).toHaveLength(1);
  expect(cone[0]!.edges).toHaveLength(3);
  expect(cone[0]!.edges[0]!.to).toEqual({ r: 3, z: 3 });
  expect(buildToolProfile({ ...tool, type: 'drill' }, 8)[0]!.edges[0]!.to.z).toBeCloseTo(1.80258, 5);
  expect(buildToolProfile({ ...tool, type: 'vbit', tipAngleDeg: 60 }, 8)[0]!.edges[0]!.to.z)
    .toBeCloseTo(3 * Math.sqrt(3));
});

it('rejects invalid or unsupported geometry rather than assuming a flat cutter', () => {
  const invalid: Partial<IgmTool>[] = [
    { type: 'custom' }, { type: 'laser' }, { shapeFile: 'tool.stl' }, { diameter: NaN },
    { cornerRadius: -1 }, { cornerRadius: 4 }, { type: 'drill', tipAngleDeg: 180 },
    { type: 'vbit', tipAngleDeg: 0 }, { length: 7 },
  ];
  for (const overrides of invalid) expect(() => buildToolProfile({ ...tool, ...overrides }, 8)).toThrow();
  for (const length of [0, 0.5, Infinity]) expect(() => buildToolProfile(tool, length)).toThrow();
});
