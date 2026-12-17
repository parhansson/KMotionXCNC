import { ThreeToolpathRenderer, type ThreeToolpathRendererOptions } from './three-renderer';
import { VIEWER_LIGHTING, VIEWER_LINE_STYLE, VIEWER_THEME_PALETTES } from './theme';
import type {
  RendererBackendId,
  RendererBackendKind,
  ToolpathRenderer,
  ToolpathRendererProvider as BaseToolpathRendererProvider,
} from './types';

export type { RendererBackendId, RendererBackendKind };
export type ToolpathRendererProvider = BaseToolpathRendererProvider<ThreeToolpathRendererOptions>;

/**
 * Checks whether the current browser/runtime exposes the WebGPU API (`navigator.gpu`).
 */
export function isWebGpuSupported(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator && Boolean((navigator as Navigator & { gpu?: unknown }).gpu);
}

/**
 * Registry of pluggable 3D toolpath renderer backends (e.g. Three.js WebGL,
 * future Three.js WebGPU, or custom plugin renderers).
 */
export class ToolpathRendererRegistry {
  private readonly providers = new Map<string, ToolpathRendererProvider>();

  register(provider: ToolpathRendererProvider): void {
    this.providers.set(provider.id, provider);
  }

  unregister(id: RendererBackendId): boolean {
    return this.providers.delete(id);
  }

  get(id: RendererBackendId): ToolpathRendererProvider | undefined {
    return this.providers.get(id);
  }

  list(): ToolpathRendererProvider[] {
    return Array.from(this.providers.values());
  }

  /**
   * Creates a renderer for `preferredId`, falling back to `'three-webgl'` if
   * the requested backend is unavailable or unsupported at runtime.
   */
  create(
    preferredId: RendererBackendId = 'three-webgl',
    options?: ThreeToolpathRendererOptions,
  ): { renderer: ToolpathRenderer; activeId: RendererBackendId; fallbackReason?: string } {
    const theme = options?.theme ?? 'dark';
    const hostOptions: ThreeToolpathRendererOptions = {
      ...options,
      theme,
      palette: options?.palette ?? VIEWER_THEME_PALETTES[theme],
      lighting: options?.lighting ?? VIEWER_LIGHTING,
      lineStyle: options?.lineStyle ?? VIEWER_LINE_STYLE,
    };

    const requested = this.providers.get(preferredId);
    if (requested && requested.status !== 'planned' && requested.isSupported()) {
      return { renderer: requested.create(hostOptions), activeId: requested.id };
    }

    const fallback = this.providers.get('three-webgl');
    if (!fallback) {
      throw new Error(`No ToolpathRenderer provider registered for "${preferredId}" and no WebGL fallback available.`);
    }

    const reason = !requested
      ? `Renderer "${preferredId}" is not registered; using ${fallback.shortLabel}.`
      : requested.status === 'planned'
        ? `${requested.shortLabel} backend is not yet enabled; falling back to ${fallback.shortLabel}.`
        : `${requested.shortLabel} is not supported in this browser; falling back to ${fallback.shortLabel}.`;

    return {
      renderer: fallback.create(hostOptions),
      activeId: fallback.id,
      fallbackReason: preferredId === fallback.id ? undefined : reason,
    };
  }
}

export const THREE_WEBGL_RENDERER_PROVIDER: ToolpathRendererProvider = {
  id: 'three-webgl',
  label: 'Three.js (WebGL)',
  shortLabel: 'WebGL',
  description: 'Hardware-accelerated Three.js WebGL2/WebGL renderer with Z-up CNC coordinates.',
  backend: 'webgl',
  status: 'ready',
  isSupported: () => true,
  create: (options) => new ThreeToolpathRenderer(options),
};

export const defaultRendererRegistry = new ToolpathRendererRegistry();
defaultRendererRegistry.register(THREE_WEBGL_RENDERER_PROVIDER);

export function registerToolpathRenderer(provider: ToolpathRendererProvider): void {
  defaultRendererRegistry.register(provider);
}

export function getToolpathRendererProvider(id: RendererBackendId): ToolpathRendererProvider | undefined {
  return defaultRendererRegistry.get(id);
}

export function listToolpathRenderers(): ToolpathRendererProvider[] {
  return defaultRendererRegistry.list();
}

export function createToolpathRenderer(
  preferredId: RendererBackendId = 'three-webgl',
  options?: ThreeToolpathRendererOptions,
): { renderer: ToolpathRenderer; activeId: RendererBackendId; fallbackReason?: string } {
  return defaultRendererRegistry.create(preferredId, options);
}
