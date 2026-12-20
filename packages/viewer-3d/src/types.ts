import type {
  IgmDocument,
  IgmFixture,
  IgmStock,
  IgmTool,
  IgmToolHolder,
  IgmToolHolderSegment,
  IgmToolType,
  IgmViseFixture,
  MoveKind,
  SourceRef,
} from '@kmxcnc/igm';
import type {
  ViewerAppearanceConfig,
  ViewerLightingConfig,
  ViewerLineStyle,
  ViewerThemePalette,
} from './theme';

export type {
  IgmFixture,
  IgmStock,
  IgmTool,
  IgmToolHolder,
  IgmToolHolderSegment,
  IgmToolType,
  IgmViseFixture,
  MoveKind,
  SourceRef,
};
export { sourceRefEquals } from '@kmxcnc/igm';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface MachineBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface ViewerCoordinateSystem {
  /** +1 = +X right, -1 = +X left */
  xDir: 1 | -1;
  /** +1 = +Y back/away, -1 = +Y front/toward */
  yDir: 1 | -1;
  /** +1 = +Z up, -1 = +Z down */
  zDir: 1 | -1;
  /** Primary working plane: XY for mill/laser, XZ for lathe */
  primaryPlane: 'XY' | 'XZ';
}

export interface ViewerDatumInfo {
  /** Active work coordinate system label (e.g. "G54", "G55") */
  workLabel: string;
  /** Machine Zero (G53) position expressed in active Work coordinates (workPos - machinePos) */
  machineZeroInWork: Vec3;
  /** Whether to show datum markers (default: true) */
  visible?: boolean;
}

export interface MeshGeometryData {
  positions: Float32Array;
  normals: Float32Array;
  /** Optional triangle vertex indices for compact indexed BufferGeometry. */
  indices?: Uint32Array;
  /**
   * Optional per-triangle B-Rep face ID (`faceIds.length === triangleCount`)
   * for future 3D face picking on STEP / B-Rep models.
   */
  faceIds?: Uint32Array;
}

export interface RenderLayerBuffer {
  layerId: string;
  kind: MoveKind;
  /** Packed line-segment vertex pairs: [x1, y1, z1, x2, y2, z2, ...] */
  positions: Float32Array;
  /** Number of line segments in this buffer (positions.length / 6) */
  segmentCount: number;
  /** Parallel index mapping segment index -> SourceRef (or null) */
  sourceRefs: (SourceRef | null)[];
}

export interface RenderSceneData {
  layers: RenderLayerBuffer[];
  bounds: { min: Vec3; max: Vec3 };
  totalSegments: number;
}

export type CameraPreset = 'top' | 'front' | 'iso' | 'fit';

export interface CameraViewState {
  position: Vec3;
  target: Vec3;
}

/** 2D CSS pixel projection of a 3D work-coordinate point inside the viewer container. */
export interface ScreenPoint {
  x: number;
  y: number;
  visible: boolean;
}

export type ViewerTheme = 'dark' | 'light';

export interface RotaryAxisAOptions {
  enabled: boolean;
  radiusMm: number;
}

export interface TessellateOptions {
  /** Maximum chord error in mm when tessellating arcs and rotary moves (default: 0.015) */
  arcToleranceMm?: number;
  /** Optional 4th-axis cylindrical projection around the X axis */
  rotaryAxisA?: RotaryAxisAOptions;
}

export interface ToolpathRendererOptions {
  theme?: ViewerTheme;
  /** Host-injected color palette (defaults to `VIEWER_THEME_PALETTES[theme]`). */
  palette?: ViewerThemePalette;
  /** Host-injected workshop lighting & PBR material parameters. */
  lighting?: ViewerLightingConfig;
  /** Host-injected toolpath line style. */
  lineStyle?: ViewerLineStyle;
  antialias?: boolean;
  /** Optional callback invoked if async GPU/backend initialization fails. */
  onBackendError?: (err: Error) => void;
}

export interface ViewerClipPlane {
  axis: 'X' | 'Y' | 'Z';
  /** Cut plane coordinate in work coordinates (mm). */
  positionMm: number;
  /** When false (default), clips away coordinates `> positionMm`; when true, clips away `< positionMm`. */
  flip?: boolean;
}

