import { describe, expect, it } from 'vitest';
import { VIEWER_THEME_PALETTES, buildToolRenderParts } from '../../theme';
import {
  computeOrbitViewProj,
  distSqPointToSegment2D,
  projectWorldToScreen,
} from './math';
import {
  buildBoxMesh,
  buildCylinderMesh,
  buildHelperLines,
  packMeshVertices,
} from './geometry';
import { SHADED_MESH_WGSL, SIMPLE_LINE_WGSL, THICK_LINE_WGSL } from './shaders';
import { NATIVE_WEBGPU_RENDERER_PROVIDER } from './index';

describe('viewer-3d/builtin/native-webgpu', () => {
  it('projects world points into WebGPU [0, 1] depth and computes 2D segment picking distance', () => {
    const { viewProj } = computeOrbitViewProj(
      {
        target: { x: 0, y: 0, z: 0 },
        azimuth: -Math.PI / 2,
        polar: Math.PI / 3,
        distance: 200,
        fovYRad: Math.PI / 4,
      },
      16 / 9,
    );
    const center = projectWorldToScreen(viewProj, 0, 0, 0, 1600, 900);
    expect(center).not.toBeNull();
    expect(center!.x).toBeCloseTo(800, 1);
    expect(center!.y).toBeCloseTo(450, 1);
    expect(center!.depth).toBeGreaterThan(0);
    expect(center!.depth).toBeLessThan(1);

    const hit = distSqPointToSegment2D(50, 12, 0, 10, 100, 10);
    expect(hit.distSq).toBeCloseTo(4, 5);
    expect(hit.t).toBeCloseTo(0.5, 5);
  });

  it('builds valid interleaved box, cylinder, parametric tool, and helper line meshes', () => {
    const box = buildBoxMesh(-10, -10, -5, 10, 10, 0);
    const packedBox = packMeshVertices(box);
    expect(packedBox.vertexCount).toBe(24);
    expect(packedBox.indices?.length).toBe(36);

    const cyl = buildCylinderMesh({ x: 0, y: 0, z: 0 }, 15, 40, 'X');
    expect(cyl.positions.length).toBeGreaterThan(100);
    expect(cyl.indices!.length % 3).toBe(0);

    const vbitParts = buildToolRenderParts({
      number: 2,
      type: 'vbit',
      diameter: 12,
      length: 40,
      tipAngleDeg: 60,
    });
    expect(vbitParts).toHaveLength(2);
    expect(vbitParts[0]!.role).toBe('tip');
    expect(vbitParts[1]!.role).toBe('shank');
    expect(vbitParts[0]!.mesh.positions.length).toBeGreaterThan(100);
    expect(vbitParts[0]!.mesh.normals.length).toBe(vbitParts[0]!.mesh.positions.length);

    const helpers = buildHelperLines(
      { minX: -100, maxX: 100, minY: -100, maxY: 100, minZ: -50, maxZ: 50 },
      true,
      VIEWER_THEME_PALETTES.dark,
    );
    expect(helpers.vertexCount).toBeGreaterThan(60);
  });

  it('exposes valid WGSL entry points and built-in ToolpathRendererProvider', () => {
    for (const wgsl of [THICK_LINE_WGSL, SHADED_MESH_WGSL, SIMPLE_LINE_WGSL]) {
      expect(wgsl).toContain('fn vs_main');
      expect(wgsl).toContain('fn fs_main');
    }

    expect(NATIVE_WEBGPU_RENDERER_PROVIDER.id).toBe('native-webgpu');
    expect(NATIVE_WEBGPU_RENDERER_PROVIDER.backend).toBe('webgpu');
    expect(NATIVE_WEBGPU_RENDERER_PROVIDER.status).toBe('ready');
  });
});
