import type { KmxPlugin, PluginStockSimEngine } from '@kmxcnc/plugin-sdk';
import type { StockSimOptions } from '@kmxcnc/viewer-3d';
import { simulateVoxelStockRemoval } from './stock-sim-voxel.js';

export { simulateVoxelStockRemoval };

export const VOXEL_SDF_3D_ENGINE: PluginStockSimEngine = {
  id: 'voxel-sdf-3d',
  label: '3D Voxel SDF (4/5-Axis)',
  shortLabel: '3D Voxel',
  description:
    'High-res Sparse 3D Signed Distance Field + Sharp Dual Contouring supporting undercuts and 4/5-axis tilts.',
  capabilities: ['3axis', '4axis', '5axis', 'undercuts'],
  qualityResolutions: { scrub: 64, fast: 128, high: 256, ultra: 384 },
  simulate: (doc, options) =>
    simulateVoxelStockRemoval(doc, options as StockSimOptions | undefined),
};

export default function createVoxelStockSimPlugin(): KmxPlugin {
  return {
    id: 'sim-voxel-sdf-3d',
    name: '3D Voxel SDF Stock Simulator',
    version: '1.0.0',
    description:
      'High-res Sparse 3D Signed Distance Field + Sharp Dual Contouring supporting undercuts and 4/5-axis tilts.',
    stockSimEngines: [VOXEL_SDF_3D_ENGINE],
  };
}