export interface ViewerReferenceModelOptions {
  /** Surface opacity in `[0, 1]` (default `0.45`). */
  opacity?: number;
  /** Optional highlighted B-Rep face ID when `mesh.faceIds` is present. */
  selectedFaceId?: number | null;
}

export interface ViewerFixtureRenderOptions {
  /** Surface opacity in `[0, 1]` (default `0.82`). */
  opacity?: number;
  /** Highlights the fixture in warning red when a tool/holder crash is detected (fallback when `collisionMesh` is omitted). */
  hasCollision?: boolean;
  /** Optional localized red impact-zone mesh showing exact tool/holder contact on fixture solids. */
  collisionMesh?: MeshGeometryData | null;
}

export interface ToolpathRenderer {
  mount(container: HTMLElement): void;
  unmount(): void;
  resize(width: number, height: number): void;
  setScene(data: RenderSceneData): void;
  setMachineBounds(bounds: MachineBounds): void;
  setCoordinateSystem?(cs: ViewerCoordinateSystem): void;
  setDatumInfo?(datum: ViewerDatumInfo): void;
  setAxesVisible?(visible: boolean): void;
  setToolPosition(pos: Vec3): void;
  setHighlight(source: SourceRef | null): void;
  setCameraPreset(preset: CameraPreset): void;
  getCameraState?(): CameraViewState | null;
  setCameraState?(state: CameraViewState): void;
  /** Projects a 3D work-coordinate point into 2D CSS pixel coordinates inside the renderer container. */
  projectToScreen?(pos: Vec3): ScreenPoint | null;
  /** Subscribes to camera/frame updates so the host can position shared 2D screen overlays. */
  onCameraChange?(handler: () => void): () => void;
  setTheme?(theme: ViewerTheme, palette?: ViewerThemePalette): void;
  setAppearance?(appearance: Partial<ViewerAppearanceConfig>): void;
  setStock?(stock: IgmStock | null, mesh?: MeshGeometryData | null): void;
  /**
   * Optional 3D reference part model (e.g. imported `.stl` or `.step` solid) rendered
   * simultaneously alongside the active Cut Sim stock.
   */
  setReferenceModel?(
    mesh: MeshGeometryData | null,
    options?: ViewerReferenceModelOptions,
  ): void;
  /** Optional workholding fixture mesh (e.g. parametric machine vise) rendered alongside stock. */
  setFixtureMesh?(
    mesh: MeshGeometryData | null,
    options?: ViewerFixtureRenderOptions,
  ): void;
  /** Optional zero-readback GPU 3D SDF volume for Direct GPU Raymarching (WebGPU renderers). */
  setSdfVolume?(volume: SdfVolumeDescriptor | null): void;
  /** Exposes the renderer's active WebGPU `GPUDevice` (or a promise while booting) so GPU-direct simulators can share textures. */
  getGpuDevice?(): unknown | Promise<unknown | null> | null;
  setStockOpacity?(opacity: number): void;
  /** Optional 0 ms toggle to color machined stock surfaces by cutting tool slot (`T1`, `T2`, …). */
  setStockColorByTool?(enabled: boolean): void;
  /** Optional live cross-section clipping plane applied to the stock (raymarch or mesh). */
  setClipPlane?(plane: ViewerClipPlane | null): void;
  setTool?(tool: IgmTool | null, mesh?: MeshGeometryData | null): void;
  setToolAxis?(axis: Vec3 | null): void;
  setKinematicsLinks?(segments: Array<[Vec3, Vec3]> | null): void;
  setExecutedProgress?(completedSegmentCount: number | null): void;
  onSelect(handler: (source: SourceRef | null) => void): () => void;
  onHover(handler: (source: SourceRef | null) => void): () => void;
  /** Subscribes to clicks on a B-Rep reference model face (when `mesh.faceIds` is present). */
  onSelectFace?(handler: (faceId: number | null) => void): () => void;
}

// --- Stock Material-Removal Simulation Contracts ---

/**
 * Serializable kinematics specification passed to 4/5-axis stock simulation engines.
 * Matches KMotionX `KinematicsType` identifiers from `@kmxcnc/cnc-core`.
 */
export interface StockSimKinematicsOptions {
  type: string;
  params?: Record<string, number>;
}

