import type { KmxPlugin, PluginStockSimEngine } from '@kmxcnc/plugin-sdk';
import type { StockSimOptions } from '@kmxcnc/viewer-3d';
import {
  disposeWebGpuVoxelResources,
  simulateWebGpuVoxelStockRemoval,
} from './webgpu-voxel-sim.js';

export { disposeWebGpuVoxelResources, simulateWebGpuVoxelStockRemoval };

export const WEBGPU_VOXEL_SDF_3D_ENGINE: PluginStockSimEngine = {
  id: 'webgpu-voxel-sdf-3d',
  label: '3D WebGPU Voxel SDF (4/5-Axis)',
  shortLabel: 'WebGPU 3D',
  description:
    'GPU-accelerated 3D SDF stock simulator via WGSL Compute Shaders supporting undercuts and 4/5-axis tilts (CPU fallback if WebGPU unavailable).',
  capabilities: ['3axis', '4axis', '5axis', 'undercuts'],
  qualityResolutions: { scrub: 64, fast: 96, high: 160, ultra: 256 },
  simulate: (doc, options) =>
    simulateWebGpuVoxelStockRemoval(doc, options as StockSimOptions | undefined),
  dispose: disposeWebGpuVoxelResources,
};

export default function createWebGpuVoxelPlugin(): KmxPlugin {
  return {
    id: 'sim-webgpu-voxel-sdf',
    name: 'WebGPU Compute 3D Voxel SDF Simulator',
    version: '1.0.0',
    description:
      'GPU-accelerated 3D Signed Distance Field (SDF) stock simulator using WGSL Compute Shaders.',
    stockSimEngines: [WEBGPU_VOXEL_SDF_3D_ENGINE],
  };
}
