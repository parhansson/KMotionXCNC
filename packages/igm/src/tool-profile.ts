import type { IgmSegment, IgmStock, IgmTool } from './types';

/** Millimetres from the spindle axis and above the tool tip, respectively. */
export interface ToolRZ {
  readonly r: number;
  readonly z: number;
}

export type ToolProfileEdge =
  | { kind: 'line'; from: ToolRZ; to: ToolRZ }
  | { kind: 'arc'; from: ToolRZ; to: ToolRZ; center: ToolRZ; clockwise: boolean };

/** Closed meridian loops, not a height field: one radius can have several Z values. */
export interface ToolProfilePart {
  role: 'cutting' | 'neck' | 'shank' | 'holder';
  edges: readonly ToolProfileEdge[];
  /** Cutting envelope is independent of permission to plunge into solid stock. */
  surfaces?: { peripheral: boolean; center: 'cutting' | 'non-cutting' | 'unknown' };
}

function positive(value: number, name: string) {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`Invalid ${name}: ${value}`);
  return value;
}

/** Build a closed section from its bottom centre, along the outside and back down the axis. */
function section(role: ToolProfilePart['role'], bottom: number, top: number, radius: number,
  tip: readonly ToolProfileEdge[]): ToolProfilePart {
  const edges = [...tip];
  const origin = { r: 0, z: bottom };
  let from = edges.at(-1)?.to ?? origin;
  for (const to of [{ r: radius, z: top }, { r: 0, z: top }, origin]) {
    if (from.r !== to.r || from.z !== to.z) edges.push({ kind: 'line', from, to });
    from = to;
  }
  return { role, edges };
}

/** Axial rise per mm of radius for an included point angle. */
export function coneRise(type: 'vbit' | 'drill', tipAngleDeg?: number): number {
  const angle = positive(tipAngleDeg ?? (type === 'drill' ? 118 : 90), 'tip angle');
  if (angle >= 180) throw new RangeError('Tip angle must be below 180 degrees');
  return angle === 90 ? 1 : 1 / Math.tan(angle * Math.PI / 360);
}

/** The flat and ball shapes are the two limits of a rounded cutting corner. */
export function toolCornerRadius(tool: IgmTool, radius: number): number {
  return tool.type === 'flat' ? 0 : tool.type === 'ball' ? radius : tool.cornerRadius ?? radius / 4;
}

/** A dovetail tapers from the maximum diameter at the tip to the neck. */
export function undercutHead(tool: IgmTool) {
  if (tool.type !== 'tslot' && tool.type !== 'dovetail') return;
  if (tool.shapeFile) throw new RangeError('Undercut dimensions cannot override a mesh');
  const radius = positive(tool.diameter, 'diameter') / 2;
  const neckRadius = positive(tool.neckDiameter ?? NaN, 'neck diameter') / 2;
  const height = positive(tool.headHeight ?? NaN, 'head height');
  const length = positive(tool.length, 'length');
  const stickout = positive(tool.holder?.stickoutMm ?? length, 'stickout');
  if (neckRadius >= radius) throw new RangeError('Neck diameter must be smaller than head diameter');
  if (height >= Math.min(length, stickout)) throw new RangeError('Head must leave neck clearance below holder');
  if (tool.centerCutting !== undefined && typeof tool.centerCutting !== 'boolean') {
    throw new RangeError('Invalid center cutting capability');
  }
  const stepped = tool.neckLength !== undefined || tool.shankDiameter !== undefined;
  const neckEnd = stepped ? height + positive(tool.neckLength ?? NaN, 'neck length') : stickout;
  const shankRadius = stepped ? positive(tool.shankDiameter ?? NaN, 'shank diameter') / 2 : undefined;
  if (stepped && neckEnd >= stickout) throw new RangeError('Neck must leave room for the exposed shank');
  const surfaces: NonNullable<ToolProfilePart['surfaces']> = {
    peripheral: true,
    center: tool.centerCutting === undefined ? 'unknown' : tool.centerCutting ? 'cutting' : 'non-cutting',
  };
  return { radius, neckRadius, height, topRadius: tool.type === 'tslot' ? radius : neckRadius,
    neckEnd, shankRadius, stickout, surfaces };
}

