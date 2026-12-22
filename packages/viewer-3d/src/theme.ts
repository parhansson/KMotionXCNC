import type {
  MachineBounds,
  ViewerCoordinateSystem,
  ViewerDatumInfo,
  ViewerTheme,
} from './types';

export const CAD_EDGE_WIDTH_PX = { normal: 1, selected: 2 } as const;

/** Shared color palette for all 3D toolpath renderers (WebGL, WebGPU, custom plugins). */
export interface ViewerThemePalette {
  background: number;
  gridPrimary: number;
  gridSecondary: number;
  bounds: number;
  rapid: number;
  cut: number;
  geometry: number;
  highlight: number;
  cadEdge: number;
  executed: number;
  tool: number;
  toolShank: number;
  toolCrosshair: number;
  stockSolid: number;
  stockTranslucent: number;
  stockWire: number;
  /** Highlight color for G0 rapid crashes & non-cutting shank/holder collisions on stock. */
  stockCollision: number;
  /** Tint color for imported 3D reference part models (`.stl`, `.step`) shown alongside stock. */
  referenceModel: number;
}

/**
 * Shared 10-color workshop palette for per-tool stock surface coloring (`T1`, `T2`, …).
 * Single source of truth consumed by both `NativeWebGpuRenderer` (WGSL uniform) and UI legends.
 */
export const VIEWER_TOOL_SLOT_PALETTE: readonly number[] = [
  0x38bdf8, // Sky blue (slot 1)
  0x34d399, // Emerald (slot 2)
  0xfbbf24, // Amber (slot 3)
  0xc084fc, // Violet (slot 4)
  0xfb923c, // Orange (slot 5)
  0xf472b6, // Pink (slot 6)
  0x2dd4bf, // Teal (slot 7)
  0xa3e635, // Lime (slot 8)
  0x60a5fa, // Blue (slot 9)
  0xe879f9, // Fuchsia (slot 10)
] as const;

export const VIEWER_TOOL_SLOT_HEX: readonly string[] = VIEWER_TOOL_SLOT_PALETTE.map(
  (c) => `#${c.toString(16).padStart(6, '0')}`,
);

export const VIEWER_THEME_PALETTES: Record<ViewerTheme, ViewerThemePalette> = {
  dark: {
    background: 0x0f172a,
    gridPrimary: 0x334155,
    gridSecondary: 0x1e293b,
    bounds: 0x475569,
    rapid: 0xf59e0b,
    cut: 0x22d3ee,
    geometry: 0xa78bfa,
    highlight: 0xf43f5e,
    cadEdge: 0x07121d,
    executed: 0x10b981,
    tool: 0x10b981,
    toolShank: 0xcbd5e1,
    toolCrosshair: 0x34d399,
    stockSolid: 0x94a3b8,
    stockTranslucent: 0x38bdf8,
    stockWire: 0x64748b,
    stockCollision: 0xfa292e,
    referenceModel: 0x22c55e,
  },
  light: {
    background: 0xf8fafc,
    gridPrimary: 0x94a3b8,
    gridSecondary: 0xe2e8f0,
    bounds: 0x64748b,
    rapid: 0xd97706,
    cut: 0x0284c7,
    geometry: 0x7c3aed,
    highlight: 0xe11d48,
    cadEdge: 0x17212b,
    executed: 0x059669,
    tool: 0x059669,
    toolShank: 0x64748b,
    toolCrosshair: 0x10b981,
    stockSolid: 0x64748b,
    stockTranslucent: 0x0284c7,
    stockWire: 0x475569,
    stockCollision: 0xdc2626,
    referenceModel: 0x16a34a,
  },
};

/** Shared 3-point CNC workshop lighting & PBR material parameters. */
export interface ViewerLightingConfig {
  ambient: { color: number; intensity: number };
  keyLight: { color: number; intensity: number; position: readonly [number, number, number] };
  fillLight: { color: number; intensity: number; position: readonly [number, number, number] };
  stockSolidMaterial: { metalness: number; roughness: number };
  stockPreviewMaterial: { metalness: number; roughness: number; opacity: number };
  toolMaterial: { metalness: number; roughness: number };
}

export const VIEWER_LIGHTING: ViewerLightingConfig = {
  ambient: { color: 0xffffff, intensity: 0.65 },
  keyLight: { color: 0xffffff, intensity: 0.95, position: [180, -180, 320] as const },
  fillLight: { color: 0xdbeafe, intensity: 0.45, position: [-160, 200, 120] as const },
  stockSolidMaterial: { metalness: 0.45, roughness: 0.42 },
  stockPreviewMaterial: { metalness: 0.2, roughness: 0.5, opacity: 0.18 },
  toolMaterial: { metalness: 0.5, roughness: 0.3 },
};

