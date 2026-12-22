import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getKinematicsToolPose } from '@kmxcnc/cnc-core';
import * as machiningGeometry from '@kmxcnc/machining-geometry';
import type { IgmDocument, IgmSegment, IgmStock, IgmTool } from '@kmxcnc/igm';
import {
  CYLINDRICAL_4AXIS_ENGINE,
  simulateCylindricalStockRemoval as runCylindrical,
} from '../../../external-plugins/simulators/cylindrical-4axis/src/index';
import {
  VOXEL_SDF_3D_ENGINE,
  simulateVoxelStockRemoval as runVoxel,
} from '../../../external-plugins/simulators/voxel-sdf-3d/src/index';
import {
  NATIVE_WEBGPU_RENDERER_PROVIDER,
  StockSimEngineRegistry,
  ToolpathRendererRegistry,
  createStockSimWorkerClient,
  listStockSimEngines,
  resolveAutoStockSimEngineId,
  type MeshGeometryData,
  type StockSimOptions,
  type ToolpathRenderer,
  type ToolpathRendererProvider,
} from './index';

const simulateCylindricalStockRemoval = (doc: IgmDocument, opts: StockSimOptions) =>
  runCylindrical(doc, opts, { machiningGeometry });
const simulateVoxelStockRemoval = (doc: IgmDocument, opts: StockSimOptions) =>
  runVoxel(doc, opts, { machiningGeometry });

function makeDoc(segments: IgmSegment[], stock?: IgmStock, tools?: IgmTool[]): IgmDocument {
  return {
    version: 1,
    units: 'mm',
    executable: true,
    layers: [
      {
        id: 'default',
        name: 'Default',
        visible: true,
        segments,
      },
    ],
    bounds: {
      min: { x: 0, y: 0, z: -10 },
      max: { x: 40, y: 20, z: 0 },
      empty: false,
    },
    stock,
    tools,
  };
}

it.each(['tslot', 'dovetail'] as const)('preserves the roof above a %s side cut and resolves by capability', type => {
  const tool = { number: 7, type, diameter: 8, headHeight: 3, neckDiameter: 4, length: 30 };
  const doc = makeDoc([{ type: 'line', kind: 'cut', layer: 'default', toolNumber: 7,
    start: { x: -5, y: 10, z: -7 }, end: { x: 25, y: 10, z: -7 } }],
    { type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 30, y: 20, z: 0 } }, [tool]);
  const registry = new StockSimEngineRegistry();
  expect(() => registry.resolve('auto', doc)).toThrow(/volume/);
  const { label, shortLabel, description, capabilities, qualityResolutions } = VOXEL_SDF_3D_ENGINE;
  registry.register({ label, shortLabel, description, capabilities, qualityResolutions,
    id: 'alternate-volume', simulate: (job, options) => simulateVoxelStockRemoval(job, options ?? {}) });
  expect(registry.resolve('auto', doc).id).toBe('alternate-volume');
  expect(() => simulateCylindricalStockRemoval(doc, { resolution: 32 })).toThrow(/undercuts/);
  const { positions } = simulateVoxelStockRemoval(doc, { resolution: 128 });
  const roof: number[] = [], wall: number[] = [];
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!, r = Math.abs(positions[i + 1]! - 10), z = positions[i + 2]!;
    if (x < 8 || x > 18) continue;
    if (r < 1 && z > -5 && z < -2) roof.push(z);
    if (z > -6 && z < -5 && r < 6) wall.push(r - (type === 'tslot' ? 4 : 4 - (z + 7) * 2 / 3));
  }
  expect(roof.length).toBeGreaterThan(0);
  expect(wall.length).toBeGreaterThan(0);
  expect(roof.every(z => Math.abs(z + 4) < 0.3)).toBe(true);
  expect(wall.every(error => Math.abs(error) < 0.3)).toBe(true);
});

