export {
  sourceRefEquals,
  type BuiltinStockSimEngineId,
  type CameraPreset,
  type CameraViewState,
  type IgmStock,
  type IgmTool,
  type IgmToolType,
  type MachineBounds,
  type MeshGeometryData,
  type MoveKind,
  type RadialToolProfile,
  type RenderLayerBuffer,
  type RenderSceneData,
  type RendererBackendId,
  type RendererBackendKind,
  type RotaryAxisAOptions,
  type ScreenPoint,
  type SourceRef,
  type StockSimCapability,
  type StockSimEngine,
  type StockSimEngineId,
  type StockSimKinematicsOptions,
  type StockSimOptions,
  type StockSimQualityPresets,
  type TessellateOptions,
  type ToolpathRenderer,
  type Vec3,
  type ViewerCoordinateSystem,
  type ViewerDatumInfo,
  type ViewerTheme,
} from './types';

export { projectPoint, tessellateIgm } from './tessellate';

export {
  createTessellateWorkerClient,
  type TessellateWorkerClient,
  type TessellateWorkerRequest,
  type TessellateWorkerResponse,
} from './tessellate.worker';

export {
  evaluateRadialProfileZ,
  evaluateToolProfileZ,
  extractRadialToolProfile,
} from './stock-sim-tool-profile';

export { HEIGHTMAP_25D_ENGINE, simulateStockRemoval } from './stock-sim-heightmap';

export {
  StockSimEngineRegistry,
  defaultStockSimRegistry,
  getStockSimEngine,
  listStockSimEngines,
  registerStockSimEngine,
  resolveAutoStockSimEngineId,
  simulateStockWithEngine,
  simulateStockWithEngineAsync,
} from './stock-sim-registry';

export {
  createStockSimWorkerClient,
  type StockSimWorkerClient,
  type StockSimWorkerRequest,
  type StockSimWorkerResponse,
} from './stock-sim.worker';

export { load3dMeshFile } from './mesh-loaders';

export {
  ThreeToolpathRenderer,
  type ThreeRendererBackend,
  type ThreeToolpathRendererOptions,
} from './three-renderer';

export {
  THREE_WEBGL_RENDERER_PROVIDER,
  ToolpathRendererRegistry,
  createToolpathRenderer,
  defaultRendererRegistry,
  getToolpathRendererProvider,
  isWebGpuSupported,
  listToolpathRenderers,
  registerToolpathRenderer,
  type ToolpathRendererProvider,
} from './renderer-registry';

export {
  VIEWER_LIGHTING,
  VIEWER_LINE_STYLE,
  VIEWER_THEME_PALETTES,
  computeViewerGridSpec,
  getDefaultViewerAppearance,
  hexToRgba,
  type ViewerAppearanceConfig,
  type ViewerGridSpec,
  type ViewerLightingConfig,
  type ViewerLineStyle,
  type ViewerThemePalette,
} from './theme';

export { ToolPreviewRenderer } from './tool-preview-renderer';
