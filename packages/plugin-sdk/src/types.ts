import type {
  IgmDiagnostic,
  IgmDocument,
  IgmProgram,
  IgmStock,
  IgmTool,
  PostCapabilities,
  StockBounds,
} from '@kmxcnc/igm';
import type { RadiusCompStrategy } from '@kmxcnc/cam-engine';
import type { AxisName, MachiningDataKind, ToolPose, Vec3, Vec8 } from '@kmxcnc/igm';
import type { FlavourManifest } from './flavour-manifest.js';

export type FormFieldType = 'number' | 'string' | 'boolean' | 'select' | 'textarea';

export interface FormFieldOption {
  value: string;
  label: string;
}

export interface FormFieldVisibilityRule {
  field: string;
  values: readonly (string | number | boolean)[];
}

export interface FormFieldSchema {
  name: string;
  label: string;
  type: FormFieldType;
  defaultValue: number | string | boolean;
  description?: string;
  placeholder?: string;
  unit?: string;
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: FormFieldOption[];
  order?: number;
  /** Optional declarative rule controlling when this field is shown in generated forms. */
  visibleWhen?: FormFieldVisibilityRule;
}

/** Alias used by parametric generators for declarative parameter definitions. */
export type ParamField = FormFieldSchema;

export type PluginMountCleanup = () => void;

export interface PluginContext {
  capabilities: readonly string[];
  getState?: () => unknown;
  subscribe?: (listener: () => void) => () => void;
  loadGcode?: (filename: string, gcode: string) => void | Promise<void>;
  loadSvg?: (filename: string, svg: string) => void | Promise<void>;
  invokeAction?: (actionIndex: number) => Promise<unknown>;
  sendMdi?: (line: string) => Promise<unknown>;
  readFile?: (path: string) => Promise<string | ArrayBuffer>;
  writeFile?: (path: string, content: string | Blob) => Promise<void>;
  metadata?: Record<string, unknown>;
}

export interface PluginRoute {
  id: string;
  path: string;
  label: string;
  icon?: string;
  order?: number;
  mount?: (el: HTMLElement, ctx: PluginContext) => PluginMountCleanup | void;
}

export interface PluginPanel {
  id: string;
  title: string;
  icon?: string;
  defaultArea?: 'left' | 'right' | 'bottom' | 'center';
  mount?: (el: HTMLElement, ctx: PluginContext) => PluginMountCleanup | void;
}

export interface GeneratorOptions {
  fontBuffer?: ArrayBuffer;
}

export interface GeneratorResult {
  igm: IgmDocument;
  suggestedFilename?: string;
  warnings?: string[];
}

export interface PluginGenerator<
  TParams extends Record<string, unknown> = Record<string, unknown>,
> {
  id: string;
  name: string;
  description?: string;
  category?: string;
  params: ParamField[];
  generate: (
    params: TParams,
    options?: GeneratorOptions,
  ) => GeneratorResult | Promise<GeneratorResult>;
}

export interface PluginImporterContext {
  /** Optional filename of the imported file (for metadata/unit hints). */
  filename?: string;
  /** Optional font loader for importers that vectorize text (e.g. PDF). */
  loadFont?: () => Promise<ArrayBuffer | null>;
  /** Optional user-selected .ttf/.otf font buffer. */
  fallbackFontBuffer?: ArrayBuffer | null;
}

export interface PluginImportResult {
  document: IgmDocument;
  warnings?: string[];
  metadata?: Record<string, unknown>;
}

/**
 * Pluggable CAD/geometry importer (e.g. SVG, DXF, PDF/AI, STEP, Gerber).
 */
export interface PluginImporter {
  id: string;
  name: string;
  description?: string;
  /** File extensions with leading dot (e.g. `['.dxf']`, `['.pdf', '.ai']`). */
  extensions: readonly string[];
  /** `'text'` reads file as UTF-8 string; `'binary'` reads as ArrayBuffer. */
  inputKind: 'text' | 'binary';
  /** Optional declarative options UI rendered by the import dialog. */
  optionsSchema?: readonly FormFieldSchema[];
  /** When true, the import dialog offers an optional .ttf/.otf fallback font upload. */
  supportsCustomFont?: boolean;
  import: (
    input: string | ArrayBuffer,
    options?: Record<string, unknown>,
    ctx?: PluginImporterContext,
  ) => PluginImportResult | Promise<PluginImportResult>;
}

