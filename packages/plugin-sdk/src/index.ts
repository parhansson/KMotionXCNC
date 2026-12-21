export * from './types.js';
export * from './flavour-manifest.js';
export * from './external-loader.js';
export * from './external-worker-host.js';
export * from './registry.js';
export * from './dialect-converter.js';
export * from './nc-pipeline.js';
export * from './contract-suite.js';
export type { ToolPose, KinematicsParamDef } from '@kmxcnc/cnc-core';

// Re-export public IGM data-model types so external plugins only need `@kmxcnc/plugin-sdk` in devDependencies.
export type {
  ArcPlane,
  ArcSegment,
  AxisName,
  BezierSegment,
  Bounds8,
  ContourElement2D,
  IgmAxisExpr,
  IgmCompareOp,
  IgmCycleSpec,
  IgmDocument,
  IgmDrillCycleSpec,
  IgmExpr,
  IgmLayer,
  IgmOp,
  IgmProgram,
  IgmSegment,
  IgmSolidRef,
  IgmStock,
  IgmSubroutine,
  IgmTool,
  IgmToolType,
  LineSegment,
  MoveKind,
  PostCapabilities,
  RadiusCompMode,
  SourceRef,
  SplineSegment,
  StockBounds,
  Vec3,
  Vec8,
} from '@kmxcnc/igm';

export type {
  PostParamField,
  PostProcessorParams,
  PostProcessorResult,
  RadiusCompStrategy,
} from '@kmxcnc/cam-engine';
