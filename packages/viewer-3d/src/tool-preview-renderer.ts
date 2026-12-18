import { createToolpathRenderer } from './renderer-registry';
import { VIEWER_THEME_PALETTES, type ViewerThemePalette } from './theme';
import type {
  IgmTool,
  MeshGeometryData,
  RendererBackendId,
  ToolpathRenderer,
  ViewerTheme,
} from './types';

function buildToolPreviewPalette(theme: ViewerTheme): ViewerThemePalette {
  const base = VIEWER_THEME_PALETTES[theme];
  return theme === 'dark'
    ? {
        ...base,
        background: 0x0b101b,
        tool: 0xf59e0b,
        toolShank: 0x94a3b8,
        toolCrosshair: 0x38bdf8,
      }
    : {
        ...base,
        background: 0xf1f5f9,
        tool: 0xd97706,
        toolShank: 0x64748b,
        toolCrosshair: 0x0284c7,
      };
}

export interface ToolPreviewRendererOptions {
  theme?: ViewerTheme;
  /** Preferred renderer backend (defaults to `'native-webgpu'`, falling back to any registered backend). */
  rendererBackend?: RendererBackendId;
  onBackendError?: (err: Error) => void;
}

/**
 * Renderer-agnostic 3D tool preview widget powered by the active `ToolpathRenderer`
 * (built-in Native WebGPU by default, or Three.js WebGL when WebGPU is unavailable).
 * Zero Three.js dependencies in the core bundle.
 */
export class ToolPreviewRenderer {
  private inner: ToolpathRenderer | null = null;
  private theme: ViewerTheme;
  private readonly rendererBackend: RendererBackendId;
  private readonly onBackendError?: (err: Error) => void;
  private currentTool: IgmTool | null = null;
  private currentMesh: MeshGeometryData | null = null;

  constructor(options?: ToolPreviewRendererOptions) {
    this.theme = options?.theme ?? 'dark';
    this.rendererBackend = options?.rendererBackend ?? 'native-webgpu';
    this.onBackendError = options?.onBackendError;
  }

  mount(container: HTMLElement): void {
    this.unmount();
    const { renderer } = createToolpathRenderer(this.rendererBackend, {
      theme: this.theme,
      palette: buildToolPreviewPalette(this.theme),
      antialias: true,
      onBackendError: this.onBackendError,
    });
    renderer.mount(container);
    renderer.setAxesVisible?.(true);
    renderer.setToolPosition({ x: 0, y: 0, z: 0 });
    renderer.setToolAxis?.({ x: 0, y: 0, z: 1 });
    this.inner = renderer;
    this.applyToolAndCamera();
  }

  unmount(): void {
    if (this.inner) {
      this.inner.unmount();
      this.inner = null;
    }
  }

  resize(width: number, height: number): void {
    this.inner?.resize(width, height);
  }

  setTheme(theme: ViewerTheme): void {
    if (this.theme === theme) return;
    this.theme = theme;
    this.inner?.setTheme?.(theme, buildToolPreviewPalette(theme));
  }

  setTool(tool: IgmTool | null, mesh?: MeshGeometryData | null): void {
    this.currentTool = tool;
    this.currentMesh = mesh ?? null;
    this.applyToolAndCamera();
  }

  private applyToolAndCamera(): void {
    if (!this.inner) return;
    this.inner.setTool?.(this.currentTool, this.currentMesh);

    // Frame the tool cleanly in isometric view based on mesh or parametric dimensions
    let span = 45;
    let centerZ = 18;
    if (this.currentMesh && this.currentMesh.positions.length >= 3) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      const p = this.currentMesh.positions;
      for (let i = 0; i < p.length; i += 3) {
        const x = p[i]!;
        const y = p[i + 1]!;
        const z = p[i + 2]!;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      span = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 16);
      centerZ = (minZ + maxZ) * 0.5;
    } else if (this.currentTool) {
      const len = Math.max(this.currentTool.length || 0, Math.max(this.currentTool.diameter * 2, 20));
      span = Math.max(len, this.currentTool.diameter * 1.5, 16);
      centerZ = len * 0.45;
    }

    const dist = span * 1.9;
    this.inner.setCameraState?.({
      position: { x: dist * 0.65, y: -dist * 0.68, z: centerZ + dist * 0.45 },
      target: { x: 0, y: 0, z: centerZ },
    });
  }
}
