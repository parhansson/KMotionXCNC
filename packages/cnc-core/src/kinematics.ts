import type { Vec3, Vec8 } from '@kmxcnc/igm';

/**
 * Exact KMotionX `CoordMotion.cpp` kinematics identifiers (line 1 of `data/Kinematics.txt`),
 * plus `'Cartesian'` for default linear kinematics when `data/Kinematics.txt` is absent.
 */
export type KinematicsType =
  | 'Cartesian'
  | '5AxisTableAC'
  | 'Kinematics5AxisTableAB'
  | '5AxisTableBC'
  | 'Kinematics5AxisTableAGimbalB'
  | '5AxisGimbalAB'
  | '5AxisGimbalCB'
  | 'Scara'
  | 'Kinematics2AxisRobot'
  | '3Link'
  | 'Kinematics3Rod'
  | 'Geppetto'
  | 'GeppettoExtrude';

export type KinematicsCategory =
  | 'cartesian'
  | '5axis-table'
  | '5axis-gimbal'
  | '5axis-hybrid'
  | 'robot'
  | 'parallel';

export interface KinematicsParamDef {
  /** Exact key parsed by KMotionX `CKinematics::GetParameter()`. */
  key: string;
  label: string;
  description: string;
  defaultValue: number;
  unit?: 'in' | 'mm' | 'deg' | '';
}

export interface KinematicsConfig {
  type: KinematicsType;
  /** Raw numeric parameters from `data/Kinematics.txt` (in KMotionX native units, typically inches). */
  params: Record<string, number>;
  /** True when loaded from an existing `data/Kinematics.txt` file on the machine. */
  fromFile?: boolean;
}

export interface ToolPose {
  /** Tool tip position in workpiece coordinates (mm). */
  tip: Vec3;
  /** Unit vector along the tool axis pointing from tool tip up toward the spindle/holder. */
  axis: Vec3;
  /** Optional workpiece table rotation in degrees (for Table-Table / Hybrid machines). */
  tableRotationDeg?: Vec3;
}

export interface KinematicsModel {
  id: KinematicsType;
  label: string;
  shortLabel: string;
  category: KinematicsCategory;
  description: string;
  parameterDefs: readonly KinematicsParamDef[];
  getToolPose(pos: Vec8, params: Record<string, number>): ToolPose;
  /** Optional 3D articulated mechanism link segments `[start, end]` in mm for 3D visualization. */
  getLinkSegments?(pos: Vec8, params: Record<string, number>): Array<[Vec3, Vec3]>;
}

const DEG_TO_RAD = Math.PI / 180;

function rotateX(v: Vec3, deg: number): Vec3 {
  const rad = deg * DEG_TO_RAD;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: v.x, y: v.y * c - v.z * s, z: v.y * s + v.z * c };
}

function rotateY(v: Vec3, deg: number): Vec3 {
  const rad = deg * DEG_TO_RAD;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c };
}

function rotateZ(v: Vec3, deg: number): Vec3 {
  const rad = deg * DEG_TO_RAD;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c, z: v.z };
}