/**
 * Pluggable CAD/geometry exporter (e.g. SVG, DXF, STEP).
 */
export interface PluginExporter {
  id: string;
  name: string;
  description?: string;
  /** File extension with leading dot (e.g. `'.dxf'`, `'.svg'`). */
  extension: string;
  mimeType: string;
  optionsSchema?: readonly FormFieldSchema[];
  export: (
    doc: IgmDocument,
    options?: Record<string, unknown>,
  ) => string | Uint8Array | Promise<string | Uint8Array>;
}

/** Lightweight synchronous metadata for a lazy-loaded dialect contribution. */
export interface PluginDialectManifest {
  id: string;
  name: string;
  badge?: string;
  nativeTarget?: boolean;
  extensions: readonly string[];
  stockSupport?: PluginDialectStockSupport;
}

/** Lightweight synchronous metadata for a lazy-loaded generator contribution. */
export interface PluginGeneratorManifest {
  id: string;
  name: string;
  description?: string;
  category?: string;
}

/** Lightweight synchronous metadata for a lazy-loaded importer contribution. */
export interface PluginImporterManifest {
  id: string;
  name: string;
  description?: string;
  extensions: readonly string[];
  inputKind: 'text' | 'binary';
}

/** Lightweight synchronous metadata for a lazy-loaded exporter contribution. */
export interface PluginExporterManifest {
  id: string;
  name: string;
  description?: string;
  extension: string;
  mimeType: string;
}

/**
 * Lightweight plugin manifest registered synchronously at startup so menus, file detection,
 * and import/export pickers work immediately without loading heavy parser/generator code.
 */
export interface PluginPostProcessorManifest {
  id: string;
  name: string;
  description?: string;
  dialect?: string;
  processType?: 'mill' | 'laser' | 'lathe' | 'plasma';
  supportsNativeMirroring?: boolean;
  fileExtension?: string;
}

export type PluginStockSimCapability = '3axis' | '4axis' | '5axis' | 'undercuts' | 'gpu-volume' | 'tool-pose' | 'neck-collisions';

export interface PluginStockSimQualityPresets {
  scrub: number;
  fast: number;
  high: number;
  ultra: number;
}

export interface PluginStockSimMeshData {
  collisions?: import('@kmxcnc/machining-geometry').StockSimCollision[];
  positions: Float32Array;
  normals: Float32Array;
  indices?: Uint32Array;
  colors?: Float32Array;
  /** Optional per-triangle B-Rep face ID for interactive 3D face picking. */
  faceIds?: Uint32Array;
}

// --- Shared B-Rep / CAD Kernel Service Contract ---

export type BRepSurfaceType =
  | 'plane'
  | 'cylinder'
  | 'cone'
  | 'sphere'
  | 'torus'
  | 'freeform';

export interface BRepFaceInfo {
  faceId: number;
  surfaceType: BRepSurfaceType;
  normal?: { x: number; y: number; z: number };
  axis?: { x: number; y: number; z: number };
  center?: { x: number; y: number; z: number };
  radius?: number;
  minZ: number;
  maxZ: number;
}

/** Display-only topology in the imported solid's coordinate system (mm).
 * Offsets have one terminal entry, so edge i owns [offset[i], offset[i+1]). */
export interface BRepEdgeData {
  /** Independent line segments: x0,y0,z0,x1,y1,z1. */
  positions: Float32Array;
  /** Offsets in segments, not floats. */
  segmentOffsets: Uint32Array;
  /** Offsets into the adjacent face IDs for this solid revision. */
  faceOffsets: Uint32Array;
  faceIds: Uint32Array;
  /** One per edge: 0 unknown, 1 boundary, 2 sharp, 3 tangent. */
  kinds: Uint8Array;
}

