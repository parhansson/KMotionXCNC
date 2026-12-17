import type { KmxPlugin, PluginStockSimEngine } from '@kmxcnc/plugin-sdk';
import type { StockSimOptions } from '@kmxcnc/viewer-3d';
import {
  disposeWebGpuTriDexelResources,
  simulateWebGpuTriDexelStockRemoval,
} from './webgpu-tridexel-sim.js';

export { disposeWebGpuTriDexelResources, simulateWebGpuTriDexelStockRemoval };

export const WEBGPU_TRIDEXEL_3D_ENGINE: PluginStockSimEngine = {
  id: 'webgpu-tridexel-3d',
  label: '3D WebGPU Tri-Dexel (Ultra)',
  shortLabel: 'Tri-Dexel',
  description:
    'Orthogonal X/Y/Z Tri-Dexel stock simulator via lock-free WGSL Compute Shaders (up to 384³ in ~14 MB VRAM, full 4/5-axis & undercuts).',
  capabilities: ['3axis', '4axis', '5axis', 'undercuts'],
  qualityResolutions: { scrub: 96, fast: 160, high: 256, ultra: 384 },
  simulate: (doc, options) =>
    simulateWebGpuTriDexelStockRemoval(doc, options as StockSimOptions | undefined),
  dispose: disposeWebGpuTriDexelResources,
};

export default function createWebGpuTriDexelPlugin(): KmxPlugin {
  return {
    id: 'sim-webgpu-tridexel',
    name: 'WebGPU Tri-Dexel 3D Stock Simulator',
    version: '1.0.0',
    description:
      'High-resolution 3-axis orthogonal Tri-Dexel stock simulator powered by lock-free WGSL Compute Shaders.',
    stockSimEngines: [WEBGPU_TRIDEXEL_3D_ENGINE],
  };
}
