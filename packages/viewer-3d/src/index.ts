export {
  sourceRefEquals,
  type CameraPreset,
  type IgmStock,
  type IgmTool,
  type IgmToolType,
  type MachineBounds,
  type MeshGeometryData,
  type MoveKind,
  type RenderLayerBuffer,
  type RenderSceneData,
  type RotaryAxisAOptions,
  type SourceRef,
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
  simulateStockRemoval,
  type RadialToolProfile,
  type StockSimKinematicsOptions,
  type StockSimOptions,
} from './stock-sim';

export {
  HEIGHTMAP_25D_ENGINE,
  StockSimEngineRegistry,
  defaultStockSimRegistry,
  getStockSimEngine,
  listStockSimEngines,
  registerStockSimEngine,
  resolveAutoStockSimEngineId,
  simulateStockWithEngine,
  simulateStockWithEngineAsync,
  type BuiltinStockSimEngineId,
  type StockSimCapability,
  type StockSimEngine,
  type StockSimEngineId,
  type StockSimQualityPresets,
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
  type ThreeToolpathRendererOptions,
} from './three-renderer';

export {
  THREE_WEBGL_RENDERER_PROVIDER,
  THREE_WEBGPU_RENDERER_PROVIDER,
  ToolpathRendererRegistry,
  createToolpathRenderer,
  defaultRendererRegistry,
  getToolpathRendererProvider,
  isWebGpuSupported,
  listToolpathRenderers,
  registerToolpathRenderer,
  type RendererBackendId,
  type RendererBackendKind,
  type ToolpathRendererProvider,
} from './renderer-registry';

export { ToolPreviewRenderer } from './tool-preview-renderer';
