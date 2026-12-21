import type { IgmTool, MeshGeometryData, RadialToolProfile } from './types';

export type ToolPartRole = 'tip' | 'shank' | 'holder' | 'laser' | 'imported';

export interface ToolMeshPart {
  mesh: MeshGeometryData;
  role: ToolPartRole;
}

/**
 * Builds a Z-up revolved mesh from `[radius, z]` profile pairs (tip at Z = 0).
 * Each segment gets exact outward normals so flat caps and conical tips shade crisply.
 */
function buildRevolvedMesh(
  profile: ReadonlyArray<readonly [number, number]>,
  segments = 28,
): MeshGeometryData {
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];

  for (let p = 0; p < profile.length - 1; p++) {
    const [r0, z0] = profile[p]!;
    const [r1, z1] = profile[p + 1]!;
    const dr = r1 - r0;
    const dz = z1 - z0;
    const len = Math.hypot(dr, dz);
    if (len < 1e-6) continue;
    // Outward normal in (r, z) plane is (dz, -dr)
    const nr = dz / len;
    const nz = -dr / len;
    const base = pos.length / 3;
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      pos.push(ca * r0, sa * r0, z0, ca * r1, sa * r1, z1);
      norm.push(ca * nr, sa * nr, nz, ca * nr, sa * nr, nz);
      if (i < segments) {
        const b = base + i * 2;
        idx.push(b, b + 2, b + 3, b, b + 3, b + 1);
      }
    }
  }

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
  };
}

/**
 * Builds a smooth Z-up revolved 3D "spinning envelope" mesh from an extracted
 * `RadialToolProfile` (using `axialRadiusSamples`, supporting undercuts like T-slots
 * and dovetails). Useful for rendering the exact cutting volume in 3D views.
 */
export function buildRevolvedProfileMesh(
  profile: RadialToolProfile,
  segments = 32,
): MeshGeometryData | null {
  const arr = profile.axialRadiusSamples;
  const h = profile.height ?? 0;
  if (!arr || arr.length < 2 || h <= 1e-6) return null;
  const pts: Array<[number, number]> = [[0.01, 0]];
  for (let i = 0; i < arr.length; i++) {
    const z = (i / (arr.length - 1)) * h;
    pts.push([Math.max(0.01, arr[i]!), z]);
  }
  pts.push([0.01, h]);
  return buildRevolvedMesh(pts, segments);
}

function buildHolderMesh(tool: IgmTool): MeshGeometryData | null {
  const holder = tool.holder;
  if (!holder || !holder.segments || holder.segments.length === 0) return null;
  const fallbackStickout = Math.max(tool.length || 0, Math.max((tool.diameter || 6) * 2, 16));
  let curZ = Math.max(1, holder.stickoutMm ?? fallbackStickout);
  const pts: Array<[number, number]> = [[0.02, curZ]];
  for (const seg of holder.segments) {
    const h = Math.max(0.5, seg.height);
    const rBot = Math.max(0.5, seg.bottomDiameter * 0.5);
    const rTop = Math.max(0.5, seg.topDiameter * 0.5);
    pts.push([rBot, curZ], [rTop, curZ + h]);
    curZ += h;
  }
  pts.push([0.02, curZ]);
  return buildRevolvedMesh(pts, 32);
}

/**
 * Shared, renderer-agnostic 3D CNC tool geometry generator (zero Three.js dependencies).
 * Produces identical multi-material parts (cutting tip + steel shank + optional holder,
 * translucent laser cone, compact default cone, or imported 3D mesh) for BOTH WebGPU and WebGL renderers.
 */
export function buildToolRenderParts(
  tool: IgmTool | null,
  importedMesh?: MeshGeometryData | null,
): ToolMeshPart[] {
  const parts = buildToolBodyParts(tool, importedMesh);
  if (tool && tool.type !== 'laser' && tool.holder && tool.holder.segments.length > 0) {
    const holderMesh = buildHolderMesh(tool);
    if (holderMesh) {
      parts.push({ mesh: holderMesh, role: 'holder' });
    }
  }
  return parts;
}

