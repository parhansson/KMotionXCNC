import { connects, continuesRow, planLinearSweep, sweepOrder } from './sweep-ordering.js';
import { recoverSweep } from './boolean-recovery.js';
import { createClearanceCheck, SweepClearanceError } from './sweep-validation.js';
import type {
  BRepBooleanSubtractOptions,
  BRepFaceInfo,
  BRepImportResult,
  BRepStockSpec,
  BRepSurfaceType,
  BRepToolVolumeSpec,
  CadKernelService,
  IgmDocument,
  IgmSegment,
  PluginStockSimMeshData,
  Vec3,
} from '@kmxcnc/plugin-sdk';
import initOpenCascade from 'replicad-opencascadejs/src/replicad_single.js';
import { makeProfileSweep } from './profile-sweep.js';
import { DisplayEdges } from './display-edges.js';
import { createBallRasterIndex, isBallLine } from './ball-raster.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type OcctInstance = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type OcctShape = any;

export interface OcctKernelOptions {
  /** Local OCCT experiment only. Never exposed as an export mode. */
  sweepProbe?: {
    rowSize: number;
    buildMs: number;
    booleanMs: number;
    checkMs: number;
    attempts: number;
    coreFuses: number;
    reversedRamps: number;
    inspectImport?: (oc: OcctInstance, shape: OcctShape) => void;
    wasmBytes: number;
  };
  /** Resolved URL or filesystem path to `replicad_single.wasm`. */
  wasmUrl?: string;
  createSegmentId?: () => string;
  flattenSegment?: (seg: IgmSegment, toleranceMm?: number) => Vec3[];
}

let sharedOcctPromise: Promise<OcctInstance> | null = null;

async function loadOcctInstance(wasmUrl?: string): Promise<OcctInstance> {
  if (!sharedOcctPromise) {
    const factory = initOpenCascade as unknown as (opts?: {
      locateFile?: (file: string) => string;
    }) => Promise<OcctInstance>;
    sharedOcctPromise = Promise.resolve(
      factory({
        locateFile: (file: string) => {
          if (file.endsWith('.wasm') && wasmUrl) {
            return wasmUrl;
          }
          return file;
        },
      }),
    ).catch((err) => {
      sharedOcctPromise = null;
      throw err;
    });
  }
  return sharedOcctPromise;
}

function defaultCreateSegmentId(): string {
  return `brep-${Math.random().toString(36).slice(2, 10)}`;
}

function mapSurfaceType(oc: OcctInstance, surfType: unknown): BRepSurfaceType {
  const T = oc.GeomAbs_SurfaceType;
  if (surfType === T.GeomAbs_Plane) return 'plane';
  if (surfType === T.GeomAbs_Cylinder) return 'cylinder';
  if (surfType === T.GeomAbs_Cone) return 'cone';
  if (surfType === T.GeomAbs_Sphere) return 'sphere';
  if (surfType === T.GeomAbs_Torus) return 'torus';
  return 'freeform';
}

/** One normal per triangulation node, never shared across B-Rep faces.
 * The adaptor already applies the face location. Zero means use the facet. */
function surfaceNormals(
  oc: OcctInstance, surface: OcctShape, tri: OcctShape, nodeCount: number, reversed: boolean,
): Float32Array | undefined {
  if (!tri.HasUVNodes()) return;
  const result = new Float32Array(nodeCount * 3);
  const point = new oc.gp_Pnt_1();
  const du = new oc.gp_Vec_1();
  const dv = new oc.gp_Vec_1();
  try {
    for (let i = 0; i < result.length; i += 3) {
      const uv = tri.UVNode(i / 3 + 1);
      try {
        surface.D1(uv.X(), uv.Y(), point, du, dv);
      } catch {
        // A trimmed or non-C1 surface may not admit derivatives here.
        continue;
      } finally {
        uv.delete();
      }
      const ux = du.X(), uy = du.Y(), uz = du.Z();
      const vx = dv.X(), vy = dv.Y(), vz = dv.Z();
      const x = uy * vz - uz * vy;
      const y = uz * vx - ux * vz;
      const z = ux * vy - uy * vx;
      const length = Math.hypot(x, y, z);
      if (!Number.isFinite(length) || length < 1e-12) continue;
      const scale = (reversed ? -1 : 1) / length;
      result[i] = x * scale;
      result[i + 1] = y * scale;
      result[i + 2] = z * scale;
    }
    return result;
  } finally {
    dv.delete();
    du.delete();
    point.delete();
  }
}

function tessellateShapeWithFaces(
  oc: OcctInstance,
  shape: OcctShape,
  linearDeflectionMm = 0.1,
  angularDeflection = 0.35,
): {
  mesh: PluginStockSimMeshData;
  edges: BRepImportResult['edges'];
  faces: BRepFaceInfo[];
  bounds: { min: Vec3; max: Vec3 };
} {
  const deflection = Math.max(0.005, linearDeflectionMm);
  const mesher = new oc.BRepMesh_IncrementalMesh_2(shape, deflection, false, angularDeflection, false);
  const edges = new DisplayEdges(oc);
  try {
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    const faceIds: number[] = [];
    const faces: BRepFaceInfo[] = [];

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    const explorer = new oc.TopExp_Explorer_2(
      shape,
      oc.TopAbs_ShapeEnum.TopAbs_FACE,
      oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
    );
    let faceId = 0;

    try {
      while (explorer.More()) {
        const faceShape = explorer.Current();
        const face = oc.TopoDS.Face_1(faceShape);
        const location = new oc.TopLoc_Location_1();
        const triHandle = oc.BRep_Tool.Triangulation(face, location, 0);

        let faceMinZ = Infinity;
        let faceMaxZ = -Infinity;
        let faceMinX = Infinity;
        let faceMaxX = -Infinity;
        let faceMinY = Infinity;
        let faceMaxY = -Infinity;

        const adaptor = new oc.BRepAdaptor_Surface_2(face, true);
        const surfaceType = mapSurfaceType(oc, adaptor.GetType());
        const isReversed = face.Orientation_1() === oc.TopAbs_Orientation.TopAbs_REVERSED;
        let normal: Vec3 | undefined;
        let axis: Vec3 | undefined;
        let center: Vec3 | undefined;
        let radius: number | undefined;

        try {
          if (surfaceType === 'cylinder') {
            const cyl = adaptor.Cylinder();
            const ax = cyl.Axis();
            const dir = ax.Direction();
            const loc = ax.Location();
            axis = { x: dir.X(), y: dir.Y(), z: dir.Z() };
            center = { x: loc.X(), y: loc.Y(), z: loc.Z() };
            radius = cyl.Radius();
            loc.delete();
            dir.delete();
            ax.delete();
            cyl.delete();
          } else if (surfaceType === 'sphere') {
            const sph = adaptor.Sphere();
            const loc = sph.Location();
            center = { x: loc.X(), y: loc.Y(), z: loc.Z() };
            radius = sph.Radius();
            loc.delete();
            sph.delete();
          }
        } catch {
          // Keep basic surfaceType if analytic accessor throws
        }
        if (triHandle && !triHandle.IsNull()) {
          const tri = triHandle.get();
          const nbNodes = tri.NbNodes();
          const nbTris = tri.NbTriangles();
          const trsf = location.Transformation();

          const localVerts = new Float32Array(nbNodes * 3);
          const sphereCenter = surfaceType === 'sphere' ? center : undefined;
          const smooth = sphereCenter ? new Float32Array(nbNodes * 3) :
            surfaceType === 'plane' ? undefined : surfaceNormals(oc, adaptor, tri, nbNodes, isReversed);
          for (let i = 1; i <= nbNodes; i++) {
            const p = tri.Node(i);
            const pt = p.Transformed(trsf);
            const x = pt.X();
            const y = pt.Y();
            const z = pt.Z();
            if (sphereCenter && smooth) {
              // Radial normals are defined even at UV poles. Subtract before
              // rounding the located coordinates to Float32 for rendering.
              const dx = x - sphereCenter.x, dy = y - sphereCenter.y, dz = z - sphereCenter.z;
              const len = Math.hypot(dx, dy, dz);
              if (Number.isFinite(len) && len > 1e-12) {
                const scale = (isReversed ? -1 : 1) / len;
                smooth[(i - 1) * 3] = dx * scale;
                smooth[(i - 1) * 3 + 1] = dy * scale;
                smooth[(i - 1) * 3 + 2] = dz * scale;
              }
            }
            localVerts[(i - 1) * 3 + 0] = x;
            localVerts[(i - 1) * 3 + 1] = y;
            localVerts[(i - 1) * 3 + 2] = z;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (z < minZ) minZ = z;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
            if (z > maxZ) maxZ = z;
            if (x < faceMinX) faceMinX = x;
            if (x > faceMaxX) faceMaxX = x;
            if (y < faceMinY) faceMinY = y;
            if (y > faceMaxY) faceMaxY = y;
            if (z < faceMinZ) faceMinZ = z;
            if (z > faceMaxZ) faceMaxZ = z;
            pt.delete();
            p.delete();
          }

          const appendNormal = (node: number, nx: number, ny: number, nz: number, validFacet: boolean) => {
            const i = node * 3;
            if (smooth) {
              const x = smooth[i]!, y = smooth[i + 1]!, z = smooth[i + 2]!;
              if (x || y || z) {
                // Never let an arbitrary fallback axis at a degenerate triangle flip a pole.
                const sign = validFacet && x * nx + y * ny + z * nz < 0 ? -1 : 1;
                normals.push(sign * x, sign * y, sign * z);
                return;
              }
            }
            normals.push(nx, ny, nz);
          };

          // Keep the triangle stream and face IDs identical for picking and 3D CAM.
          for (let t = 1; t <= nbTris; t++) {
            const polyTri = tri.Triangle(t);
            const i1 = polyTri.Value(1) - 1;
            const i2 = (isReversed ? polyTri.Value(3) : polyTri.Value(2)) - 1;
            const i3 = (isReversed ? polyTri.Value(2) : polyTri.Value(3)) - 1;
            polyTri.delete();

            const x1 = localVerts[i1 * 3]!;
            const y1 = localVerts[i1 * 3 + 1]!;
            const z1 = localVerts[i1 * 3 + 2]!;
            const x2 = localVerts[i2 * 3]!;
            const y2 = localVerts[i2 * 3 + 1]!;
            const z2 = localVerts[i2 * 3 + 2]!;
            const x3 = localVerts[i3 * 3]!;
            const y3 = localVerts[i3 * 3 + 1]!;
            const z3 = localVerts[i3 * 3 + 2]!;

            const ux = x2 - x1;
            const uy = y2 - y1;
            const uz = z2 - z1;
            const vx = x3 - x1;
            const vy = y3 - y1;
            const vz = z3 - z1;
            let nx = uy * vz - uz * vy;
            let ny = uz * vx - ux * vz;
            let nz = ux * vy - uy * vx;
            const nLen = Math.hypot(nx, ny, nz);
            if (nLen > 1e-12) {
              nx /= nLen;
              ny /= nLen;
              nz /= nLen;
              if (surfaceType === 'plane' && !normal) {
                normal = { x: nx, y: ny, z: nz };
              }
            } else {
              nx = 0;
              ny = 0;
              nz = 1;
            }

            const baseVertex = positions.length / 3;
            positions.push(x1, y1, z1, x2, y2, z2, x3, y3, z3);
            appendNormal(i1, nx, ny, nz, nLen > 1e-12);
            appendNormal(i2, nx, ny, nz, nLen > 1e-12);
            appendNormal(i3, nx, ny, nz, nLen > 1e-12);
            indices.push(baseVertex, baseVertex + 1, baseVertex + 2);
            faceIds.push(faceId);
          }

          edges.addFace(face, faceId, triHandle, location, localVerts);
          trsf.delete();
        }
        adaptor.delete();
        triHandle?.delete();
        location.delete();
        face.delete();
        faceShape.delete();

        if (!Number.isFinite(faceMinZ)) {
          faceMinZ = 0;
          faceMaxZ = 0;
        }
        if (surfaceType === 'plane' && Number.isFinite(faceMinX)) {
          center = {
            x: (faceMinX + faceMaxX) / 2,
            y: (faceMinY + faceMaxY) / 2,
            z: (faceMinZ + faceMaxZ) / 2,
          };
        }

        faces.push({
          faceId,
          surfaceType,
          ...(normal ? { normal } : {}),
          ...(axis ? { axis } : {}),
          ...(center ? { center } : {}),
          ...(radius !== undefined ? { radius } : {}),
          minZ: faceMinZ,
          maxZ: faceMaxZ,
        });

        faceId++;
        explorer.Next();
      }
    } finally {
      explorer.delete();
    }

    if (!Number.isFinite(minX)) {
      minX = minY = minZ = 0;
      maxX = maxY = maxZ = 0;
    }

    return {
      edges: edges.pack(),
      mesh: {
        positions: new Float32Array(positions),
        normals: new Float32Array(normals),
        indices: new Uint32Array(indices),
        faceIds: new Uint32Array(faceIds),
      },
      faces,
      bounds: {
        min: { x: minX, y: minY, z: minZ },
        max: { x: maxX, y: maxY, z: maxZ },
      },
    };
  } finally {
    edges.dispose();
    mesher.delete();
  }
}

