import type { KmxPlugin } from '@kmxcnc/plugin-sdk';
import type { StockSimEngine } from '@kmxcnc/viewer-3d';
import {
  disposeWebGpuRaymarchResources,
  simulateWebGpuRaymarchFallbackMesh,
  simulateWebGpuRaymarchVolume,
} from './webgpu-raymarch-sim.js';

export const WEBGPU_RAYMARCH_3D_ENGINE: StockSimEngine = {
  id: 'webgpu-raymarch-3d',
  label: '3D WebGPU Raymarch (0 Triangles)',
  shortLabel: 'Raymarch 3D',
  description:
    'Direct GPU Raymarching against a 3D r16float SDF texture on the shared WebGPU device — 0 triangles, 0 CPU readback, razor-sharp outer stock walls, smooth holes & undercuts.',
  capabilities: ['3axis', '4axis', '5axis', 'undercuts', 'gpu-volume'],
  qualityResolutions: {
    scrub: 96,
    fast: 160,
    high: 224,
    ultra: 304,
  },
  simulate: (doc, options) => simulateWebGpuRaymarchFallbackMesh(doc, options),
  simulateGpuVolume: (device, doc, options) => simulateWebGpuRaymarchVolume(device, doc, options),
  dispose: () => disposeWebGpuRaymarchResources(),
};

export default function createWebGpuRaymarchPlugin(): KmxPlugin {
  return {
    id: 'sim-webgpu-raymarch',
    name: 'WebGPU Direct Raymarch 3D SDF Simulator',
    version: '1.0.0',
    description:
      'Zero-triangle, zero-readback Direct GPU Raymarching (Sphere Tracing) 3D SDF stock simulator for Native WebGPU.',
    stockSimEngines: [WEBGPU_RAYMARCH_3D_ENGINE],
  };
}

export {
  disposeWebGpuRaymarchResources,
  simulateWebGpuRaymarchFallbackMesh,
  simulateWebGpuRaymarchVolume,
};
