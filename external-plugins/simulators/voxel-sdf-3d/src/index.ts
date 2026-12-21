import type { KmxExternalPluginSdk, KmxPlugin, PluginStockSimEngine } from '@kmxcnc/plugin-sdk';
import type { StockSimOptions } from '@kmxcnc/viewer-3d';
import { simulateVoxelStockRemoval, type VoxelSimDeps } from './stock-sim-voxel.js';

export { simulateVoxelStockRemoval };

export function createVoxelSdf3DEngine(deps?: VoxelSimDeps): PluginStockSimEngine {
  return {
    id: 'voxel-sdf-3d',
    label: '3D Voxel SDF (4/5-Axis)',
    shortLabel: '3D Voxel',
    description:
      'High-res Sparse 3D Signed Distance Field + Sharp Dual Contouring supporting undercuts and 4/5-axis tilts.',
    capabilities: ['3axis', '4axis', '5axis', 'undercuts', 'tool-pose'],
    qualityResolutions: { scrub: 64, fast: 128, high: 256, ultra: 384 },
    simulate: (doc, options) =>
      simulateVoxelStockRemoval(doc, options as StockSimOptions | undefined, deps),
  };
}

export const VOXEL_SDF_3D_ENGINE: PluginStockSimEngine = createVoxelSdf3DEngine();

export default function createVoxelStockSimPlugin(sdk?: KmxExternalPluginSdk): KmxPlugin {
  return {
    id: 'sim-voxel-sdf-3d',
    name: '3D Voxel SDF Stock Simulator',
    version: '1.0.0',
    description:
      'High-res Sparse 3D Signed Distance Field + Sharp Dual Contouring supporting undercuts and 4/5-axis tilts.',
    stockSimEngines: [
      createVoxelSdf3DEngine({
        sampleBezier: sdk?.igm?.sampleBezier,
        sampleSpline: sdk?.igm?.sampleSpline,
        evaluateAxialProfileRadius: sdk?.viewer3d?.evaluateAxialProfileRadius,
      }),
    ],
  };
}
