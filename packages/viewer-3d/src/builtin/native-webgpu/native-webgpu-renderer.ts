import { sourceRefEquals } from '@kmxcnc/igm';
import type {
  CameraPreset,
  CameraViewState,
  IgmStock,
  IgmTool,
  MachineBounds,
  MeshGeometryData,
  MoveKind,
  RenderSceneData,
  ScreenPoint,
  SdfVolumeDescriptor,
  SourceRef,
  ToolpathRenderer,
  ToolpathRendererOptions,
  Vec3,
  ViewerClipPlane,
  ViewerCoordinateSystem,
  ViewerDatumInfo,
  ViewerFixtureRenderOptions,
  ViewerReferenceModelOptions,
  ViewerTheme,
} from '../../types';
import {
  CAD_EDGE_WIDTH_PX,
  VIEWER_TOOL_SLOT_PALETTE,
  buildToolRenderParts,
  extractFaceSubmesh,
  getDefaultViewerAppearance,
  hexToRgba,
  pickReferenceMeshFace,
  type ToolPartRole,
  type ViewerAppearanceConfig,
  type ViewerLightingConfig,
  type ViewerLineStyle,
  type ViewerThemePalette,
} from '../../theme';
import {
  buildHelperLines,
  buildStockPreviewMesh,
  buildStockWireframeLines,
  buildToolCrosshairLines,
  packMeshVertices,
} from './geometry';
import {
  computeOrbitViewProj,
  distSqPointToSegment2D,
  getOrbitCameraEye,
  mat4FromPositionAndZAxis,
  mat4Invert,
  mat4Multiply,
  mat4Scale,
  projectWorldToScreen,
  type Mat4,
  type OrbitCameraState,
} from './math';
import {
  CAD_EDGE_WGSL,
  CLIP_CAP_WGSL,
  RAYMARCH_SDF_WGSL,
  SHADED_MESH_WGSL,
  SIMPLE_LINE_WGSL,
  THICK_LINE_WGSL,
} from './shaders';

// Minimal structural WebGPU types so plugins compile cleanly without requiring @webgpu/types
/* eslint-disable @typescript-eslint/no-explicit-any */
type GpuDeviceLike = any;
type GpuContextLike = any;
type GpuBufferLike = any;
type GpuTextureLike = any;
type GpuPipelineLike = any;
type GpuBindGroupLike = any;
/* eslint-enable @typescript-eslint/no-explicit-any */

const GPU_BUFFER_USAGE = {
  VERTEX: 0x0020,
  INDEX: 0x0010,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  COPY_DST: 0x0008,
} as const;

const GPU_TEXTURE_USAGE = {
  RENDER_ATTACHMENT: 0x0010,
} as const;

const GPU_SHADER_STAGE = {
  VERTEX: 0x0001,
  FRAGMENT: 0x0002,
} as const;

const MSAA_SAMPLES = 4;

interface SegmentLayerGpu {
  kind: MoveKind;
  buffer: GpuBufferLike;
  uniformBuffer: GpuBufferLike;
  bindGroup: GpuBindGroupLike;
  segmentCount: number;
}

interface MeshGpu {
  vertexBuffer: GpuBufferLike;
  indexBuffer: GpuBufferLike | null;
  vertexCount: number;
  indexCount: number;
  uniformBuffer: GpuBufferLike;
  bindGroup: GpuBindGroupLike;
}

export type NativeWebGpuRendererOptions = ToolpathRendererOptions;

function sourceRefMatches(a: SourceRef | null, b: SourceRef | null): boolean {
  return sourceRefEquals(a, b);
}

/**
 * Zero-dependency Native WebGPU implementation of `ToolpathRenderer` using custom WGSL
 * shaders for thick anti-aliased toolpath lines, dashed G0 rapids, zero-rebuild live
 * execution progress, and 3-point shaded CNC stock/tool meshes.
 */
export class NativeWebGpuRenderer implements ToolpathRenderer {
  readonly supportsCadEdges = true;
  readonly supportsCadWireframe = true;
  private referenceLinesOnly = false;
  private edgePipeline: GpuPipelineLike | null = null;
  private referenceDepthPipeline: GpuPipelineLike | null = null;
  private edgeLines?: ViewerReferenceModelOptions['edgeLines'];
  private edgeBuffers = new Map<'normal' | 'selected', {
    positions: Float32Array;
    vertices: GpuBufferLike;
    uniforms: GpuBufferLike;
    group: GpuBindGroupLike;
  }>();
  private container: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private device: GpuDeviceLike | null = null;
  private context: GpuContextLike | null = null;
  private format = 'bgra8unorm';
  private msaaColorTex: GpuTextureLike | null = null;
  private depthTex: GpuTextureLike | null = null;
  private texWidth = 1;
  private texHeight = 1;

  private linePipeline: GpuPipelineLike | null = null;
  private meshBindGroupLayout: GpuPipelineLike | null = null;
  private meshPipelineOpaque: GpuPipelineLike | null = null;
  private meshPipelineAlpha: GpuPipelineLike | null = null;
  private simpleLinePipeline: GpuPipelineLike | null = null;

  private sceneLayersGpu: SegmentLayerGpu[] = [];
  private highlightGpu: SegmentLayerGpu | null = null;
  private stockMeshGpu: MeshGpu | null = null;
  private referenceMeshGpu: MeshGpu | null = null;
  private fixtureMeshGpu: MeshGpu | null = null;
  private fixtureCollisionGpu: MeshGpu | null = null;
  private selectedFaceGpu: MeshGpu | null = null;
  private stockWireBuf: GpuBufferLike | null = null;
  private stockWireCount = 0;
  private stockIsTranslucent = false;
  private toolPartsGpu: Array<{ gpu: MeshGpu; role: ToolPartRole }> = [];
  private toolCrosshairBuf: GpuBufferLike | null = null;
  private toolCrosshairCount = 0;
  private toolCrosshairUniformBuf: GpuBufferLike | null = null;
  private toolCrosshairBindGroup: GpuBindGroupLike | null = null;
  private helperLinesBuf: GpuBufferLike | null = null;
  private helperLinesCount = 0;
  private helperUniformBuf: GpuBufferLike | null = null;
  private helperBindGroup: GpuBindGroupLike | null = null;
  private kinematicsLinksBuf: GpuBufferLike | null = null;
  private kinematicsLinksCount = 0;

  // Direct GPU Raymarching (0-triangle Sparse 8×8×8 Brick-Grid 3D SDF volume rendering)
  private raymarchBindGroupLayout: GpuBindGroupLike | null = null;
  private raymarchPipelineOpaque: GpuPipelineLike | null = null;
  private raymarchPipelineAlpha: GpuPipelineLike | null = null;
  private raymarchUniformBuf: GpuBufferLike | null = null;
  private raymarchBindGroup: GpuBindGroupLike | null = null;
  private currentSdfVolume: SdfVolumeDescriptor | null = null;
  private stockColorByTool = false;

  // Stencil cross-section solid cap for triangle stock meshes
  private meshStencilPipeline: GpuPipelineLike | null = null;
  private clipCapBindGroupLayout: GpuBindGroupLike | null = null;
  private clipCapPipeline: GpuPipelineLike | null = null;
  private clipCapPipelineAlpha: GpuPipelineLike | null = null;
  private clipCapUniformBuf: GpuBufferLike | null = null;
  private clipCapBindGroup: GpuBindGroupLike | null = null;

  private theme: ViewerTheme;
  private palette: ViewerThemePalette;
  private lighting: ViewerLightingConfig;
  private lineStyle: ViewerLineStyle;
  private readonly onBackendError?: (err: Error) => void;
  private mounted = false;
  private ready = false;
  private initGpuPromise: Promise<void> | null = null;
  private rafId: number | null = null;

  private camera: OrbitCameraState = {
    target: { x: 0, y: 0, z: 0 },
    azimuth: -Math.PI * 0.28,
    polar: Math.PI * 0.32,
    distance: 320,
    fovYRad: (45 * Math.PI) / 180,
  };

  private currentScene: RenderSceneData | null = null;
  private currentBounds: MachineBounds | null = null;
  private currentCoordSys: ViewerCoordinateSystem = {
    xDir: 1,
    yDir: 1,
    zDir: 1,
    primaryPlane: 'XY',
  };
  private currentDatum: ViewerDatumInfo = {
    workLabel: 'G54',
    machineZeroInWork: { x: 0, y: 0, z: 0 },
    visible: true,
  };
  private axesVisible = true;
  private currentToolPos: Vec3 = { x: 0, y: 0, z: 0 };
  private currentToolAxis: Vec3 = { x: 0, y: 0, z: 1 };
  private currentHighlight: SourceRef | null = null;
  private currentStock: IgmStock | null = null;
  private currentStockMesh: MeshGeometryData | null = null;
  private currentReferenceMesh: MeshGeometryData | null = null;
  private currentReferenceOpacity = 0.45;
  private currentFixtureMesh: MeshGeometryData | null = null;
  private currentFixtureCollisionMesh: MeshGeometryData | null = null;
  private currentFixtureOpacity = 0.84;
  private currentFixtureHasCollision = false;
  private currentSelectedFaceId: number | null = null;
  private currentStockOpacity: number | null = null;
  private currentClipPlane: ViewerClipPlane | null = null;
  private currentTool: IgmTool | null = null;
  private currentToolMesh: MeshGeometryData | null = null;
  private currentKinematicsLinks: Array<[Vec3, Vec3]> | null = null;
  private executedCount: number | null = null;
  private lastHovered: SourceRef | null = null;

  private readonly selectHandlers = new Set<(source: SourceRef | null) => void>();
  private readonly selectFaceHandlers = new Set<(faceId: number | null) => void>();
  private readonly hoverHandlers = new Set<(source: SourceRef | null) => void>();
  private readonly cameraChangeHandlers = new Set<() => void>();

  // Pointer interaction state
  private dragMode: 'none' | 'orbit' | 'pan' = 'none';
  private lastPointer = { x: 0, y: 0 };
  private pointerDown = { x: 0, y: 0 };

  constructor(options?: NativeWebGpuRendererOptions) {
    this.theme = options?.theme ?? 'dark';
    const defaults = getDefaultViewerAppearance(this.theme);
    this.palette = options?.palette ?? defaults.palette;
    this.lighting = options?.lighting ?? defaults.lighting;
    this.lineStyle = options?.lineStyle ?? defaults.lineStyle;
    this.onBackendError = options?.onBackendError;
  }

  mount(container: HTMLElement): void {
    if (this.mounted) this.unmount();
    this.container = container;
    this.mounted = true;
    this.ready = false;

    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.touchAction = 'none';
    container.appendChild(canvas);
    this.canvas = canvas;

    this.attachPointerListeners(canvas);
    this.initGpuPromise = this.initGpu(canvas);
  }

