import type { IgmDocument } from '@kmxcnc/igm';
import { simulateStockRemoval, type StockSimOptions } from './stock-sim';
import { simulateCylindricalStockRemoval } from './stock-sim-cylindrical';
import { simulateVoxelStockRemoval } from './stock-sim-voxel';
import type { MeshGeometryData } from './types';

export type BuiltinStockSimEngineId = 'heightmap-25d' | 'cylindrical-4axis' | 'voxel-sdf-3d';
export type StockSimEngineId = BuiltinStockSimEngineId | 'auto' | (string & {});

export type StockSimCapability = '3axis' | '4axis' | '5axis' | 'undercuts';

export interface StockSimQualityPresets {
  scrub: number;
  fast: number;
  high: number;
  ultra: number;
}

export interface StockSimEngine {
  id: Exclude<StockSimEngineId, 'auto'>;
  label: string;
  shortLabel: string;
  description: string;
  capabilities: readonly StockSimCapability[];
  qualityResolutions: StockSimQualityPresets;
  simulate(doc: IgmDocument, options?: StockSimOptions): MeshGeometryData;
}

/**
 * Inspects the document & options to pick the best built-in simulation engine:
 * - `'voxel-sdf-3d'` when 5-axis kinematics or B/C rotary moves are present
 * - `'cylindrical-4axis'` when 4th-axis rotary A projection is enabled (or A-axis moves exist)
 * - `'heightmap-25d'` otherwise (fastest & sharpest for 3-axis milling)
 */
export function resolveAutoStockSimEngineId(
  doc: IgmDocument,
  options?: StockSimOptions,
): BuiltinStockSimEngineId {
  const kinType = options?.kinematics?.type;
  if (kinType && kinType !== 'Cartesian') {
    return 'voxel-sdf-3d';
  }

  let hasA = false;
  let hasBC = false;
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (seg.kind !== 'cut') continue;
      if (
        (seg.start.b !== undefined && Math.abs(seg.start.b) > 1e-4) ||
        (seg.end.b !== undefined && Math.abs(seg.end.b) > 1e-4) ||
        (seg.start.c !== undefined && Math.abs(seg.start.c) > 1e-4) ||
        (seg.end.c !== undefined && Math.abs(seg.end.c) > 1e-4)
      ) {
        hasBC = true;
        break;
      }
      if (
        (seg.start.a !== undefined && Math.abs(seg.start.a) > 1e-4) ||
        (seg.end.a !== undefined && Math.abs(seg.end.a) > 1e-4)
      ) {
        hasA = true;
      }
    }
    if (hasBC) break;
  }

  if (hasBC) {
    return 'voxel-sdf-3d';
  }
  if (options?.rotaryAxisA?.enabled || hasA) {
    return 'cylindrical-4axis';
  }
  return 'heightmap-25d';
}

/**
 * Registry of pluggable stock material-removal simulation engines.
 */
export class StockSimEngineRegistry {
  private readonly engines = new Map<string, StockSimEngine>();

  register(engine: StockSimEngine): void {
    this.engines.set(engine.id, engine);
  }

  unregister(id: string): boolean {
    return this.engines.delete(id);
  }

  get(id: StockSimEngineId): StockSimEngine | undefined {
    if (id === 'auto') return undefined;
    return this.engines.get(id);
  }

  list(): StockSimEngine[] {
    return Array.from(this.engines.values());
  }

  resolve(
    engineId: StockSimEngineId | undefined,
    doc: IgmDocument,
    options?: StockSimOptions,
  ): StockSimEngine {
    const targetId =
      !engineId || engineId === 'auto' ? resolveAutoStockSimEngineId(doc, options) : engineId;
    const found = this.engines.get(targetId);
    if (found) return found;
    const fallback = this.engines.get('heightmap-25d');
    if (fallback) return fallback;
    throw new Error(`No StockSimEngine registered for "${targetId}".`);
  }

  simulate(
    engineId: StockSimEngineId | undefined,
    doc: IgmDocument,
    options?: StockSimOptions,
  ): MeshGeometryData {
    const engine = this.resolve(engineId, doc, options);
    return engine.simulate(doc, options);
  }
}

export const HEIGHTMAP_25D_ENGINE: StockSimEngine = {
  id: 'heightmap-25d',
  label: '2.5D Heightmap (Fast)',
  shortLabel: '2.5D',
  description: 'High-speed analytical 2.5D top-down heightmap for 3-axis milling.',
  capabilities: ['3axis'],
  qualityResolutions: { scrub: 160, fast: 200, high: 384, ultra: 512 },
  simulate: simulateStockRemoval,
};

export const CYLINDRICAL_4AXIS_ENGINE: StockSimEngine = {
  id: 'cylindrical-4axis',
  label: '4-Axis Cylindrical (A)',
  shortLabel: '4-Axis Cyl',
  description: 'Cylindrical radial heightmap wrapped around the X/A rotary axis.',
  capabilities: ['4axis'],
  qualityResolutions: { scrub: 128, fast: 160, high: 256, ultra: 384 },
  simulate: simulateCylindricalStockRemoval,
};

export const VOXEL_SDF_3D_ENGINE: StockSimEngine = {
  id: 'voxel-sdf-3d',
  label: '3D Voxel SDF (4/5-Axis)',
  shortLabel: '3D Voxel',
  description:
    'High-res Sparse 3D Signed Distance Field + Sharp Dual Contouring supporting undercuts and 4/5-axis tilts.',
  capabilities: ['3axis', '4axis', '5axis', 'undercuts'],
  qualityResolutions: { scrub: 64, fast: 128, high: 256, ultra: 384 },
  simulate: simulateVoxelStockRemoval,
};

export const defaultStockSimRegistry = new StockSimEngineRegistry();
defaultStockSimRegistry.register(HEIGHTMAP_25D_ENGINE);
defaultStockSimRegistry.register(CYLINDRICAL_4AXIS_ENGINE);
defaultStockSimRegistry.register(VOXEL_SDF_3D_ENGINE);

export function registerStockSimEngine(engine: StockSimEngine): void {
  defaultStockSimRegistry.register(engine);
}

export function getStockSimEngine(id: StockSimEngineId): StockSimEngine | undefined {
  return defaultStockSimRegistry.get(id);
}

export function listStockSimEngines(): StockSimEngine[] {
  return defaultStockSimRegistry.list();
}

export function simulateStockWithEngine(
  engineId: StockSimEngineId | undefined,
  doc: IgmDocument,
  options?: StockSimOptions,
): MeshGeometryData {
  return defaultStockSimRegistry.simulate(engineId, doc, options);
}