export interface BRepImportResult {
  edges?: BRepEdgeData;
  /** Opaque handle owned by the CAD kernel (release with `disposeSolid`). */
  solidId: string;
  /** Per-face tessellated triangle mesh (`faceIds` maps triangle index -> `faceId`). */
  mesh: PluginStockSimMeshData;
  faces: BRepFaceInfo[];
  bounds: {
    min: { x: number; y: number; z: number };
    max: { x: number; y: number; z: number };
  };
}

export interface BRepStockSpec {
  type: 'box' | 'cylinder';
  /** Box bounds in mm (when `type === 'box'`). */
  min?: { x: number; y: number; z: number };
  max?: { x: number; y: number; z: number };
  /** Cylinder parameters in mm (when `type === 'cylinder'`). */
  center?: { x: number; y: number; z: number };
  radius?: number;
  height?: number;
  axis?: 'X' | 'Y' | 'Z';
}

export interface BRepToolVolumeSpec {
  p0: { x: number; y: number; z: number };
  p1: { x: number; y: number; z: number };
  radiusMm: number;
  lengthMm: number;
  toolType: 'flat' | 'ball' | 'drill' | 'vbit' | 'bullnose' | 'custom' | 'tslot' | 'dovetail';
  /** Undercut heads cut only up to this height, independently of lengthMm. */
  headHeightMm?: number;
  topRadiusMm?: number;
  /** Included angle; defaults to 118° for drills and 90° for V-bits. */
  tipAngleDeg?: number;
  /** Axial distance from the apex to the full cutting radius, computed by the host. */
  tipHeightMm?: number;
  /** Optional corner radius in mm for `bullnose` endmills. */
  cornerRadiusMm?: number;
  /** Optional XY circular arc cut (constant Z) for exact analytical annular B-Rep sweep. */
  arc?: {
    center: { x: number; y: number; z: number };
    clockwise: boolean;
  };
  /**
   * Optional pre-merged 2D swept cut region (e.g. from deepest-Z-first Clipper2 union +
   * subsumption), extruded upward by `height` from `zBottom` as a single B-Rep prism.
   */
  region2d?: {
    zBottom: number;
    height: number;
    outer: ReadonlyArray<{ x: number; y: number; bulge?: number }>;
    holes?: ReadonlyArray<ReadonlyArray<{ x: number; y: number; bulge?: number }>>;
    /** Optional bottom-edge fillet radius in mm (for `bullnose` tools). */
    cornerRadiusMm?: number;
    /** Optional maximum bottom edge count before skipping 3D bottom filleting (default `250`). */
    maxFilletEdges?: number;
  };
}

export interface BRepBooleanSubtractOptions {
  /** Reject unsupported sweeps instead of approximating their geometry. */
  strict?: boolean;
  /** Optional progress callback receiving `0..1`. */
  onProgress?: (fraction: number, warning?: string) => void;
  /** Optional abort signal to cancel a long-running B-Rep boolean operation. */
  signal?: AbortSignal;
  /** Merge coplanar faces and collinear edges after subtraction (default `true`). */
  unifySameDomain?: boolean;
}

/**
 * Shared B-Rep CAD kernel service (e.g. OpenCASCADE WASM in `external-plugins/kernels/occt-brep/`).
 * Registered under service name `'cad-kernel'` so separate format plugins (`formats/step/`)
 * and CSG simulators (`simulators/brep-csg/`) share one WASM instance with zero cross-plugin imports.
 */
export interface CadKernelService {
  /** Honors strict boolean subtraction, including rejection of unsupported sweeps. */
  readonly supportsStrictSweeps?: boolean;
  readonly id: string;
  readonly name: string;
  importStep(
    bytes: ArrayBuffer,
    options?: { linearDeflectionMm?: number },
  ): Promise<BRepImportResult>;
  /** Rebuild display buffers without changing the solid or its face IDs. */
  tessellateDisplay?(
    solidId: string,
    linearDeflectionMm: number,
  ): Promise<Pick<BRepImportResult, 'mesh' | 'edges'>>;
  exportStep(solidId: string): Promise<Uint8Array>;
  extrudeIgmToSolid(
    doc: IgmDocument,
    options: { thicknessMm: number; baseZ?: number },
  ): Promise<string>;
  extractFaceContours(solidId: string, faceId: number): Promise<IgmDocument['layers'][number]['segments']>;
  createStockSolid?(stock: BRepStockSpec): Promise<string>;
  booleanSubtract?(
    stockSolidId: string,
    toolVolumes: readonly BRepToolVolumeSpec[],
    options?: BRepBooleanSubtractOptions,
  ): Promise<string>;
  disposeSolid(solidId: string): Promise<void> | void;
}

