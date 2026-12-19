import type { IgmDocument, IgmSegment, Vec3 } from '@kmxcnc/igm';
import type {
  BRepFaceInfo,
  BRepImportResult,
  BRepSurfaceType,
  BRepToolVolumeSpec,
  CadKernelService,
  PluginStockSimMeshData,
} from '@kmxcnc/plugin-sdk';
import initOpenCascade from 'replicad-opencascadejs/src/replicad_single.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctInstance = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctShape = any;

export interface OcctKernelOptions {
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

function tessellateShapeWithFaces(
  oc: OcctInstance,
  shape: OcctShape,
  linearDeflectionMm = 0.1,
): {
  mesh: PluginStockSimMeshData;
  faces: BRepFaceInfo[];
  bounds: { min: Vec3; max: Vec3 };
} {
  const deflection = Math.max(0.005, linearDeflectionMm);
  const mesher = new oc.BRepMesh_IncrementalMesh_2(shape, deflection, false, 0.35, false);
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
            cyl.delete();
          } else if (surfaceType === 'sphere') {
            const sph = adaptor.Sphere();
            const loc = sph.Location();
            center = { x: loc.X(), y: loc.Y(), z: loc.Z() };
            radius = sph.Radius();
            sph.delete();
          }
        } catch {
          // Keep basic surfaceType if analytic accessor throws
        }
        adaptor.delete();

        if (triHandle && !triHandle.IsNull()) {
          const tri = triHandle.get();
          const nbNodes = tri.NbNodes();
          const nbTris = tri.NbTriangles();
          const trsf = location.Transformation();

          const localVerts = new Float32Array(nbNodes * 3);
          for (let i = 1; i <= nbNodes; i++) {
            const p = tri.Node(i);
            const pt = p.Transformed(trsf);
            const x = pt.X();
            const y = pt.Y();
            const z = pt.Z();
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

          // Emit per-triangle vertices with crisp face-group normals so planar/cylindrical edges stay sharp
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
            normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
            indices.push(baseVertex, baseVertex + 1, baseVertex + 2);
            faceIds.push(faceId);
          }

          trsf.delete();
        }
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

function extractClosedLoops2D(
  doc: IgmDocument,
  flattenSeg?: (seg: IgmSegment, tol?: number) => Vec3[],
): Array<Array<{ x: number; y: number }>> {
  const chains: Array<Array<{ x: number; y: number }>> = [];
  const eps = 1e-3;

  const appendEdge = (pts: Array<{ x: number; y: number }>) => {
    if (pts.length < 2) return;
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (Math.hypot(first.x - last.x, first.y - last.y) < eps && pts.length >= 4) {
      chains.push(pts.slice(0, -1));
      return;
    }

    for (let i = 0; i < chains.length; i++) {
      const c = chains[i]!;
      const cFirst = c[0]!;
      const cLast = c[c.length - 1]!;
      if (Math.hypot(cLast.x - first.x, cLast.y - first.y) < eps) {
        c.push(...pts.slice(1));
        return;
      }
      if (Math.hypot(cLast.x - last.x, cLast.y - last.y) < eps) {
        c.push(...pts.slice(0, -1).reverse());
        return;
      }
      if (Math.hypot(cFirst.x - last.x, cFirst.y - last.y) < eps) {
        c.unshift(...pts.slice(0, -1));
        return;
      }
      if (Math.hypot(cFirst.x - first.x, cFirst.y - first.y) < eps) {
        c.unshift(...pts.slice(1).reverse());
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
        const steps = Math.max(12, Math.ceil((Math.abs(sweep) * r) / 0.5));
        const pts: Array<{ x: number; y: number }> = [];
        for (let i = 0; i <= steps; i++) {
          const a = a0 + (sweep * i) / steps;
          pts.push({
            x: seg.center.x + Math.cos(a) * r,
            y: seg.center.y + Math.sin(a) * r,
          });
        }
        appendEdge(pts);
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
          a.push(...b.slice(1));
          chains.splice(j, 1);
          merged = true;
        } else if (Math.hypot(aL.x - bL.x, aL.y - bL.y) < eps) {
          a.push(...b.slice(0, -1).reverse());
          chains.splice(j, 1);
          merged = true;
        } else if (Math.hypot(aF.x - bL.x, aF.y - bL.y) < eps) {
          a.unshift(...b.slice(0, -1));
          chains.splice(j, 1);
          merged = true;
        } else if (Math.hypot(aF.x - bF.x, aF.y - bF.y) < eps) {
          a.unshift(...b.slice(1).reverse());
          chains.splice(j, 1);
          merged = true;
        }
      }
    }
  }

  const closedLoops: Array<Array<{ x: number; y: number }>> = [];
  for (const chain of chains) {
    if (chain.length < 3) continue;
    const first = chain[0]!;
    const last = chain[chain.length - 1]!;
    const pts =
      Math.hypot(first.x - last.x, first.y - last.y) < eps ? chain.slice(0, -1) : chain;
    if (pts.length >= 3 && Math.abs(signedArea2D(pts)) > 1e-4) {
      closedLoops.push(pts);
    }
  }
  return closedLoops;
}