function assertValidMesh(mesh: MeshGeometryData): void {
  expect(mesh.positions.length).toBeGreaterThan(0);
  expect(mesh.positions.length % 3).toBe(0);
  expect(mesh.normals.length).toBe(mesh.positions.length);
  if (mesh.indices) {
    expect(mesh.indices.length).toBeGreaterThan(0);
    expect(mesh.indices.length % 3).toBe(0);
    const vertCount = mesh.positions.length / 3;
    for (let i = 0; i < mesh.indices.length; i++) {
      expect(mesh.indices[i]!).toBeLessThan(vertCount);
    }
  } else {
    expect(mesh.positions.length % 9).toBe(0);
  }
  for (let i = 0; i < mesh.normals.length; i += 3) {
    const len = Math.hypot(mesh.normals[i]!, mesh.normals[i + 1]!, mesh.normals[i + 2]!);
    expect(Number.isFinite(len)).toBe(true);
    expect(len).toBeCloseTo(1, 3);
  }
}

describe('Pluggable StockSimEngineRegistry', () => {
  it('registers built-in heightmap-25d base engine by default (4-axis/voxel are external plugins)', () => {
    const ids = listStockSimEngines().map((e) => e.id);
    expect(ids).toContain('heightmap-25d');
    expect(ids).not.toContain('cylindrical-4axis');
    expect(ids).not.toContain('voxel-sdf-3d');
  });

  it('auto-selects the optimal engine based on kinematics and rotary axes', () => {
    const doc3Axis = makeDoc([
      {
        type: 'line',
        kind: 'cut',
        start: { x: 0, y: 0, z: -2 },
        end: { x: 20, y: 0, z: -2 },
        layer: 'default',
      },
    ]);
    expect(resolveAutoStockSimEngineId(doc3Axis)).toBe('heightmap-25d');
    expect(
      resolveAutoStockSimEngineId(doc3Axis, {
        rotaryAxisA: { enabled: true, radiusMm: 20 },
      }),
    ).toBe('cylindrical-4axis');
    expect(
      resolveAutoStockSimEngineId(doc3Axis, {
        poseModel: { pluginId: 'offline', id: 'test', entryUrl: './test.mjs' },
      }),
    ).toBe('voxel-sdf-3d');

    const doc5Axis = makeDoc([
      {
        type: 'line',
        kind: 'cut',
        start: { x: 0, y: 0, z: -2, b: 30 },
        end: { x: 20, y: 0, z: -2, b: 30 },
        layer: 'default',
      },
    ]);
    expect(resolveAutoStockSimEngineId(doc5Axis)).toBe('voxel-sdf-3d');
  });

  it('allows registering and invoking a custom pluggable simulation engine', () => {
    const registry = new StockSimEngineRegistry();
    registry.register({
      id: 'custom-test-engine',
      label: 'Custom Engine',
      shortLabel: 'Custom',
      description: 'Test plugin engine',
      capabilities: ['3axis'],
      qualityResolutions: { scrub: 16, fast: 32, high: 64, ultra: 96 },
      simulate: () => ({
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      }),
    });

    const doc = makeDoc([]);
    const mesh = registry.simulate('custom-test-engine', doc);
    expect(mesh.positions.length).toBe(9);
  });
});

