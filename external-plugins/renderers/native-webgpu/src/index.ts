import type { KmxPlugin, PluginRendererProvider } from '@kmxcnc/plugin-sdk';
import {
  NativeWebGpuRenderer,
  type NativeWebGpuRendererOptions,
} from './native-webgpu-renderer.js';

export { NativeWebGpuRenderer, type NativeWebGpuRendererOptions };

function isWebGpuAvailable(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu)
  );
}

export default function createNativeWebGpuRendererPlugin(): KmxPlugin {
  const provider: PluginRendererProvider = {
    id: 'native-webgpu',
    label: 'Native WebGPU (WGSL)',
    shortLabel: 'WebGPU Native',
    description:
      'Zero-dependency native WebGPU renderer with custom WGSL thick anti-aliased lines, dashed rapids, and shaded stock/tool meshes.',
    backend: 'webgpu',
    status: 'experimental',
    isSupported: isWebGpuAvailable,
    create(options?: Record<string, unknown>) {
      return new NativeWebGpuRenderer(options as NativeWebGpuRendererOptions | undefined);
    },
  };

  return {
    id: 'renderer-native-webgpu',
    name: 'Native WebGPU 3D Renderer (WGSL)',
    version: '1.0.0',
    description:
      'Zero-dependency native WebGPU renderer with custom WGSL thick anti-aliased toolpath lines and shaded stock/tool meshes.',
    renderers: [provider],
  };
}