function buildExtrudedPolygonSolid(
  oc: OcctInstance,
  loop: ReadonlyArray<{ x: number; y: number }>,
  zBottom: number,
  height: number,
): OcctShape {
  const wireBuilder = new oc.BRepBuilderAPI_MakeWire_1();
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % n]!;
    if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-6) continue;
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
        const solidId = allocSolidId();
        solids.set(solidId, shape);

        const { mesh, faces, bounds } = tessellateShapeWithFaces(
          oc,
          shape,
          opts?.linearDeflectionMm ?? 0.1,
        );
        return { solidId, mesh, faces, bounds };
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

    async exportStep(solidId: string): Promise<Uint8Array> {
      const oc = await loadOcctInstance(options.wasmUrl);
      const shape = getSolidOrThrow(solidId);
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
        .map((pts) => ({ pts, area: Math.abs(signedArea2D(pts)) }))
        .sort((a, b) => b.area - a.area);

      const outerLoops: Array<{ pts: Array<{ x: number; y: number }>; holes: Array<Array<{ x: number; y: number }>> }> = [];
      for (const item of sorted) {
        const probe = item.pts[0]!;
        let parent: (typeof outerLoops)[number] | null = null;
        for (const candidate of outerLoops) {
          if (pointInPolygon2D(probe, candidate.pts)) {
            parent = candidate;
            break;
          }
        }
        if (parent) {
          parent.holes.push(item.pts);
        } else {
          outerLoops.push({ pts: item.pts, holes: [] });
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

    async booleanSubtract(
      stockSolidId: string,
      toolVolumes: readonly BRepToolVolumeSpec[],
    ): Promise<string> {
      const oc = await loadOcctInstance(options.wasmUrl);
      let currentShape = getSolidOrThrow(stockSolidId);
      let ownsCurrent = false;

      for (const vol of toolVolumes) {
        const r = Math.max(0.05, vol.radiusMm);
        const h = Math.max(1, vol.lengthMm);
        const p = new oc.gp_Pnt_3(vol.p1.x, vol.p1.y, vol.p1.z);
        const d = new oc.gp_Dir_4(0, 0, 1);
        const ax2 = new oc.gp_Ax2_3(p, d);
        const toolMaker = new oc.BRepPrimAPI_MakeCylinder_3(ax2, r, h);
        const toolShape = toolMaker.Shape();
        toolMaker.delete();
        ax2.delete();
        d.delete();
        p.delete();

        const progress = new oc.Message_ProgressRange_1();
        const cutOp = new oc.BRepAlgoAPI_Cut_3(currentShape, toolShape, progress);
        const nextShape = cutOp.Shape();
        cutOp.delete();
        progress.delete();
        toolShape.delete();
        if (ownsCurrent) {
          currentShape.delete();
        }
        currentShape = nextShape;
        ownsCurrent = true;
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