function buildToolBodyParts(
  tool: IgmTool | null,
  importedMesh?: MeshGeometryData | null,
): ToolMeshPart[] {
  if ((!tool || tool.type === 'custom') && importedMesh && importedMesh.positions.length >= 9) {
    return [{ mesh: importedMesh, role: 'imported' }];
  }

  if (!tool) {
    // Compact default inverted cone: tip at (0,0,0), base at Z = +14 mm
    const cone = buildRevolvedMesh(
      [
        [0.02, 0],
        [3.5, 14],
        [0.02, 14],
      ],
      20,
    );
    return [{ mesh: cone, role: 'tip' }];
  }

  const radius = Math.max((tool.diameter || 6) / 2, 0.5);
  const totalLen = Math.max(tool.length || 0, Math.max((tool.diameter || 6) * 2, 16));

  switch (tool.type) {
    case 'laser': {
      const beamRadius = Math.max(radius, 1.5);
      const beam = buildRevolvedMesh(
        [
          [0.02, 0],
          [beamRadius, totalLen],
          [0.02, totalLen],
        ],
        24,
      );
      return [{ mesh: beam, role: 'laser' }];
    }

    case 'ball': {
      const tipProfile: Array<[number, number]> = [];
      const steps = 10;
      for (let i = 0; i <= steps; i++) {
        const a = (i / steps) * (Math.PI / 2);
        tipProfile.push([Math.max(0.01, Math.sin(a) * radius), radius - Math.cos(a) * radius]);
      }
      const parts: ToolMeshPart[] = [{ mesh: buildRevolvedMesh(tipProfile), role: 'tip' }];
      const shaftLen = Math.max(totalLen - radius, 1);
      if (shaftLen > 0.5) {
        parts.push({
          mesh: buildRevolvedMesh([
            [radius, radius],
            [radius, radius + shaftLen],
            [0.02, radius + shaftLen],
          ]),
          role: 'shank',
        });
      }
      return parts;
    }

    case 'drill':
    case 'vbit': {
      const defaultAngle = tool.type === 'drill' ? 118 : 90;
      const angleDeg = Math.max(10, Math.min(170, tool.tipAngleDeg ?? defaultAngle));
      const halfRad = (angleDeg * Math.PI) / 360;
      const tipHeight = Math.min(totalLen, Math.max(0.5, radius / Math.tan(halfRad)));
      const parts: ToolMeshPart[] = [
        {
          mesh: buildRevolvedMesh([
            [0.02, 0],
            [radius, tipHeight],
          ]),
          role: 'tip',
        },
      ];
      const shaftLen = totalLen - tipHeight;
      if (shaftLen > 0.5) {
        parts.push({
          mesh: buildRevolvedMesh([
            [radius, tipHeight],
            [radius, totalLen],
            [0.02, totalLen],
          ]),
          role: 'shank',
        });
      } else {
        // Cap the top of the cone if there is no shank
        parts[0] = {
          mesh: buildRevolvedMesh([
            [0.02, 0],
            [radius, tipHeight],
            [0.02, tipHeight],
          ]),
          role: 'tip',
        };
      }
      return parts;
    }

    case 'bullnose': {
      const cr = Math.min(Math.max(tool.cornerRadius ?? radius * 0.25, 0.1), radius * 0.98);
      const bottomR = Math.max(radius - cr, 0.02);
      const tipProfile: Array<[number, number]> = [[0.02, 0]];
      if (bottomR > 0.04) {
        tipProfile.push([bottomR, 0]);
      }
      const arcSteps = 10;
      for (let i = 1; i <= arcSteps; i++) {
        const theta = (Math.PI * 0.5 * i) / arcSteps;
        tipProfile.push([
          bottomR + Math.sin(theta) * cr,
          cr * (1 - Math.cos(theta)),
        ]);
      }
      const parts: ToolMeshPart[] = [
        {
          mesh: buildRevolvedMesh(tipProfile),
          role: 'tip',
        },
      ];
      const shaftLen = Math.max(totalLen - cr, 1);
      if (shaftLen > 0.5) {
        parts.push({
          mesh: buildRevolvedMesh([
            [radius, cr],
            [radius, cr + shaftLen],
            [0.02, cr + shaftLen],
          ]),
          role: 'shank',
        });
      }
      return parts;
    }

    case 'flat':
    case 'custom':
    default: {
      const fluteLen = Math.min(totalLen * 0.55, Math.max(radius * 4, 8));
      const shaftLen = totalLen - fluteLen;
      if (shaftLen > 0.5) {
        return [
          {
            mesh: buildRevolvedMesh([
              [0.02, 0],
              [radius, 0],
              [radius, fluteLen],
            ]),
            role: 'tip',
          },
          {
            mesh: buildRevolvedMesh([
              [radius, fluteLen],
              [radius, totalLen],
              [0.02, totalLen],
            ]),
            role: 'shank',
          },
        ];
      }
      return [
        {
          mesh: buildRevolvedMesh([
            [0.02, 0],
            [radius, 0],
            [radius, totalLen],
            [0.02, totalLen],
          ]),
          role: 'tip',
        },
      ];
    }
  }
}
