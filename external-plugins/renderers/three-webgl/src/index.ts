import type {
  KmxExternalPluginSdk,
  KmxPlugin,
  PluginRendererProvider,
} from '@kmxcnc/plugin-sdk';
import {
  ThreeToolpathRenderer,
  type ThreeToolpathRendererOptions,
} from './three-renderer.js';

export { ThreeToolpathRenderer, type ThreeToolpathRendererOptions };

export default function createThreeWebGlRendererPlugin(sdk?: KmxExternalPluginSdk): KmxPlugin {
  const provider: PluginRendererProvider = {
    id: 'three-webgl',
    label: 'Three.js (WebGL)',
    shortLabel: 'WebGL',
    description: 'Hardware-accelerated Three.js WebGL2/WebGL renderer with Z-up CNC coordinates.',
    backend: 'webgl',
    status: 'ready',
    isSupported: () => true,
    create(options?: Record<string, unknown>) {
      return new ThreeToolpathRenderer({
        ...(options as ThreeToolpathRendererOptions | undefined),
        sdk,
      });
    },
  };

  return {
    id: 'renderer-three-webgl',
    name: 'Three.js WebGL 3D Renderer',
    version: '1.0.0',
    description:
      'Hardware-accelerated Three.js WebGL2/WebGL renderer with Z-up CNC coordinates (automatic fallback when WebGPU is unavailable).',
    renderers: [provider],
  };
}
