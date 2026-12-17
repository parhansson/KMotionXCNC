import type { KmxPlugin, PluginStockSimEngine } from '@kmxcnc/plugin-sdk';
import type { StockSimOptions } from '@kmxcnc/viewer-3d';
import { simulateWebGpuHeightmapStockRemoval } from './webgpu-heightmap-sim.js';

export { simulateWebGpuHeightmapStockRemoval };

export const WEBGPU_HEIGHTMAP_25D_ENGINE: PluginStockSimEngine = {
  id: 'webgpu-heightmap-25d',
  label: '2.5D WebGPU Compute (Ultra)',
  shortLabel: 'WebGPU 2.5D',
  description:
    'GPU-accelerated 2.5D heightmap via WGSL Compute Shaders (falls back to CPU if WebGPU unavailable).',
  capabilities: ['3axis'],
  qualityResolutions: { scrub: 256, fast: 384, high: 640, ultra: 1024 },
  simulate: (doc, options) =>
    simulateWebGpuHeightmapStockRemoval(doc, options as StockSimOptions | undefined),
};

export default function createWebGpuHeightmapPlugin(): KmxPlugin {
  return {
    id: 'sim-webgpu-heightmap',
    name: 'WebGPU Compute 2.5D Stock Simulator',
    version: '1.0.0',
    description:
      'GPU-accelerated 2.5D heightmap stock removal simulator using WGSL Compute Shaders.',
    stockSimEngines: [WEBGPU_HEIGHTMAP_25D_ENGINE],
  };
}
