export {
  sourceRefEquals,
  type BuiltinStockSimEngineId,
  type CameraPreset,
  type CameraViewState,
  type IgmFixture,
  type IgmStock,
  type IgmTool,
  type IgmToolHolder,
  type IgmToolHolderSegment,
  type IgmToolType,
  type IgmViseFixture,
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
  type SdfVolumeDescriptor,
  type SourceRef,
  type SparseBrickGridVolume,
  type StockSimCapability,
  type StockSimCollision,
  type StockSimCollisionKind,
  type StockSimEngine,
  type StockSimEngineId,
  type StockSimKinematicsOptions,
  type StockSimOptions,
  type StockSimQualityPresets,
  type TessellateOptions,
  type ToolpathRenderer,
  type ToolpathRendererOptions,
  type Vec3,
  type ViewerClipPlane,
  type ViewerCoordinateSystem,
  type ViewerDatumInfo,
  type ViewerFixtureRenderOptions,
  type ViewerReferenceModelOptions,
  type ViewerTheme,
} from './types';

export {
  buildFixtureMeshGeometry,
  computeAllFixtureBoxes,
  computeAllFixturePrisms,
  computeViseFixtureBoxes,
  detectFixtureCollisions,
  detectFixtureCollisionsWithMesh,
  resolveFixtureStockBounds,
  type DetectFixtureCollisionsOptions,
  type FixtureBox,
  type FixtureBoxPart,
  type FixtureCollisionResult,
  type FixtureExtrudedPrism,
} from './fixture-geometry';

export * from './model-setup-transform';
export * from './brep-cut-extract';

export { projectPoint, tessellateIgm } from './tessellate';

export {
  createTessellateWorkerClient,
  type TessellateWorkerClient,
  type TessellateWorkerRequest,
  type TessellateWorkerResponse,
} from './tessellate.worker';

export {
  buildParametricAxialProfile,
  evaluateAxialProfileRadius,
  evaluateRadialProfileZ,
  evaluateToolProfileZ,
  extractRadialToolProfile,
  type ExtractRadialToolProfileOptions,
} from './stock-sim-tool-profile';

export {
  normalizeToolMesh,
  type NormalizedToolMeshResult,
} from './tool-mesh-normalize';

export {
  HEIGHTMAP_25D_ENGINE,
  simulateStockRemoval,
} from './builtin/heightmap-25d/stock-sim-heightmap';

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

import { parseStlBuffer } from './stl-codec';
export { meshToBinaryStl, parseStlBuffer } from './stl-codec';
export {
  computeMeshBounds,
  extractFaceSubmesh,
  pickReferenceMeshFace,
  type FacePickHit,
} from './face-picking';

/**
 * Lazily loads a 3D mesh file (`.stl`, `.3mf`, `.wrl`, `.obj`) into `MeshGeometryData`.
 * `.stl` is parsed directly with our zero-dependency codec (no Three.js chunk loaded);
 * `.3mf`, `.wrl`, and `.obj` dynamically import the Three.js mesh parsers on demand.
 */
export async function load3dMeshFile(
  buffer: ArrayBuffer,
  filename: string,
): Promise<import('./types').MeshGeometryData> {
  if (filename.toLowerCase().endsWith('.stl')) {
    return parseStlBuffer(buffer);
  }
  const { load3dMeshFile: load } = await import('./mesh-loaders');
  return load(buffer, filename);
}

export {
  NATIVE_WEBGPU_RENDERER_PROVIDER,
  NativeWebGpuRenderer,
  type NativeWebGpuRendererOptions,
} from './builtin/native-webgpu';

export {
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
  VIEWER_TOOL_SLOT_HEX,
  VIEWER_TOOL_SLOT_PALETTE,
  buildRevolvedProfileMesh,
  buildToolRenderParts,
  computeViewerGridSpec,
  getDefaultViewerAppearance,
  hexToRgba,
  type ToolMeshPart,
  type ToolPartRole,
  type ViewerAppearanceConfig,
  type ViewerGridSpec,
  type ViewerLightingConfig,
  type ViewerLineStyle,
  type ViewerThemePalette,
} from './theme';

export { ToolPreviewRenderer } from './tool-preview-renderer';
