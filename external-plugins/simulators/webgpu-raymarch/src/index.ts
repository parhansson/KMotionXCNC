import type { KmxExternalPluginSdk, KmxPlugin } from '@kmxcnc/plugin-sdk';
import type { StockSimEngine } from '@kmxcnc/viewer-3d';
import {
  disposeWebGpuRaymarchResources,
  extractWebGpuRaymarchMesh,
  simulateWebGpuRaymarchFallbackMesh,
  simulateWebGpuRaymarchVolume,
  type WebGpuRaymarchDeps,
} from './webgpu-raymarch-sim.js';

export function createWebGpuRaymarchEngine(deps?: WebGpuRaymarchDeps): StockSimEngine {
  return {
    id: 'webgpu-raymarch-3d',
    label: 'WebGPU Raymarch',
    shortLabel: 'Raymarch 3D',
    description:
      'Sparse 8×8×8 Brick-Grid GPU Raymarching SDF up to 512³ on the shared WebGPU device — 0 triangles, 0 CPU readback, razor-sharp outer stock walls, smooth holes & undercuts.',
    capabilities: ['3axis', '4axis', '5axis', 'undercuts', 'gpu-volume'],
    qualityResolutions: {
      scrub: 128,
      fast: 224,
      high: 384,
      ultra: 512,
    },
    simulate: (doc, options) => simulateWebGpuRaymarchFallbackMesh(doc, options, deps),
    simulateGpuVolume: (device, doc, options) =>
      simulateWebGpuRaymarchVolume(device, doc, options, deps),
    extractMesh: (device, doc, options) => extractWebGpuRaymarchMesh(device, doc, options, deps),
    dispose: () => disposeWebGpuRaymarchResources(),
  };
}

export const WEBGPU_RAYMARCH_3D_ENGINE: StockSimEngine = createWebGpuRaymarchEngine();

export default function createWebGpuRaymarchPlugin(sdk?: KmxExternalPluginSdk): KmxPlugin {
  return {
    id: 'sim-webgpu-raymarch',
    name: 'WebGPU Direct Raymarch 3D SDF Simulator',
    version: '1.0.0',
    description:
      'Zero-triangle, zero-readback Direct GPU Raymarching (Sphere Tracing) 3D SDF stock simulator for Native WebGPU.',
    stockSimEngines: [
      createWebGpuRaymarchEngine({
        motion: sdk?.machiningGeometry,
        sampleBezier: sdk?.igm?.sampleBezier,
        sampleSpline: sdk?.igm?.sampleSpline,
        buildParametricAxialProfile: sdk?.viewer3d?.buildParametricAxialProfile,
        heightmap25dEngine: sdk?.viewer3d?.heightmap25dEngine as
          | Pick<StockSimEngine, 'simulate'>
          | undefined,
      }),
    ],
  };
}

export {
  disposeWebGpuRaymarchResources,
  simulateWebGpuRaymarchFallbackMesh,
  simulateWebGpuRaymarchVolume,
};