/** Lightweight synchronous metadata for a lazy-loaded stock simulation engine contribution. */
export interface PluginStockSimManifest {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  capabilities: readonly PluginStockSimCapability[];
  qualityResolutions: PluginStockSimQualityPresets;
  /** Resolved ESM module URL used by dedicated Web Workers to lazy-load this engine off the main thread. */
  entryUrl?: string;
}

export interface PluginStockSimEngine extends PluginStockSimManifest {
  simulate(
    doc: IgmDocument,
    options?: Record<string, unknown>,
  ): PluginStockSimMeshData | Promise<PluginStockSimMeshData>;
  /** Optional zero-readback GPU volume simulation sharing the renderer's `GPUDevice`. */
  simulateGpuVolume?(
    device: unknown,
    doc: IgmDocument,
    options?: Record<string, unknown>,
  ): Promise<unknown | null>;
  /** Optional on-demand mesh extraction from a 0-triangle GPU volume (e.g. for STL export). */
  extractMesh?(
    device: unknown,
    doc: IgmDocument,
    options?: Record<string, unknown>,
  ): Promise<PluginStockSimMeshData | null>;
  dispose?(): void;
}

export type PluginRendererBackendKind = 'webgl' | 'webgpu' | 'custom';

/** Lightweight synchronous metadata for a lazy-loaded 3D renderer backend contribution. */
export interface PluginRendererManifest {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  backend: PluginRendererBackendKind;
  status: 'ready' | 'experimental' | 'planned';
}

export interface PluginRendererProvider extends PluginRendererManifest {
  isSupported(): boolean;
  create(options?: Record<string, unknown>): unknown;
}

/** Client-side workpiece geometry only. Not a controller identifier or motion permit. */
export interface KinematicsParamDef {
  key: string;
  label: string;
  description: string;
  defaultValue: number;
  unit?: 'mm' | 'deg' | '';
}

export interface PluginKinematicsManifest {
  /** Resolved by the trusted external loader; never persisted with a selection. */
  entryUrl?: string;
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  parameterDefs: readonly KinematicsParamDef[];
  category: string;
  capabilities: {
    /** Programmed axes, not physical joints, motor count or wiring. */
    axes: readonly { name: AxisName; kind: 'linear' | 'rotary'; target: 'table' | 'head' | 'tool' }[];
    simultaneousAxes: number;
    toolPose: true;
    links: boolean;
    /** Input XYZ is already resolved. Never apply TCP or a pivot offset again. */
    input: 'workpiece-tip';
  };
}

export interface PluginKinematicsModel extends PluginKinematicsManifest {
  getToolPose(pos: Vec8, params: Record<string, number>): ToolPose;
  getLinkSegments?(pos: Vec8, params: Record<string, number>): Array<[Vec3, Vec3]>;
}

/** Serializable selection. The model id is scoped to the contributing plugin. */
export interface KinematicsModelRef {
  pluginId: string;
  id: string;
}

export interface PluginMachiningDataManifest {
  id: string;
  name: string;
  kinds: readonly MachiningDataKind[];
  offline: boolean;
  /** Subset of kinds accepted by save. Omit for read-only providers. */
  writable?: readonly MachiningDataKind[];
}

export interface PluginMachiningDataProvider extends PluginMachiningDataManifest {
  list(kind: MachiningDataKind, signal?: AbortSignal): Promise<readonly unknown[]>;
  save?(kind: MachiningDataKind, record: unknown): Promise<void>;
}