/**
 * Rotationally symmetric 1D radial height profile extracted from a 3D tool mesh
 * (`.wrl`, `.obj`, `.stl`, `.3mf`).
 *
 * `samples[i]` stores the height offset `>= 0` above the tool tip at normalized
 * radius `i / (samples.length - 1)` in `[0, 1]`.
 */
export interface RadialToolProfile {
  /** Native maximum radius of the source mesh in mm. */
  radius: number;
  /** Monotonically sampled Z offsets above the tip (`samples[0] === 0`) for 2.5D heightmap. */
  samples: Float32Array;
  /** Total axial height of the profiled tool in mm (tip at Z = 0 to top). */
  height?: number;
  /**
   * Axial outer-radius envelope `R(z)` sampled uniformly over `z ∈ [0, height]`.
   * Represents arbitrary revolved profiles INCLUDING undercuts (T-slot, dovetail, lollipop).
   */
  axialRadiusSamples?: Float32Array;
}

export interface StockSimOptions {
  /** Override stock geometry (defaults to `doc.stock` or `doc.bounds` padded by 5mm). */
  stock?: IgmStock;
  /** Tool table used to resolve `segment.toolNumber`. */
  tools?: IgmTool[];
  /** Fallback tool when no matching tool is found (defaults to 6mm flat endmill). */
  defaultTool?: IgmTool;
  /** Optional radial cutting profiles extracted from 3D tool meshes, keyed by tool number. */
  toolProfiles?: Record<number, RadialToolProfile>;
  /** Fallback radial cutting profile when `defaultTool` has a loaded 3D mesh. */
  defaultToolProfile?: RadialToolProfile;
  /** Number of grid cells along the primary axis (engine-specific defaults/clamps). */
  resolution?: number;
  /** Fraction of cut segments to simulate in [0, 1] (default: 1). */
  progress?: number;
  /** Maximum chord error in mm when tessellating arcs/rotary moves (default: 0.05). */
  arcToleranceMm?: number;
  /** Optional 4th-axis cylindrical rotary A projection parameters (used by cylindrical & voxel engines). */
  rotaryAxisA?: RotaryAxisAOptions;
  /** Optional 4/5-axis machine kinematics model (used by the 3D voxel SDF engine). */
  kinematics?: StockSimKinematicsOptions;
  /** Optional cancellation signal for aborting long-running async/WebGPU simulations. */
  signal?: AbortSignal;
  /** Optional progress callback receiving a normalized fraction in `[0, 1]`. */
  onProgress?: (fraction: number) => void;
  /** When true, reads back detected G0 rapid crashes & non-cutting shank collisions (disable while scrubbing for 0-readback 60 fps). */
  detectCollisions?: boolean;
}

export type StockSimCollisionKind =
  | 'rapid-crash'
  | 'shank-collision'
  | 'holder-collision'
  | 'fixture-collision';

export interface StockSimCollision {
  kind: StockSimCollisionKind;
  /** G-code / IGM source reference for highlighting the offending line. */
  source?: SourceRef;
  /** Tool number active during the collision. */
  toolNumber?: number;
  /** Optional human-readable target label (e.g. `"Movable Jaw"`, `"ER25 Holder"`). */
  detail?: string;
  /** Approximate 3D work coordinate of the collision. */
  position: Vec3;
}

export type BuiltinStockSimEngineId = 'heightmap-25d';
export type StockSimEngineId =
  | BuiltinStockSimEngineId
  | 'cylindrical-4axis'
  | 'voxel-sdf-3d'
  | 'auto'
  | (string & {});

export type StockSimCapability = '3axis' | '4axis' | '5axis' | 'undercuts' | 'gpu-volume';

export interface StockSimQualityPresets {
  scrub: number;
  fast: number;
  high: number;
  ultra: number;
}

/**
 * GPU-resident 3D Signed Distance Field volume descriptor passed directly from a
 * WebGPU compute simulator to `NativeWebGpuRenderer.setSdfVolume()` with zero CPU readback.
 */