/** Only the head removes material. Legacy tools have no separate exposed shank. */
export function undercutBody(head: NonNullable<ReturnType<typeof undercutHead>>) {
  const zones: { role: 'neck' | 'shank'; z0: number; z1: number; radius: number }[] = [
    { role: 'neck', z0: head.height, z1: head.neckEnd, radius: head.neckRadius },
  ];
  if (head.shankRadius !== undefined) zones.push({
    role: 'shank', z0: head.neckEnd, z1: head.stickout, radius: head.shankRadius,
  });
  return zones;
}

/** Advisory only: a prior cut may already have cleared the centreline.
 * No inference about tooth clearance from the revolved head envelope. */
export function centerPlungeWarning(tool: IgmTool, move: IgmSegment, stock?: IgmStock | null) {
  if ((tool.type !== 'tslot' && tool.type !== 'dovetail') || tool.centerCutting === true ||
      move.type !== 'line' || move.kind !== 'cut') return;
  const { start, end } = move;
  if (start.a || start.b || start.c || end.a || end.b || end.c ||
      start.x !== end.x || start.y !== end.y || end.z >= start.z) return;
  if (stock?.type === 'box' && (start.x < stock.min.x || start.x > stock.max.x ||
      start.y < stock.min.y || start.y > stock.max.y ||
      end.z >= stock.max.z || start.z <= stock.min.z)) return;
  const status = tool.centerCutting === false ? 'not center-cutting' : 'center cutting unknown';
  return `T${tool.number}: ${status}. Check for a clear entry before plunging.`;
}

/** Parametric tools only. Stickout is not flute length. */
export function buildToolProfile(tool: IgmTool, fluteLengthMm: number): ToolProfilePart[] {
  const radius = positive(tool.diameter, 'diameter') / 2;
  const stickout = positive(tool.holder?.stickoutMm ?? tool.length, 'stickout');
  if (positive(fluteLengthMm, 'flute length') > stickout) throw new RangeError('Flutes exceed stickout');
  if (tool.shapeFile) throw new Error('Mesh tools require an explicit profile');
  const tip: ToolProfileEdge[] = [];
  const origin = { r: 0, z: 0 };
  const head = undercutHead(tool);
  switch (tool.type) {
    case 'tslot':
    case 'dovetail':
      if (fluteLengthMm !== head!.height) throw new RangeError('Flute length must match head height');
      tip.push({ kind: 'line', from: origin, to: { r: radius, z: 0 } });
      break;
    case 'flat':
    case 'ball':
    case 'bullnose': {
      const corner = toolCornerRadius(tool, radius);
      if (!Number.isFinite(corner) || corner < 0 || corner > radius) throw new RangeError('Invalid corner radius');
      const tangent = { r: radius - corner, z: 0 };
      if (tangent.r > 0) tip.push({ kind: 'line', from: origin, to: tangent });
      if (corner > 0) tip.push({
        kind: 'arc', from: tangent, to: { r: radius, z: corner },
        center: { r: tangent.r, z: corner }, clockwise: false,
      });
      break;
    }
    case 'vbit':
    case 'drill': {
      const height = radius * coneRise(tool.type, tool.tipAngleDeg);
      tip.push({ kind: 'line', from: origin, to: { r: radius, z: height } });
      break;
    }
    default:
      throw new Error(`Unsupported parametric tool: ${tool.type}`);
  }
  if (tip.at(-1)!.to.z > fluteLengthMm) throw new RangeError('Tip exceeds flute length');
  const parts = [section('cutting', 0, fluteLengthMm, head?.topRadius ?? radius, tip)];
  if (head) {
    parts[0]!.surfaces = head.surfaces;
    for (const { role, z0, z1, radius: r } of undercutBody(head)) {
      parts.push(section(role, z0, z1, r, [
        { kind: 'line', from: { r: 0, z: z0 }, to: { r, z: z0 } },
      ]));
    }
  } else if (stickout > fluteLengthMm) {
    parts.push(section('shank', fluteLengthMm, stickout, radius, [
      { kind: 'line', from: { r: 0, z: fluteLengthMm }, to: { r: radius, z: fluteLengthMm } },
    ]));
  }
  let z = stickout;
  for (const segment of tool.holder?.segments ?? []) {
    const bottom = positive(segment.bottomDiameter, 'holder bottom diameter') / 2;
    const top = positive(segment.topDiameter, 'holder top diameter') / 2;
    const end = z + positive(segment.height, 'holder height');
    parts.push(section('holder', z, end, top, [
      { kind: 'line', from: { r: 0, z }, to: { r: bottom, z } },
    ]));
    z = end;
  }
  return parts;
}