function signedArea2D(pts: ReadonlyArray<{ x: number; y: number }>): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

function pointInPolygon2D(
  pt: { x: number; y: number },
  poly: ReadonlyArray<{ x: number; y: number }>,
): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]!.x;
    const yi = poly[i]!.y;
    const xj = poly[j]!.x;
    const yj = poly[j]!.y;
    const intersect =
      yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

interface BulgePt2D {
  x: number;
  y: number;
  bulge?: number;
}

function signedAreaBulge2D(pts: ReadonlyArray<BulgePt2D>): number {
  let area = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    area += (a.x * b.y - b.x * a.y) * 0.5;
    const bulge = a.bulge ?? 0;
    if (Math.abs(bulge) > 1e-7) {
      const chord = Math.hypot(b.x - a.x, b.y - a.y);
      if (chord > 1e-6) {
        const sweep = 4 * Math.atan(bulge);
        const r = chord / (2 * Math.sin(Math.abs(sweep) / 2));
        const segArea = 0.5 * r * r * (Math.abs(sweep) - Math.sin(Math.abs(sweep)));
        area += bulge > 0 ? segArea : -segArea;
      }
    }
  }
  return area;
}

function sampleBulgeLoopForContainment(pts: ReadonlyArray<BulgePt2D>): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    out.push({ x: a.x, y: a.y });
    const bulge = a.bulge ?? 0;
    if (Math.abs(bulge) > 1e-6) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const chord = Math.hypot(dx, dy);
      if (chord > 1e-5) {
        const sweep = 4 * Math.atan(bulge);
        const r = chord / (2 * Math.sin(Math.abs(sweep) / 2));
        const sagDist = r * Math.cos(Math.abs(sweep) / 2);
        const sign = bulge > 0 ? 1 : -1;
        // Center is to the LEFT of a->b for positive bulge (CCW) when sweep < pi, RIGHT when sweep > pi
        const ux = -dy / chord;
        const uy = dx / chord;
        const cSign = Math.abs(sweep) <= Math.PI ? sign : -sign;
        const cx = (a.x + b.x) * 0.5 + ux * sagDist * cSign;
        const cy = (a.y + b.y) * 0.5 + uy * sagDist * cSign;
        const a0 = Math.atan2(a.y - cy, a.x - cx);
        const steps = 12;
        for (let k = 1; k < steps; k++) {
          const ang = a0 + (sweep * k) / steps;
          out.push({ x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r });
        }
      }
    }
  }
  return out;
}

function reverseOpenBulgeChain(chain: ReadonlyArray<BulgePt2D>): BulgePt2D[] {
  const n = chain.length;
  const rev: BulgePt2D[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const pt = chain[i]!;
    const prevBulge = i > 0 ? (chain[i - 1]!.bulge ?? 0) : 0;
    rev.push({
      x: pt.x,
      y: pt.y,
      ...(Math.abs(prevBulge) > 1e-7 ? { bulge: -prevBulge } : {}),
    });
  }
  return rev;
}

function extractClosedLoops2D(
  doc: IgmDocument,
  flattenSeg?: (seg: IgmSegment, tol?: number) => Vec3[],
): Array<BulgePt2D[]> {
  // Each open chain has N vertices where vertex i's bulge describes edge i -> i+1 (last vertex has bulge 0)
  const chains: Array<BulgePt2D[]> = [];
  const closedDirect: Array<BulgePt2D[]> = [];
  const eps = 1e-3;

  const appendEdge = (pts: BulgePt2D[]) => {
    if (pts.length < 2) return;
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (Math.hypot(first.x - last.x, first.y - last.y) < eps && pts.length >= 3) {
      closedDirect.push(pts.slice(0, -1));
      return;
    }

    for (let i = 0; i < chains.length; i++) {
      const c = chains[i]!;
      const cFirst = c[0]!;
      const cLast = c[c.length - 1]!;
      if (Math.hypot(cLast.x - first.x, cLast.y - first.y) < eps) {
        c[c.length - 1] = { ...cLast, ...(first.bulge ? { bulge: first.bulge } : {}) };
        c.push(...pts.slice(1));
        return;
      }
      if (Math.hypot(cLast.x - last.x, cLast.y - last.y) < eps) {
        const rev = reverseOpenBulgeChain(pts);
        c[c.length - 1] = { ...cLast, ...(rev[0]!.bulge ? { bulge: rev[0]!.bulge } : {}) };
        c.push(...rev.slice(1));
        return;
      }
      if (Math.hypot(cFirst.x - last.x, cFirst.y - last.y) < eps) {
        c.unshift(...pts.slice(0, -1));
        return;
      }
      if (Math.hypot(cFirst.x - first.x, cFirst.y - first.y) < eps) {
        const rev = reverseOpenBulgeChain(pts);
        c.unshift(...rev.slice(0, -1));
        return;
      }
    }
    chains.push([...pts]);
  };

  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (seg.kind === 'rapid') continue;
      if (seg.type === 'line') {
        appendEdge([
          { x: seg.start.x, y: seg.start.y },
          { x: seg.end.x, y: seg.end.y },
        ]);
      } else if (seg.type === 'arc') {
        const r = Math.hypot(seg.start.x - seg.center.x, seg.start.y - seg.center.y);
        if (r < 1e-6) continue;
        const a0 = Math.atan2(seg.start.y - seg.center.y, seg.start.x - seg.center.x);
        const a1 = Math.atan2(seg.end.y - seg.center.y, seg.end.x - seg.center.x);
        let sweep = a1 - a0;
        const isFull = Math.hypot(seg.start.x - seg.end.x, seg.start.y - seg.end.y) < eps;
        if (isFull) {
          sweep = seg.clockwise ? -Math.PI * 2 : Math.PI * 2;
        } else if (seg.clockwise && sweep > 0) {
          sweep -= Math.PI * 2;
        } else if (!seg.clockwise && sweep < 0) {
          sweep += Math.PI * 2;
        }
        // Preserve exact analytical arc via bulge (split > 270° / full circles into two halves)
        if (Math.abs(sweep) > Math.PI * 1.5) {
          const midA = a0 + sweep * 0.5;
          const midX = seg.center.x + Math.cos(midA) * r;
          const midY = seg.center.y + Math.sin(midA) * r;
          const halfB = Math.tan(sweep / 8);
          appendEdge([
            { x: seg.start.x, y: seg.start.y, bulge: halfB },
            { x: midX, y: midY, bulge: halfB },
            { x: seg.end.x, y: seg.end.y },
          ]);
        } else {
          appendEdge([
            { x: seg.start.x, y: seg.start.y, bulge: Math.tan(sweep / 4) },
            { x: seg.end.x, y: seg.end.y },
          ]);
        }
      } else if (flattenSeg) {
        const sampled = flattenSeg(seg, 0.1);
        if (sampled.length >= 2) {
          appendEdge(sampled.map((p) => ({ x: p.x, y: p.y })));
        }
      }
    }
  }

  // Merge any chains whose endpoints meet
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < chains.length && !merged; i++) {
      for (let j = i + 1; j < chains.length && !merged; j++) {
        const a = chains[i]!;
        const b = chains[j]!;
        const aF = a[0]!;
        const aL = a[a.length - 1]!;
        const bF = b[0]!;
        const bL = b[b.length - 1]!;
        if (Math.hypot(aL.x - bF.x, aL.y - bF.y) < eps) {
          a[a.length - 1] = { ...aL, ...(bF.bulge ? { bulge: bF.bulge } : {}) };
          a.push(...b.slice(1));
          chains.splice(j, 1);
          merged = true;
        } else if (Math.hypot(aL.x - bL.x, aL.y - bL.y) < eps) {
          const rev = reverseOpenBulgeChain(b);
          a[a.length - 1] = { ...aL, ...(rev[0]!.bulge ? { bulge: rev[0]!.bulge } : {}) };
          a.push(...rev.slice(1));
          chains.splice(j, 1);
          merged = true;
        } else if (Math.hypot(aF.x - bL.x, aF.y - bL.y) < eps) {
          a.unshift(...b.slice(0, -1));
          chains.splice(j, 1);
          merged = true;
        } else if (Math.hypot(aF.x - bF.x, aF.y - bF.y) < eps) {
          const rev = reverseOpenBulgeChain(b);
          a.unshift(...rev.slice(0, -1));
          chains.splice(j, 1);
          merged = true;
        }
      }
    }
  }

  const closedLoops: Array<BulgePt2D[]> = [...closedDirect];
  for (const chain of chains) {
    if (chain.length < 3) continue;
    const first = chain[0]!;
    const last = chain[chain.length - 1]!;
    const pts =
      Math.hypot(first.x - last.x, first.y - last.y) < eps ? chain.slice(0, -1) : chain;
    if (pts.length >= 2 && Math.abs(signedAreaBulge2D(pts)) > 1e-4) {
      closedLoops.push(pts);
    }
  }
  return closedLoops;
}

function buildExtrudedPolygonSolid(
  oc: OcctInstance,
  loop: ReadonlyArray<BulgePt2D>,
  zBottom: number,
  height: number,
): OcctShape {
  const wireBuilder = new oc.BRepBuilderAPI_MakeWire_1();
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % n]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const chord = Math.hypot(dx, dy);
    if (chord < 1e-6) continue;

    const bulge = a.bulge ?? 0;
    if (Math.abs(bulge) > 1e-6) {
      const midX = (a.x + b.x) * 0.5 + (dy * 0.5) * bulge;
      const midY = (a.y + b.y) * 0.5 - (dx * 0.5) * bulge;
      const gp0 = new oc.gp_Pnt_3(a.x, a.y, zBottom);
      const gpMid = new oc.gp_Pnt_3(midX, midY, zBottom);
      const gpEnd = new oc.gp_Pnt_3(b.x, b.y, zBottom);
      const arcMaker = new oc.GC_MakeArcOfCircle_4(gp0, gpMid, gpEnd);
      let addedArc = false;
      try {
        if (arcMaker.IsDone()) {
          const trimmed = arcMaker.Value();
          const curve = new oc.Handle_Geom_Curve_2(trimmed.get());
          const edgeMaker = new oc.BRepBuilderAPI_MakeEdge_24(curve);
          try {
            if (edgeMaker.IsDone()) {
              wireBuilder.Add_1(edgeMaker.Edge());
              addedArc = true;
            }
          } finally {
            edgeMaker.delete();
            curve.delete();
            trimmed.delete();
          }
        }
      } finally {
        arcMaker.delete();
        gp0.delete();
        gpMid.delete();
        gpEnd.delete();
      }
      if (addedArc) continue;
    }

    const p1 = new oc.gp_Pnt_3(a.x, a.y, zBottom);
    const p2 = new oc.gp_Pnt_3(b.x, b.y, zBottom);
    const edgeMaker = new oc.BRepBuilderAPI_MakeEdge_3(p1, p2);
    wireBuilder.Add_1(edgeMaker.Edge());
    edgeMaker.delete();
    p1.delete();
    p2.delete();
  }
  const wire = wireBuilder.Wire();
  wireBuilder.delete();

  const faceMaker = new oc.BRepBuilderAPI_MakeFace_15(wire, true);
  const face = faceMaker.Face();
  faceMaker.delete();
  wire.delete();

  const vec = new oc.gp_Vec_4(0, 0, height);
  const prism = new oc.BRepPrimAPI_MakePrism_1(face, vec, false, true);
  const solid = prism.Shape();
  prism.delete();
  vec.delete();
  face.delete();
  return solid;
}

