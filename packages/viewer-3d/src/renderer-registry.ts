import { NATIVE_WEBGPU_RENDERER_PROVIDER } from './builtin/native-webgpu';
import { VIEWER_LIGHTING, VIEWER_LINE_STYLE, VIEWER_THEME_PALETTES } from './theme';
import type {
  RendererBackendId,
  RendererBackendKind,
  ToolpathRenderer,
  ToolpathRendererOptions,
  ToolpathRendererProvider as BaseToolpathRendererProvider,
} from './types';

export { NATIVE_WEBGPU_RENDERER_PROVIDER };
export type { RendererBackendId, RendererBackendKind, ToolpathRendererOptions };
export type ToolpathRendererProvider = BaseToolpathRendererProvider<ToolpathRendererOptions>;

/**
 * Checks whether the current browser/runtime exposes the WebGPU API (`navigator.gpu`).
 */
export function isWebGpuSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu)
  );
}

/**
 * Registry of pluggable 3D toolpath renderer backends (built-in Native WebGPU
 * default + lazy external Three.js WebGL fallback or custom renderer plugins).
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
   * Creates a renderer for `preferredId`, falling back to another supported registered
   * backend (e.g. `'three-webgl'` or `'native-webgpu'`) when unavailable.
   */
  create(
    preferredId: RendererBackendId = 'native-webgpu',
    options?: ToolpathRendererOptions,
  ): { renderer: ToolpathRenderer; activeId: RendererBackendId; fallbackReason?: string } {
    const theme = options?.theme ?? 'dark';
    const hostOptions: ToolpathRendererOptions = {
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

    // Try any other supported registered provider (prefer WebGL fallback when WebGPU unavailable)
    const fallback =
      this.findSupported('three-webgl') ??
      this.findSupported('native-webgpu') ??
      Array.from(this.providers.values()).find(
        (p) => p.status !== 'planned' && p.isSupported(),
      );

    if (!fallback) {
      throw new Error(
        `No supported ToolpathRenderer provider registered for "${preferredId}".`,
      );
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

  private findSupported(id: RendererBackendId): ToolpathRendererProvider | undefined {
    const p = this.providers.get(id);
    return p && p.status !== 'planned' && p.isSupported() ? p : undefined;
  }
}

export const defaultRendererRegistry = new ToolpathRendererRegistry();
defaultRendererRegistry.register(NATIVE_WEBGPU_RENDERER_PROVIDER);

export function registerToolpathRenderer(provider: ToolpathRendererProvider): void {
  defaultRendererRegistry.register(provider);
}

export function getToolpathRendererProvider(
  id: RendererBackendId,
): ToolpathRendererProvider | undefined {
  return defaultRendererRegistry.get(id);
}

export function listToolpathRenderers(): ToolpathRendererProvider[] {
  return defaultRendererRegistry.list();
}

export function createToolpathRenderer(
  preferredId: RendererBackendId = 'native-webgpu',
  options?: ToolpathRendererOptions,
): { renderer: ToolpathRenderer; activeId: RendererBackendId; fallbackReason?: string } {
  return defaultRendererRegistry.create(preferredId, options);
}