export interface KmxPluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  capabilities?: string[];
  /** Resolved ESM entry URL for external plugins (populated by manifest loader). */
  entryUrl?: string;
  dialects?: readonly PluginDialectManifest[];
  postProcessors?: readonly PluginPostProcessorManifest[];
  generators?: readonly PluginGeneratorManifest[];
  importers?: readonly PluginImporterManifest[];
  exporters?: readonly PluginExporterManifest[];
  stockSimEngines?: readonly PluginStockSimManifest[];
  kinematicsModels?: readonly PluginKinematicsManifest[];
  machiningDataProviders?: readonly PluginMachiningDataManifest[];
  renderers?: readonly PluginRendererManifest[];
  /** Service names provided by this plugin when loaded (e.g. `['cad-kernel']`). */
  services?: readonly string[];
}

export type LazyPluginLoader = () => Promise<KmxPlugin>;

export interface PostProcessorAssistantContext {
  /** Reads the currently active postprocessor parameter values. */
  getParams: () => Record<string, number | string | boolean>;
  /** Patches one or more postprocessor parameter values in the host UI. */
  patchParams: (patch: Record<string, number | string | boolean>) => void;
  /** Returns the machine's current tool table (e.g. `Default.tbl`). */
  getTools: () => readonly IgmTool[];
}

export interface PluginCuttingPreset {
  id: string;
  name: string;
  material: string;
  processType: 'mill' | 'laser' | 'lathe' | 'plasma';
  toolDiameter: number;
  toolNumber?: number;
  feedRate: number;
  coolant?: 'off' | 'mist' | 'flood';
  spindleSpeed: number;
  plungeFeed: number;
  stepDown: number;
  stepOverPct: number;
  clockwise?: boolean;
  finishAllowance?: number;
  entry?: 'plunge' | 'ramp' | 'helix';
  peckDepth?: number;
  laserPpi?: number;
  laserPowerPct?: number;
  passes?: number;
  thickness?: number;
  notes?: string;
}

export interface PluginPostProcessor {
  id: string;
  name: string;
  description?: string;
  dialect?: string;
  processType?: 'mill' | 'laser' | 'lathe' | 'plasma';
  supportsNativeMirroring?: boolean;
  fileExtension?: string;
  paramsSchema?: readonly FormFieldSchema[];
  process: (doc: IgmDocument, params?: Record<string, unknown>) => string;
  generate?(doc: IgmDocument, params?: Record<string, unknown>): string;
  generateFromProgram?(
    program: IgmProgram,
    params?: Record<string, unknown>,
  ): { code: string; lineMap?: Record<number, number>; warnings?: string[] };
  /** Optional starter tools suggested by this postprocessor (e.g. default Laser Cut/Score/Etch tools). */
  defaultTools?: readonly IgmTool[];
  /** Optional material/cutting presets suggested by this postprocessor. */
  defaultPresets?: readonly PluginCuttingPreset[];
  /** Optional framework-agnostic DOM assistant mounted inside the CAM postprocessor panel. */
  mountAssistant?: (
    el: HTMLElement,
    ctx: PostProcessorAssistantContext,
  ) => PluginMountCleanup | void;
}

export interface PluginDialectMode {
  id: string;
  label: string;
  description?: string;
}

export interface PluginDialectParseResult {
  document: IgmDocument;
  warnings: string[];
  diagnostics?: IgmDiagnostic[];
  stockBounds?: StockBounds;
}

export interface PluginDialectCompileResult {
  gcode: string;
  lineMap: Record<number, number>;
  requestedMode?: string;
  usedMode?: string;
  fellBack?: boolean;
  warnings: string[];
  diagnostics?: IgmDiagnostic[];
}

export interface PluginDialectStockSupport {
  /** Supported stock shapes for native stock headers (e.g. `['box']` or `['box', 'cylinder']`). */
  shapes: readonly ('box' | 'cylinder')[];
  /** Short UI label for the dialect's stock target (e.g. `'BLK FORM'`, `'G-Code'`). */
  label: string;
  /** Optional tooltip description for applying stock to this dialect. */
  description?: string;
}

/**
 * Pluggable CNC program dialect (e.g. Heidenhain Klartext, Siemens Sinumerik, Fanuc Macro B).
 * Non-native dialects are parsed to IGM for 3D preview/preflight and compiled to KMotionX RS274
 * for controller execution with bidirectional line mapping.
 */
