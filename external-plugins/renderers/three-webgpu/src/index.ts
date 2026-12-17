import { WebGPURenderer } from 'three/webgpu';
import type {
  KmxExternalPluginSdk,
  KmxPlugin,
  PluginRendererProvider,
} from '@kmxcnc/plugin-sdk';

function isWebGpuAvailable(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu)
  );
}

export default function createThreeWebGpuRendererPlugin(
  sdk: KmxExternalPluginSdk,
): KmxPlugin {
  const provider: PluginRendererProvider = {
    id: 'three-webgpu',
    label: 'Three.js (WebGPU)',
    shortLabel: 'WebGPU',
    description:
      'Hardware-accelerated Three.js WebGPU renderer backend (falls back to WebGL if unavailable).',
    backend: 'webgpu',
    status: 'experimental',
    isSupported: isWebGpuAvailable,
    create(options?: Record<string, unknown>) {
      if (!sdk.viewer3d?.createThreeToolpathRenderer) {
        throw new Error('Host viewer3d SDK is not available for three-webgpu renderer plugin.');
      }
      return sdk.viewer3d.createThreeToolpathRenderer({
        ...options,
        createBackend: ({ antialias }: { antialias: boolean }) =>
          new WebGPURenderer({ antialias, forceWebGL: false }),
      });
    },
  };

  return {
    id: 'renderer-three-webgpu',
    name: 'Three.js WebGPU 3D Renderer',
    version: '1.0.0',
    description:
      'Hardware-accelerated Three.js WebGPU renderer backend (lazy-loaded when selected in browsers with navigator.gpu).',
    renderers: [provider],
  };
}