function normalizeVec3(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len < 1e-9) return { x: 0, y: 0, z: 1 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

const Z_UP: Vec3 = { x: 0, y: 0, z: 1 };

const MAX_CORR_PARAM: KinematicsParamDef = {
  key: 'MaxCorrPerIteration',
  label: 'Max Corr / Iteration',
  description: 'Initial trust radius for KMotionX iterative inverse kinematics solver',
  defaultValue: 1.0,
  unit: '',
};

/**
 * Computes 2-link planar arm elbow position in XY for SCARA / 2-axis robot visualization.
 */
function solvePlanar2LinkLinks(
  tip: Vec3,
  l1Mm: number,
  l2Mm: number,
): Array<[Vec3, Vec3]> {
  const base: Vec3 = { x: 0, y: 0, z: tip.z + 25 };
  const d = Math.hypot(tip.x, tip.y);
  const clampedD = Math.max(1e-3, Math.min(d, l1Mm + l2Mm - 1e-3));
  const cosAngle = Math.max(
    -1,
    Math.min(1, (l1Mm * l1Mm + clampedD * clampedD - l2Mm * l2Mm) / (2 * l1Mm * clampedD)),
  );
  const baseAngle = Math.atan2(tip.y, tip.x) + Math.acos(cosAngle);
  const elbow: Vec3 = {
    x: l1Mm * Math.cos(baseAngle),
    y: l1Mm * Math.sin(baseAngle),
    z: base.z,
  };
  const wrist: Vec3 = { x: tip.x, y: tip.y, z: base.z };
  return [
    [{ x: 0, y: 0, z: 0 }, base],
    [base, elbow],
    [elbow, wrist],
    [wrist, tip],
  ];
}

export const KINEMATICS_MODELS: readonly KinematicsModel[] = [
  {
    id: 'Cartesian',
    label: 'Cartesian (Default Linear)',
    shortLabel: 'Cartesian',
    category: 'cartesian',
    description:
      'Standard 3–8 axis linear Cartesian kinematics (active when data/Kinematics.txt is absent).',
    parameterDefs: [],
    getToolPose: (pos) => ({
      tip: { x: pos.x, y: pos.y, z: pos.z },
      axis: Z_UP,
    }),
  },
  {
    id: '5AxisTableAC',
    label: '5-Axis Table A/C (Trunnion)',
    shortLabel: '5-Axis Table AC',
    category: '5axis-table',
    description: '2-axis rotary trunnion table: A tilts around X, C rotates around Z.',
    parameterDefs: [MAX_CORR_PARAM],
    getToolPose: (pos) => {
      const a = pos.a ?? 0;
      const c = pos.c ?? 0;
      // Tool relative to rotated workpiece: inverse of R_x(a) * R_z(c) applied to +Z
      const axis = normalizeVec3(rotateZ(rotateX(Z_UP, -a), -c));
      return {
        tip: { x: pos.x, y: pos.y, z: pos.z },
        axis,
        tableRotationDeg: { x: a, y: 0, z: c },
      };
    },
  },
  {
    id: 'Kinematics5AxisTableAB',
    label: '5-Axis Table A/B',
    shortLabel: '5-Axis Table AB',
    category: '5axis-table',
    description: '2-axis rotary table: A rotates around X, B rotates around Y.',
    parameterDefs: [
      {
        key: 'BTableAZeroZZero',
        label: 'B-Table Z Zero',
        description: 'Z distance from B-table center to zero at A=0',
        defaultValue: 0,
        unit: 'in',
      },
      {
        key: 'BTableAZeroXCenterpoint',
        label: 'B-Table X Center',
        description: 'X centerpoint of B-table at A=0',
        defaultValue: 0,
        unit: 'in',
      },
      {
        key: 'BTableAZeroYCenterpoint',
        label: 'B-Table Y Center',
        description: 'Y centerpoint of B-table at A=0',
        defaultValue: 0,
        unit: 'in',
      },
      {
        key: 'ASaddleYCenterpoint',
        label: 'A-Saddle Y Center',
        description: 'Y rotation centerpoint of A-axis saddle',
        defaultValue: 0,
        unit: 'in',
      },
      {
        key: 'ASaddleZCenterpoint',
        label: 'A-Saddle Z Center',
        description: 'Z rotation centerpoint of A-axis saddle',
        defaultValue: 0,
        unit: 'in',
      },
      MAX_CORR_PARAM,
    ],
    getToolPose: (pos) => {
      const a = pos.a ?? 0;
      const b = pos.b ?? 0;
      const axis = normalizeVec3(rotateY(rotateX(Z_UP, -a), -b));
      return {
        tip: { x: pos.x, y: pos.y, z: pos.z },
        axis,
        tableRotationDeg: { x: a, y: b, z: 0 },
      };
    },
  },
  {
    id: '5AxisTableBC',
    label: '5-Axis Table B/C',
    shortLabel: '5-Axis Table BC',
    category: '5axis-table',
    description: '2-axis rotary table: B tilts around Y, C rotates around Z.',
    parameterDefs: [MAX_CORR_PARAM],
    getToolPose: (pos) => {
      const b = pos.b ?? 0;
      const c = pos.c ?? 0;
      const axis = normalizeVec3(rotateZ(rotateY(Z_UP, -b), -c));
      return {
        tip: { x: pos.x, y: pos.y, z: pos.z },
        axis,
        tableRotationDeg: { x: 0, y: b, z: c },
      };
    },
  },
  {
    id: 'Kinematics5AxisTableAGimbalB',
    label: '5-Axis Table A + Gimbal B (Hybrid)',
    shortLabel: '5-Axis Table A / Head B',
    category: '5axis-hybrid',
    description: 'Hybrid 5-axis: workpiece table rotates around A (X), spindle head tilts around B (Y).',
    parameterDefs: [
      {
        key: 'PivotToChuckLength',
        label: 'Pivot to Chuck Length',
        description: 'Distance from B-axis spindle pivot to tool chuck face',
        defaultValue: 6.0,
        unit: 'in',
      },
      MAX_CORR_PARAM,
    ],
    getToolPose: (pos) => {
      const a = pos.a ?? 0;
      const b = pos.b ?? 0;
      // Head tilts by +B around Y, table rotates by +A around X
      const axis = normalizeVec3(rotateX(rotateY(Z_UP, b), -a));
      return {
        tip: { x: pos.x, y: pos.y, z: pos.z },
        axis,
        tableRotationDeg: { x: a, y: 0, z: 0 },
      };
    },
  },
  {
    id: '5AxisGimbalAB',
    label: '5-Axis Gimbal A/B (Head-Head)',
    shortLabel: '5-Axis Gimbal AB',
    category: '5axis-gimbal',
    description: '2-axis tilting spindle head: A rotates around X, B rotates around Y.',
    parameterDefs: [
      {
        key: 'PivotToChuckLength',
        label: 'Pivot to Chuck Length',
        description: 'Distance from gimbal pivot to tool chuck face',
        defaultValue: 6.0,
        unit: 'in',
      },
      MAX_CORR_PARAM,
    ],
    getToolPose: (pos) => {
      const a = pos.a ?? 0;
      const b = pos.b ?? 0;
      const axis = normalizeVec3(rotateX(rotateY(Z_UP, b), a));
      return {
        tip: { x: pos.x, y: pos.y, z: pos.z },
        axis,
      };
    },
  },
  {
    id: '5AxisGimbalCB',
    label: '5-Axis Gimbal C/B (Head-Head)',
    shortLabel: '5-Axis Gimbal CB',
    category: '5axis-gimbal',
    description: '2-axis tilting spindle head: C rotates around Z, B tilts around Y.',
    parameterDefs: [
      {
        key: 'PivotToChuckLength',
        label: 'Pivot to Chuck Length',
        description: 'Distance from gimbal pivot to tool chuck face',
        defaultValue: 6.0,
        unit: 'in',
      },
      MAX_CORR_PARAM,
    ],
    getToolPose: (pos) => {
      const b = pos.b ?? 0;
      const c = pos.c ?? 0;
      const axis = normalizeVec3(rotateZ(rotateY(Z_UP, b), c));
      return {
        tip: { x: pos.x, y: pos.y, z: pos.z },
        axis,
      };
    },
  },
  {
    id: 'Scara',
    label: 'SCARA Robot Arm',
    shortLabel: 'SCARA',
    category: 'robot',
    description: '2-link horizontal articulated SCARA arm with vertical Z quill.',
    parameterDefs: [MAX_CORR_PARAM],
    getToolPose: (pos) => ({
      tip: { x: pos.x, y: pos.y, z: pos.z },
      axis: Z_UP,
    }),
    getLinkSegments: (pos) =>
      solvePlanar2LinkLinks({ x: pos.x, y: pos.y, z: pos.z }, 160, 140),
  },
  {
    id: 'Kinematics2AxisRobot',
    label: '2-Axis Planar Robot',
    shortLabel: '2-Axis Robot',
    category: 'robot',
    description: '2-link planar robotic arm kinematics.',
    parameterDefs: [MAX_CORR_PARAM],
    getToolPose: (pos) => ({
      tip: { x: pos.x, y: pos.y, z: pos.z },
      axis: Z_UP,
    }),
    getLinkSegments: (pos) =>
      solvePlanar2LinkLinks({ x: pos.x, y: pos.y, z: pos.z }, 150, 150),
  },
  {
    id: '3Link',
    label: '3-Link Planar Robot',
    shortLabel: '3-Link Robot',
    category: 'robot',
    description: '3-link planar articulated robot kinematics.',
    parameterDefs: [MAX_CORR_PARAM],
    getToolPose: (pos) => ({
      tip: { x: pos.x, y: pos.y, z: pos.z },
      axis: Z_UP,
    }),
    getLinkSegments: (pos) =>
      solvePlanar2LinkLinks({ x: pos.x, y: pos.y, z: pos.z }, 140, 140),
  },
  {
    id: 'Kinematics3Rod',
    label: '3-Rod Parallel Mechanism',
    shortLabel: '3-Rod Parallel',
    category: 'parallel',
    description: '3-rod parallel tripod/delta mechanism.',
    parameterDefs: [MAX_CORR_PARAM],
    getToolPose: (pos) => ({
      tip: { x: pos.x, y: pos.y, z: pos.z },
      axis: Z_UP,
    }),
    getLinkSegments: (pos) => {
      const tip: Vec3 = { x: pos.x, y: pos.y, z: pos.z };
      const topZ = Math.max(tip.z + 120, 140);
      const r = 140;
      return [0, 120, 240].map((deg) => {
        const rad = deg * DEG_TO_RAD;
        return [{ x: r * Math.cos(rad), y: r * Math.sin(rad), z: topZ }, tip];
      });
    },
  },
  {
    id: 'Geppetto',
    label: 'Geppetto 6-Cable Parallel',
    shortLabel: 'Geppetto',
    category: 'parallel',
    description: '6-axis cable-driven parallel robot (Geppetto).',
    parameterDefs: [MAX_CORR_PARAM],
    getToolPose: (pos) => ({
      tip: { x: pos.x, y: pos.y, z: pos.z },
      axis: Z_UP,
    }),
  },
  {
    id: 'GeppettoExtrude',
    label: 'Geppetto + Extruder',
    shortLabel: 'Geppetto Extrude',
    category: 'parallel',
    description: 'Geppetto parallel robot with 3D-printer extruder axis.',
    parameterDefs: [MAX_CORR_PARAM],
    getToolPose: (pos) => ({
      tip: { x: pos.x, y: pos.y, z: pos.z },
      axis: Z_UP,
    }),
  },
] as const;

const MODEL_MAP = new Map<KinematicsType, KinematicsModel>(
  KINEMATICS_MODELS.map((m) => [m.id, m]),
);

const KNOWN_TYPES = new Set<string>(KINEMATICS_MODELS.map((m) => m.id));

export function getKinematicsModel(type: KinematicsType): KinematicsModel {
  return MODEL_MAP.get(type) ?? KINEMATICS_MODELS[0]!;
}

export function createDefaultKinematicsConfig(type: KinematicsType = 'Cartesian'): KinematicsConfig {
  const model = getKinematicsModel(type);
  const params: Record<string, number> = {};
  for (const def of model.parameterDefs) {
    params[def.key] = def.defaultValue;
  }
  return { type, params, fromFile: false };
}

/**
 * Parses KMotionX `data/Kinematics.txt`:
 * - Line 1: exact KMotionX kinematics identifier (e.g. `5AxisTableAC`, `Kinematics3Rod`).
 * - Subsequent lines: `Key = Value` or `Key Value` numeric parameters parsed by `CKinematics::GetParameter`.
 *
 * Returns default `{ type: 'Cartesian', params: {}, fromFile: false }` when `content` is null/empty.
 */
export function parseKinematicsTxt(content: string | null | undefined): KinematicsConfig {
  if (!content || !content.trim()) {
    return { type: 'Cartesian', params: {}, fromFile: false };
  }

  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('//') && !l.startsWith(';'));

  if (lines.length === 0) {
    return { type: 'Cartesian', params: {}, fromFile: false };
  }

  const first = lines[0]!;
  const type: KinematicsType = KNOWN_TYPES.has(first) ? (first as KinematicsType) : 'Cartesian';
  const params: Record<string, number> = {};

  for (let i = 1; i < lines.length; i++) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|\s)\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(
      lines[i]!,
    );
    if (m) {
      const val = Number.parseFloat(m[2]!);
      if (Number.isFinite(val)) {
        params[m[1]!] = val;
      }
    }
  }

  return { type, params, fromFile: true };
}

/**
 * Serializes a `KinematicsConfig` into KMotionX `data/Kinematics.txt` format.
 * Note: For `'Cartesian'`, returns an empty string (KMotionX selects default Cartesian
 * when `data/Kinematics.txt` is absent).
 */
export function serializeKinematicsTxt(config: KinematicsConfig): string {
  if (config.type === 'Cartesian') {
    return '';
  }
  const lines: string[] = [config.type];
  for (const [key, val] of Object.entries(config.params)) {
    if (!key.trim() || !Number.isFinite(val)) continue;
    lines.push(`${key.trim()} = ${val}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Evaluates the 3D tool pose (`tip` & unit `axis`) for the active kinematics configuration.
 */
export function getKinematicsToolPose(config: KinematicsConfig, pos: Vec8): ToolPose {
  return getKinematicsModel(config.type).getToolPose(pos, config.params);
}

/**
 * Evaluates optional articulated 3D mechanism links for robot / parallel kinematics.
 */
export function getKinematicsLinkSegments(
  config: KinematicsConfig,
  pos: Vec8,
): Array<[Vec3, Vec3]> | null {
  const model = getKinematicsModel(config.type);
  return model.getLinkSegments ? model.getLinkSegments(pos, config.params) : null;
}