describe('4-Axis Cylindrical Stock Simulator (cylindrical-4axis)', () => {
  it('carves a rotary groove around a cylindrical billet while preserving uncarved sides', () => {
    const stock: IgmStock = {
      type: 'cylinder',
      center: { x: 20, y: 0, z: 0 },
      radius: 20,
      height: 40,
      axis: 'X',
    };
    const doc = makeDoc(
      [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 10, y: 0, z: -4, a: 0 },
          end: { x: 30, y: 0, z: -4, a: 90 },
          layer: 'default',
        },
      ],
      stock,
      [{ number: 1, type: 'flat', diameter: 6, length: 40 }],
    );

    const mesh = simulateCylindricalStockRemoval(doc, {
      resolution: 64,
      rotaryAxisA: { enabled: true, radiusMm: 20 },
    });
    assertValidMesh(mesh);

    // Sample carved region around x=20, a=45° (y < 0, z > 0) vs uncarved opposite side (y > 0, z < 0)
    let minCarvedR = Infinity;
    let maxOppositeR = 0;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!;
      const y = mesh.positions[i + 1]!;
      const z = mesh.positions[i + 2]!;
      if (Math.abs(x - 20) > 2) continue;
      const r = Math.hypot(y, z);
      if (r < 1) continue; // skip end-cap center
      if (y < -5 && z > 5) {
        if (r < minCarvedR) minCarvedR = r;
      } else if (y > 5 && z < -5) {
        if (r > maxOppositeR) maxOppositeR = r;
      }
    }

    expect(minCarvedR).toBeLessThan(17.5);
    expect(maxOppositeR).toBeCloseTo(20, 2);
  });
});

