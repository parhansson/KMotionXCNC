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
  type StockSimOptions,
} from './stock-sim';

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

export { ToolPreviewRenderer } from './tool-preview-renderer';
