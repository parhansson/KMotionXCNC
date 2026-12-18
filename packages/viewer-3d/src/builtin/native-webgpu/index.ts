import type { ToolpathRendererOptions, ToolpathRendererProvider } from '../../types';
import { NativeWebGpuRenderer } from './native-webgpu-renderer';

export { NativeWebGpuRenderer, type NativeWebGpuRendererOptions } from './native-webgpu-renderer';

function isWebGpuAvailable(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu)
  );
}

/**
 * Built-in zero-dependency Native WebGPU renderer provider (default when WebGPU is supported).
 * Implements the exact same `ToolpathRendererProvider` contract as external renderer plugins.
 */
export const NATIVE_WEBGPU_RENDERER_PROVIDER: ToolpathRendererProvider<ToolpathRendererOptions> = {
  id: 'native-webgpu',
  label: 'Native WebGPU (WGSL)',
  shortLabel: 'WebGPU',
  description:
    'Built-in zero-dependency native WebGPU renderer with custom WGSL anti-aliased lines, dashed rapids, and PBR shaded stock/tool meshes.',
  backend: 'webgpu',
  status: 'ready',
  isSupported: isWebGpuAvailable,
  create: (options) => new NativeWebGpuRenderer(options),
};