describe('Sparse 3D-SDF Voxel Stock Simulator (voxel-sdf-3d)', () => {
  it.each([
    ['5AxisTableAC', 'table-ac', 'b'],
    ['Kinematics5AxisTableAB', 'table-ab', 'c'],
    ['5AxisTableBC', 'table-bc', 'a'],
    ['Kinematics5AxisTableAGimbalB', 'table-a-head-b', 'c'],
    ['5AxisGimbalAB', 'head-ab', 'c'],
    ['5AxisGimbalCB', 'head-cb', 'a'],
  ] as const)('compares reference %s and explicit %s over a simultaneous rotary cut', async (type, id, unused) => {
    const doc = makeDoc([{
      type: 'line', kind: 'cut', layer: 'default',
      start: { x: 10, y: 8, z: -6, a: 12, b: -24, c: 32 },
      end: { x: 28, y: 12, z: -4, a: 40, b: 35, c: 83 },
    }], { type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 40, y: 20, z: 0 } },
    [{ number: 1, type: 'flat', diameter: 5, length: 25 }]);
    const resolution = 32;
    const segment = doc.layers[0]!.segments[0]!;
    delete segment.start[unused];
    delete segment.end[unused];
    const legacy = simulateVoxelStockRemoval(doc, { resolution,
      evaluatePose: pos => getKinematicsToolPose({ type, params: {} }, pos) });
    const client = createStockSimWorkerClient();
    const url = (file: string) => pathToFileURL(path.resolve('apps/web/public/plugins', file)).href;
    try {
      const current = await client.simulate(doc, {
        resolution, poseModel: { pluginId: 'generic-kinematics', id, entryUrl: url('kinematics/generic/generic.mjs') },
      }, VOXEL_SDF_3D_ENGINE.id, url('simulators/voxel-sdf-3d/voxel-sdf-3d.mjs'));
      expect(current.positions.length).toBeGreaterThan(0);
      expect(current.indices).toEqual(legacy.indices);
      expect(current.positions.length).toBe(legacy.positions.length);
      const maxMm = current.positions.reduce((max, v, i) => Math.max(max, Math.abs(v - legacy.positions[i]!)), 0);
      expect(maxMm).toBeLessThan(1e-5);
    } finally { client.dispose(); }
  });

  it('carves a 3-axis slot in a box billet with valid outward Surface Nets mesh', () => {
    const stock: IgmStock = {
      type: 'box',
      min: { x: 0, y: 0, z: -15 },
      max: { x: 40, y: 20, z: 0 },
    };
    const doc = makeDoc(
      [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 5, y: 10, z: -6 },
          end: { x: 35, y: 10, z: -6 },
          layer: 'default',
        },
      ],
      stock,
      [{ number: 1, type: 'flat', diameter: 8, length: 30 }],
    );

    const mesh = simulateVoxelStockRemoval(doc, { resolution: 40 });
    assertValidMesh(mesh);

    // Vertices inside the slot around x=20, y=10 should dip down to z ≈ -6
    let minSlotZ = Infinity;
    let maxTopZ = -Infinity;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!;
      const y = mesh.positions[i + 1]!;
      const z = mesh.positions[i + 2]!;
      if (Math.abs(x - 20) < 3 && Math.abs(y - 10) < 2 && z > -12) {
        if (z < minSlotZ) minSlotZ = z;
      }
      if (Math.abs(x - 20) < 3 && y < 3 && z > -5) {
        if (z > maxTopZ) maxTopZ = z;
      }
    }

    expect(minSlotZ).toBeLessThan(-4.5);
    expect(maxTopZ).toBeGreaterThan(-1.0);
    expect(mesh.indices).toBeDefined();
  });

  it('snaps Dual Contouring vertices onto sharp 90° stock corners without rounding them away', () => {
    const stock: IgmStock = {
      type: 'box',
      min: { x: 0, y: 0, z: -10 },
      max: { x: 20, y: 20, z: 0 },
    };
    const doc = makeDoc([], stock);
    const mesh = simulateVoxelStockRemoval(doc, { resolution: 32 });
    assertValidMesh(mesh);
    expect(mesh.indices).toBeDefined();

    // Find vertex closest to the exact 90° corner (20, 20, 0)
    let minCornerDist = Infinity;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const d = Math.hypot(
        mesh.positions[i]! - 20,
        mesh.positions[i + 1]! - 20,
        mesh.positions[i + 2]! - 0,
      );
      if (d < minCornerDist) minCornerDist = d;
    }
    // Voxel size is 20/32 = 0.625mm; Dual Contouring QEF snapping should land well within 0.25mm of exact corner
    expect(minCornerDist).toBeLessThan(0.25);
  });

  it('supports 5-axis tilted side cuts (undercuts) that 2.5D heightmaps cannot represent', () => {
    const stock: IgmStock = {
      type: 'box',
      min: { x: -15, y: -15, z: -20 },
      max: { x: 15, y: 15, z: 0 },
    };
    // Side bore entering from +X at z = -10 with B = 90° (tool axis pointing along +X)
    const doc = makeDoc(
      [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 20, y: 0, z: -10, b: 90 },
          end: { x: 0, y: 0, z: -10, b: 90 },
          layer: 'default',
        },
      ],
      stock,
      [{ number: 1, type: 'flat', diameter: 8, length: 30 }],
    );

    const mesh = simulateVoxelStockRemoval(doc, {
      resolution: 36,
      evaluatePose: ({ x, y, z }) => ({ tip: { x, y, z }, axis: { x: 1, y: 0, z: 0 } }),
    });
    assertValidMesh(mesh);

    // Top surface above the side bore (x=5, y=0, z≈0) must remain intact (undercut!)
    // AND interior cavity vertices must exist around (x=5, y=0, z=-10 ± 4)
    let hasIntactRoof = false;
    let hasCavityWall = false;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!;
      const y = mesh.positions[i + 1]!;
      const z = mesh.positions[i + 2]!;
      if (Math.abs(x - 6) < 2.5 && Math.abs(y) < 2.5) {
        if (z > -1.5) hasIntactRoof = true;
        if (z < -5 && z > -15) hasCavityWall = true;
      }
    }

    expect(hasIntactRoof).toBe(true);
    expect(hasCavityWall).toBe(true);
  });

  it('lazy-loads built external simulator plugins via createStockSimWorkerClient(engineEntryUrl)', async () => {
    const client = createStockSimWorkerClient();
    const doc = makeDoc([
      {
        type: 'line',
        kind: 'cut',
        start: { x: 5, y: 10, z: -3 },
        end: { x: 25, y: 10, z: -3 },
        layer: 'default',
      },
    ]);

    const voxelUrl = pathToFileURL(
      path.resolve(process.cwd(), 'apps/web/public/plugins/simulators/voxel-sdf-3d/voxel-sdf-3d.mjs'),
    ).href;
    const cylUrl = pathToFileURL(
      path.resolve(
        process.cwd(),
        'apps/web/public/plugins/simulators/cylindrical-4axis/cylindrical-4axis.mjs',
      ),
    ).href;

    const voxelMesh = await client.simulate(doc, { resolution: 24 }, VOXEL_SDF_3D_ENGINE.id, voxelUrl);
    assertValidMesh(voxelMesh);

    const poseModel = {
      pluginId: 'generic-kinematics', id: 'table-a',
      entryUrl: pathToFileURL(path.resolve('apps/web/public/plugins/kinematics/generic/generic.mjs')).href,
    };
    const simulate = (ref = poseModel, signal?: AbortSignal) =>
      client.simulate(doc, { resolution: 24, poseModel: ref, signal }, VOXEL_SDF_3D_ENGINE.id, voxelUrl);
    await expect(simulate({ ...poseModel, id: 'missing' })).rejects.toThrow(/Unavailable simulation model/);
    await expect(simulate({ ...poseModel, pluginId: 'other' })).rejects.toThrow(/Unavailable simulation model/);
    const cancel = new AbortController();
    const pending = simulate(poseModel, cancel.signal);
    cancel.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    await expect(client.simulate(doc, { poseModel }, CYLINDRICAL_4AXIS_ENGINE.id, cylUrl))
      .rejects.toThrow(/does not support/);
    const segment = doc.layers[0]!.segments[0]!;
    segment.start.a = segment.end.a = 60;
    const tilted = await simulate();
    await expect(simulate({ ...poseModel, id: 'xyz' })).rejects.toThrow(/rotary A/);
    expect(() => simulateVoxelStockRemoval(doc, { resolution: 24 })).toThrow(/explicit simulation model/);
    assertValidMesh(tilted);
    expect(tilted.positions).not.toEqual(voxelMesh.positions);
    delete segment.start.a;
    delete segment.end.a;

    const cylMesh = await client.simulate(
      doc,
      { resolution: 32, rotaryAxisA: { enabled: true, radiusMm: 20 } },
      CYLINDRICAL_4AXIS_ENGINE.id,
      cylUrl,
    );
    assertValidMesh(cylMesh);
    client.dispose();
  });
});