export interface PluginDialect {
  id: string;
  name: string;
  /** Short UI badge shown in the editor toolbar (e.g. 'KLARTEXT .H'). */
  badge?: string;
  /** True for the controller's native execution dialect (e.g. RS274 G-Code — no shadow compilation needed). */
  nativeTarget?: boolean;
  /** File extensions handled by this dialect, with leading dot (e.g. ['.h']). */
  extensions: readonly string[];
  /** Optional compilation/transpilation modes selectable in the UI. */
  modes?: readonly PluginDialectMode[];
  /** Default compilation mode ID (e.g. 'structured'). */
  defaultMode?: string;
  /** Optional declarative stock-header support & UI labels for this dialect. */
  stockSupport?: PluginDialectStockSupport;
  parseToIgm: (source: string) => PluginDialectParseResult;
  /** Optional direct RS274 shadow compiler; core uses `compileBetweenDialects` via `parseToProgram` + `emitFromProgram` when omitted. */
  compileToRs274?: (source: string, mode?: string) => PluginDialectCompileResult;
  /** Target capabilities used for partial lowering when converting programs into this dialect. */
  capabilities?: PostCapabilities;
  /** Optional controller-specific cutter radius compensation strategy (lead-in geometry & warning text). */
  radiusCompStrategy?: RadiusCompStrategy;
  /** Parses dialect source into a structured `IgmProgram` (subroutines, params, cycles). */
  parseToProgram?: (source: string) => IgmProgram;
  /** Emits dialect source from a structured `IgmProgram`. */
  emitFromProgram?: (
    program: IgmProgram,
    options?: { fractionalDigits?: number },
  ) => { code: string; lineMap: Record<number, number>; warnings: string[] };
  /** Optional dialect-specific stock header updater (e.g. Heidenhain `BLK FORM 0.1/0.2`). Return `null` to fall back to generic comment header. */
  applyStockToSource?: (
    source: string,
    stock: Extract<IgmStock, { type: 'box' | 'cylinder' }>,
  ) => string | null;
  /** Optional CodeMirror 6 Extension factory for syntax highlighting in the editor. */
  editorLanguage?: (theme: 'dark' | 'light') => unknown;
}

export interface PluginSettingsSection {
  id: string;
  title: string;
  description?: string;
  order?: number;
  fields?: FormFieldSchema[];
  mount?: (el: HTMLElement, ctx: PluginContext) => PluginMountCleanup | void;
}

/** Factory registered by a base dialect family (e.g. `'rs274'`) to instantiate declarative `*.flavour.json` profiles. */
export type FlavourBaseFactory = (manifest: FlavourManifest) => KmxPlugin;

export interface KmxPlugin {
  id: string;
  name: string;
  version: string;
  description?: string;
  /** Optional capability requirements (e.g. ['laser'], ['kflop']). Empty/omitted means universal. */
  capabilities?: string[];
  routes?: PluginRoute[];
  panels?: PluginPanel[];
  generators?: PluginGenerator[];
  importers?: PluginImporter[];
  exporters?: PluginExporter[];
  postProcessors?: PluginPostProcessor[];
  dialects?: PluginDialect[];
  stockSimEngines?: PluginStockSimEngine[];
  kinematicsModels?: readonly PluginKinematicsModel[];
  machiningDataProviders?: readonly PluginMachiningDataProvider[];
  renderers?: PluginRendererProvider[];
  /** Named shared services contributed by this plugin (e.g. `{ 'cad-kernel': occtKernel }`). */
  services?: Record<string, unknown>;
  /** Optional declarative flavour-base factories contributed by this plugin (e.g. `{ rs274: ... }`). */
  flavourBases?: Record<string, FlavourBaseFactory>;
  settingsSections?: PluginSettingsSection[];
  onActivate?: (ctx: PluginContext) => void | PluginMountCleanup;
}

export interface PluginFilterOptions {
  capabilities?: readonly string[];
  enabledPluginIds?: readonly string[];
}
