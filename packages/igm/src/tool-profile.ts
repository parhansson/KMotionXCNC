import type { IgmTool } from './types';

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

/** Parametric tools only. Require an explicit cutting length: stickout is not flute length.
 * The cylindrical shank has the nominal diameter; no neck dimensions are inferred. */
export function buildToolProfile(tool: IgmTool, fluteLengthMm: number): ToolProfilePart[] {
  const radius = positive(tool.diameter, 'diameter') / 2;
  const stickout = positive(tool.holder?.stickoutMm ?? tool.length, 'stickout');
  if (positive(fluteLengthMm, 'flute length') > stickout) throw new RangeError('Flutes exceed stickout');
  if (tool.shapeFile) throw new Error('Mesh tools require an explicit profile');
  const tip: ToolProfileEdge[] = [];
  const origin = { r: 0, z: 0 };
  switch (tool.type) {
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
  const parts = [section('cutting', 0, fluteLengthMm, radius, tip)];
  if (stickout > fluteLengthMm) {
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