  unmount(): void {
    this.mounted = false;
    this.ready = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.canvas) {
      this.detachPointerListeners(this.canvas);
      if (this.canvas.parentNode === this.container) {
        this.container?.removeChild(this.canvas);
      }
      this.canvas = null;
    }
    this.disposeGpuResources();
    this.device = null;
    this.context = null;
    this.container = null;
  }

  resize(width: number, height: number): void {
    if (!this.canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.max(1, Math.round(width * dpr));
    const ph = Math.max(1, Math.round(height * dpr));
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
      this.rebuildRenderTargets(pw, ph);
    }
    this.requestRender();
  }

  setScene(data: RenderSceneData): void {
    this.currentScene = data;
    if (this.ready) {
      this.uploadSceneLayers();
      this.uploadHighlight();
      this.requestRender();
    }
  }

  setMachineBounds(bounds: MachineBounds): void {
    this.currentBounds = bounds;
    if (this.ready) {
      this.uploadHelperLines();
      this.requestRender();
    }
  }

  setCoordinateSystem(cs: ViewerCoordinateSystem): void {
    this.currentCoordSys = cs;
    if (this.ready) {
      this.uploadHelperLines();
      this.requestRender();
    }
  }

  setDatumInfo(datum: ViewerDatumInfo): void {
    this.currentDatum = {
      workLabel: datum.workLabel,
      machineZeroInWork: { ...datum.machineZeroInWork },
      visible: datum.visible ?? true,
    };
    if (this.ready) {
      this.uploadHelperLines();
      this.requestRender();
    }
  }

  setAxesVisible(visible: boolean): void {
    this.axesVisible = visible;
    if (this.ready) {
      this.uploadHelperLines();
      this.requestRender();
    }
  }

  setToolPosition(pos: Vec3): void {
    this.currentToolPos = { ...pos };
    this.requestRender();
  }

  setToolAxis(axis: Vec3 | null): void {
    this.currentToolAxis = axis ? { ...axis } : { x: 0, y: 0, z: 1 };
    this.requestRender();
  }

  setHighlight(source: SourceRef | null): void {
    this.currentHighlight = source;
    if (this.ready) {
      this.uploadHighlight();
      this.requestRender();
    }
  }

  setTheme(theme: ViewerTheme, palette?: ViewerThemePalette): void {
    const nextPalette = palette ?? getDefaultViewerAppearance(theme).palette;
    if (this.theme === theme && this.palette === nextPalette) return;
    this.theme = theme;
    this.palette = nextPalette;
    if (this.ready) {
      this.uploadHelperLines();
      this.uploadStockMesh();
      this.uploadToolMesh();
      this.uploadKinematicsLinks();
      this.requestRender();
    }
  }

  setAppearance(appearance: Partial<ViewerAppearanceConfig>): void {
    if (appearance.palette) this.palette = appearance.palette;
    if (appearance.lighting) this.lighting = appearance.lighting;
    if (appearance.lineStyle) this.lineStyle = appearance.lineStyle;
    if (this.ready) {
      this.uploadHelperLines();
      this.uploadStockMesh();
      this.uploadToolMesh();
      this.uploadKinematicsLinks();
      this.requestRender();
    }
  }

  setStock(stock: IgmStock | null, mesh?: MeshGeometryData | null): void {
    this.currentStock = stock;
    this.currentStockMesh = mesh ?? null;
    if (this.ready) {
      this.uploadStockMesh();
      this.requestRender();
    }
  }

  setReferenceModel(
    mesh: MeshGeometryData | null,
    options?: ViewerReferenceModelOptions,
  ): void {
    const meshChanged = this.currentReferenceMesh !== mesh;
    this.currentReferenceMesh = mesh;
    this.referenceLinesOnly = options?.linesOnly === true;
    this.edgeLines = mesh ? options?.edgeLines : undefined;
    if (this.ready) this.syncEdgeBuffers();
    if (options?.opacity !== undefined) {
      this.currentReferenceOpacity = Math.max(0.05, Math.min(1, options.opacity));
    }
    const nextFaceId = this.referenceLinesOnly ? null : options?.selectedFaceId ?? null;
    const faceChanged = this.currentSelectedFaceId !== nextFaceId;
    this.currentSelectedFaceId = nextFaceId;
    if (this.ready) {
      if (meshChanged) {
        this.uploadReferenceMesh();
      }
      if (meshChanged || faceChanged) {
        this.uploadSelectedFaceMesh();
      }
      this.requestRender();
    }
  }

  setFixtureMesh(
    mesh: MeshGeometryData | null,
    options?: ViewerFixtureRenderOptions,
  ): void {
    const meshChanged = this.currentFixtureMesh !== mesh;
    const nextCollisionMesh = options?.collisionMesh ?? null;
    const collisionMeshChanged = this.currentFixtureCollisionMesh !== nextCollisionMesh;
    this.currentFixtureMesh = mesh;
    this.currentFixtureCollisionMesh = nextCollisionMesh;
    if (options?.opacity !== undefined) {
      this.currentFixtureOpacity = Math.max(0.1, Math.min(1, options.opacity));
    }
    this.currentFixtureHasCollision = Boolean(options?.hasCollision);
    if (this.ready) {
      if (meshChanged) {
        this.uploadFixtureMesh();
      }
      if (collisionMeshChanged) {
        this.uploadFixtureCollisionMesh();
      }
      this.requestRender();
    }
  }

  getGpuDevice(): unknown | Promise<unknown | null> | null {
    if (this.ready && this.device) return this.device;
    if (this.initGpuPromise) {
      return this.initGpuPromise.then(() => (this.ready ? this.device : null));
    }
    return null;
  }

  setSdfVolume(volume: SdfVolumeDescriptor | null): void {
    const hadVolume = this.currentSdfVolume !== null;
    this.currentSdfVolume = volume;
    this.rebuildRaymarchBindGroup();
    volume?.onBindSwapped?.();
    if (this.ready && hadVolume !== (volume !== null)) {
      this.uploadStockMesh();
    }
    this.requestRender();
  }

  setStockOpacity(opacity: number): void {
    this.currentStockOpacity = Math.max(0.1, Math.min(1, opacity));
    this.requestRender();
  }

  setStockColorByTool(enabled: boolean): void {
    if (this.stockColorByTool === enabled) return;
    this.stockColorByTool = enabled;
    this.requestRender();
  }

  setClipPlane(plane: ViewerClipPlane | null): void {
    this.currentClipPlane = plane ? { ...plane } : null;
    this.requestRender();
  }

  setTool(tool: IgmTool | null, mesh?: MeshGeometryData | null): void {
    this.currentTool = tool;
    this.currentToolMesh = mesh ?? null;
    if (this.ready) {
      this.uploadToolMesh();
      this.requestRender();
    }
  }

  setKinematicsLinks(segments: Array<[Vec3, Vec3]> | null): void {
    this.currentKinematicsLinks = segments;
    if (this.ready) {
      this.uploadKinematicsLinks();
      this.requestRender();
    }
  }

  setExecutedProgress(completedSegmentCount: number | null): void {
    this.executedCount = completedSegmentCount;
    // Zero-rebuild live progress: only updates the shader uniform on next frame!
    this.requestRender();
  }

  getCameraState(): CameraViewState | null {
    return {
      position: getOrbitCameraEye(this.camera),
      target: { ...this.camera.target },
    };
  }

  setCameraState(state: CameraViewState): void {
    const dx = state.position.x - state.target.x;
    const dy = state.position.y - state.target.y;
    const dz = state.position.z - state.target.z;
    const dist = Math.max(2, Math.hypot(dx, dy, dz));
    const polar = Math.max(0.01, Math.min(Math.PI - 0.02, Math.acos(Math.max(-1, Math.min(1, dz / dist)))));
    const azimuth = Math.atan2(dy, dx);
    this.camera.target = { ...state.target };
    this.camera.distance = dist;
    this.camera.polar = polar;
    this.camera.azimuth = azimuth;
    this.requestRender();
  }

  projectToScreen(pos: Vec3): ScreenPoint | null {
    if (!this.canvas) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const aspect = rect.width / rect.height;
    const { viewProj } = computeOrbitViewProj(this.camera, aspect);
    const workVP = mat4Multiply(
      viewProj,
      mat4Scale(this.currentCoordSys.xDir, this.currentCoordSys.yDir, this.currentCoordSys.zDir),
    );
    const pt = projectWorldToScreen(workVP, pos.x, pos.y, pos.z, rect.width, rect.height);
    if (!pt) return { x: 0, y: 0, visible: false };
    return {
      x: pt.x,
      y: pt.y,
      visible: pt.depth >= 0 && pt.depth <= 1,
    };
  }

  onCameraChange(handler: () => void): () => void {
    this.cameraChangeHandlers.add(handler);
    return () => this.cameraChangeHandlers.delete(handler);
  }

  onSelectFace(handler: (faceId: number | null) => void): () => void {
    this.selectFaceHandlers.add(handler);
    return () => this.selectFaceHandlers.delete(handler);
  }

  setCameraPreset(preset: CameraPreset): void {
    const b = this.getActiveBounds();
    const cx = (b.min.x + b.max.x) * 0.5 * this.currentCoordSys.xDir;
    const cy = (b.min.y + b.max.y) * 0.5 * this.currentCoordSys.yDir;
    const cz = (b.min.z + b.max.z) * 0.5 * this.currentCoordSys.zDir;
    const span = Math.max(
      b.max.x - b.min.x,
      b.max.y - b.min.y,
      b.max.z - b.min.z,
      40,
    );
    this.camera.target = { x: cx, y: cy, z: cz };
    this.camera.distance = span * 1.65;

    if (preset === 'top') {
      this.camera.azimuth = -Math.PI / 2;
      this.camera.polar = 0.01;
    } else if (preset === 'front') {
      this.camera.azimuth = -Math.PI / 2;
      this.camera.polar = Math.PI / 2 - 0.02;
    } else {
      // 'iso' & 'fit'
      this.camera.azimuth = -Math.PI * 0.28;
      this.camera.polar = Math.PI * 0.32;
    }
    this.requestRender();
  }

  onSelect(handler: (source: SourceRef | null) => void): () => void {
    this.selectHandlers.add(handler);
    return () => this.selectHandlers.delete(handler);
  }

  onHover(handler: (source: SourceRef | null) => void): () => void {
    this.hoverHandlers.add(handler);
    return () => this.hoverHandlers.delete(handler);
  }

  // --- GPU Initialization & Resource Management ---

  private async initGpu(canvas: HTMLCanvasElement): Promise<void> {
    try {
      const gpu = (navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown>; getPreferredCanvasFormat: () => string } }).gpu;
      if (!gpu) {
        throw new Error('WebGPU (navigator.gpu) is not available in this browser');
      }
      const adapter = (await gpu.requestAdapter()) as {
        limits?: { maxStorageBufferBindingSize?: number; maxBufferSize?: number };
        requestDevice: (desc?: unknown) => Promise<GpuDeviceLike>;
      } | null;
      if (!adapter) {
        throw new Error('No WebGPU adapter found');
      }
      const targetLimit = 256 * 1024 * 1024;
      const adapterStorage = adapter.limits?.maxStorageBufferBindingSize;
      const adapterBuffer = adapter.limits?.maxBufferSize;
      let device: GpuDeviceLike;
      if (adapterStorage && adapterStorage > 128 * 1024 * 1024) {
        try {
          device = await adapter.requestDevice({
            requiredLimits: {
              maxStorageBufferBindingSize: Math.min(adapterStorage, targetLimit),
              ...(adapterBuffer && adapterBuffer > 256 * 1024 * 1024
                ? { maxBufferSize: Math.min(adapterBuffer, targetLimit) }
                : {}),
            },
          });
        } catch {
          device = await adapter.requestDevice();
        }
      } else {
        device = await adapter.requestDevice();
      }
      if (!this.mounted || this.canvas !== canvas) {
        device.destroy?.();
        return;
      }

      const context = canvas.getContext('webgpu') as GpuContextLike;
      if (!context) {
        throw new Error('Could not acquire WebGPU canvas context');
      }

      this.device = device;
      device.addEventListener?.('uncapturederror', (ev: { error?: { message?: string } }) => {
        console.error('[native-webgpu] uncapturederror:', ev?.error?.message ?? ev);
      });
      this.context = context;
      this.format = gpu.getPreferredCanvasFormat();
      context.configure({
        device,
        format: this.format,
        alphaMode: 'premultiplied',
      });

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pw = Math.max(1, Math.round((this.container?.clientWidth || 640) * dpr));
      const ph = Math.max(1, Math.round((this.container?.clientHeight || 480) * dpr));
      canvas.width = pw;
      canvas.height = ph;
      this.rebuildRenderTargets(pw, ph);
      this.createPipelines(device);

      this.ready = true;
      this.uploadHelperLines();
      this.uploadSceneLayers();
      this.uploadHighlight();
      this.uploadStockMesh();
      this.uploadReferenceMesh();
      this.syncEdgeBuffers();
      this.uploadFixtureMesh();
      this.uploadFixtureCollisionMesh();
      this.uploadSelectedFaceMesh();
      this.uploadToolMesh();
      this.uploadKinematicsLinks();
      this.requestRender();
    } catch (err) {
      if (!this.mounted) return;
      this.onBackendError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private createPipelines(device: GpuDeviceLike): void {
    const blendAlpha = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };

    const lineMod = device.createShaderModule({ code: THICK_LINE_WGSL });
    this.linePipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: lineMod, entryPoint: 'vs_main' },
      fragment: {
        module: lineMod,
        entryPoint: 'fs_main',
        targets: [{ format: this.format, blend: blendAlpha }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: true, depthCompare: 'less-equal' },
      multisample: { count: MSAA_SAMPLES },
    });

    const meshMod = device.createShaderModule({ code: SHADED_MESH_WGSL });
    const meshVertexLayout = [
      {
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 1, offset: 12, format: 'float32x3' },
        ],
      },
    ];
    this.meshBindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    });
    const meshPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.meshBindGroupLayout],
    });
    this.meshPipelineOpaque = device.createRenderPipeline({
      layout: meshPipelineLayout,
      vertex: { module: meshMod, entryPoint: 'vs_main', buffers: meshVertexLayout },
      fragment: { module: meshMod, entryPoint: 'fs_main', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: true, depthCompare: 'less' },
      multisample: { count: MSAA_SAMPLES },
    });
    this.meshPipelineAlpha = device.createRenderPipeline({
      layout: meshPipelineLayout,
      vertex: { module: meshMod, entryPoint: 'vs_main', buffers: meshVertexLayout },
      fragment: {
        module: meshMod,
        entryPoint: 'fs_main',
        targets: [{ format: this.format, blend: blendAlpha }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'back' },
      depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: false, depthCompare: 'less' },
      multisample: { count: MSAA_SAMPLES },
    });

    this.referenceDepthPipeline = device.createRenderPipeline({
      layout: meshPipelineLayout,
      vertex: { module: meshMod, entryPoint: 'vs_main', buffers: meshVertexLayout },
      fragment: { module: meshMod, entryPoint: 'fs_stencil', targets: [{ format: this.format, writeMask: 0 }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: true, depthCompare: 'less' },
      multisample: { count: MSAA_SAMPLES },
    });
    const edgeMod = device.createShaderModule({ code: CAD_EDGE_WGSL });
    this.edgePipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: {
        module: edgeMod, entryPoint: 'vs_main',
        buffers: [{ ...meshVertexLayout[0], stepMode: 'instance' }],
      },
      fragment: { module: edgeMod, entryPoint: 'fs_main', targets: [{ format: this.format, blend: blendAlpha }] },
      primitive: { topology: 'triangle-strip' },
      depthStencil: {
        format: 'depth24plus-stencil8', depthWriteEnabled: true, depthCompare: 'less-equal',
        // Resolve coplanar strokes without pulling distant edges through the part.
        depthBias: -2, depthBiasSlopeScale: -1, depthBiasClamp: -0.00001,
      },
      multisample: { count: MSAA_SAMPLES },
    });

    const simpleMod = device.createShaderModule({ code: SIMPLE_LINE_WGSL });
    this.simpleLinePipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: {
        module: simpleMod,
        entryPoint: 'vs_main',
        buffers: [
          {
            arrayStride: 28,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              { shaderLocation: 1, offset: 12, format: 'float32x4' },
            ],
          },
        ],
      },
      fragment: {
        module: simpleMod,
        entryPoint: 'fs_main',
        targets: [{ format: this.format, blend: blendAlpha }],
      },
      primitive: { topology: 'line-list' },
      depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: false, depthCompare: 'less-equal' },
      multisample: { count: MSAA_SAMPLES },
    });

    this.helperUniformBuf = device.createBuffer({
      size: 64,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.helperBindGroup = device.createBindGroup({
      layout: this.simpleLinePipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.helperUniformBuf } }],
    });

    this.toolCrosshairUniformBuf = device.createBuffer({
      size: 64,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.toolCrosshairBindGroup = device.createBindGroup({
      layout: this.simpleLinePipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.toolCrosshairUniformBuf } }],
    });

    // Direct GPU Raymarching pipelines (Sparse 8×8×8 Brick-Grid storage buffers, shared layout)
    this.raymarchBindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: 'read-only-storage' } },
      ],
    });
    const raymarchPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.raymarchBindGroupLayout],
    });
    const raymarchMod = device.createShaderModule({
      label: 'RAYMARCH_SDF_WGSL',
      code: RAYMARCH_SDF_WGSL,
    });
    if (typeof raymarchMod.getCompilationInfo === 'function') {
      void raymarchMod.getCompilationInfo().then((info: { messages: Array<{ type: string; lineNum: number; message: string }> }) => {
        for (const msg of info.messages) {
          if (msg.type === 'error') {
            console.error(`[NativeWebGpuRenderer] RAYMARCH_SDF_WGSL line ${msg.lineNum}: ${msg.message}`);
          }
        }
      });
    }
    this.raymarchPipelineOpaque = device.createRenderPipeline({
      label: 'raymarchPipelineOpaque',
      layout: raymarchPipelineLayout,
      vertex: { module: raymarchMod, entryPoint: 'vs_main' },
      fragment: {
        module: raymarchMod,
        entryPoint: 'fs_main',
        targets: [{ format: this.format }],
      },
      primitive: { topology: 'triangle-list' },
      depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: true, depthCompare: 'less-equal' },
      multisample: { count: MSAA_SAMPLES },
    });
    this.raymarchPipelineAlpha = device.createRenderPipeline({
      label: 'raymarchPipelineAlpha',
      layout: raymarchPipelineLayout,
      vertex: { module: raymarchMod, entryPoint: 'vs_main' },
      fragment: {
        module: raymarchMod,
        entryPoint: 'fs_main',
        targets: [{ format: this.format, blend: blendAlpha }],
      },
      primitive: { topology: 'triangle-list' },
      depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: false, depthCompare: 'less-equal' },
      multisample: { count: MSAA_SAMPLES },
    });
    this.raymarchUniformBuf = device.createBuffer({
      size: 512,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.rebuildRaymarchBindGroup();

    // Stencil solid cross-section cap pipelines for triangle stock meshes (Tri-Dexel, Voxel, Heightmap)
    this.meshStencilPipeline = device.createRenderPipeline({
      layout: meshPipelineLayout,
      vertex: {
        module: meshMod,
        entryPoint: 'vs_main',
        buffers: [
          {
            arrayStride: 24,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              { shaderLocation: 1, offset: 12, format: 'float32x3' },
            ],
          },
        ],
      },
      fragment: {
        module: meshMod,
        entryPoint: 'fs_stencil',
        targets: [{ format: this.format, writeMask: 0 }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: {
        format: 'depth24plus-stencil8',
        depthWriteEnabled: false,
        depthCompare: 'always',
        stencilFront: { compare: 'always', passOp: 'decrement-wrap', failOp: 'keep', depthFailOp: 'keep' },
        stencilBack: { compare: 'always', passOp: 'increment-wrap', failOp: 'keep', depthFailOp: 'keep' },
      },
      multisample: { count: MSAA_SAMPLES },
    });

    this.clipCapBindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    });
    const clipCapPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.clipCapBindGroupLayout],
    });
    const capMod = device.createShaderModule({ code: CLIP_CAP_WGSL });
    this.clipCapPipeline = device.createRenderPipeline({
      layout: clipCapPipelineLayout,
      vertex: { module: capMod, entryPoint: 'vs_cap' },
      fragment: {
        module: capMod,
        entryPoint: 'fs_cap',
        targets: [{ format: this.format }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: {
        format: 'depth24plus-stencil8',
        depthWriteEnabled: true,
        depthCompare: 'less-equal',
        depthBias: -2,
        depthBiasSlopeScale: -1,
        stencilFront: { compare: 'not-equal', passOp: 'zero', failOp: 'zero', depthFailOp: 'zero' },
        stencilBack: { compare: 'not-equal', passOp: 'zero', failOp: 'zero', depthFailOp: 'zero' },
      },
      multisample: { count: MSAA_SAMPLES },
    });
    this.clipCapPipelineAlpha = device.createRenderPipeline({
      layout: clipCapPipelineLayout,
      vertex: { module: capMod, entryPoint: 'vs_cap' },
      fragment: {
        module: capMod,
        entryPoint: 'fs_cap',
        targets: [{ format: this.format, blend: blendAlpha }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: {
        format: 'depth24plus-stencil8',
        depthWriteEnabled: false,
        depthCompare: 'less-equal',
        depthBias: -2,
        depthBiasSlopeScale: -1,
        stencilFront: { compare: 'not-equal', passOp: 'zero', failOp: 'zero', depthFailOp: 'zero' },
        stencilBack: { compare: 'not-equal', passOp: 'zero', failOp: 'zero', depthFailOp: 'zero' },
      },
      multisample: { count: MSAA_SAMPLES },
    });
    this.clipCapUniformBuf = device.createBuffer({
      size: 208,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.clipCapBindGroup = device.createBindGroup({
      layout: this.clipCapBindGroupLayout,
      entries: [{ binding: 0, resource: { buffer: this.clipCapUniformBuf } }],
    });
  }

  private rebuildRaymarchBindGroup(): void {
    const sparse = this.currentSdfVolume?.sparse;
    if (
      !this.device ||
      !this.raymarchBindGroupLayout ||
      !this.raymarchUniformBuf ||
      !sparse?.indirectionBuffer ||
      !sparse?.brickPoolBuffer
    ) {
      this.raymarchBindGroup = null;
      return;
    }
    this.raymarchBindGroup = this.device.createBindGroup({
      layout: this.raymarchBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.raymarchUniformBuf } },
        { binding: 1, resource: { buffer: sparse.indirectionBuffer } },
        { binding: 2, resource: { buffer: sparse.brickPoolBuffer } },
      ],
    });
  }

  private encodeClipPlaneVec4(
    apply: boolean,
    space: 'work' | 'display' = 'work',
  ): [number, number, number, number] {
    if (!apply || !this.currentClipPlane) return [0, 0, 0, 0];
    const sign = this.currentClipPlane.flip ? -1 : 1;
    const pos = this.currentClipPlane.positionMm * sign;
    const sx = space === 'display' ? this.currentCoordSys.xDir : 1;
    const sy = space === 'display' ? this.currentCoordSys.yDir : 1;
    const sz = space === 'display' ? this.currentCoordSys.zDir : 1;
    if (this.currentClipPlane.axis === 'X') return [sign * sx, 0, 0, pos];
    if (this.currentClipPlane.axis === 'Y') return [0, sign * sy, 0, pos];
    return [0, 0, sign * sz, pos];
  }

  private writeRaymarchUniforms(
    workVP: Mat4,
    color: [number, number, number, number],
    eye: Vec3,
    metalness: number,
    roughness: number,
  ): void {
    if (!this.device || !this.raymarchUniformBuf || !this.currentSdfVolume) return;
    const vol = this.currentSdfVolume;
    const invWorkVP = mat4Invert(workVP);
    const key = this.lighting.keyLight;
    const fill = this.lighting.fillLight;
    const keyCol = hexToRgba(key.color, key.intensity);
    const fillCol = hexToRgba(fill.color, fill.intensity);

    const sparse = vol.sparse;
    if (!sparse) return;
    const rawBuf = new ArrayBuffer(512);
    const data = new Float32Array(rawBuf);
    const u32 = new Uint32Array(rawBuf);
    data.set(workVP, 0);
    data.set(invWorkVP, 16);
    data.set(color, 32);
    data[36] = eye.x * this.currentCoordSys.xDir;
    data[37] = eye.y * this.currentCoordSys.yDir;
    data[38] = eye.z * this.currentCoordSys.zDir;
    data[39] = 1;
    data[40] = metalness;
    data[41] = roughness;
    data[42] = this.lighting.ambient.intensity;
    data[43] = 0;
    data[44] = key.position[0];
    data[45] = key.position[1];
    data[46] = key.position[2];
    data[47] = 0;
    data.set(keyCol, 48);
    data[52] = fill.position[0];
    data[53] = fill.position[1];
    data[54] = fill.position[2];
    data[55] = 0;
    data.set(fillCol, 56);
    data[60] = vol.origin.x;
    data[61] = vol.origin.y;
    data[62] = vol.origin.z;
    data[63] = vol.voxelSize;
    u32[64] = sparse.volDims.x;
    u32[65] = sparse.volDims.y;
    u32[66] = sparse.volDims.z;
    u32[67] = vol.stockKind;
    u32[68] = sparse.gridDims.x;
    u32[69] = sparse.gridDims.y;
    u32[70] = sparse.gridDims.z;
    u32[71] = 0;
    data[72] = vol.stockMin.x;
    data[73] = vol.stockMin.y;
    data[74] = vol.stockMin.z;
    data[75] = this.stockColorByTool ? 1 : 0;
    data[76] = vol.stockMax.x;
    data[77] = vol.stockMax.y;
    data[78] = vol.stockMax.z;
    data[79] = 1 / Math.max(sparse.sdfScale, 1);
    data.set(this.encodeClipPlaneVec4(true), 80);
    data.set(hexToRgba(this.palette.stockCollision ?? 0xfa292e, 1), 84);
    for (let i = 0; i < 10; i++) {
      data.set(hexToRgba(VIEWER_TOOL_SLOT_PALETTE[i] ?? 0x38bdf8, 1), 88 + i * 4);
    }
    this.device.queue.writeBuffer(this.raymarchUniformBuf, 0, rawBuf);
  }

  private rebuildRenderTargets(width: number, height: number): void {
    if (!this.device) return;
    this.msaaColorTex?.destroy?.();
    this.depthTex?.destroy?.();
    this.texWidth = Math.max(1, width);
    this.texHeight = Math.max(1, height);
    this.msaaColorTex = this.device.createTexture({
      size: [this.texWidth, this.texHeight],
      sampleCount: MSAA_SAMPLES,
      format: this.format,
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    this.depthTex = this.device.createTexture({
      size: [this.texWidth, this.texHeight],
      sampleCount: MSAA_SAMPLES,
      format: 'depth24plus-stencil8',
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
  }

  private createSegmentLayerGpu(kind: MoveKind, positions: Float32Array): SegmentLayerGpu | null {
    const segCount = Math.floor(positions.length / 6);
    if (!this.device || !this.linePipeline || segCount <= 0) return null;

    // Pack into array<Segment> (8 floats = 32 bytes per segment: p0.xyz + pad, p1.xyz + pad)
    const packed = new Float32Array(segCount * 8);
    for (let i = 0; i < segCount; i++) {
      const s6 = i * 6;
      const d8 = i * 8;
      packed[d8 + 0] = positions[s6 + 0]!;
      packed[d8 + 1] = positions[s6 + 1]!;
      packed[d8 + 2] = positions[s6 + 2]!;
      packed[d8 + 4] = positions[s6 + 3]!;
      packed[d8 + 5] = positions[s6 + 4]!;
      packed[d8 + 6] = positions[s6 + 5]!;
    }

    const buffer = this.device.createBuffer({
      size: Math.max(32, packed.byteLength),
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, packed);

    const uniformBuffer = this.device.createBuffer({
      size: 128,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    const bindGroup = this.device.createBindGroup({
      layout: this.linePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer } },
      ],
    });

    return { kind, buffer, uniformBuffer, bindGroup, segmentCount: segCount };
  }

  private uploadSceneLayers(): void {
    for (const layer of this.sceneLayersGpu) {
      layer.buffer.destroy?.();
      layer.uniformBuffer.destroy?.();
    }
    this.sceneLayersGpu = [];
    if (!this.currentScene) return;

    for (const layer of this.currentScene.layers) {
      const gpu = this.createSegmentLayerGpu(layer.kind, layer.positions);
      if (gpu) this.sceneLayersGpu.push(gpu);
    }
  }

  private uploadHighlight(): void {
    if (this.highlightGpu) {
      this.highlightGpu.buffer.destroy?.();
      this.highlightGpu.uniformBuffer.destroy?.();
      this.highlightGpu = null;
    }
    if (!this.currentScene || !this.currentHighlight) return;

    const coords: number[] = [];
    for (const layer of this.currentScene.layers) {
      for (let i = 0; i < layer.segmentCount; i++) {
        if (sourceRefMatches(layer.sourceRefs[i] ?? null, this.currentHighlight)) {
          const s6 = i * 6;
          coords.push(
            layer.positions[s6]!,
            layer.positions[s6 + 1]!,
            layer.positions[s6 + 2]!,
            layer.positions[s6 + 3]!,
            layer.positions[s6 + 4]!,
            layer.positions[s6 + 5]!,
          );
        }
      }
    }
    if (coords.length >= 6) {
      this.highlightGpu = this.createSegmentLayerGpu('cut', new Float32Array(coords));
    }
  }

  private uploadMesh(mesh: MeshGeometryData): MeshGpu | null {
    if (!this.device || !this.meshBindGroupLayout || mesh.positions.length < 9) return null;
    const packed = packMeshVertices(mesh);
    const vertexBuffer = this.device.createBuffer({
      size: Math.max(24, packed.vertices.byteLength),
      usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.device.queue.writeBuffer(vertexBuffer, 0, packed.vertices);

    let indexBuffer: GpuBufferLike | null = null;
    let indexCount = 0;
    if (packed.indices && packed.indices.length > 0) {
      indexCount = packed.indices.length;
      const alignedSize = Math.ceil(packed.indices.byteLength / 4) * 4;
      indexBuffer = this.device.createBuffer({
        size: Math.max(4, alignedSize),
        usage: GPU_BUFFER_USAGE.INDEX | GPU_BUFFER_USAGE.COPY_DST,
      });
      this.device.queue.writeBuffer(indexBuffer, 0, packed.indices);
    }

    const uniformBuffer = this.device.createBuffer({
      size: 256,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    const bindGroup = this.device.createBindGroup({
      layout: this.meshBindGroupLayout,
      entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
    });

    return {
      vertexBuffer,
      indexBuffer,
      vertexCount: packed.vertexCount,
      indexCount,
      uniformBuffer,
      bindGroup,
    };
  }

  private uploadStockMesh(): void {
    if (this.stockMeshGpu) {
      this.stockMeshGpu.vertexBuffer.destroy?.();
      this.stockMeshGpu.indexBuffer?.destroy?.();
      this.stockMeshGpu.uniformBuffer.destroy?.();
      this.stockMeshGpu = null;
    }
    this.stockWireBuf?.destroy?.();
    this.stockWireBuf = null;
    this.stockWireCount = 0;

    if (this.currentStockMesh && this.meshBindGroupLayout) {
      this.stockIsTranslucent = false;
      this.stockMeshGpu = this.uploadMesh(this.currentStockMesh);
    } else if (this.currentStock && this.meshBindGroupLayout) {
      const preview = buildStockPreviewMesh(this.currentStock);
      if (preview) {
        this.stockIsTranslucent = true;
        this.stockMeshGpu = this.uploadMesh(preview);
      }
    }

    if (this.device && this.currentStock) {
      const wire = buildStockWireframeLines(
        this.currentStock,
        this.stockIsTranslucent && !this.currentSdfVolume,
        this.palette,
      );
      if (wire.vertexCount > 0) {
        const buf = this.device.createBuffer({
          size: Math.max(28, wire.vertices.byteLength),
          usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
        });
        this.device.queue.writeBuffer(buf, 0, wire.vertices);
        this.stockWireBuf = buf;
        this.stockWireCount = wire.vertexCount;
      }
    }
  }

  private syncEdgeBuffers(): void {
    for (const kind of ['normal', 'selected'] as const) {
      const positions = this.edgeLines?.[kind];
      const old = this.edgeBuffers.get(kind);
      if (old && old.positions === positions) continue;
      old?.vertices.destroy();
      old?.uniforms.destroy();
      this.edgeBuffers.delete(kind);
      if (!positions?.length || positions.length % 6 || !this.device || !this.edgePipeline) continue;
      const vertices = this.device.createBuffer({
        size: positions.byteLength, usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
      });
      this.device.queue.writeBuffer(vertices, 0, positions);
      const uniforms = this.device.createBuffer({
        size: 112, usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      });
      const group = this.device.createBindGroup({
        layout: this.edgePipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: uniforms } }],
      });
      this.edgeBuffers.set(kind, { positions, vertices, uniforms, group });
    }
  }

  private uploadReferenceMesh(): void {
    if (this.referenceMeshGpu) {
      this.referenceMeshGpu.vertexBuffer.destroy?.();
      this.referenceMeshGpu.indexBuffer?.destroy?.();
      this.referenceMeshGpu.uniformBuffer.destroy?.();
      this.referenceMeshGpu = null;
    }
    if (this.currentReferenceMesh && this.meshBindGroupLayout) {
      this.referenceMeshGpu = this.uploadMesh(this.currentReferenceMesh);
    }
  }

  private uploadFixtureMesh(): void {
    if (this.fixtureMeshGpu) {
      this.fixtureMeshGpu.vertexBuffer.destroy?.();
      this.fixtureMeshGpu.indexBuffer?.destroy?.();
      this.fixtureMeshGpu.uniformBuffer.destroy?.();
      this.fixtureMeshGpu = null;
    }
    if (this.currentFixtureMesh && this.meshBindGroupLayout) {
      this.fixtureMeshGpu = this.uploadMesh(this.currentFixtureMesh);
    }
  }

  private uploadFixtureCollisionMesh(): void {
    if (this.fixtureCollisionGpu) {
      this.fixtureCollisionGpu.vertexBuffer.destroy?.();
      this.fixtureCollisionGpu.indexBuffer?.destroy?.();
      this.fixtureCollisionGpu.uniformBuffer.destroy?.();
      this.fixtureCollisionGpu = null;
    }
    if (this.currentFixtureCollisionMesh && this.meshBindGroupLayout) {
      this.fixtureCollisionGpu = this.uploadMesh(this.currentFixtureCollisionMesh);
    }
  }

  private uploadSelectedFaceMesh(): void {
    if (this.selectedFaceGpu) {
      this.selectedFaceGpu.vertexBuffer.destroy?.();
      this.selectedFaceGpu.indexBuffer?.destroy?.();
      this.selectedFaceGpu.uniformBuffer.destroy?.();
      this.selectedFaceGpu = null;
    }
    const submesh = extractFaceSubmesh(this.currentReferenceMesh, this.currentSelectedFaceId);
    if (submesh && this.meshBindGroupLayout) {
      this.selectedFaceGpu = this.uploadMesh(submesh);
    }
  }

  private uploadToolMesh(): void {
    for (const part of this.toolPartsGpu) {
      part.gpu.vertexBuffer.destroy?.();
      part.gpu.indexBuffer?.destroy?.();
      part.gpu.uniformBuffer.destroy?.();
    }
    this.toolPartsGpu = [];
    this.toolCrosshairBuf?.destroy?.();
    this.toolCrosshairBuf = null;
    this.toolCrosshairCount = 0;

    if (!this.meshBindGroupLayout || !this.device) return;
    const parts = buildToolRenderParts(this.currentTool, this.currentToolMesh);
    for (const part of parts) {
      const gpu = this.uploadMesh(part.mesh);
      if (gpu) {
        this.toolPartsGpu.push({ gpu, role: part.role });
      }
    }

    const cross = buildToolCrosshairLines(this.palette);
    const buf = this.device.createBuffer({
      size: Math.max(28, cross.vertices.byteLength),
      usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.device.queue.writeBuffer(buf, 0, cross.vertices);
    this.toolCrosshairBuf = buf;
    this.toolCrosshairCount = cross.vertexCount;
  }

  private uploadHelperLines(): void {
    this.helperLinesBuf?.destroy?.();
    this.helperLinesBuf = null;
    this.helperLinesCount = 0;
    if (!this.device) return;
    const { vertices, vertexCount } = buildHelperLines(
      this.currentBounds,
      this.axesVisible,
      this.palette,
      this.currentDatum,
      this.currentCoordSys,
    );
    if (vertexCount <= 0) return;
    const buf = this.device.createBuffer({
      size: Math.max(28, vertices.byteLength),
      usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.device.queue.writeBuffer(buf, 0, vertices);
    this.helperLinesBuf = buf;
    this.helperLinesCount = vertexCount;
  }

  private uploadKinematicsLinks(): void {
    this.kinematicsLinksBuf?.destroy?.();
    this.kinematicsLinksBuf = null;
    this.kinematicsLinksCount = 0;
    const links = this.currentKinematicsLinks;
    if (!this.device || !links || links.length === 0) return;
    const col = hexToRgba(this.palette.stockTranslucent, 1);
    const vertices = new Float32Array(links.length * 14);
    for (let i = 0; i < links.length; i++) {
      const [a, b] = links[i]!;
      const o = i * 14;
      vertices[o + 0] = a.x;
      vertices[o + 1] = a.y;
      vertices[o + 2] = a.z;
      vertices[o + 3] = col[0];
      vertices[o + 4] = col[1];
      vertices[o + 5] = col[2];
      vertices[o + 6] = col[3];
      vertices[o + 7] = b.x;
      vertices[o + 8] = b.y;
      vertices[o + 9] = b.z;
      vertices[o + 10] = col[0];
      vertices[o + 11] = col[1];
      vertices[o + 12] = col[2];
      vertices[o + 13] = col[3];
    }
    const buf = this.device.createBuffer({
      size: Math.max(28, vertices.byteLength),
      usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.device.queue.writeBuffer(buf, 0, vertices);
    this.kinematicsLinksBuf = buf;
    this.kinematicsLinksCount = links.length * 2;
  }

  private disposeGpuResources(): void {
    for (const l of this.sceneLayersGpu) {
      l.buffer.destroy?.();
      l.uniformBuffer.destroy?.();
    }
    this.sceneLayersGpu = [];
    this.highlightGpu?.buffer.destroy?.();
    this.highlightGpu?.uniformBuffer.destroy?.();
    this.highlightGpu = null;
    this.stockMeshGpu?.vertexBuffer.destroy?.();
    this.stockMeshGpu?.indexBuffer?.destroy?.();
    this.stockMeshGpu?.uniformBuffer.destroy?.();
    this.stockMeshGpu = null;
    for (const edge of this.edgeBuffers.values()) {
      edge.vertices.destroy();
      edge.uniforms.destroy();
    }
    this.edgeBuffers.clear();
    this.referenceMeshGpu?.vertexBuffer.destroy?.();
    this.referenceMeshGpu?.indexBuffer?.destroy?.();
    this.referenceMeshGpu?.uniformBuffer.destroy?.();
    this.referenceMeshGpu = null;
    this.fixtureMeshGpu?.vertexBuffer.destroy?.();
    this.fixtureMeshGpu?.indexBuffer?.destroy?.();
    this.fixtureMeshGpu?.uniformBuffer.destroy?.();
    this.fixtureMeshGpu = null;
    this.fixtureCollisionGpu?.vertexBuffer.destroy?.();
    this.fixtureCollisionGpu?.indexBuffer?.destroy?.();
    this.fixtureCollisionGpu?.uniformBuffer.destroy?.();
    this.fixtureCollisionGpu = null;
    this.selectedFaceGpu?.vertexBuffer.destroy?.();
    this.selectedFaceGpu?.indexBuffer?.destroy?.();
    this.selectedFaceGpu?.uniformBuffer.destroy?.();
    this.selectedFaceGpu = null;
    this.raymarchUniformBuf?.destroy?.();
    this.raymarchUniformBuf = null;
    this.raymarchBindGroup = null;
    this.currentSdfVolume = null;
    this.clipCapUniformBuf?.destroy?.();
    this.clipCapUniformBuf = null;
    this.clipCapBindGroup = null;
    this.stockWireBuf?.destroy?.();
    this.stockWireBuf = null;
    this.stockWireCount = 0;
    for (const part of this.toolPartsGpu) {
      part.gpu.vertexBuffer.destroy?.();
      part.gpu.indexBuffer?.destroy?.();
      part.gpu.uniformBuffer.destroy?.();
    }
    this.toolPartsGpu = [];
    this.toolCrosshairBuf?.destroy?.();
    this.toolCrosshairBuf = null;
    this.toolCrosshairCount = 0;
    this.toolCrosshairUniformBuf?.destroy?.();
    this.toolCrosshairUniformBuf = null;
    this.toolCrosshairBindGroup = null;
    this.helperLinesBuf?.destroy?.();
    this.helperLinesBuf = null;
    this.helperUniformBuf?.destroy?.();
    this.helperUniformBuf = null;
    this.kinematicsLinksBuf?.destroy?.();
    this.kinematicsLinksBuf = null;
    this.kinematicsLinksCount = 0;
    this.msaaColorTex?.destroy?.();
    this.msaaColorTex = null;
    this.depthTex?.destroy?.();
    this.depthTex = null;
  }

  // --- Render Loop (On-Demand) ---

  private requestRender(): void {
    if (!this.mounted || !this.ready || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.renderFrame();
    });
  }

  private writeMeshUniforms(
    gpu: MeshGpu,
    viewProj: Mat4,
    model: Mat4,
    color: [number, number, number, number],
    eye: Vec3,
    metalness: number,
    roughness: number,
    applyClip = false,
  ): void {
    const keyCol = hexToRgba(this.lighting.keyLight.color, this.lighting.keyLight.intensity);
    const fillCol = hexToRgba(this.lighting.fillLight.color, this.lighting.fillLight.intensity);
    const data = new Float32Array(64);
    data.set(viewProj, 0);
    data.set(model, 16);
    data.set(color, 32);
    data[36] = eye.x;
    data[37] = eye.y;
    data[38] = eye.z;
    data[39] = 1;
    data[40] = metalness;
    data[41] = roughness;
    data[42] = this.lighting.ambient.intensity;
    data[43] = 0;
    data[44] = this.lighting.keyLight.position[0];
    data[45] = this.lighting.keyLight.position[1];
    data[46] = this.lighting.keyLight.position[2];
    data[47] = 0;
    data.set(keyCol, 48);
    data[52] = this.lighting.fillLight.position[0];
    data[53] = this.lighting.fillLight.position[1];
    data[54] = this.lighting.fillLight.position[2];
    data[55] = 0;
    data.set(fillCol, 56);
    data.set(this.encodeClipPlaneVec4(applyClip, 'display'), 60);
    this.device.queue.writeBuffer(gpu.uniformBuffer, 0, data);
  }

  private drawStencilClipCap(
    pass: {
      setPipeline: (p: GpuPipelineLike) => void;
      setBindGroup: (i: number, bg: GpuBindGroupLike) => void;
      setVertexBuffer: (i: number, b: GpuBufferLike) => void;
      setIndexBuffer: (b: GpuBufferLike, fmt: string) => void;
      setStencilReference: (ref: number) => void;
      draw: (count: number) => void;
      drawIndexed: (count: number) => void;
    },
    workVP: Mat4,
    stockColor: [number, number, number, number],
    eye: Vec3,
    metalness: number,
    roughness: number,
    opaque: boolean,
  ): void {
    const capPipeline = opaque ? this.clipCapPipeline : this.clipCapPipelineAlpha;
    if (
      !this.currentClipPlane ||
      !this.stockMeshGpu ||
      !this.meshStencilPipeline ||
      !capPipeline ||
      !this.clipCapUniformBuf ||
      !this.clipCapBindGroup
    ) {
      return;
    }

    // Pass A: Back-face increment / Front-face decrement into stencil buffer
    pass.setPipeline(this.meshStencilPipeline);
    pass.setBindGroup(0, this.stockMeshGpu.bindGroup);
    pass.setVertexBuffer(0, this.stockMeshGpu.vertexBuffer);
    if (this.stockMeshGpu.indexBuffer) {
      pass.setIndexBuffer(this.stockMeshGpu.indexBuffer, 'uint32');
      pass.drawIndexed(this.stockMeshGpu.indexCount);
    } else {
      pass.draw(this.stockMeshGpu.vertexCount);
    }

    // Pass B: Draw solid (or alpha-matched) hatched PBR cap quad wherever stencil != 0
    const clipVec = this.encodeClipPlaneVec4(true, 'work');
    const capData = new Float32Array(52);
    const keyCol = hexToRgba(this.lighting.keyLight.color, this.lighting.keyLight.intensity);
    const fillCol = hexToRgba(this.lighting.fillLight.color, this.lighting.fillLight.intensity);
    capData.set(workVP, 0);
    capData.set(stockColor, 16);
    capData[20] = eye.x * this.currentCoordSys.xDir;
    capData[21] = eye.y * this.currentCoordSys.yDir;
    capData[22] = eye.z * this.currentCoordSys.zDir;
    capData[23] = 1;
    capData[24] = metalness;
    capData[25] = roughness;
    capData[26] = this.lighting.ambient.intensity;
    capData[27] = 0;
    capData[28] = this.lighting.keyLight.position[0];
    capData[29] = this.lighting.keyLight.position[1];
    capData[30] = this.lighting.keyLight.position[2];
    capData[31] = 0;
    capData.set(keyCol, 32);
    capData[36] = this.lighting.fillLight.position[0];
    capData[37] = this.lighting.fillLight.position[1];
    capData[38] = this.lighting.fillLight.position[2];
    capData[39] = 0;
    capData.set(fillCol, 40);
    capData.set(clipVec, 44);
    const targetWorkX = this.camera.target.x * this.currentCoordSys.xDir;
    const targetWorkY = this.camera.target.y * this.currentCoordSys.yDir;
    const targetWorkZ = this.camera.target.z * this.currentCoordSys.zDir;
    capData[48] = this.currentClipPlane.axis === 'X' ? this.currentClipPlane.positionMm : targetWorkX;
    capData[49] = this.currentClipPlane.axis === 'Y' ? this.currentClipPlane.positionMm : targetWorkY;
    capData[50] = this.currentClipPlane.axis === 'Z' ? this.currentClipPlane.positionMm : targetWorkZ;
    capData[51] = Math.max(500, this.camera.distance * 4);
    this.device.queue.writeBuffer(this.clipCapUniformBuf, 0, capData);

    pass.setPipeline(capPipeline);
    pass.setBindGroup(0, this.clipCapBindGroup);
    pass.setStencilReference(0);
    pass.draw(6);
  }

  private renderFrame(): void {
    if (!this.mounted || !this.ready || !this.device || !this.context || !this.msaaColorTex || !this.depthTex) {
      return;
    }

    const themePal = this.palette;
    const bgCol = hexToRgba(themePal.background, 1);
    const cutCol = hexToRgba(themePal.cut, 1);
    const rapidCol = hexToRgba(themePal.rapid, this.lineStyle.rapidOpacity);
    const geomCol = hexToRgba(themePal.geometry, 1);
    const execCol = hexToRgba(themePal.executed, 1);
    const highlightCol = hexToRgba(themePal.highlight, 1);
    const stockSolidCol = hexToRgba(themePal.stockSolid, 1);
    const stockPreviewCol = hexToRgba(
      themePal.stockTranslucent,
      this.lighting.stockPreviewMaterial.opacity,
    );
    const toolCol = hexToRgba(themePal.tool, 1);
    const toolShankCol = hexToRgba(themePal.toolShank, 1);
    const toolLaserCol: [number, number, number, number] = [0.937, 0.267, 0.267, 0.6];

    const aspect = this.texWidth / Math.max(1, this.texHeight);
    const { viewProj, eye } = computeOrbitViewProj(this.camera, aspect);
    const workScale = mat4Scale(
      this.currentCoordSys.xDir,
      this.currentCoordSys.yDir,
      this.currentCoordSys.zDir,
    );
    const workVP = mat4Multiply(viewProj, workScale);

    // Helper lines uniform
    if (this.helperUniformBuf) {
      this.device.queue.writeBuffer(this.helperUniformBuf, 0, workVP);
    }

    const encoder = this.device.createCommandEncoder();
    const resolveView = this.context.getCurrentTexture().createView();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.msaaColorTex.createView(),
          resolveTarget: resolveView,
          clearValue: { r: bgCol[0], g: bgCol[1], b: bgCol[2], a: bgCol[3] },
          loadOp: 'clear',
          storeOp: 'discard',
        },
      ],
      depthStencilAttachment: {
        view: this.depthTex.createView(),
        depthClearValue: 1.0,
        depthLoadOp: 'clear',
        depthStoreOp: 'discard',
        stencilClearValue: 0,
        stencilLoadOp: 'clear',
        stencilStoreOp: 'discard',
      },
    });

    // 1. Grid + Machine Bounds + Z-up Axes
    if (this.simpleLinePipeline && this.helperLinesBuf && this.helperLinesCount > 0 && this.helperBindGroup) {
      pass.setPipeline(this.simpleLinePipeline);
      pass.setBindGroup(0, this.helperBindGroup);
      pass.setVertexBuffer(0, this.helperLinesBuf);
      pass.draw(this.helperLinesCount);
    }

    // 2. Opaque Stock (Direct GPU Raymarching SDF volume OR triangle mesh)
    const hasRaymarchVol = Boolean(this.currentSdfVolume && this.raymarchBindGroup);
    const stockBaseColor =
      this.stockIsTranslucent && !hasRaymarchVol ? stockPreviewCol : stockSolidCol;
    const stockMat =
      this.stockIsTranslucent && !hasRaymarchVol
        ? this.lighting.stockPreviewMaterial
        : this.lighting.stockSolidMaterial;
    const stockAlpha = this.currentStockOpacity ?? stockBaseColor[3];
    const stockDrawOpaque = stockAlpha >= 0.99;
    const stockColor: [number, number, number, number] = [
      stockBaseColor[0],
      stockBaseColor[1],
      stockBaseColor[2],
      stockAlpha,
    ];

    if (hasRaymarchVol && stockDrawOpaque && this.raymarchPipelineOpaque) {
      this.writeRaymarchUniforms(workVP, stockColor, eye, stockMat.metalness, stockMat.roughness);
      pass.setPipeline(this.raymarchPipelineOpaque);
      pass.setBindGroup(0, this.raymarchBindGroup);
      pass.draw(3);
    } else if (!hasRaymarchVol && this.stockMeshGpu && stockDrawOpaque && this.meshPipelineOpaque) {
      this.writeMeshUniforms(
        this.stockMeshGpu,
        viewProj,
        workScale,
        stockColor,
        eye,
        stockMat.metalness,
        stockMat.roughness,
        true,
      );
      pass.setPipeline(this.meshPipelineOpaque);
      pass.setBindGroup(0, this.stockMeshGpu.bindGroup);
      pass.setVertexBuffer(0, this.stockMeshGpu.vertexBuffer);
      if (this.stockMeshGpu.indexBuffer) {
        pass.setIndexBuffer(this.stockMeshGpu.indexBuffer, 'uint32');
        pass.drawIndexed(this.stockMeshGpu.indexCount);
      } else {
        pass.draw(this.stockMeshGpu.vertexCount);
      }

      // Solid CAD-hatched cross-section cap via GPU stencil buffer when a clip plane is active
      this.drawStencilClipCap(pass, workVP, stockColor, eye, stockMat.metalness, stockMat.roughness, true);
    }

    // 2b. Opaque Reference Part Model (if opacity >= 0.99)
    const refAlpha = this.currentReferenceOpacity;
    const refColor = hexToRgba(this.palette.referenceModel, refAlpha);
    const refPipeline = this.referenceLinesOnly ? this.referenceDepthPipeline : this.meshPipelineOpaque;
    const refWritesDepth = this.referenceLinesOnly || refAlpha >= 0.99;
    if (this.referenceMeshGpu && refWritesDepth && refPipeline) {
      this.writeMeshUniforms(
        this.referenceMeshGpu,
        viewProj,
        workScale,
        refColor,
        eye,
        0.25,
        0.45,
        true,
      );
      pass.setPipeline(refPipeline);
      pass.setBindGroup(0, this.referenceMeshGpu.bindGroup);
      pass.setVertexBuffer(0, this.referenceMeshGpu.vertexBuffer);
      if (this.referenceMeshGpu.indexBuffer) {
        pass.setIndexBuffer(this.referenceMeshGpu.indexBuffer, 'uint32');
        pass.drawIndexed(this.referenceMeshGpu.indexCount);
      } else {
        pass.draw(this.referenceMeshGpu.vertexCount);
      }
    }

    // 3. 3D Tool Marker (shared multi-part geometry: cutting tip + steel shank + crosshair)
    const toolOrigin: Vec3 = {
      x: this.currentToolPos.x * this.currentCoordSys.xDir,
      y: this.currentToolPos.y * this.currentCoordSys.yDir,
      z: this.currentToolPos.z * this.currentCoordSys.zDir,
    };
    const toolModel = mat4FromPositionAndZAxis(toolOrigin, this.currentToolAxis);

    if (this.toolPartsGpu.length > 0 && this.meshPipelineOpaque) {
      for (const { gpu, role } of this.toolPartsGpu) {
        if (role === 'laser') continue; // Drawn in translucent pass 5
        const partCol =
          role === 'holder'
            ? ([0.2, 0.25, 0.33, 1] as [number, number, number, number])
            : role === 'shank'
              ? toolShankCol
              : toolCol;
        const partMetal =
          role === 'holder'
            ? 0.78
            : role === 'shank'
              ? 0.65
              : this.lighting.toolMaterial.metalness;
        const partRough =
          role === 'holder'
            ? 0.32
            : role === 'shank'
              ? 0.35
              : this.lighting.toolMaterial.roughness;
        this.writeMeshUniforms(gpu, viewProj, toolModel, partCol, eye, partMetal, partRough);
        pass.setPipeline(this.meshPipelineOpaque);
        pass.setBindGroup(0, gpu.bindGroup);
        pass.setVertexBuffer(0, gpu.vertexBuffer);
        if (gpu.indexBuffer) {
          pass.setIndexBuffer(gpu.indexBuffer, 'uint32');
          pass.drawIndexed(gpu.indexCount);
        } else {
          pass.draw(gpu.vertexCount);
        }
      }
    }

    if (
      this.simpleLinePipeline &&
      this.toolCrosshairBuf &&
      this.toolCrosshairCount > 0 &&
      this.toolCrosshairUniformBuf &&
      this.toolCrosshairBindGroup
    ) {
      const toolVP = mat4Multiply(viewProj, toolModel);
      this.device.queue.writeBuffer(this.toolCrosshairUniformBuf, 0, toolVP);
      pass.setPipeline(this.simpleLinePipeline);
      pass.setBindGroup(0, this.toolCrosshairBindGroup);
      pass.setVertexBuffer(0, this.toolCrosshairBuf);
      pass.draw(this.toolCrosshairCount);
    }

    // 4. Crisp Anti-Aliased Toolpath Lines (matching shared VIEWER_THEME_PALETTES & VIEWER_LINE_STYLE)
    if (this.linePipeline) {
      pass.setPipeline(this.linePipeline);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      let remainingExecuted = this.executedCount ?? 0;

      for (const layer of this.sceneLayersGpu) {
        const isMoveLayer = layer.kind === 'cut' || layer.kind === 'rapid';
        const color =
          layer.kind === 'rapid'
            ? rapidCol
            : layer.kind === 'geometry'
              ? geomCol
              : cutCol;
        const widthPx =
          (layer.kind === 'rapid'
            ? this.lineStyle.rapidWidthPx
            : layer.kind === 'geometry'
              ? this.lineStyle.geometryWidthPx
              : this.lineStyle.cutWidthPx) * dpr;
        const dashPx = layer.kind === 'rapid' ? this.lineStyle.rapidDashPx * dpr : 0;

        // Only cut layers change color to executed green; rapids stay amber and geometry stays purple
        const useExecuted = this.executedCount !== null && layer.kind === 'cut' ? 1 : 0;
        const layerExec = isMoveLayer
          ? Math.max(0, Math.min(layer.segmentCount, remainingExecuted))
          : 0;
        if (isMoveLayer) {
          remainingExecuted = Math.max(0, remainingExecuted - layer.segmentCount);
        }

        const uData = new Float32Array(32);
        uData.set(workVP, 0);
        uData.set(color, 16);
        uData.set(execCol, 20);
        uData[24] = this.texWidth;
        uData[25] = this.texHeight;
        uData[26] = widthPx;
        uData[27] = dashPx;
        uData[28] = layerExec;
        uData[29] = useExecuted;
        this.device.queue.writeBuffer(layer.uniformBuffer, 0, uData);

        pass.setBindGroup(0, layer.bindGroup);
        pass.draw(6, layer.segmentCount);
      }

      // Highlighted selected line
      if (this.highlightGpu) {
        const uData = new Float32Array(32);
        uData.set(workVP, 0);
        uData.set(highlightCol, 16);
        uData.set(highlightCol, 20);
        uData[24] = this.texWidth;
        uData[25] = this.texHeight;
        uData[26] = this.lineStyle.highlightWidthPx * dpr;
        uData[27] = 0;
        uData[28] = 0;
        uData[29] = 0;
        this.device.queue.writeBuffer(this.highlightGpu.uniformBuffer, 0, uData);

        pass.setBindGroup(0, this.highlightGpu.bindGroup);
        pass.draw(6, this.highlightGpu.segmentCount);
      }
    }

    // 5. Translucent Meshes (preview/semi-transparent Stock & Laser beam cone)
    if (this.meshPipelineAlpha) {
      for (const { gpu, role } of this.toolPartsGpu) {
        if (role !== 'laser') continue;
        this.writeMeshUniforms(gpu, viewProj, toolModel, toolLaserCol, eye, 0.1, 0.2);
        pass.setPipeline(this.meshPipelineAlpha);
        pass.setBindGroup(0, gpu.bindGroup);
        pass.setVertexBuffer(0, gpu.vertexBuffer);
        if (gpu.indexBuffer) {
          pass.setIndexBuffer(gpu.indexBuffer, 'uint32');
          pass.drawIndexed(gpu.indexCount);
        } else {
          pass.draw(gpu.vertexCount);
        }
      }
    }
    if (hasRaymarchVol && !stockDrawOpaque && this.raymarchPipelineAlpha) {
      this.writeRaymarchUniforms(workVP, stockColor, eye, stockMat.metalness, stockMat.roughness);
      pass.setPipeline(this.raymarchPipelineAlpha);
      pass.setBindGroup(0, this.raymarchBindGroup);
      pass.draw(3);
    } else if (!hasRaymarchVol && this.stockMeshGpu && !stockDrawOpaque && this.meshPipelineAlpha) {
      this.writeMeshUniforms(
        this.stockMeshGpu,
        viewProj,
        workScale,
        stockColor,
        eye,
        stockMat.metalness,
        stockMat.roughness,
        true,
      );
      pass.setPipeline(this.meshPipelineAlpha);
      pass.setBindGroup(0, this.stockMeshGpu.bindGroup);
      pass.setVertexBuffer(0, this.stockMeshGpu.vertexBuffer);
      if (this.stockMeshGpu.indexBuffer) {
        pass.setIndexBuffer(this.stockMeshGpu.indexBuffer, 'uint32');
        pass.drawIndexed(this.stockMeshGpu.indexCount);
      } else {
        pass.draw(this.stockMeshGpu.vertexCount);
      }

      // Translucent CAD-hatched cross-section cap matching stock opacity
      this.drawStencilClipCap(pass, workVP, stockColor, eye, stockMat.metalness, stockMat.roughness, false);
    }

    // 5b. Translucent Reference Part Model (e.g. imported .stl / .step alongside Cut Sim)
    if (this.referenceMeshGpu && !refWritesDepth && this.meshPipelineAlpha) {
      this.writeMeshUniforms(
        this.referenceMeshGpu,
        viewProj,
        workScale,
        refColor,
        eye,
        0.25,
        0.45,
        true,
      );
      pass.setPipeline(this.meshPipelineAlpha);
      pass.setBindGroup(0, this.referenceMeshGpu.bindGroup);
      pass.setVertexBuffer(0, this.referenceMeshGpu.vertexBuffer);
      if (this.referenceMeshGpu.indexBuffer) {
        pass.setIndexBuffer(this.referenceMeshGpu.indexBuffer, 'uint32');
        pass.drawIndexed(this.referenceMeshGpu.indexCount);
      } else {
        pass.draw(this.referenceMeshGpu.vertexCount);
      }
    }

    // 5d. Workholding Fixture Mesh (e.g. parametric machine vise)
    if (this.fixtureMeshGpu && this.meshPipelineAlpha) {
      // Keep the vise steel-grey when localized collision zones are available; only tint the whole
      // fixture red as a legacy fallback when `hasCollision` is set without `collisionMesh`.
      const fxCol: [number, number, number, number] =
        this.currentFixtureHasCollision && !this.fixtureCollisionGpu
          ? [0.86, 0.16, 0.16, Math.min(0.92, this.currentFixtureOpacity)]
          : [0.28, 0.33, 0.41, this.currentFixtureOpacity];
      this.writeMeshUniforms(
        this.fixtureMeshGpu,
        viewProj,
        workScale,
        fxCol,
        eye,
        0.45,
        0.55,
      );
      pass.setPipeline(this.meshPipelineAlpha);
      pass.setBindGroup(0, this.fixtureMeshGpu.bindGroup);
      pass.setVertexBuffer(0, this.fixtureMeshGpu.vertexBuffer);
      if (this.fixtureMeshGpu.indexBuffer) {
        pass.setIndexBuffer(this.fixtureMeshGpu.indexBuffer, 'uint32');
        pass.drawIndexed(this.fixtureMeshGpu.indexCount);
      } else {
        pass.draw(this.fixtureMeshGpu.vertexCount);
      }
    }

    // 5e. Localized Fixture Collision Impact Zones (exact clipped red gouges on hit jaws/base)
    if (this.fixtureCollisionGpu && this.meshPipelineAlpha) {
      const colRgba = hexToRgba(this.palette.stockCollision ?? 0xfa292e, 0.94);
      this.writeMeshUniforms(
        this.fixtureCollisionGpu,
        viewProj,
        workScale,
        colRgba,
        eye,
        0.15,
        0.38,
      );
      pass.setPipeline(this.meshPipelineAlpha);
      pass.setBindGroup(0, this.fixtureCollisionGpu.bindGroup);
      pass.setVertexBuffer(0, this.fixtureCollisionGpu.vertexBuffer);
      if (this.fixtureCollisionGpu.indexBuffer) {
        pass.setIndexBuffer(this.fixtureCollisionGpu.indexBuffer, 'uint32');
        pass.drawIndexed(this.fixtureCollisionGpu.indexCount);
      } else {
        pass.draw(this.fixtureCollisionGpu.vertexCount);
      }
    }

    // 5c. Selected B-Rep Reference Face Highlight
    if (this.selectedFaceGpu && this.meshPipelineAlpha) {
      const selCol = hexToRgba(this.palette.highlight, 0.72);
      this.writeMeshUniforms(
        this.selectedFaceGpu,
        viewProj,
        workScale,
        selCol,
        eye,
        0.15,
        0.35,
        true,
      );
      pass.setPipeline(this.meshPipelineAlpha);
      pass.setBindGroup(0, this.selectedFaceGpu.bindGroup);
      pass.setVertexBuffer(0, this.selectedFaceGpu.vertexBuffer);
      pass.draw(this.selectedFaceGpu.vertexCount);
    }

    // 6. Stock Wireframe Outline & Kinematics Links
    if (this.simpleLinePipeline && this.helperBindGroup) {
      if (this.stockWireBuf && this.stockWireCount > 0) {
        pass.setPipeline(this.simpleLinePipeline);
        pass.setBindGroup(0, this.helperBindGroup);
        pass.setVertexBuffer(0, this.stockWireBuf);
        pass.draw(this.stockWireCount);
      }
      if (this.kinematicsLinksBuf && this.kinematicsLinksCount > 0) {
        pass.setPipeline(this.simpleLinePipeline);
        pass.setBindGroup(0, this.helperBindGroup);
        pass.setVertexBuffer(0, this.kinematicsLinksBuf);
        pass.draw(this.kinematicsLinksCount);
      }
    }

    // Translucent faces blend without writing depth. Restore their clipped
    // depth only after scene compositing, so hidden contours stay hidden.
    const ref = this.referenceMeshGpu;
    if (ref && this.edgeBuffers.size && this.edgePipeline) {
      if (!refWritesDepth && this.referenceDepthPipeline) {
        pass.setPipeline(this.referenceDepthPipeline);
        pass.setBindGroup(0, ref.bindGroup);
        pass.setVertexBuffer(0, ref.vertexBuffer);
        if (ref.indexBuffer) {
          pass.setIndexBuffer(ref.indexBuffer, 'uint32');
          pass.drawIndexed(ref.indexCount);
        } else {
          pass.draw(ref.vertexCount);
        }
      }
      pass.setPipeline(this.edgePipeline);
      const data = new Float32Array(28);
      data.set(workVP);
      data.set(this.encodeClipPlaneVec4(true), 16);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      for (const kind of ['normal', 'selected'] as const) {
        const edge = this.edgeBuffers.get(kind);
        if (!edge) continue;
        const stroke = this.referenceLinesOnly ? themePal.geometry : themePal.cadEdge;
        data.set(hexToRgba(kind === 'selected' ? themePal.highlight : stroke, refAlpha), 20);
        data.set([this.texWidth, this.texHeight, CAD_EDGE_WIDTH_PX[kind] * dpr], 24);
        this.device.queue.writeBuffer(edge.uniforms, 0, data);
        pass.setBindGroup(0, edge.group);
        pass.setVertexBuffer(0, edge.vertices);
        pass.draw(4, edge.positions.length / 6);
      }
    }
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    for (const h of this.cameraChangeHandlers) {
      h();
    }
  }

  // --- Camera Controls & Screen-Space Picking ---

  private getActiveBounds(): { min: Vec3; max: Vec3 } {
    if (this.currentScene && this.currentScene.totalSegments > 0) {
      return this.currentScene.bounds;
    }
    if (this.currentBounds) {
      return {
        min: { x: this.currentBounds.minX, y: this.currentBounds.minY, z: this.currentBounds.minZ },
        max: { x: this.currentBounds.maxX, y: this.currentBounds.maxY, z: this.currentBounds.maxZ },
      };
    }
    return { min: { x: -50, y: -50, z: -20 }, max: { x: 50, y: 50, z: 20 } };
  }

  private pickSourceAt(clientX: number, clientY: number): SourceRef | null {
    if (!this.canvas || !this.currentScene || this.currentScene.totalSegments === 0) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const aspect = rect.width / rect.height;
    const { viewProj } = computeOrbitViewProj(this.camera, aspect);
    const workVP = mat4Multiply(
      viewProj,
      mat4Scale(this.currentCoordSys.xDir, this.currentCoordSys.yDir, this.currentCoordSys.zDir),
    );

    const maxDistSq = 9 * 9;
    let bestDistSq = maxDistSq;
    let bestDepth = Infinity;
    let bestRef: SourceRef | null = null;

    for (const layer of this.currentScene.layers) {
      const pos = layer.positions;
      for (let i = 0; i < layer.segmentCount; i++) {
        const ref = layer.sourceRefs[i];
        if (!ref) continue;
        const s6 = i * 6;
        const a = projectWorldToScreen(workVP, pos[s6]!, pos[s6 + 1]!, pos[s6 + 2]!, rect.width, rect.height);
        const b = projectWorldToScreen(workVP, pos[s6 + 3]!, pos[s6 + 4]!, pos[s6 + 5]!, rect.width, rect.height);
        if (!a || !b) continue;
        const { distSq, t } = distSqPointToSegment2D(px, py, a.x, a.y, b.x, b.y);
        if (distSq < bestDistSq) {
          const depth = a.depth + (b.depth - a.depth) * t;
          if (distSq < bestDistSq * 0.7 || depth < bestDepth) {
            bestDistSq = distSq;
            bestDepth = depth;
            bestRef = ref;
          }
        }
      }
    }
    return bestRef;
  }

  private handlePointerDown = (e: PointerEvent): void => {
    this.canvas?.setPointerCapture?.(e.pointerId);
    this.pointerDown = { x: e.clientX, y: e.clientY };
    this.lastPointer = { x: e.clientX, y: e.clientY };
    this.dragMode = e.button === 2 || e.button === 1 || e.shiftKey ? 'pan' : 'orbit';
  };

  private handlePointerMove = (e: PointerEvent): void => {
    if (this.dragMode === 'none') {
      if (this.hoverHandlers.size > 0) {
        const hovered = this.pickSourceAt(e.clientX, e.clientY);
        if (!sourceRefMatches(hovered, this.lastHovered) && (hovered !== null || this.lastHovered !== null)) {
          this.lastHovered = hovered;
          for (const h of this.hoverHandlers) h(hovered);
        }
      }
      return;
    }

    const dx = e.clientX - this.lastPointer.x;
    const dy = e.clientY - this.lastPointer.y;
    this.lastPointer = { x: e.clientX, y: e.clientY };

    if (this.dragMode === 'orbit') {
      this.camera.azimuth -= dx * 0.007;
      this.camera.polar = Math.max(0.01, Math.min(Math.PI - 0.02, this.camera.polar - dy * 0.007));
    } else if (this.dragMode === 'pan') {
      const scale = this.camera.distance * 0.0014;
      const rightX = -Math.sin(this.camera.azimuth);
      const rightY = Math.cos(this.camera.azimuth);
      // Camera screen-space up vector: right × look
      const upX = -Math.cos(this.camera.azimuth) * Math.cos(this.camera.polar);
      const upY = -Math.sin(this.camera.azimuth) * Math.cos(this.camera.polar);
      const upZ = Math.sin(this.camera.polar);
      this.camera.target.x += (-rightX * dx + upX * dy) * scale;
      this.camera.target.y += (-rightY * dx + upY * dy) * scale;
      this.camera.target.z += upZ * dy * scale;
    }
    this.requestRender();
  };

  private pickFaceAt(clientX: number, clientY: number): number | null {
    if (!this.canvas || !this.currentReferenceMesh?.faceIds) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
    const aspect = rect.width / rect.height;
    const { viewProj } = computeOrbitViewProj(this.camera, aspect);
    const workVP = mat4Multiply(
      viewProj,
      mat4Scale(this.currentCoordSys.xDir, this.currentCoordSys.yDir, this.currentCoordSys.zDir),
    );
    const invWorkVP = mat4Invert(workVP);
    if (!invWorkVP) return null;

    const unproject = (x: number, y: number, z: number): Vec3 | null => {
      const w = invWorkVP[3]! * x + invWorkVP[7]! * y + invWorkVP[11]! * z + invWorkVP[15]!;
      if (Math.abs(w) < 1e-8) return null;
      return {
        x: (invWorkVP[0]! * x + invWorkVP[4]! * y + invWorkVP[8]! * z + invWorkVP[12]!) / w,
        y: (invWorkVP[1]! * x + invWorkVP[5]! * y + invWorkVP[9]! * z + invWorkVP[13]!) / w,
        z: (invWorkVP[2]! * x + invWorkVP[6]! * y + invWorkVP[10]! * z + invWorkVP[14]!) / w,
      };
    };

    const nearPt = unproject(ndcX, ndcY, 0);
    const farPt = unproject(ndcX, ndcY, 1);
    if (!nearPt || !farPt) return null;
    const dx = farPt.x - nearPt.x;
    const dy = farPt.y - nearPt.y;
    const dz = farPt.z - nearPt.z;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-8) return null;
    const hit = pickReferenceMeshFace(this.currentReferenceMesh, nearPt, {
      x: dx / len,
      y: dy / len,
      z: dz / len,
    });
    return hit ? hit.faceId : null;
  }

  private handlePointerUp = (e: PointerEvent): void => {
    const moved = Math.hypot(e.clientX - this.pointerDown.x, e.clientY - this.pointerDown.y);
    this.dragMode = 'none';
    if (moved < 5 && e.button === 0) {
      if (this.selectFaceHandlers.size > 0 && this.currentReferenceMesh?.faceIds) {
        const pickedFace = this.pickFaceAt(e.clientX, e.clientY);
        for (const h of this.selectFaceHandlers) h(pickedFace);
      }
      if (this.selectHandlers.size > 0) {
        const picked = this.pickSourceAt(e.clientX, e.clientY);
        for (const h of this.selectHandlers) h(picked);
      }
    }
  };

  private handleWheel = (e: WheelEvent): void => {
    e.preventDefault();
    // Normalize pixel / line / page wheel deltas (smooth on Mac trackpads & discrete mouse wheels)
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;
    else if (e.deltaMode === 2) dy *= 400;
    // Clamp extreme spikes and apply exponential proportional zoom matching OrbitControls feel
    const clamped = Math.max(-240, Math.min(240, dy));
    const factor = Math.pow(0.95, -clamped / 100);
    this.camera.distance = Math.max(2, Math.min(20000, this.camera.distance * factor));
    this.requestRender();
  };

  private handleContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private attachPointerListeners(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointerdown', this.handlePointerDown);
    canvas.addEventListener('pointermove', this.handlePointerMove);
    canvas.addEventListener('pointerup', this.handlePointerUp);
    canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    canvas.addEventListener('contextmenu', this.handleContextMenu);
  }

  private detachPointerListeners(canvas: HTMLCanvasElement): void {
    canvas.removeEventListener('pointerdown', this.handlePointerDown);
    canvas.removeEventListener('pointermove', this.handlePointerMove);
    canvas.removeEventListener('pointerup', this.handlePointerUp);
    canvas.removeEventListener('wheel', this.handleWheel);
    canvas.removeEventListener('contextmenu', this.handleContextMenu);
  }
}
