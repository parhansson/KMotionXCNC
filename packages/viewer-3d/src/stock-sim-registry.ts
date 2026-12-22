import type { IgmDocument } from '@kmxcnc/igm';
import { usesUndercut } from '@kmxcnc/machining-geometry/tools';
import { HEIGHTMAP_25D_ENGINE } from './builtin/heightmap-25d/stock-sim-heightmap';
import type {
  BuiltinStockSimEngineId,
  MeshGeometryData,
  StockSimCapability,
  StockSimEngine,
  StockSimEngineId,
  StockSimOptions,
  StockSimQualityPresets,
} from './types';

export { HEIGHTMAP_25D_ENGINE };
export type {
  BuiltinStockSimEngineId,
  StockSimCapability,
  StockSimEngine,
  StockSimEngineId,
  StockSimQualityPresets,
};

/**
 * Inspects the document & options to pick the best simulation engine:
 * - `'voxel-sdf-3d'` when 5-axis kinematics or B/C rotary moves are present
 * - `'cylindrical-4axis'` when 4th-axis rotary A projection is enabled (or A-axis moves exist)
 * - `'heightmap-25d'` otherwise (fastest & sharpest for 3-axis milling)
 */
export function resolveAutoStockSimEngineId(
  doc: IgmDocument,
  options?: StockSimOptions,
): Exclude<StockSimEngineId, 'auto'> {
  if (options?.poseModel || options?.evaluatePose) {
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
    const undercuts = usesUndercut(doc, options?.tools, options?.defaultTool);
    const found = undercuts && (!engineId || engineId === 'auto')
      ? this.list().find(e => e.capabilities.includes('undercuts') && !e.capabilities.includes('gpu-volume') &&
          (!(options?.poseModel || options?.evaluatePose) || e.capabilities.includes('tool-pose')))
      : this.engines.get(targetId);
    if (undercuts && !found?.capabilities.includes('undercuts')) throw new Error('Undercuts require a volume engine');
    if ((options?.poseModel || options?.evaluatePose) && !found?.capabilities.includes('tool-pose')) {
      throw new Error('Engine does not support simulation models');
    }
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
    const result = engine.simulate(doc, options);
    if (result instanceof Promise) {
      throw new Error(`StockSimEngine "${engine.id}" is asynchronous; use simulateAsync().`);
    }
    return result;
  }

  async simulateAsync(
    engineId: StockSimEngineId | undefined,
    doc: IgmDocument,
    options?: StockSimOptions,
  ): Promise<MeshGeometryData> {
    const engine = this.resolve(engineId, doc, options);
    return await engine.simulate(doc, options);
  }
}

export const defaultStockSimRegistry = new StockSimEngineRegistry();
defaultStockSimRegistry.register(HEIGHTMAP_25D_ENGINE);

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

export function simulateStockWithEngineAsync(
  engineId: StockSimEngineId | undefined,
  doc: IgmDocument,
  options?: StockSimOptions,
): Promise<MeshGeometryData> {
  return defaultStockSimRegistry.simulateAsync(engineId, doc, options);
}
