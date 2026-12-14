import type {
  IgmDiagnostic,
  IgmDocument,
  IgmProgram,
  IgmStock,
  PostCapabilities,
  StockBounds,
} from '@kmxcnc/igm';
import type { RadiusCompStrategy } from '@kmxcnc/cam-engine';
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
  svg: string;
  igm?: IgmDocument;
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
  postProcessors?: PluginPostProcessor[];
  dialects?: PluginDialect[];
  /** Optional declarative flavour-base factories contributed by this plugin (e.g. `{ rs274: ... }`). */
  flavourBases?: Record<string, FlavourBaseFactory>;
  settingsSections?: PluginSettingsSection[];
  onActivate?: (ctx: PluginContext) => void | PluginMountCleanup;
}

export interface PluginFilterOptions {
  capabilities?: readonly string[];
  enabledPluginIds?: readonly string[];
}
