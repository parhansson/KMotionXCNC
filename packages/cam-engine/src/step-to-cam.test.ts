import { describe, expect, it } from 'vitest';
import type { BRepFaceInfo } from '@kmxcnc/plugin-sdk';
import {
  buildStepDrillCamFeature,
  buildStepPlanarCamFeature,
  findMatchingCylinderHoles,
} from './step-to-cam';

describe('step-to-cam pure builders', () => {
  it('deduplicates split 180° cylindrical STEP faces and finds all matching holes', () => {
    const faces: BRepFaceInfo[] = [
      // Hole 1 split into two half-cylinders at (10, 10), radius 5
      { faceId: 1, surfaceType: 'cylinder', axis: { x: 0, y: 0, z: 1 }, center: { x: 10, y: 10, z: 0 }, radius: 5, minZ: -12, maxZ: 0 },
      { faceId: 2, surfaceType: 'cylinder', axis: { x: 0, y: 0, z: 1 }, center: { x: 10, y: 10, z: 0 }, radius: 5, minZ: -12, maxZ: 0 },
      // Hole 2 at (30, 10), radius 5
      { faceId: 3, surfaceType: 'cylinder', axis: { x: 0, y: 0, z: 1 }, center: { x: 30, y: 10, z: 0 }, radius: 5, minZ: -12, maxZ: 0 },
      // Larger hole at (50, 10), radius 8 (should not match)
      { faceId: 4, surfaceType: 'cylinder', axis: { x: 0, y: 0, z: 1 }, center: { x: 50, y: 10, z: 0 }, radius: 8, minZ: -12, maxZ: 0 },
    ];

    const matched = findMatchingCylinderHoles(faces, faces[0]!);
    expect(matched.holes).toHaveLength(2);

    const drill = buildStepDrillCamFeature({
      holeFaces: matched.faces,
      stockTopZ: 0,
      layerId: 'step-holes-1',
      opId: 'op-drill-1',
    });
    expect(drill.holeCount).toBe(2);
    expect(drill.layer.segments).toHaveLength(2);
    expect(drill.operation.kind).toBe('drill');
    expect(drill.operation.drill?.toolDiameter).toBe(10);
    expect(drill.operation.drill?.depth).toBe(12);
  });

  it('builds a pocket operation with exact depth from stockTopZ to planar face Z', () => {
    const pocketFace: BRepFaceInfo = {
      faceId: 5,
      surfaceType: 'plane',
      normal: { x: 0, y: 0, z: 1 },
      minZ: -8,
      maxZ: -8,
    };

    const res = buildStepPlanarCamFeature({
      face: pocketFace,
      segments: [
        { type: 'line', kind: 'geometry', layer: 'raw', start: { x: 0, y: 0, z: -8 }, end: { x: 20, y: 0, z: -8 } },
      ],
      kind: 'pocket',
      stockTopZ: 0,
      layerId: 'step-face-6',
      opId: 'op-pocket-1',
      toolDiameter: 6,
    });

    expect(res.layer.id).toBe('step-face-6');
    expect(res.layer.segments[0]?.layer).toBe('step-face-6');
    expect(res.operation.kind).toBe('pocket');
    expect(res.operation.pocket?.depth).toBe(8);
    expect(res.operation.pocket?.surfaceZ).toBe(0);
  });
});