describe('Pluggable ToolpathRendererRegistry (WebGL / future WebGPU)', () => {
  it('falls back cleanly from planned WebGPU provider to WebGL and supports custom providers', () => {
    const stubRenderer: ToolpathRenderer = {
      mount: () => {},
      unmount: () => {},
      resize: () => {},
      setScene: () => {},
      setMachineBounds: () => {},
      setToolPosition: () => {},
      setHighlight: () => {},
      setCameraPreset: () => {},
      onSelect: () => () => {},
      onHover: () => () => {},
    };

    const plannedWebGpu: ToolpathRendererProvider = {
      id: 'three-webgpu',
      label: 'Three.js (WebGPU — Planned)',
      shortLabel: 'WebGPU',
      description: 'Test planned WebGPU provider',
      backend: 'webgpu',
      status: 'planned',
      isSupported: () => false,
      create: () => stubRenderer,
    };

    const registry = new ToolpathRendererRegistry();
    registry.register({
      ...NATIVE_WEBGPU_RENDERER_PROVIDER,
      isSupported: () => true,
      create: () => stubRenderer,
    });
    registry.register(plannedWebGpu);

    // Requesting planned renderer falls back to built-in WebGPU with diagnostic notice
    const resFallback = registry.create('three-webgpu');
    expect(resFallback.activeId).toBe('native-webgpu');
    expect(resFallback.fallbackReason).toContain('WebGPU');

    // Registering a ready WebGPU provider makes 'three-webgpu' selectable immediately
    registry.register({
      ...plannedWebGpu,
      status: 'ready',
      isSupported: () => true,
      create: () => stubRenderer,
    });
    const resWebGpu = registry.create('three-webgpu');
    expect(resWebGpu.activeId).toBe('three-webgpu');
    expect(resWebGpu.fallbackReason).toBeUndefined();
  });
});