export interface SparseBrickGridVolume {
  /** `GPUBuffer` (`array<u32>`, length `gridDims.x * gridDims.y * gridDims.z`; 0 = raw stock, >=1 = 1-based brickId). */
  indirectionBuffer: unknown;
  /** `GPUBuffer` (`array<i32>`, length `maxBricks * 512`; `packed = q * 256 + voxelMeta`). */
  brickPoolBuffer: unknown;
  /** Full voxel grid dimensions `(nx, ny, nz)`. */
  volDims: Vec3;
  /** Coarse brick indirection grid dimensions `(gx, gy, gz)` with 8³ voxels per brick. */
  gridDims: Vec3;
  /** Quantization scale for fixed-point SDF distances in `brickPoolBuffer` (e.g. `512`). */
  sdfScale: number;
}

export interface SdfVolumeDescriptor {
  /** Optional dense 3D `GPUTexture` (omitted when `sparse` is provided). */
  texture?: unknown;
  /** Sparse 8×8×8 Brick-Grid SDF buffers for high-resolution (`512³+`) zero-copy raymarching. */
  sparse?: SparseBrickGridVolume;
  /** World-space origin `(minX, minY, minZ)` corresponding to voxel `(0, 0, 0)`. */
  origin: Vec3;
  /** World-space span `(sizeX, sizeY, sizeZ)` of the 3D volume. */
  extent: Vec3;
  /** Voxel grid spacing in mm. */
  voxelSize: number;
  /** Exact analytical stock bounding box min (used for razor-sharp outer stock walls/corners). */
  stockMin: Vec3;
  /** Exact analytical stock bounding box max. */
  stockMax: Vec3;
  /** 0 = box, 1 = cylinder X, 2 = cylinder Y, 3 = cylinder Z. */
  stockKind: number;
  /**
   * Optional 3D `r8uint` metadata texture matching `texture` dimensions:
   * - `0` = untouched raw stock
   * - `1..254` = tool color slot (1-based)
   * - `255` = collision / crash (G0 rapid crash or non-cutting shank collision)
   */
  metaTexture?: unknown;
  /** Mapping from `metaTexture` tool slots (1..254) to tool numbers for optional UI legend. */
  toolLegend?: Array<{ slot: number; toolNumber: number }>;
  /** GPU-detected G0 rapid crashes & non-cutting shank collisions (when `detectCollisions` is enabled). */
  collisions?: StockSimCollision[];
  /**
   * Optional lifecycle hook invoked by the renderer immediately AFTER it has rebuilt its
   * bind group to reference this volume, so superseded GPU buffers from a previous resolution
   * can be safely destroyed once in-flight GPU work finishes.
   */
  onBindSwapped?: () => void;
}

export interface StockSimEngine {
  id: Exclude<StockSimEngineId, 'auto'>;
  label: string;
  shortLabel: string;
  description: string;
  capabilities: readonly StockSimCapability[];
  qualityResolutions: StockSimQualityPresets;
  simulate(doc: IgmDocument, options?: StockSimOptions): MeshGeometryData | Promise<MeshGeometryData>;
  /**
   * Optional zero-readback GPU volume simulation sharing the renderer's `GPUDevice`.
   * When supported by both the engine and the active renderer, bypasses CPU readback & meshing.
   */
  simulateGpuVolume?(
    device: unknown,
    doc: IgmDocument,
    options?: StockSimOptions,
  ): Promise<SdfVolumeDescriptor | null>;
  /**
   * Optional on-demand watertight triangle mesh extraction for 0-triangle GPU volume engines
   * (used for simulator-agnostic STL export without generating triangles during live rendering).
   */
  extractMesh?(
    device: unknown,
    doc: IgmDocument,
    options?: StockSimOptions,
  ): Promise<MeshGeometryData | null>;
  /** Optional cleanup hook to release cached GPU devices/pipelines or worker resources. */
  dispose?(): void;
}

// --- 3D Renderer Backend Contracts ---

export type RendererBackendId = 'three-webgl' | 'three-webgpu' | (string & {});

export type RendererBackendKind = 'webgl' | 'webgpu' | 'custom';

export interface ToolpathRendererProvider<TOptions = Record<string, unknown>> {
  id: RendererBackendId;
  label: string;
  shortLabel: string;
  description: string;
  backend: RendererBackendKind;
  /** Whether this backend is ready for production rendering vs planned/experimental. */
  status: 'ready' | 'experimental' | 'planned';
  /** Runtime feature check (e.g. WebGL / navigator.gpu availability). */
  isSupported(): boolean;
  /** Instantiates a ToolpathRenderer for this backend. */
  create(options?: TOptions): ToolpathRenderer;
}