/** Shared toolpath line styling (CSS pixels & opacity). */
export interface ViewerLineStyle {
  rapidOpacity: number;
  rapidWidthPx: number;
  cutWidthPx: number;
  geometryWidthPx: number;
  highlightWidthPx: number;
  rapidDashPx: number;
}

export const VIEWER_LINE_STYLE: ViewerLineStyle = {
  rapidOpacity: 0.75,
  rapidWidthPx: 0.6,
  cutWidthPx: 0.75,
  geometryWidthPx: 0.75,
  highlightWidthPx: 1.6,
  rapidDashPx: 6,
};

/** Complete host-provided appearance configuration injected into renderers at runtime. */
export interface ViewerAppearanceConfig {
  palette: ViewerThemePalette;
  lighting: ViewerLightingConfig;
  lineStyle: ViewerLineStyle;
}

/** Returns the default host appearance for a given theme. */
export function getDefaultViewerAppearance(theme: ViewerTheme): ViewerAppearanceConfig {
  return {
    palette: VIEWER_THEME_PALETTES[theme],
    lighting: VIEWER_LIGHTING,
    lineStyle: VIEWER_LINE_STYLE,
  };
}

/** Converts a 24-bit sRGB hex color (e.g. `0x22d3ee`) into normalized `[r, g, b, a]` floats. */
export function hexToRgba(hex: number, alpha = 1): [number, number, number, number] {
  return [
    ((hex >> 16) & 0xff) / 255,
    ((hex >> 8) & 0xff) / 255,
    (hex & 0xff) / 255,
    alpha,
  ];
}

export {
  buildRevolvedProfileMesh,
  buildToolRenderParts,
  type ToolMeshPart,
  type ToolPartRole,
} from './tool-geometry';

export {
  normalizeToolMesh,
  type NormalizedToolMeshResult,
  buildParametricAxialProfile,
  evaluateAxialProfileRadius,
} from '@kmxcnc/machining-geometry/tools';

export {
  computeMeshBounds,
  extractFaceSubmesh,
  pickReferenceMeshFace,
  type FacePickHit,
} from './face-picking';

/** Shared metric grid specification (all units in mm) for consistent grids across renderers. */
export interface ViewerGridSpec {
  plane: 'XY' | 'XZ';
  /** Snapped grid center in work coordinates (mm). */
  centerX: number;
  centerY: number;
  centerZ: number;
  /** Half-extent from center along each grid axis (mm), exact multiple of `majorStep`. */
  halfExtent: number;
  /** Minor grid spacing in mm (10 mm = 1 cm, or 20 / 50 mm for large machines). */
  step: number;
  /** Major grid line interval in mm (50 mm, 100 mm, or 250 mm). */
  majorStep: number;
}

/**
 * Computes a clean metric grid specification aligned to work-coordinate multiples of `step`
 * so both WebGL and WebGPU renderers display identical mm/cm grids.
 */
export function computeViewerGridSpec(
  bounds: MachineBounds | null,
  datum?: Pick<ViewerDatumInfo, 'machineZeroInWork'> | null,
  coordSys?: Pick<ViewerCoordinateSystem, 'primaryPlane'> | null,
): ViewerGridSpec {
  const plane: 'XY' | 'XZ' = coordSys?.primaryPlane === 'XZ' ? 'XZ' : 'XY';
  const m0 = datum?.machineZeroInWork ?? { x: 0, y: 0, z: 0 };

  let span = 400;
  let centerX = 0;
  let centerY = 0;
  let centerZ = 0;

  if (bounds) {
    const sizeX = Math.max(bounds.maxX - bounds.minX, 1);
    const sizeY = Math.max(bounds.maxY - bounds.minY, 1);
    const sizeZ = Math.max(bounds.maxZ - bounds.minZ, 1);
    centerX = (bounds.minX + bounds.maxX) / 2 + m0.x;
    centerY = (bounds.minY + bounds.maxY) / 2 + m0.y;
    centerZ = (bounds.minZ + bounds.maxZ) / 2 + m0.z;
    span = Math.ceil(Math.max(sizeX, plane === 'XZ' ? sizeZ : sizeY) / 50) * 50 + 100;
  }

  const step = span <= 800 ? 10 : span <= 1600 ? 20 : 50;
  const majorStep = step === 10 ? 50 : step === 20 ? 100 : 250;
  const halfExtent = Math.ceil((span * 0.5) / majorStep) * majorStep;
  const snap = (v: number) => Math.round(v / step) * step;

  return {
    plane,
    centerX: snap(centerX),
    centerY: snap(centerY),
    centerZ: snap(centerZ),
    halfExtent,
    step,
    majorStep,
  };
}
