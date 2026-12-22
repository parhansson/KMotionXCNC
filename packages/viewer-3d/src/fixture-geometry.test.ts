import { describe, expect, it } from 'vitest';
import {
  createDefaultViseFixture,
  createEmptyDocument,
  createExtrudedFixture,
  createToolHolderFromPreset,
  type IgmDocument,
} from '@kmxcnc/igm';
import {
  buildFixtureMeshGeometry,
  computeAllFixturePrisms,
  computeViseFixtureBoxes,
  detectFixtureCollisions,
  detectFixtureCollisionsWithMesh,
} from './fixture-geometry';

function makeTestDoc(segments: IgmDocument['layers'][0]['segments'], tools?: IgmDocument['tools']): IgmDocument {
  const doc = createEmptyDocument(true);
  doc.stock = {
    type: 'box',
    min: { x: 0, y: 0, z: -16 },
    max: { x: 60, y: 45, z: 0 },
  };
  doc.tools = tools ?? [{ number: 1, type: 'flat', diameter: 6, length: 20 }];
  doc.layers = [
    {
      id: 'op-1',
      name: 'Op 1',
      visible: true,
      segments,
    },
  ];
  return doc;
}

describe('fixture-geometry (parametric vise & tool holder collisions)', () => {
  it('only reports the G19 jaw strike once the slider reaches the curved portion', () => {
    const doc = makeTestDoc([{
      type: 'arc', kind: 'cut', layer: 'op-1', plane: 'YZ', clockwise: false,
      start: { x: 30, y: 39, z: -13 }, end: { x: 30, y: 39, z: -3 },
      center: { x: 30, y: 39, z: -8 }, toolNumber: 1,
    }]);
    doc.fixtures = [createDefaultViseFixture({ stickOutMm: 5, clearanceMm: 0.5 })];
    expect(detectFixtureCollisions(doc, { progress: 0.05 })).toHaveLength(0);
    expect(detectFixtureCollisions(doc, { progress: 0.5 }).length).toBeGreaterThan(0);
  });
  it('auto-clamps fixed jaw to stock max Y and movable jaw to stock min Y', () => {
    const vise = createDefaultViseFixture({
      clampAxis: 'Y',
      jawWidthMm: 125,
      jawHeightMm: 40,
      jawThicknessMm: 16,
      stickOutMm: 6,
    });
    const boxes = computeViseFixtureBoxes(vise, {
      min: { x: 0, y: 0, z: -16 },
      max: { x: 60, y: 45, z: 0 },
    });
    const fixed = boxes.find((b) => b.part === 'fixed-jaw')!;
    const movable = boxes.find((b) => b.part === 'movable-jaw')!;
    expect(fixed.min.y).toBeCloseTo(45, 4);
    expect(fixed.max.y).toBeCloseTo(61, 4);
    expect(fixed.max.z).toBeCloseTo(-6, 4);
    expect(movable.max.y).toBeCloseTo(0, 4);
    expect(movable.min.y).toBeCloseTo(-16, 4);
    expect(movable.max.z).toBeCloseTo(-6, 4);

    const mesh = buildFixtureMeshGeometry(boxes);
    expect(mesh).not.toBeNull();
    expect(mesh!.positions.length).toBe(boxes.length * 24 * 3);
    expect(mesh!.indices!.length).toBe(boxes.length * 36);
  });

  it('detects a G1 cutting tool crash into the movable vise jaw', () => {
    const vise = createDefaultViseFixture({ stickOutMm: 5, clearanceMm: 0.5 });
    const doc = makeTestDoc([
      {
        id: 's1',
        type: 'line',
        kind: 'cut',
        layer: 'op-1',
        toolNumber: 1,
        sourceRef: { source: 'gcode', key: 'L42', line: 42 },
        start: { x: 30, y: 10, z: -10 },
        end: { x: 30, y: -2, z: -10 },
      },
    ]);
    doc.fixtures = [vise];

    const { collisions: hits, collisionMesh } = detectFixtureCollisionsWithMesh(doc);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.kind).toBe('fixture-collision');
    expect(hits[0]!.source?.line).toBe(42);
    expect(hits[0]!.detail).toContain('Movable Jaw');
    expect(collisionMesh).not.toBeNull();
    expect(collisionMesh!.positions.length).toBeGreaterThan(0);
    expect(collisionMesh!.indices!.length).toBeGreaterThan(0);
    // Localized impact zone must stay tightly clipped to the hit movable jaw (Y <= 0.2),
    // not covering the untouched fixed jaw (Y >= 45).
    for (let i = 1; i < collisionMesh!.positions.length; i += 3) {
      expect(collisionMesh!.positions[i]!).toBeLessThan(0.5);
    }
  });

  it('detects an ER25 tool holder collision with the fixed jaw even when the narrow endmill clears it', () => {
    // Stock Z: -16..0, stickOut: 4 => jaw top at Z = -4.
    // Tool Ø6 (R=3), stickout=10 mm, ER25 nut Ø42 (R=21) starts at z = tipZ + 10.
    // Cutting at Y = 35, Z = -15 => endmill edge at Y = 38 (< 45, safe!),
    // but ER25 nut at Z = -5..-4 reaches Y = 35 + 21 = 56 (> 45, CRASH into Fixed Jaw!).
    const vise = createDefaultViseFixture({ stickOutMm: 4, clearanceMm: 0.5 });
    const doc = makeTestDoc(
      [
        {
          id: 's1',
          type: 'line',
          kind: 'cut',
          layer: 'op-1',
          toolNumber: 1,
          sourceRef: { source: 'gcode', key: 'L88', line: 88 },
          start: { x: 30, y: 35, z: -15 },
          end: { x: 40, y: 35, z: -15 },
        },
      ],
      [
        {
          number: 1,
          type: 'flat',
          diameter: 6,
          length: 40, // Even when nominal tool.length is 40 mm, stickoutMm = 10 places ER25 nut at Z + 10
          holder: createToolHolderFromPreset('er25', 10),
        },
      ],
    );
    doc.fixtures = [vise];

    const hits = detectFixtureCollisions(doc);
    expect(hits.some((h) => h.kind === 'holder-collision')).toBe(true);
    expect(hits[0]!.source?.line).toBe(88);
    expect(hits[0]!.detail).toContain('ER25');
  });

  it('reports zero collisions when tool and holder stay safely above the vise jaws', () => {
    const vise = createDefaultViseFixture({ stickOutMm: 8, clearanceMm: 0.5 });
    const doc = makeTestDoc(
      [
        {
          id: 's1',
          type: 'line',
          kind: 'cut',
          layer: 'op-1',
          toolNumber: 1,
          start: { x: 10, y: 10, z: -4 },
          end: { x: 50, y: 35, z: -4 },
        },
      ],
      [
        {
          number: 1,
          type: 'flat',
          diameter: 6,
          length: 25,
          holder: createToolHolderFromPreset('er20', 25),
        },
      ],
    );
    doc.fixtures = [vise];

    expect(detectFixtureCollisions(doc)).toHaveLength(0);
  });

  it('extrudes a closed 2D CAD clamp contour into a 3D fixture and generates localized red collision zones', () => {
    const doc = makeTestDoc([
      {
        id: 's1',
        type: 'line',
        kind: 'rapid',
        layer: 'op-1',
        toolNumber: 1,
        sourceRef: { source: 'gcode', key: 'L15', line: 15 },
        start: { x: 0, y: 10, z: 5 },
        end: { x: 25, y: 10, z: 5 },
      },
    ]);
    // Add a REF layer at elevationZ = 2 with a closed 10x10 mm clamp rectangle at X=10..20, Y=5..15
    doc.layers.push({
      id: 'clamp-layer',
      name: 'Toe Clamp',
      visible: true,
      role: 'reference',
      elevationZ: 2,
      segments: [
        { id: 'c1', type: 'line', kind: 'geometry', layer: 'clamp-layer', start: { x: 10, y: 5, z: 0 }, end: { x: 20, y: 5, z: 0 } },
        { id: 'c2', type: 'line', kind: 'geometry', layer: 'clamp-layer', start: { x: 20, y: 5, z: 0 }, end: { x: 20, y: 15, z: 0 } },
        { id: 'c3', type: 'line', kind: 'geometry', layer: 'clamp-layer', start: { x: 20, y: 15, z: 0 }, end: { x: 10, y: 15, z: 0 } },
        { id: 'c4', type: 'line', kind: 'geometry', layer: 'clamp-layer', start: { x: 10, y: 15, z: 0 }, end: { x: 10, y: 5, z: 0 } },
      ],
    });
    const extFx = createExtrudedFixture('clamp-layer', 'Toe Clamp', { heightMm: 10 });
    doc.fixtures = [extFx];

    const prisms = computeAllFixturePrisms(doc.fixtures, doc.layers);
    expect(prisms).toHaveLength(1);
    expect(prisms[0]!.poly).toHaveLength(4);
    expect(prisms[0]!.minZ).toBe(2);
    expect(prisms[0]!.maxZ).toBe(12);

    const mesh = buildFixtureMeshGeometry([], prisms);
    expect(mesh).not.toBeNull();
    expect(mesh!.indices!.length).toBeGreaterThan(0);

    const { collisions, collisionMesh } = detectFixtureCollisionsWithMesh(doc);
    expect(collisions.length).toBeGreaterThan(0);
    expect(collisions[0]!.kind).toBe('fixture-collision');
    expect(collisions[0]!.detail).toContain('Toe Clamp');
    expect(collisionMesh).not.toBeNull();
    // Localized impact zone must stay inside the clamp's X=[10..20] bounds
    for (let i = 0; i < collisionMesh!.positions.length; i += 3) {
      expect(collisionMesh!.positions[i]!).toBeGreaterThanOrEqual(9.8);
      expect(collisionMesh!.positions[i]!).toBeLessThanOrEqual(20.2);
    }
  });
});