export function createOcctCadKernelService(options: OcctKernelOptions = {}): CadKernelService {
  const solids = new Map<string, OcctShape>();
  let nextId = 1;
  let fsCounter = 1;

  const allocSolidId = (): string => `occt-solid-${nextId++}`;
  const getSolidOrThrow = (solidId: string): OcctShape => {
    const shape = solids.get(solidId);
    if (!shape) {
      throw new Error(`OCCT B-Rep solid "${solidId}" not found (disposed or invalid id).`);
    }
    return shape;
  };

  return {
    id: 'occt-brep',
    supportsStrictSweeps: true,
    name: 'OpenCASCADE B-Rep Kernel',

    async importStep(
      bytes: ArrayBuffer,
      opts?: { linearDeflectionMm?: number },
    ): Promise<BRepImportResult> {
      const oc = await loadOcctInstance(options.wasmUrl);
      const filename = `kmx_in_${fsCounter++}.step`;
      oc.FS.writeFile(filename, new Uint8Array(bytes));

      const reader = new oc.STEPControl_Reader_1();
      const progress = new oc.Message_ProgressRange_1();
      try {
        const status = reader.ReadFile(filename);
        if (status !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) {
          throw new Error(`OpenCASCADE failed to parse STEP file (status=${String(status)}).`);
        }
        reader.TransferRoots(progress);
        const shape = reader.OneShape();
        try {
          options.sweepProbe?.inspectImport?.(oc, shape);
        } catch (error) {
          shape.delete();
          throw error;
        }
        const solidId = allocSolidId();
        solids.set(solidId, shape);

        const display = tessellateShapeWithFaces(
          oc,
          shape,
          opts?.linearDeflectionMm ?? 0.1,
        );
        return { solidId, ...display };
      } finally {
        progress.delete();
        reader.delete();
        try {
          oc.FS.unlink(filename);
        } catch {
          // ignore
        }
      }
    },

    async tessellateDisplay(solidId, linearDeflectionMm) {
      if (!Number.isFinite(linearDeflectionMm) || linearDeflectionMm <= 0) {
        throw new RangeError('Display deflection must be finite and positive.');
      }
      const oc = await loadOcctInstance(options.wasmUrl);
      const source = getSolidOrThrow(solidId);
      // This binding lacks BRepBuilderAPI_Copy. Force an identity transform
      // copy to retain explorer order (face IDs) with independent topology.
      const identity = new oc.gp_Trsf_1();
      let transform: OcctShape | undefined;
      let copy: OcctShape | undefined;
      try {
        transform = new oc.BRepBuilderAPI_Transform_2(source, identity, true);
        copy = transform.Shape();
        oc.BRepTools.Clean(copy, true);
        const { mesh, edges } = tessellateShapeWithFaces(
          oc, copy, linearDeflectionMm, linearDeflectionMm <= 0.02 ? 0.1 : linearDeflectionMm >= 0.4 ? 0.6 : 0.35,
        );
        return { mesh, edges };
      } finally {
        copy?.delete();
        transform?.delete();
        identity.delete();
      }
    },

    async exportStep(solidId: string): Promise<Uint8Array> {
      const oc = await loadOcctInstance(options.wasmUrl);
      const shape = getSolidOrThrow(solidId);
      const checkExp = new oc.TopExp_Explorer_2(
        shape,
        oc.TopAbs_ShapeEnum.TopAbs_FACE,
        oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
      );
      const hasFaces = checkExp.More();
      checkExp.delete();
      if (!hasFaces) {
        throw new Error('Cannot export empty B-Rep solid (0 faces).');
      }
      const filename = `kmx_out_${fsCounter++}.step`;

      const writer = new oc.STEPControl_Writer_1();
      const progress = new oc.Message_ProgressRange_1();
      try {
        writer.Transfer(
          shape,
          oc.STEPControl_StepModelType.STEPControl_AsIs,
          true,
          progress,
        );
        const status = writer.Write(filename);
        if (status !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) {
          throw new Error(`OpenCASCADE failed to export STEP file (status=${String(status)}).`);
        }
        const raw: Uint8Array = oc.FS.readFile(filename, { encoding: 'binary' });
        return new Uint8Array(raw);
      } finally {
        progress.delete();
        writer.delete();
        try {
          oc.FS.unlink(filename);
        } catch {
          // ignore
        }
      }
    },

    async extrudeIgmToSolid(
      doc: IgmDocument,
      extrudeOpts: { thicknessMm: number; baseZ?: number },
    ): Promise<string> {
      const oc = await loadOcctInstance(options.wasmUrl);
      const h = Math.max(0.1, Math.abs(extrudeOpts.thicknessMm));
      const baseZ = extrudeOpts.baseZ ?? -h;
      const loops = extractClosedLoops2D(doc, options.flattenSegment);

      if (loops.length === 0) {
        // Fallback: extrude stock or document bounds as a box
        const minX = doc.bounds.empty ? 0 : doc.bounds.min.x;
        const minY = doc.bounds.empty ? 0 : doc.bounds.min.y;
        const maxX = doc.bounds.empty ? 50 : Math.max(doc.bounds.max.x, minX + 1);
        const maxY = doc.bounds.empty ? 50 : Math.max(doc.bounds.max.y, minY + 1);
        const p1 = new oc.gp_Pnt_3(minX, minY, baseZ);
        const p2 = new oc.gp_Pnt_3(maxX, maxY, baseZ + h);
        const boxMaker = new oc.BRepPrimAPI_MakeBox_4(p1, p2);
        const shape = boxMaker.Shape();
        boxMaker.delete();
        p1.delete();
        p2.delete();
        const solidId = allocSolidId();
        solids.set(solidId, shape);
        return solidId;
      }

      // Sort largest absolute area first so outer contours come before holes
      const sorted = loops
        .map((pts) => ({
          pts,
          sampled: sampleBulgeLoopForContainment(pts),
          area: Math.abs(signedAreaBulge2D(pts)),
        }))
        .sort((a, b) => b.area - a.area);

      const outerLoops: Array<{
        pts: BulgePt2D[];
        sampled: Array<{ x: number; y: number }>;
        holes: Array<BulgePt2D[]>;
      }> = [];
      for (const item of sorted) {
        const probe = item.pts[0]!;
        let parent: (typeof outerLoops)[number] | null = null;
        for (const candidate of outerLoops) {
          if (pointInPolygon2D(probe, candidate.sampled)) {
            parent = candidate;
            break;
          }
        }
        if (parent) {
          parent.holes.push(item.pts);
        } else {
          outerLoops.push({ pts: item.pts, sampled: item.sampled, holes: [] });
        }
      }

      let combined: OcctShape | null = null;
      for (const outer of outerLoops) {
        let solid = buildExtrudedPolygonSolid(oc, outer.pts, baseZ, h);
        for (const hole of outer.holes) {
          const holeSolid = buildExtrudedPolygonSolid(oc, hole, baseZ - 1, h + 2);
          const progress = new oc.Message_ProgressRange_1();
          const cutOp = new oc.BRepAlgoAPI_Cut_3(solid, holeSolid, progress);
          const next = cutOp.Shape();
          cutOp.delete();
          progress.delete();
          holeSolid.delete();
          solid.delete();
          solid = next;
        }

        if (!combined) {
          combined = solid;
        } else {
          const progress = new oc.Message_ProgressRange_1();
          const fuseOp = new oc.BRepAlgoAPI_Fuse_3(combined, solid, progress);
          const next = fuseOp.Shape();
          fuseOp.delete();
          progress.delete();
          combined.delete();
          solid.delete();
          combined = next;
        }
      }

      const solidId = allocSolidId();
      solids.set(solidId, combined!);
      return solidId;
    },

    async extractFaceContours(solidId: string, faceId: number): Promise<IgmSegment[]> {
      const oc = await loadOcctInstance(options.wasmUrl);
      const shape = getSolidOrThrow(solidId);
      const mkId = options.createSegmentId ?? defaultCreateSegmentId;
      const segments: IgmSegment[] = [];

      const faceExp = new oc.TopExp_Explorer_2(
        shape,
        oc.TopAbs_ShapeEnum.TopAbs_FACE,
        oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
      );
      let idx = 0;
      let targetFace: OcctShape | null = null;
      try {
        while (faceExp.More()) {
          if (idx === faceId) {
            targetFace = oc.TopoDS.Face_1(faceExp.Current());
            break;
          }
          idx++;
          faceExp.Next();
        }
      } finally {
        faceExp.delete();
      }

      if (!targetFace) return segments;

      const edgeExp = new oc.TopExp_Explorer_2(
        targetFace,
        oc.TopAbs_ShapeEnum.TopAbs_EDGE,
        oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
      );
      try {
        while (edgeExp.More()) {
          const edge = oc.TopoDS.Edge_1(edgeExp.Current());
          const curve = new oc.BRepAdaptor_Curve_2(edge);
          try {
            const first = curve.FirstParameter();
            const last = curve.LastParameter();
            const cType = curve.GetType();
            const reversed = edge.Orientation_1() === oc.TopAbs_Orientation.TopAbs_REVERSED;
            const t0 = reversed ? last : first;
            const t1 = reversed ? first : last;

            if (cType === oc.GeomAbs_CurveType.GeomAbs_Line) {
              const p0 = curve.Value(t0);
              const p1 = curve.Value(t1);
              segments.push({
                id: mkId(),
                type: 'line',
                kind: 'geometry',
                layer: 'step-contours',
                start: { x: p0.X(), y: p0.Y(), z: p0.Z() },
                end: { x: p1.X(), y: p1.Y(), z: p1.Z() },
              });
              p0.delete();
              p1.delete();
            } else if (cType === oc.GeomAbs_CurveType.GeomAbs_Circle) {
              const circ = curve.Circle();
              const ax = circ.Axis();
              const dir = ax.Direction();
              const loc = ax.Location();
              const isXY = Math.abs(dir.Z()) > 0.999;

              if (isXY) {
                const fullSweep = Math.abs(last - first) >= Math.PI * 2 - 1e-4;
                const clockwise = (dir.Z() > 0) === reversed;
                const cx = loc.X();
                const cy = loc.Y();
                const cz = loc.Z();

                if (fullSweep) {
                  const mid = (t0 + t1) * 0.5;
                  const pStart = curve.Value(t0);
                  const pMid = curve.Value(mid);
                  const sPt: Vec3 = { x: pStart.X(), y: pStart.Y(), z: cz };
                  const mPt: Vec3 = { x: pMid.X(), y: pMid.Y(), z: cz };
                  segments.push(
                    {
                      id: mkId(),
                      type: 'arc',
                      kind: 'geometry',
                      layer: 'step-contours',
                      plane: 'XY',
                      start: sPt,
                      end: mPt,
                      center: { x: cx, y: cy, z: cz },
                      clockwise,
                    },
                    {
                      id: mkId(),
                      type: 'arc',
                      kind: 'geometry',
                      layer: 'step-contours',
                      plane: 'XY',
                      start: mPt,
                      end: sPt,
                      center: { x: cx, y: cy, z: cz },
                      clockwise,
                    },
                  );
                  pStart.delete();
                  pMid.delete();
                } else {
                  const p0 = curve.Value(t0);
                  const p1 = curve.Value(t1);
                  segments.push({
                    id: mkId(),
                    type: 'arc',
                    kind: 'geometry',
                    layer: 'step-contours',
                    plane: 'XY',
                    start: { x: p0.X(), y: p0.Y(), z: p0.Z() },
                    end: { x: p1.X(), y: p1.Y(), z: p1.Z() },
                    center: { x: cx, y: cy, z: cz },
                    clockwise,
                  });
                  p0.delete();
                  p1.delete();
                }
              } else {
                const steps = 24;
                let prev = curve.Value(t0);
                for (let s = 1; s <= steps; s++) {
                  const t = t0 + ((t1 - t0) * s) / steps;
                  const curr = curve.Value(t);
                  segments.push({
                    id: mkId(),
                    type: 'line',
                    kind: 'geometry',
                    layer: 'step-contours',
                    start: { x: prev.X(), y: prev.Y(), z: prev.Z() },
                    end: { x: curr.X(), y: curr.Y(), z: curr.Z() },
                  });
                  prev.delete();
                  prev = curr;
                }
                prev.delete();
              }
              circ.delete();
            } else {
              const steps = 24;
              let prev = curve.Value(t0);
              for (let s = 1; s <= steps; s++) {
                const t = t0 + ((t1 - t0) * s) / steps;
                const curr = curve.Value(t);
                segments.push({
                  id: mkId(),
                  type: 'line',
                  kind: 'geometry',
                  layer: 'step-contours',
                  start: { x: prev.X(), y: prev.Y(), z: prev.Z() },
                  end: { x: curr.X(), y: curr.Y(), z: curr.Z() },
                });
                prev.delete();
                prev = curr;
              }
              prev.delete();
            }
          } finally {
            curve.delete();
            edge.delete();
          }
          edgeExp.Next();
        }
      } finally {
        edgeExp.delete();
        targetFace.delete();
      }

      return segments;
    },

    async createStockSolid(stock: BRepStockSpec): Promise<string> {
      const oc = await loadOcctInstance(options.wasmUrl);
      let shape: OcctShape;

      if (stock.type === 'cylinder' && stock.center && stock.radius && stock.height) {
        const r = Math.max(0.25, stock.radius);
        const h = Math.max(0.25, stock.height);
        const axis = stock.axis ?? 'Z';
        const c = stock.center;
        const p =
          axis === 'X'
            ? new oc.gp_Pnt_3(c.x - h / 2, c.y, c.z)
            : axis === 'Y'
              ? new oc.gp_Pnt_3(c.x, c.y - h / 2, c.z)
              : new oc.gp_Pnt_3(c.x, c.y, c.z - h / 2);
        const d =
          axis === 'X'
            ? new oc.gp_Dir_4(1, 0, 0)
            : axis === 'Y'
              ? new oc.gp_Dir_4(0, 1, 0)
              : new oc.gp_Dir_4(0, 0, 1);
        const ax2 = new oc.gp_Ax2_3(p, d);
        const cylMaker = new oc.BRepPrimAPI_MakeCylinder_3(ax2, r, h);
        shape = cylMaker.Shape();
        cylMaker.delete();
        ax2.delete();
        d.delete();
        p.delete();
      } else {
        const min = stock.min ?? { x: 0, y: 0, z: -10 };
        const max = stock.max ?? { x: 50, y: 50, z: 0 };
        const p1 = new oc.gp_Pnt_3(
          Math.min(min.x, max.x),
          Math.min(min.y, max.y),
          Math.min(min.z, max.z),
        );
        const p2 = new oc.gp_Pnt_3(
          Math.max(min.x, max.x, Math.min(min.x, max.x) + 0.1),
          Math.max(min.y, max.y, Math.min(min.y, max.y) + 0.1),
          Math.max(min.z, max.z, Math.min(min.z, max.z) + 0.1),
        );
        const boxMaker = new oc.BRepPrimAPI_MakeBox_4(p1, p2);
        shape = boxMaker.Shape();
        boxMaker.delete();
        p1.delete();
        p2.delete();
      }

      const solidId = allocSolidId();
      solids.set(solidId, shape);
      return solidId;
    },

    async booleanSubtract(
      stockSolidId: string,
      toolVolumes: readonly BRepToolVolumeSpec[],
      subOpts?: BRepBooleanSubtractOptions,
    ): Promise<string> {
      const oc = await loadOcctInstance(options.wasmUrl);
      let currentShape = getSolidOrThrow(stockSolidId);
      let ownsCurrent = false;
      const strict = subOpts?.strict === true;
      const probe = options.sweepProbe;
      let warning: string | undefined;

      if (toolVolumes.length === 0) {
        subOpts?.onProgress?.(1);
        return stockSolidId;
      }

      const makeCylinder = (x: number, y: number, zBottom: number, r: number, h: number): OcctShape => {
        const p = new oc.gp_Pnt_3(x, y, zBottom);
        const d = new oc.gp_Dir_4(0, 0, 1);
        const ax2 = new oc.gp_Ax2_3(p, d);
        const maker = new oc.BRepPrimAPI_MakeCylinder_3(ax2, r, h);
        const s = maker.Shape();
        maker.delete();
        ax2.delete();
        d.delete();
        p.delete();
        return s;
      };

      const makeBallTip = (x: number, y: number, zTip: number, r: number): OcctShape => {
        const p = new oc.gp_Pnt_3(x, y, zTip + r);
        const maker = new oc.BRepPrimAPI_MakeSphere_5(p, r);
        const s = maker.Shape();
        maker.delete();
        p.delete();
        return s;
      };

      const makeHorizontalStadium = (
        p0: Vec3,
        p1: Vec3,
        zBottom: number,
        r: number,
        h: number,
      ): OcctShape | null => {
        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        const len = Math.hypot(dx, dy);
        if (len < 1e-4) return makeCylinder(p1.x, p1.y, zBottom, r, h);

        const nx = dy / len;
        const ny = -dx / len;
        const theta1 = Math.atan2(ny, nx);

        const a0 = new oc.gp_Pnt_3(p0.x + nx * r, p0.y + ny * r, zBottom);
        const a1 = new oc.gp_Pnt_3(p1.x + nx * r, p1.y + ny * r, zBottom);
        const b1 = new oc.gp_Pnt_3(p1.x - nx * r, p1.y - ny * r, zBottom);
        const b0 = new oc.gp_Pnt_3(p0.x - nx * r, p0.y - ny * r, zBottom);

        const dirZ = new oc.gp_Dir_4(0, 0, 1);
        const c1Pnt = new oc.gp_Pnt_3(p1.x, p1.y, zBottom);
        const c0Pnt = new oc.gp_Pnt_3(p0.x, p0.y, zBottom);
        const ax1 = new oc.gp_Ax2_3(c1Pnt, dirZ);
        const ax0 = new oc.gp_Ax2_3(c0Pnt, dirZ);
        const circ1 = new oc.gp_Circ_2(ax1, r);
        const circ0 = new oc.gp_Circ_2(ax0, r);

        const e1 = new oc.BRepBuilderAPI_MakeEdge_3(a0, a1);
        const e2 = new oc.BRepBuilderAPI_MakeEdge_9(circ1, theta1, theta1 + Math.PI);
        const e3 = new oc.BRepBuilderAPI_MakeEdge_3(b1, b0);
        const e4 = new oc.BRepBuilderAPI_MakeEdge_9(circ0, theta1 + Math.PI, theta1 + 2 * Math.PI);

        const wireBuilder = new oc.BRepBuilderAPI_MakeWire_1();
        wireBuilder.Add_1(e1.Edge());
        wireBuilder.Add_1(e2.Edge());
        wireBuilder.Add_1(e3.Edge());
        wireBuilder.Add_1(e4.Edge());

        let solid: OcctShape | null = null;
        try {
          if (wireBuilder.IsDone()) {
            const wire = wireBuilder.Wire();
            const faceMaker = new oc.BRepBuilderAPI_MakeFace_15(wire, true);
            if (faceMaker.IsDone()) {
              const face = faceMaker.Face();
              const vec = new oc.gp_Vec_4(0, 0, h);
              const prism = new oc.BRepPrimAPI_MakePrism_1(face, vec, false, true);
              solid = prism.Shape();
              prism.delete();
              vec.delete();
              face.delete();
            }
            faceMaker.delete();
            wire.delete();
          }
        } finally {
          wireBuilder.delete();
          e1.delete();
          e2.delete();
          e3.delete();
          e4.delete();
          circ1.delete();
          circ0.delete();
          ax1.delete();
          ax0.delete();
          c1Pnt.delete();
          c0Pnt.delete();
          dirZ.delete();
          a0.delete();
          a1.delete();
          b1.delete();
          b0.delete();
        }
        return solid;
      };

      const makeHorizontalArcSlot = (
        p0: Vec3,
        p1: Vec3,
        center: Vec3,
        clockwise: boolean,
        zBottom: number,
        r: number,
        h: number,
      ): OcctShape[] => {
        const arcR = Math.hypot(p0.x - center.x, p0.y - center.y);
        if (arcR < 1e-4) return [makeCylinder(p0.x, p0.y, zBottom, r, h)];

        const distEnds = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        const isFullCircle = distEnds < (strict ? 1e-8 : 1e-3);
        if (isFullCircle) {
          if (arcR <= r + 1e-3) {
            return [makeCylinder(center.x, center.y, zBottom, arcR + r, h)];
          }
          // Annular ring: outer cylinder minus inner cylinder
          const outer = makeCylinder(center.x, center.y, zBottom, arcR + r, h);
          const inner = makeCylinder(center.x, center.y, zBottom - 1, arcR - r, h + 2);
          const prog = new oc.Message_ProgressRange_1();
          const cutOp = new oc.BRepAlgoAPI_Cut_3(outer, inner, prog);
          const ring = cutOp.Shape();
          cutOp.delete();
          prog.delete();
          outer.delete();
          inner.delete();
          return [ring];
        }

        let aStart = Math.atan2(p0.y - center.y, p0.x - center.x);
        let aEnd = Math.atan2(p1.y - center.y, p1.x - center.x);
        // Normalize to a CCW sweep [sAngle, eAngle] with eAngle > sAngle
        let sAngle = clockwise ? aEnd : aStart;
        let eAngle = clockwise ? aStart : aEnd;
        while (eAngle <= sAngle + 1e-6) eAngle += 2 * Math.PI;
        const sweep = eAngle - sAngle;

        if (arcR > r + 0.05 && sweep < 2 * Math.PI - 0.02) {
          const sx = center.x + Math.cos(sAngle) * arcR;
          const sy = center.y + Math.sin(sAngle) * arcR;
          const ex = center.x + Math.cos(eAngle) * arcR;
          const ey = center.y + Math.sin(eAngle) * arcR;

          const dirZ = new oc.gp_Dir_4(0, 0, 1);
          const cPnt = new oc.gp_Pnt_3(center.x, center.y, zBottom);
          const sPnt = new oc.gp_Pnt_3(sx, sy, zBottom);
          const ePnt = new oc.gp_Pnt_3(ex, ey, zBottom);
          const axC = new oc.gp_Ax2_3(cPnt, dirZ);
          const axS = new oc.gp_Ax2_3(sPnt, dirZ);
          const axE = new oc.gp_Ax2_3(ePnt, dirZ);
          const circOut = new oc.gp_Circ_2(axC, arcR + r);
          const circIn = new oc.gp_Circ_2(axC, arcR - r);
          const circCapE = new oc.gp_Circ_2(axE, r);
          const circCapS = new oc.gp_Circ_2(axS, r);

          const eOut = new oc.BRepBuilderAPI_MakeEdge_9(circOut, sAngle, eAngle);
          const eCapE = new oc.BRepBuilderAPI_MakeEdge_9(circCapE, eAngle, eAngle + Math.PI);
          const eInMaker = new oc.BRepBuilderAPI_MakeEdge_9(circIn, sAngle, eAngle);
          const eInRevShape = eInMaker.Edge().Reversed();
          const eInRev = oc.TopoDS.Edge_1(eInRevShape);
          const eCapS = new oc.BRepBuilderAPI_MakeEdge_9(circCapS, sAngle + Math.PI, sAngle + 2 * Math.PI);

          const wireBuilder = new oc.BRepBuilderAPI_MakeWire_1();
          wireBuilder.Add_1(eOut.Edge());
          wireBuilder.Add_1(eCapE.Edge());
          wireBuilder.Add_1(eInRev);
          wireBuilder.Add_1(eCapS.Edge());

          let solid: OcctShape | null = null;
          try {
            if (wireBuilder.IsDone()) {
              const wire = wireBuilder.Wire();
              const faceMaker = new oc.BRepBuilderAPI_MakeFace_15(wire, true);
              if (faceMaker.IsDone()) {
                const face = faceMaker.Face();
                const vec = new oc.gp_Vec_4(0, 0, h);
                const prism = new oc.BRepPrimAPI_MakePrism_1(face, vec, false, true);
                solid = prism.Shape();
                prism.delete();
                vec.delete();
                face.delete();
              }
              faceMaker.delete();
              wire.delete();
            }
          } finally {
            wireBuilder.delete();
            eOut.delete();
            eCapE.delete();
            eInRev.delete();
            eInRevShape.delete();
            eInMaker.delete();
            eCapS.delete();
            circOut.delete();
            circIn.delete();
            circCapE.delete();
            circCapS.delete();
            axC.delete();
            axS.delete();
            axE.delete();
            cPnt.delete();
            sPnt.delete();
            ePnt.delete();
            dirZ.delete();
          }
          if (solid) return [solid];
        }

        // Fallback for tiny inner radius or near-full arc: short linear stadium segments
        warning = 'Arc approximated by straight segments';
        if (strict) return [];
        const steps = Math.max(4, Math.min(24, Math.ceil((sweep * arcR) / Math.max(0.5, r))));
        const shapes: OcctShape[] = [];
        let prevPt: Vec3 = {
          x: center.x + Math.cos(sAngle) * arcR,
          y: center.y + Math.sin(sAngle) * arcR,
          z: zBottom,
        };
        for (let k = 1; k <= steps; k++) {
          const ang = sAngle + (sweep * k) / steps;
          const nextPt: Vec3 = {
            x: center.x + Math.cos(ang) * arcR,
            y: center.y + Math.sin(ang) * arcR,
            z: zBottom,
          };
          const s = makeHorizontalStadium(prevPt, nextPt, zBottom, r, h);
          if (s) shapes.push(s);
          prevPt = nextPt;
        }
        return shapes;
      };

      const applyBottomFillet = (
        shape: OcctShape,
        zBottom: number,
        height: number,
        filletR: number,
        maxEdges = 250,
      ): OcctShape => {
        if (filletR <= 0 || filletR >= height) {
          warning = 'Bottom radius does not fit the cut height';
          return shape;
        }
        const edgeExp = new oc.TopExp_Explorer_2(
          shape,
          oc.TopAbs_ShapeEnum.TopAbs_EDGE,
          oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
        );
        const bottomEdges: OcctShape[] = [];
        try {
          while (edgeExp.More()) {
            const edgeShape = edgeExp.Current();
            const edge = oc.TopoDS.Edge_1(edgeShape);
            const adaptor = new oc.BRepAdaptor_Curve_2(edge);
            let onBottom = false;
            try {
              const pStart = adaptor.Value(adaptor.FirstParameter());
              const pEnd = adaptor.Value(adaptor.LastParameter());
              onBottom =
                Math.abs(pStart.Z() - zBottom) < 0.02 && Math.abs(pEnd.Z() - zBottom) < 0.02;
              pStart.delete();
              pEnd.delete();
            } finally {
              adaptor.delete();
              edgeShape.delete();
            }
            // The explorer visits shared edges once per adjacent face.
            if (onBottom && !bottomEdges.some((other) => edge.IsSame(other))) {
              bottomEdges.push(edge);
              if (bottomEdges.length > maxEdges) break;
            } else {
              edge.delete();
            }
            edgeExp.Next();
          }
        } finally {
          edgeExp.delete();
        }

        if (bottomEdges.length === 0 || bottomEdges.length > maxEdges) {
          warning = `Flat bottom: no suitable edges or more than ${maxEdges} edges`;
          for (const e of bottomEdges) e.delete();
          return shape;
        }

        const tryFilletRadius = (rTry: number): OcctShape | null => {
          const filletter = new oc.BRepFilletAPI_MakeFillet(
            shape,
            oc.ChFi3d_FilletShape.ChFi3d_Rational,
          );
          try {
            for (const edge of bottomEdges) {
              filletter.Add_2(rTry, edge);
            }
            const prog = new oc.Message_ProgressRange_1();
            try {
              filletter.Build(prog);
              if (filletter.IsDone()) {
                const res = filletter.Shape();
                if (res && !res.IsNull()) {
                  return res;
                }
                res?.delete?.();
              }
            } finally {
              prog.delete();
            }
          } catch {
            // Keep trying or fall back to clean prism
          } finally {
            filletter.delete();
          }
          return null;
        };

        try {
          const exact = tryFilletRadius(filletR);
          if (exact) {
            shape.delete();
            return exact;
          }
          // Retry once at 96% radius in case exact tangent/corner equality tripped ChFi3d
          const shrunk = strict ? null : tryFilletRadius(filletR * 0.96);
          if (shrunk) {
            warning = 'Bottom radius reduced to 96%';
            shape.delete();
            return shrunk;
          }
          warning = 'Bottom fillet failed; flat bottom';
        } finally {
          for (const e of bottomEdges) e.delete();
        }
        return shape;
      };

      const makeExtrudedRegion2D = (
        region: NonNullable<BRepToolVolumeSpec['region2d']>,
      ): OcctShape | null => {
        type BulgePt = { x: number; y: number; bulge?: number };
        const cleanLoop = (pts: ReadonlyArray<BulgePt>): BulgePt[] => {
          const out: BulgePt[] = [];
          for (const p of pts) {
            const prev = out[out.length - 1];
            if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-4) {
              out.push({ x: p.x, y: p.y, ...(p.bulge ? { bulge: p.bulge } : {}) });
            } else if (p.bulge) {
              prev.bulge = p.bulge;
            }
          }
          if (
            out.length > 2 &&
            Math.hypot(out[0]!.x - out[out.length - 1]!.x, out[0]!.y - out[out.length - 1]!.y) <= 1e-4
          ) {
            out.pop();
          }
          return out;
        };

        const signedAreaBulge = (pts: readonly BulgePt[]): number => {
          let area = 0;
          const n = pts.length;
          for (let i = 0; i < n; i++) {
            const a = pts[i]!;
            const b = pts[(i + 1) % n]!;
            area += (a.x * b.y - b.x * a.y) * 0.5;
            const bulge = a.bulge ?? 0;
            if (Math.abs(bulge) > 1e-7) {
              const chord = Math.hypot(b.x - a.x, b.y - a.y);
              if (chord > 1e-6) {
                const sweep = 4 * Math.atan(bulge);
                const r = chord / (2 * Math.sin(Math.abs(sweep) / 2));
                const segArea = 0.5 * r * r * (Math.abs(sweep) - Math.sin(Math.abs(sweep)));
                area += bulge > 0 ? segArea : -segArea;
              }
            }
          }
          return area;
        };

        const reverseBulgeLoop = (pts: readonly BulgePt[]): BulgePt[] => {
          const n = pts.length;
          const rev: BulgePt[] = [];
          for (let i = n - 1; i >= 0; i--) {
            const cur = pts[i]!;
            const prevIdx = (i - 1 + n) % n;
            const prevBulge = pts[prevIdx]!.bulge ?? 0;
            rev.push({
              x: cur.x,
              y: cur.y,
              ...(Math.abs(prevBulge) > 1e-7 ? { bulge: -prevBulge } : {}),
            });
          }
          return rev;
        };

        const outer = cleanLoop(region.outer);
        const hasAnyBulge = outer.some((p) => Math.abs(p.bulge ?? 0) > 1e-7);
        if (outer.length < (hasAnyBulge ? 2 : 3)) return null;
        const h = Math.max(0.5, region.height);
        const z = region.zBottom;
        const holes = (region.holes ?? [])
          .map(cleanLoop)
          .filter((hl) => hl.length >= (hl.some((p) => Math.abs(p.bulge ?? 0) > 1e-7) ? 2 : 3));
        if (holes.length !== (region.holes?.length ?? 0)) return null;

        // Fast exact cylinder for a 2-semicircle circle loop without holes & without bullnose fillet
        if (
          holes.length === 0 &&
          outer.length === 2 &&
          Math.abs(Math.abs(outer[0]!.bulge ?? 0) - 1) < 1e-3 &&
          Math.abs(Math.abs(outer[1]!.bulge ?? 0) - 1) < 1e-3 &&
          !region.cornerRadiusMm
        ) {
          const cx = (outer[0]!.x + outer[1]!.x) * 0.5;
          const cy = (outer[0]!.y + outer[1]!.y) * 0.5;
          const r = Math.hypot(outer[1]!.x - outer[0]!.x, outer[1]!.y - outer[0]!.y) * 0.5;
          if (r > 0.05) return makeCylinder(cx, cy, z, r, h);
        }

        const buildWireFromLoop = (pts: BulgePt[], wantCcw: boolean): OcctShape | null => {
          const area = signedAreaBulge(pts);
          if (Math.abs(area) < 1e-4) return null;
          const ordered = (area > 0) === wantCcw ? pts : reverseBulgeLoop(pts);
          const n = ordered.length;
          if (n < 2) return null;

          // Directly emit exact GC_MakeArcOfCircle_4 edges from Cavalier bulge arcs (0 heuristics!)
          const wb = new oc.BRepBuilderAPI_MakeWire_1();
          try {
            let added = 0;
            for (let i = 0; i < n; i++) {
              const p0 = ordered[i]!;
              const p1 = ordered[(i + 1) % n]!;
              const dx = p1.x - p0.x;
              const dy = p1.y - p0.y;
              const chord = Math.hypot(dx, dy);
              if (chord < 1e-4) continue;

              const bulge = p0.bulge ?? 0;
              if (Math.abs(bulge) > 1e-6) {
                // Exact arc midpoint from chord + bulge (positive bulge = CCW, bulges right of p0->p1)
                const midX = (p0.x + p1.x) * 0.5 + (dy * 0.5) * bulge;
                const midY = (p0.y + p1.y) * 0.5 - (dx * 0.5) * bulge;
                const gp0 = new oc.gp_Pnt_3(p0.x, p0.y, z);
                const gpMid = new oc.gp_Pnt_3(midX, midY, z);
                const gpEnd = new oc.gp_Pnt_3(p1.x, p1.y, z);
                const arcMaker = new oc.GC_MakeArcOfCircle_4(gp0, gpMid, gpEnd);
                let arcAdded = false;
                try {
                  if (arcMaker.IsDone()) {
                    const trimmedHandle = arcMaker.Value();
                    const curveHandle = new oc.Handle_Geom_Curve_2(trimmedHandle.get());
                    const em = new oc.BRepBuilderAPI_MakeEdge_24(curveHandle);
                    try {
                      if (em.IsDone()) {
                        wb.Add_1(em.Edge());
                        added++;
                        arcAdded = true;
                      }
                    } finally {
                      em.delete();
                      curveHandle.delete();
                      trimmedHandle.delete();
                    }
                  }
                } catch {
                  arcAdded = false;
                } finally {
                  arcMaker.delete();
                  gp0.delete();
                  gpMid.delete();
                  gpEnd.delete();
                }
                if (arcAdded) continue;
                warning = 'Arc replaced by a straight edge';
              }

              // Exact straight line edge (or fallback for nearly-straight tiny bulge)
              const gp1 = new oc.gp_Pnt_3(p0.x, p0.y, z);
              const gp2 = new oc.gp_Pnt_3(p1.x, p1.y, z);
              const em = new oc.BRepBuilderAPI_MakeEdge_3(gp1, gp2);
              try {
                if (em.IsDone()) {
                  wb.Add_1(em.Edge());
                  added++;
                }
              } finally {
                em.delete();
                gp1.delete();
                gp2.delete();
              }
            }
            if (added < 2 || !wb.IsDone()) return null;
            return wb.Wire();
          } catch {
            return null;
          } finally {
            wb.delete();
          }
        };

        const outerWire = buildWireFromLoop(outer, true);
        if (!outerWire) return null;

        const holeWires: OcctShape[] = [];
        let solid: OcctShape | null = null;
        try {
          const faceMaker = new oc.BRepBuilderAPI_MakeFace_15(outerWire, true);
          try {
            for (const hl of holes) {
              const hw = buildWireFromLoop(hl, false);
              if (!hw) return null;
              holeWires.push(hw);
              faceMaker.Add(hw);
            }
            if (faceMaker.IsDone()) {
              const face = faceMaker.Face();
              const vec = new oc.gp_Vec_4(0, 0, h);
              const prism = new oc.BRepPrimAPI_MakePrism_1(face, vec, false, true);
              try {
                if (prism.IsDone()) {
                  solid = prism.Shape();
                  if (solid && region.cornerRadiusMm && region.cornerRadiusMm > 0) {
                    solid = applyBottomFillet(
                      solid,
                      z,
                      h,
                      region.cornerRadiusMm,
                      region.maxFilletEdges ?? 250,
                    );
                  }
                }
              } finally {
                prism.delete();
                vec.delete();
                face.delete();
              }
            }
          } finally {
            faceMaker.delete();
          }
        } catch {
          solid = null;
        } finally {
          for (const hw of holeWires) hw.delete();
          outerWire.delete();
        }
        return solid;
      };

      // Boundary of the vertical ball cutter swept along a line. Sew only the
      // exposed patches: intersecting the six overlapping component solids
      // creates tangent seams that can turn a subsequent cut into an open shell.
      const xyLength = (m: BRepToolVolumeSpec) => Math.hypot(m.p1.x - m.p0.x, m.p1.y - m.p0.y);
      const slopeAngle = (m: BRepToolVolumeSpec) => Math.atan2(m.p1.z - m.p0.z, xyLength(m));
      const moveLength = (m: BRepToolVolumeSpec) => Math.hypot(xyLength(m), m.p1.z - m.p0.z);
      const makeBallSweep = (moves: readonly BRepToolVolumeSpec[], entryZ?: number) => {
        const { p0, radiusMm: r, lengthMm } = moves[0]!;
        const p1 = moves[moves.length - 1]!.p1;
        const dx = p1.x - p0.x, dy = p1.y - p0.y;
        const len = Math.hypot(dx, dy);
        const ux = dx / len, uy = dy / len;
        const top = moves.reduce((z, m) => Math.max(z, m.p1.z), entryZ ?? p0.z) + r + lengthMm;
        const owned: OcctShape[] = [];
        const keep = (obj: OcctShape) => { owned.push(obj); return obj; };
        try {
          const sew = keep(new oc.BRepBuilderAPI_Sewing(1e-7, true, true, true, false));
          const add = (maker: OcctShape) => sew.Add(keep(keep(maker).Face()));
          const point = (p: Vec3, side = 0, cap = false) =>
            keep(new oc.gp_Pnt_3(p.x - uy * side * r, p.y + ux * side * r, cap ? top : p.z + r));
          const dir = (x: number, y: number, z: number) => keep(new oc.gp_Dir_4(x, y, z));
          const up = dir(0, 0, 1), left = dir(-uy, ux, 0), right = dir(uy, -ux, 0);
          const forward = dir(ux, uy, 0);
          const line = (a: OcctShape, b: OcctShape) => keep(new oc.BRepBuilderAPI_MakeEdge_3(a, b));
          const wireFrom = (edges: OcctShape[]) => {
            const wire = keep(new oc.BRepBuilderAPI_MakeWire_1());
            for (const edge of edges) wire.Add_1(keep(edge.Edge()));
            return keep(wire.Wire());
          };
          const plane = (edges: OcctShape[]) => add(new oc.BRepBuilderAPI_MakeFace_15(wireFrom(edges), true));
          for (const side of [-1, 1]) {
            const a = point(p0, side), b = point(p1, side);
            const c = point(p1, side, true), d = point(p0, side, true);
            plane([...moves.map(m => line(point(m.p0, side), point(m.p1, side))), line(b, c), line(c, d), line(d, a)]);
          }
          const cylinder = (p: Vec3, axis: OcctShape, radial: OcctShape, h: number) => {
            const frame = keep(new oc.gp_Ax3_3(point(p), axis, radial));
            const surface = keep(new oc.gp_Cylinder_2(frame, r));
            add(new oc.BRepBuilderAPI_MakeFace_10(surface, 0, Math.PI, 0, h));
          };
          const sphere = (p: Vec3, from: number, to: number) => {
            const frame = keep(new oc.gp_Ax3_3(point(p), right, forward));
            const surface = keep(new oc.gp_Sphere_2(frame, r));
            add(new oc.BRepBuilderAPI_MakeFace_12(surface, from, to, -Math.PI / 2, Math.PI / 2));
          };
          const slopes = moves.map(slopeAngle);
          for (let i = 0; i < moves.length; i++) {
            const m = moves[i]!;
            const angle = slopes[i]!;
            const before = slopes[i - 1] ?? angle;
            const after = slopes[i + 1] ?? angle;
            const axis = dir(ux * Math.cos(angle), uy * Math.cos(angle), Math.sin(angle));
            // Rising slope: the exposed part of the ball joins the two cylinders.
            if (before < angle - 1e-8) sphere(m.p0, 1.5 * Math.PI + before, 1.5 * Math.PI + angle);
            if (before <= angle && after >= angle) {
              cylinder(m.p0, axis, right, moveLength(m));
              continue;
            }
            // Falling slope: adjacent cylinders intersect on the angle bisector.
            // Both faces must use the same half-ellipse there, not a spherical cap.
            const rim = (p: Vec3, other: number) => {
              const mid = (angle + other) / 2;
              const down = dir(ux * Math.sin(mid), uy * Math.sin(mid), -Math.cos(mid));
              const normal = dir(ux * Math.cos(mid), uy * Math.cos(mid), Math.sin(mid));
              const frame = keep(new oc.gp_Ax2_2(point(p), normal, down));
              const ellipse = keep(new oc.gp_Elips_2(frame, r / Math.cos((angle - other) / 2), r));
              return keep(new oc.BRepBuilderAPI_MakeEdge_13(ellipse, -Math.PI / 2, Math.PI / 2));
            };
            const wire = wireFrom([
              rim(m.p0, Math.max(before, angle)), line(point(m.p0, 1), point(m.p1, 1)),
              rim(m.p1, Math.min(after, angle)), line(point(m.p1, -1), point(m.p0, -1)),
            ]);
            const surface = keep(new oc.gp_Cylinder_2(keep(new oc.gp_Ax3_3(point(m.p0), axis, up)), r));
            const face = keep(new oc.BRepBuilderAPI_MakeFace_17(surface, wire, false));
            // Project the 3D trimming wire onto the cylindrical surface before sewing.
            const fix = keep(new oc.ShapeFix_Face_2(keep(face.Face())));
            fix.Perform();
            sew.Add(keep(fix.Face()));
          }
          const end = (p: Vec3, radial: OcctShape, from: number, to: number) => {
            cylinder(p, up, radial, top - p.z - r);
            sphere(p, from, to);
            const axis = keep(new oc.gp_Ax2_2(point(p, 0, true), up, radial));
            return keep(new oc.BRepBuilderAPI_MakeEdge_9(keep(new oc.gp_Circ_2(axis, r)), 0, Math.PI));
          };
          plane([
            end(p0, left, Math.PI, 1.5 * Math.PI + slopes[0]!),
            line(point(p0, -1, true), point(p1, -1, true)),
            end(p1, right, 1.5 * Math.PI + slopes[slopes.length - 1]!, 2 * Math.PI),
            line(point(p1, 1, true), point(p0, 1, true)),
          ]);
          sew.Perform(keep(new oc.Message_ProgressRange_1()));
          if (sew.NbFreeEdges() || sew.NbMultipleEdges()) throw new Error('Unclosed ball sweep');
          const shell = keep(oc.TopoDS.Shell_1(keep(sew.SewedShape())));
          const maker = keep(new oc.BRepBuilderAPI_MakeSolid_3(shell));
          const result = maker.Solid();
          try {
            if (!oc.BRepLib.OrientClosedSolid(result) ||
                !keep(new oc.BRepCheck_Analyzer(result, true, false)).IsValid_2()) {
              throw new Error('Invalid ball sweep');
            }
            return result;
          } catch (error) {
            result.delete();
            throw error;
          }
        } finally {
          for (const obj of owned.reverse()) obj.delete();
        }
      };

      // Sweep a vertical cutter along a sloping line. Its flat core is the union
      // of the swept bottom disk, swept vertical diameter and endpoint cylinders.
      // A bullnose is that same core expanded by a sphere of the corner radius.
      const makeRamp = (vol: BRepToolVolumeSpec, corner: number, isolated: boolean, uphill?: BRepToolVolumeSpec): OcctShape[] => {
        const { p0, p1, radiusMm: r, lengthMm: h } = vol;
        const dx = p1.x - p0.x, dy = p1.y - p0.y, dz = p1.z - p0.z;
        const length = Math.hypot(dx, dy);
        const core = r - corner;
        const nx = -dy * core / length, ny = dx * core / length;
        const owned: OcctShape[] = [];
        const keep = (item: OcctShape) => {
          owned.push(item);
          return item;
        };
        const point = (x: number, y: number, z: number) =>
          keep(new oc.gp_Pnt_3(p0.x + x, p0.y + y, p0.z + corner + z));
        const sweep = (wire: OcctShape, x = dx, y = dy, z = dz) => {
          const face = keep(new oc.BRepBuilderAPI_MakeFace_15(keep(wire.Wire()), true));
          const vec = keep(new oc.gp_Vec_4(x, y, z));
          const prism = keep(new oc.BRepPrimAPI_MakePrism_1(keep(face.Face()), vec, false, true));
          return prism.Shape();
        };
        const result: OcctShape[] = [];
        const fusedCore = () => {
          const axis = keep(new oc.gp_Ax2_3(point(0, 0, 0), keep(new oc.gp_Dir_4(0, 0, 1))));
          const circle = keep(new oc.gp_Circ_2(axis, core));
          const diskEdge = keep(new oc.BRepBuilderAPI_MakeEdge_8(circle));
          result.push(sweep(keep(new oc.BRepBuilderAPI_MakeWire_2(keep(diskEdge.Edge())))));
          const top = h + Math.max(0, dz);
          const corners = [point(nx, ny, 0), point(nx + dx, ny + dy, dz),
            point(nx + dx, ny + dy, top), point(nx, ny, top)];
          const wire = keep(new oc.BRepBuilderAPI_MakeWire_1());
          for (let i = 0; i < 4; i++) {
            const edge = keep(new oc.BRepBuilderAPI_MakeEdge_3(corners[i], corners[(i + 1) % 4]));
            wire.Add_1(keep(edge.Edge()));
          }
          result.push(sweep(wire, -2 * nx, -2 * ny, 0));
          for (const p of [p0, p1]) {
            result.push(makeCylinder(p.x, p.y, p.z + corner, core, top + p0.z - p.z));
          }
          owned.push(...result);
          let body = result[0];
          for (const part of result.slice(1)) {
            if (probe) probe.coreFuses++;
            const fuse = keep(new oc.BRepAlgoAPI_Fuse_3(body, part, keep(new oc.Message_ProgressRange_1())));
            if (!fuse.IsDone()) throw new Error('Cannot fuse swept bullnose core');
            body = keep(fuse.Shape());
          }
          return body;
        };
        try {
          // A step between the two caps can self-intersect when rounded.
          // Trim only excess above stock; never extend a short cutter.
          const cap = uphill ? Math.min(p0.z, uphill.p1.z) + h : undefined;
          const direct = (p0: Vec3, p1: Vec3) => keep(makeProfileSweep(oc, {
            toolType: 'flat', radiusMm: core, lengthMm: cap === undefined ? h : cap - Math.max(p0.z, p1.z),
            p0: { ...p0, z: p0.z + corner }, p1: { ...p1, z: p1.z + corner },
          }, true));
          let body = isolated ? direct(p0, p1) : fusedCore();
          // Expansion by the corner sphere distributes over union. Join the
          // flat cores first, not two offsets sharing a tangent bottom cap.
          if (uphill) {
            if (probe) probe.coreFuses++;
            const fuse = keep(new oc.BRepAlgoAPI_Fuse_3(body, direct(uphill.p0, uphill.p1), keep(new oc.Message_ProgressRange_1())));
            if (!fuse.IsDone()) throw new Error('Cannot fuse valley core');
            body = keep(fuse.Shape());
          }
          const unify = keep(new oc.ShapeUpgrade_UnifySameDomain_2(body, true, true, false));
          unify.Build();
          const offset = keep(new oc.BRepOffsetAPI_MakeOffsetShape());
          offset.PerformByJoin(keep(unify.Shape()), corner, 1e-7, oc.BRepOffset_Mode.BRepOffset_Skin,
            false, false, oc.GeomAbs_JoinType.GeomAbs_Arc, true, keep(new oc.Message_ProgressRange_1()));
          if (!offset.IsDone()) throw new Error('Cannot offset swept bullnose core');
          const tool = keep(offset.Shape());
          if (tool.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_SHELL) {
            const shell = keep(oc.TopoDS.Shell_1(tool));
            const solid = keep(new oc.BRepBuilderAPI_MakeSolid_3(shell));
            return [solid.Solid()];
          }
          return [offset.Shape()];
        } catch (error) {
          for (const shape of result) if (!owned.includes(shape)) shape.delete();
          throw error;
        } finally {
          for (const item of owned.reverse()) item.delete();
        }
      };

      const buildVolumeShapes = (vol: BRepToolVolumeSpec, isolated = false): OcctShape[] => {
        if (vol.toolType === 'tslot' || vol.toolType === 'dovetail') {
          return [makeProfileSweep(oc, vol)];
        }
        if (vol.toolType === 'vbit' || vol.toolType === 'drill') {
          if (vol.region2d) throw new Error('Unsupported conical region sweep');
          return [makeProfileSweep(oc, vol)];
        }
        if (vol.region2d) {
          const regSolid = makeExtrudedRegion2D(vol.region2d);
          return regSolid ? [regSolid] : [];
        }

        const r = vol.radiusMm;
        const h = Math.max(1, vol.lengthMm);
        const dx = vol.p1.x - vol.p0.x;
        const dy = vol.p1.y - vol.p0.y;
        const dz = vol.p1.z - vol.p0.z;
        const distXY = Math.hypot(dx, dy);
        const minZ = Math.min(vol.p0.z, vol.p1.z);
        const isBall = vol.toolType === 'ball';
        const bullnoseR = vol.toolType === 'bullnose' ? vol.cornerRadiusMm ?? 0 : 0;
        if (vol.toolType === 'bullnose' && !(bullnoseR > 0 && bullnoseR < r)) {
          throw new Error('Bullnose corner radius must be positive and smaller than the tool radius');
        }
        if (strict && vol.toolType !== 'flat' && !isBall && !bullnoseR) {
          throw new Error(`Unsupported Exact STEP tool: ${vol.toolType}`);
        }
        if (strict && distXY > 0 && distXY < 1e-4) throw new Error('Move below kernel tolerance');
        if (vol.arc) {
          const { center } = vol.arc;
          const arcR = Math.hypot(vol.p0.x - center.x, vol.p0.y - center.y);
          const endR = Math.hypot(vol.p1.x - center.x, vol.p1.y - center.y);
          if (arcR <= r + 0.001 || Math.abs(arcR - endR) > 1e-6 || Math.abs(dz) > 1e-8) {
            warning = 'Unsupported exact arc sweep';
            if (strict) return [];
          }
        }

        if (strict && bullnoseR && ((!vol.arc && distXY === 0) || Math.abs(dz) < 1e-8)) {
          return [makeProfileSweep(oc, vol)];
        }

        // 1. Exact XY circular arc cut (constant Z)
        if (vol.arc && Math.abs(dz) < 1e-4) {
          const cylBase = isBall ? minZ + r : minZ;
          const shapes = makeHorizontalArcSlot(
            vol.p0,
            vol.p1,
            vol.arc.center,
            vol.arc.clockwise,
            cylBase,
            r,
            h,
          );
          if (isBall) {
            const center = vol.arc.center;
            const a = vol.arc.clockwise ? vol.p1 : vol.p0;
            const b = vol.arc.clockwise ? vol.p0 : vol.p1;
            const start = Math.atan2(a.y - center.y, a.x - center.x);
            let angle = Math.atan2(b.y - center.y, b.x - center.x) - start;
            if (angle <= 0) angle += 2 * Math.PI;
            const major = Math.hypot(a.x - center.x, a.y - center.y);
            if (major > r) {
              const origin = new oc.gp_Pnt_3(center.x, center.y, cylBase);
              const normal = new oc.gp_Dir_4(0, 0, 1);
              const radial = new oc.gp_Dir_4(Math.cos(start), Math.sin(start), 0);
              const axes = new oc.gp_Ax2_2(origin, normal, radial);
              const torus = new oc.BRepPrimAPI_MakeTorus_6(axes, major, r, angle);
              shapes.push(torus.Shape());
              for (const item of [torus, axes, radial, normal, origin]) item.delete();
            }
            shapes.push(makeBallTip(vol.p0.x, vol.p0.y, minZ, r));
            shapes.push(makeBallTip(vol.p1.x, vol.p1.y, minZ, r));
          } else if (bullnoseR > 0) {
            return shapes.map((s) => applyBottomFillet(s, minZ, h, bullnoseR, 12));
          }
          return shapes;
        }

        // 2. Pure vertical plunge / drill
        if (distXY < 1e-4) {
          const extraZ = Math.abs(dz);
          if (isBall) {
            return [
              makeBallTip(vol.p1.x, vol.p1.y, minZ, r),
              makeCylinder(vol.p1.x, vol.p1.y, minZ + r, r, h + extraZ),
            ];
          }
          const cyl = makeCylinder(vol.p1.x, vol.p1.y, minZ, r, h + extraZ);
          if (bullnoseR > 0) {
            return [applyBottomFillet(cyl, minZ, h + extraZ, bullnoseR, 4)];
          }
          return [cyl];
        }

        if (isBall) return [makeBallSweep([vol])];
        // 3. Horizontal linear slot (exact 2.5D stadium prism, with optional bullnose bottom torus)
        if (Math.abs(dz) < (strict ? 1e-8 : 1e-4)) {
          let stadium = makeHorizontalStadium(vol.p0, vol.p1, minZ, r, h);
          if (!stadium) return [];
          if (bullnoseR > 0) {
            stadium = applyBottomFillet(stadium, minZ, h, bullnoseR, 8);
          }
          return [stadium];
        }

        if (strict && vol.toolType === 'flat') return [makeProfileSweep(oc, vol)];
        if (strict) return makeRamp(vol, bullnoseR, isolated);
        // Fast and Standard limit the number of expensive booleans per ramp.
        warning = 'Sloped sweep requires stepped approximation';
        const stepZ = Math.max(0.5, r * 0.75);
        const steps = Math.min(4, Math.max(2, Math.ceil(Math.abs(dz) / stepZ)));
        const shapes: OcctShape[] = [];
        for (let k = 0; k < steps; k++) {
          const t0 = k / steps;
          const t1 = (k + 1) / steps;
          const a: Vec3 = {
            x: vol.p0.x + dx * t0,
            y: vol.p0.y + dy * t0,
            z: vol.p0.z + dz * t0,
          };
          const b: Vec3 = {
            x: vol.p0.x + dx * t1,
            y: vol.p0.y + dy * t1,
            z: vol.p0.z + dz * t1,
          };
          const zLo = Math.min(a.z, b.z);
          let s = makeHorizontalStadium(a, b, zLo, r, h);
          if (s && bullnoseR > 0) {
            s = applyBottomFillet(s, zLo, h, bullnoseR, 8);
          }
          if (s) shapes.push(s);
        }
        return shapes;
      };

      const hasAtLeastOneFace = (s: OcctShape): boolean => {
        if (!s || s.IsNull()) return false;
        const exp = new oc.TopExp_Explorer_2(
          s,
          oc.TopAbs_ShapeEnum.TopAbs_FACE,
          oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
        );
        const ok = exp.More();
        exp.delete();
        return ok;
      };

      const computeSolidVolume = (s: OcctShape): number => {
        if (!s || s.IsNull()) return 0;
        const props = new oc.GProp_GProps_1();
        try {
          oc.BRepGProp.VolumeProperties_1(s, props, true, false, false);
          return props.Mass();
        } finally {
          props.delete();
        }
      };

      const orientSolidOutward = (shape: OcctShape): OcctShape => {
        try {
          if (shape.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_SOLID) {
            const solid = oc.TopoDS.Solid_1(shape);
            oc.BRepLib.OrientClosedSolid(solid);
            solid.delete();
          }
          if (computeSolidVolume(shape) < 0) {
            shape.Reverse();
          }
        } catch {
          // Non-solid or already oriented
        }
        return shape;
      };

      // OCCT may accept a closed shell containing parts of the cutter above
      // the stock. Topological validity alone cannot detect that inversion.
      const boundsOf = (shape: OcctShape) => {
        const box = new oc.Bnd_Box_1();
        try {
          oc.BRepBndLib.AddOptimal(shape, box, false, false);
          const min = box.CornerMin();
          const max = box.CornerMax();
          try {
            return [-min.X(), -min.Y(), -min.Z(), max.X(), max.Y(), max.Z()];
          } finally {
            min.delete();
            max.delete();
          }
        } finally {
          box.delete();
        }
      };
      const stockLimits = boundsOf(currentShape);
      const withinStock = (shape: OcctShape) =>
        boundsOf(shape).every((v, i) => v <= stockLimits[i]! + 1e-5);
      const isValid = (shape: OcctShape) => {
        const check = new oc.BRepCheck_Analyzer(shape, true, false);
        try {
          return check.IsValid_2();
        } finally {
          // Reset the analyzer's per-subshape results before releasing its
          // WASM wrapper. Otherwise large sequences retain previous faces.
          check.Init(getSolidOrThrow(stockSolidId), false, false);
          check.delete();
        }
      };
      class OutsideStockError extends Error {}
      const cutTools = (base: OcctShape, parts: readonly OcctShape[], verify?: (shape: OcctShape) => void): OcctShape => {
        const inputs = new oc.TopTools_ListOfShape_1();
        const tools = new oc.TopTools_ListOfShape_1();
        try {
          inputs.Append_1(base).delete();
          for (const tool of parts) {
            orientSolidOutward(tool);
            const toolVol = computeSolidVolume(tool);
            if (!(toolVol > 0) || !Number.isFinite(toolVol)) {
              throw new Error(`Invalid cutter volume (${toolVol} mm³)`);
            }
            tools.Append_1(tool).delete();
          }
          // Near-tangent faces from overlapping passes can defeat OCCT's default
          // intersection tolerance. Never mutate the inputs of a failed attempt.
          const attempts = strict ? [0, 1e-6] : [0, 1e-6, 1e-5];
          const failures: string[] = [];
          let clearanceFailed = false;
          let outsideStock = false;
          for (const tolerance of attempts) {
            const progress = new oc.Message_ProgressRange_1();
            const cut = new oc.BRepAlgoAPI_Cut_1();
            let result: OcctShape | undefined;
            try {
              cut.SetArguments(inputs);
              cut.SetTools(tools);
              cut.SetNonDestructive(true);
              cut.SetToFillHistory(false);
              if (tolerance) cut.SetFuzzyValue(tolerance);
              const started = probe ? performance.now() : 0;
              try {
                cut.Build(progress);
              } finally {
                if (probe) {
                  probe.attempts++;
                  probe.booleanMs += performance.now() - started;
                  probe.wasmBytes = Math.max(probe.wasmBytes, oc.HEAPU8.byteLength);
                }
              }
              if (!cut.IsDone() || cut.HasErrors()) throw new Error('OCCT cut did not complete');
              result = cut.Shape();
              const checking = probe ? performance.now() : 0;
              if (!hasAtLeastOneFace(result)) throw new Error('No stock faces remain');
              const volume = computeSolidVolume(result);
              if (!(volume > 0) || !Number.isFinite(volume)) {
                throw new Error(`Invalid remaining volume (${volume} mm³)`);
              }
              if (!withinStock(result)) throw new OutsideStockError('Cut result extends outside the original stock');
              // Retry from the last valid stock, not from a broken intermediate.
              if ((strict || tolerance) && !isValid(result)) {
                throw new Error(`Invalid solid after cut (tolerance ${tolerance} mm)`);
              }
              verify?.(result);
              if (probe) probe.checkMs += performance.now() - checking;
              if (tolerance) {
                warning = [warning, `OCCT retry tolerance: ${tolerance} mm`].filter(Boolean).join('. ');
              }
              return result;
            } catch (error) {
              result?.delete();
              if (error instanceof SweepClearanceError) clearanceFailed = true;
              if (error instanceof OutsideStockError) outsideStock = true;
              failures.push(error instanceof Error ? error.message : `OCCT exception ${String(error)}`);
            } finally {
              cut.delete();
              progress.delete();
            }
          }
          const Failure = clearanceFailed ? SweepClearanceError : outsideStock ? OutsideStockError : Error;
          throw new Failure(`Boolean subtraction failed after ${attempts.length} attempts: ${[...new Set(failures)].join('; ')}`);
        } finally {
          tools.delete();
          inputs.delete();
        }
      };

      // Separate tool arguments (not a self-intersecting compound) let OCCT
      // resolve a ball sweep in one operation without intermediate stock seams.
      const total = toolVolumes.length;
      const sourceIndices = sweepOrder(toolVolumes);
      if (sourceIndices) toolVolumes = sourceIndices.map(j => toolVolumes[j]!);
      const checkClearance = createClearanceCheck(oc, toolVolumes);
      // Retry from unchanged stock: reverse the sweep parameterization, then
      // try both directions without redundant tips. Finally bisect the row.
      let variant = 0;
      let rowLimit = total - 1;
      let additionalTips: ReturnType<typeof createBallRasterIndex> | undefined;

      for (let i = 0; i < total; i++) {
        if (subOpts?.signal?.aborted) {
          if (ownsCurrent) currentShape.delete();
          throw new Error('STEP export cancelled');
        }

        warning = undefined;
        const start = i;
        const limit = probe ? Math.min(rowLimit, start + probe.rowSize - 1) : rowLimit;
        const building = probe ? performance.now() : 0;
        let vol = toolVolumes[i]!;
        const following = toolVolumes[i + 1];
        let entryZ: number | undefined;
        // The first spherical cap already includes the plunge. Extend the
        // vertical wall rather than subtracting that same cap twice.
        if (i < limit && isBallLine(vol) && xyLength(vol) === 0 && vol.p0.z >= vol.p1.z &&
            following && connects(vol, following) && xyLength(following) >= 1e-4) {
          entryZ = vol.p0.z;
          vol = following;
          i++;
        }
        const builtShapes: OcctShape[] = [];
        let uphill: BRepToolVolumeSpec | undefined;
        let verify: ((shape: OcctShape) => void) | undefined;
        let part = 0;
        try {
          if (isBallLine(vol) && xyLength(vol) >= 1e-4) {
            const rowStart = i;
            verify = shape => checkClearance(shape, rowStart, i);
            const row = [vol];
            const buildRow = () => makeBallSweep(variant % 2
              ? row.slice().reverse().map(m => ({ ...m, p0: m.p1, p1: m.p0 })) : row,
              Math.max(entryZ ?? -Infinity, row[0]!.p0.z, row[row.length - 1]!.p1.z));
            let trim = 0;
            let peak: number | undefined;
            while (i < limit) {
              const next = toolVolumes[i + 1]!, prev = toolVolumes[i]!;
              if (!connects(prev, next) || xyLength(next) < 1e-4) break;
              if (!continuesRow(vol, next)) break;
              // At a sharp crest finish the cut before leaving its XY footprint.
              if (peak !== undefined) {
                const p = toolVolumes[peak]!.p1;
                if (Math.hypot(next.p1.x - p.x, next.p1.y - p.y) > vol.radiusMm) break;
              }
              const turn = slopeAngle(prev) - slopeAngle(next);
              if (turn > Math.PI / 2 && xyLength(next) > vol.radiusMm / 2 &&
                  xyLength(next) <= vol.radiusMm) peak = i;
              // If the two elliptical joins would cross, finish this solid
              // and let OCCT intersect both pieces in the same cut.
              const t = Math.max(0, vol.radiusMm * Math.tan(turn / 2));
              if (t + trim >= moveLength(prev) - 1e-5 || t >= moveLength(next) - 1e-5) {
                builtShapes.push(buildRow());
                entryZ = undefined;
                row.length = 0;
                trim = 0;
              } else trim = t;
              row.push(next);
              i++;
            }
            builtShapes.push(buildRow());
            additionalTips ??= createBallRasterIndex(toolVolumes);
            for (const p of variant < 2 ? additionalTips(rowStart, i, peak) : []) {
              const r = vol.radiusMm;
              builtShapes.push(makeBallTip(p.x, p.y, p.z, r));
              builtShapes.push(makeCylinder(p.x, p.y, p.z + r, r, vol.lengthMm));
            }
          } else {
            // Exact cross products avoid smoothing a crest or a change of grade.
            if (strict && (vol.toolType === 'flat' || vol.toolType === 'bullnose') &&
                !vol.arc && !vol.region2d && xyLength(vol) >= 1e-4) {
              const plan = planLinearSweep(toolVolumes, start, limit, stockLimits[5]!);
              vol = plan.move;
              uphill = plan.uphill;
              i = plan.end;
            }
            if (uphill) builtShapes.push(...makeRamp(vol, vol.cornerRadiusMm!, true, uphill));
            else builtShapes.push(...buildVolumeShapes(vol, start === 0 && i === total - 1));
            if (vol.toolType === 'vbit' && xyLength(vol) > 0) {
              verify = shape => checkClearance(shape, i, i, vol);
            }
          }
          if (probe) probe.buildMs += performance.now() - building;
          if (strict && warning) throw new Error(`${warning}. Try Standard.`);
          if (!builtShapes.length) throw new Error('Cannot build tool volume');
          const groups = vol.toolType === 'ball' ? [builtShapes] : builtShapes.map(shape => [shape]);
          for (const group of groups) {
            part++;
            let nextShape: OcctShape;
            try {
              nextShape = cutTools(currentShape, group, verify);
            } catch (error) {
              // OCCT may include the cutter itself in a nominally successful
              // difference. Rebuild only a single linear bullnose ramp, with
              // the same envelope and the same checks, on the unchanged stock.
              if (!uphill && strict && error instanceof OutsideStockError && vol.toolType === 'bullnose' &&
                  !vol.arc && !vol.region2d && xyLength(vol) >= 1e-4 &&
                  Math.abs(vol.p1.z - vol.p0.z) >= 1e-8 && groups.length === 1) {
                if (probe) probe.reversedRamps++;
                const reversed = buildVolumeShapes({ ...vol, p0: vol.p1, p1: vol.p0 });
                builtShapes.push(...reversed);
                nextShape = cutTools(currentShape, reversed, verify);
              } else if (verify && vol.toolType === 'vbit') {
                // Split at an existing pose, without changing slope or radius.
                const { p0, p1 } = vol;
                const mid = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2, z: (p0.z + p1.z) / 2 };
                const low = p0.z < p1.z ? p0 : p1, high = low === p0 ? p1 : p0;
                const first = makeProfileSweep(oc, { ...vol, p0: low, p1: mid });
                builtShapes.push(first);
                const second = makeProfileSweep(oc, { ...vol, p0: mid, p1: high });
                builtShapes.push(second);
                const intermediate = cutTools(currentShape, [first]);
                try {
                  nextShape = cutTools(intermediate, [second], verify);
                } finally {
                  intermediate.delete();
                }
              } else throw error;
            }
            if (ownsCurrent) currentShape.delete();
            currentShape = nextShape;
            ownsCurrent = true;
          }
          variant = 0;
          rowLimit = total - 1;
        } catch (error) {
          if (verify && part === 1 && i > start) {
            if (++variant === 4) {
              variant = 0;
              rowLimit = start + Math.floor((i - start) / 2);
            }
            i = start - 1;
            continue;
          }
          if (verify && part === 1 && i === start && i > 0 && error instanceof SweepClearanceError) {
            const replay = recoverSweep<OcctShape>({
              stock: currentShape, original: builtShapes[0]!, moves: toolVolumes, index: i,
              localGroup: additionalTips?.localGroup, build: buildVolumeShapes,
              tip: (p, r) => makeBallTip(p.x, p.y, p.z, r),
              cut: cutTools, verify, verifyBall: checkClearance,
            });
            if (replay) {
              if (ownsCurrent) currentShape.delete();
              currentShape = replay;
              ownsCurrent = true;
              variant = 0;
              rowLimit = total - 1;
              subOpts?.onProgress?.((i + 1) / total, warning);
              continue;
            }
          }
          if (ownsCurrent) currentShape.delete();
          const xyz = (p: Vec3) => [p.x, p.y, p.z].map(n => n.toFixed(5)).join(',');
          const path = vol.region2d
            ? `region Z${vol.region2d.zBottom}, ${vol.region2d.outer.length} edges`
            : `${vol.arc ? 'arc' : 'line'} (${xyz(vol.p0)}) → (${xyz(vol.p1)}), R${vol.radiusMm}`;
          const detail = error instanceof Error ? error.message : String(error);
          const stage = vol.toolType === 'ball' && part
            ? `combined sweep (${builtShapes.length} solids)`
            : `part ${part}/${builtShapes.length}`;
          const range = sourceIndices ? `${sourceIndices[i]! + 1}` : start === i ? `${i + 1}` : `${start + 1}–${i + 1}`;
          throw new Error(`STEP cut ${range}/${total}: ${detail} [${vol.toolType}, ${path}, corner ${vol.cornerRadiusMm ?? 0}, ${stage}]`);
        } finally {
          for (const sh of builtShapes) sh.delete();
        }

        subOpts?.onProgress?.((i + 1) / total, warning);
        if ((start !== i || (i + 1) % 2 === 0) && i + 1 < total) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }

      // Optionally merge coplanar faces and collinear edges into clean minimal B-Rep faces
      // (skip on large multi-Z exports where UnifySameDomain is O(F^2) in OCCT WASM)
      if (ownsCurrent && subOpts?.unifySameDomain !== false && total <= 25) {
        let unified: OcctShape | undefined;
        try {
          const unifier = new oc.ShapeUpgrade_UnifySameDomain_2(currentShape, true, true, false);
          try {
            unifier.Build();
            unified = unifier.Shape();
          } finally {
            unifier.delete();
          }
          if (unified && !unified.IsNull() && withinStock(unified) && (!strict || isValid(unified))) {
            currentShape.delete();
            currentShape = unified;
            unified = undefined;
          }
        } catch {
          // Keep non-unified exact B-Rep if unification throws on a complex face
        } finally {
          unified?.delete();
        }
      }

      if (!ownsCurrent) {
        return stockSolidId;
      }
      const nextIdStr = allocSolidId();
      solids.set(nextIdStr, currentShape);
      return nextIdStr;
    },

    disposeSolid(solidId: string): void {
      const shape = solids.get(solidId);
      if (shape) {
        shape.delete?.();
        solids.delete(solidId);
      }
    },
  };
}
