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
        const isFullCircle = distEnds < 1e-3;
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

      const makeExtrudedRegion2D = (
        region: NonNullable<BRepToolVolumeSpec['region2d']>,
      ): OcctShape | null => {
        const cleanLoop = (pts: ReadonlyArray<{ x: number; y: number }>): Array<{ x: number; y: number }> => {
          const out: Array<{ x: number; y: number }> = [];
          for (const p of pts) {
            const prev = out[out.length - 1];
            if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-3) {
              out.push({ x: p.x, y: p.y });
            }
          }
          if (
            out.length > 2 &&
            Math.hypot(out[0]!.x - out[out.length - 1]!.x, out[0]!.y - out[out.length - 1]!.y) <= 1e-3
          ) {
            out.pop();
          }
          return out;
        };

        const outer = cleanLoop(region.outer);
        if (outer.length < 3) return null;
        const h = Math.max(0.5, region.height);
        const z = region.zBottom;

        // Fast analytical circle detection: if no holes and >= 12 vertices lie on one circle,
        // emit an exact analytical cylinder (CYLINDRICAL_SURFACE in STEP)!
        const holes = (region.holes ?? []).map(cleanLoop).filter((hl) => hl.length >= 3);
        if (holes.length === 0 && outer.length >= 12) {
          let cx = 0;
          let cy = 0;
          for (const p of outer) {
            cx += p.x;
            cy += p.y;
          }
          cx /= outer.length;
          cy /= outer.length;
          let rSum = 0;
          for (const p of outer) rSum += Math.hypot(p.x - cx, p.y - cy);
          const rAvg = rSum / outer.length;
          if (rAvg > 0.1) {
            let maxErr = 0;
            for (const p of outer) {
              const err = Math.abs(Math.hypot(p.x - cx, p.y - cy) - rAvg);
              if (err > maxErr) maxErr = err;
            }
            if (maxErr < Math.max(0.03, rAvg * 0.008)) {
              return makeCylinder(cx, cy, z, rAvg, h);
            }
          }
        }

        const circumcircle2D = (
          p0: { x: number; y: number },
          p1: { x: number; y: number },
          p2: { x: number; y: number },
        ): { cx: number; cy: number; r: number; cross: number } | null => {
          const ax = p0.x;
          const ay = p0.y;
          const bx = p1.x;
          const by = p1.y;
          const cx = p2.x;
          const cy = p2.y;
          const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
          const d = 2 * cross;
          if (Math.abs(d) < 1e-6) return null;
          const a2 = ax * ax + ay * ay;
          const b2 = bx * bx + by * by;
          const c2 = cx * cx + cy * cy;
          const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
          const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
          const r = Math.hypot(ax - ux, ay - uy);
          if (!Number.isFinite(r) || r < 0.25 || r > 500) return null;
          return { cx: ux, cy: uy, r, cross };
        };

        const buildWireFromLoop = (
          pts: Array<{ x: number; y: number }>,
          wantCcw: boolean,
        ): OcctShape | null => {
          const area = signedArea2D(pts);
          if (Math.abs(area) < 1e-4) return null;
          const ordered = (area > 0) === wantCcw ? pts : [...pts].reverse();
          const n = ordered.length;
          if (n < 3) return null;

          // Analytical arc-fitting: collapse runs of >= 3 consecutive short polygon edges lying
          // on a common circle into a single exact gp_Circ arc (CYLINDRICAL_SURFACE in STEP)!
          const wb = new oc.BRepBuilderAPI_MakeWire_1();
          try {
            let added = 0;
            let i = 0;
            while (i < n) {
              const p0 = ordered[i]!;
              const p1 = ordered[(i + 1) % n]!;
              const seg01 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
              if (seg01 < 1e-3) {
                i++;
                continue;
              }

              // Attempt to fit a circular arc starting at vertex i
              let fittedCount = 0;
              if (i + 3 <= n) {
                const p2 = ordered[(i + 2) % n]!;
                const seg12 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
                const circ = circumcircle2D(p0, p1, p2);
                if (circ && seg01 <= circ.r * 1.15 && seg12 <= circ.r * 1.15) {
                  const sign = circ.cross > 0 ? 1 : -1;
                  const tol = Math.max(0.035, circ.r * 0.01);
                  let span = 2; // covers i -> i+1 -> i+2
                  const aStart = Math.atan2(p0.y - circ.cy, p0.x - circ.cx);
                  let totalSweep = 0;
                  let prevA = aStart;
                  const stepAngle = (pt: { x: number; y: number }): number => {
                    const a = Math.atan2(pt.y - circ.cy, pt.x - circ.cx);
                    let da = a - prevA;
                    while (da > Math.PI) da -= 2 * Math.PI;
                    while (da < -Math.PI) da += 2 * Math.PI;
                    prevA = a;
                    return da;
                  };
                  totalSweep += stepAngle(p1) + stepAngle(p2);

                  while (i + span < n && span < n - 1) {
                    const prevPt = ordered[(i + span) % n]!;
                    const nextPt = ordered[(i + span + 1) % n]!;
                    const stepLen = Math.hypot(nextPt.x - prevPt.x, nextPt.y - prevPt.y);
                    if (stepLen > circ.r * 1.15) break;
                    const err = Math.abs(Math.hypot(nextPt.x - circ.cx, nextPt.y - circ.cy) - circ.r);
                    if (err > tol) break;
                    const savedPrevA = prevA;
                    const da = stepAngle(nextPt);
                    if (da * sign <= 1e-4) {
                      prevA = savedPrevA;
                      break;
                    }
                    if (Math.abs(totalSweep + da) >= Math.PI * 1.5) {
                      prevA = savedPrevA;
                      break;
                    }
                    totalSweep += da;
                    span++;
                  }

                  if (span >= 3 && Math.abs(totalSweep) >= 0.22) {
                    const pMid = ordered[(i + Math.floor(span / 2)) % n]!;
                    const pEnd = ordered[(i + span) % n]!;
                    if (Math.hypot(pEnd.x - p0.x, pEnd.y - p0.y) > 1e-3) {
                      const gp0 = new oc.gp_Pnt_3(p0.x, p0.y, z);
                      const gpMid = new oc.gp_Pnt_3(pMid.x, pMid.y, z);
                      const gpEnd = new oc.gp_Pnt_3(pEnd.x, pEnd.y, z);
                      const arcMaker = new oc.GC_MakeArcOfCircle_4(gp0, gpMid, gpEnd);
                      try {
                        if (arcMaker.IsDone()) {
                          const trimmedHandle = arcMaker.Value();
                          const curveHandle = new oc.Handle_Geom_Curve_2(trimmedHandle.get());
                          const em = new oc.BRepBuilderAPI_MakeEdge_24(curveHandle);
                          try {
                            if (em.IsDone()) {
                              wb.Add_1(em.Edge());
                              added++;
                              fittedCount = span;
                            }
                          } finally {
                            em.delete();
                            curveHandle.delete();
                            trimmedHandle.delete();
                          }
                        }
                      } catch {
                        fittedCount = 0;
                      } finally {
                        arcMaker.delete();
                        gp0.delete();
                        gpMid.delete();
                        gpEnd.delete();
                      }
                    }
                  }
                }
              }

              if (fittedCount > 0) {
                i += fittedCount;
                continue;
              }

              // Emit exact straight line edge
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
              i++;
            }
            if (added < 2 || !wb.IsDone()) return null;
            return wb.Wire();
          } catch {
            return null;
          } finally {
            wb.delete();
          }
        };

        const applyBottomFillet = (shape: OcctShape, filletR: number): OcctShape => {
          if (filletR <= 0.05 || filletR >= h * 0.48) return shape;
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
                  Math.abs(pStart.Z() - z) < 0.02 && Math.abs(pEnd.Z() - z) < 0.02;
                pStart.delete();
                pEnd.delete();
              } finally {
                adaptor.delete();
                edgeShape.delete();
              }
              if (onBottom) {
                bottomEdges.push(edge);
                // Guard: 3D ChFi3d filleting on complex >12-edge pockets is very slow in WASM
                if (bottomEdges.length > 12) break;
              } else {
                edge.delete();
              }
              edgeExp.Next();
            }
          } finally {
            edgeExp.delete();
          }

          if (bottomEdges.length === 0 || bottomEdges.length > 12) {
            for (const e of bottomEdges) e.delete();
            return shape;
          }

          const filletter = new oc.BRepFilletAPI_MakeFillet(
            shape,
            oc.ChFi3d_FilletShape.ChFi3d_Rational,
          );
          try {
            for (const edge of bottomEdges) {
              filletter.Add_2(filletR, edge);
            }
            const prog = new oc.Message_ProgressRange_1();
            try {
              filletter.Build(prog);
              if (filletter.IsDone()) {
                const res = filletter.Shape();
                if (res && !res.IsNull()) {
                  shape.delete();
                  return res;
                }
                res?.delete?.();
              }
            } finally {
              prog.delete();
            }
          } catch {
            // Keep clean un-filleted prism if fillet radius exceeds local geometry
          } finally {
            for (const e of bottomEdges) e.delete();
            filletter.delete();
          }
          return shape;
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
              if (hw) {
                holeWires.push(hw);
                try {
                  faceMaker.Add(hw);
                } catch {
                  // Ignore degenerate hole wire
                }
              }
            }
            if (faceMaker.IsDone()) {
              const face = faceMaker.Face();
              const vec = new oc.gp_Vec_4(0, 0, h);
              const prism = new oc.BRepPrimAPI_MakePrism_1(face, vec, false, true);
              try {
                if (prism.IsDone()) {
                  solid = prism.Shape();
                  if (solid && region.cornerRadiusMm && region.cornerRadiusMm > 0.05) {
                    solid = applyBottomFillet(solid, region.cornerRadiusMm);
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

      const buildVolumeShapes = (vol: BRepToolVolumeSpec): OcctShape[] => {
        if (vol.region2d) {
          const regSolid = makeExtrudedRegion2D(vol.region2d);
          return regSolid ? [regSolid] : [];
        }

        const r = Math.max(0.05, vol.radiusMm);
        const h = Math.max(1, vol.lengthMm);
        const dx = vol.p1.x - vol.p0.x;
        const dy = vol.p1.y - vol.p0.y;
        const dz = vol.p1.z - vol.p0.z;
        const distXY = Math.hypot(dx, dy);
        const minZ = Math.min(vol.p0.z, vol.p1.z);
        const isBall = vol.toolType === 'ball';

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
            shapes.push(makeBallTip(vol.p0.x, vol.p0.y, minZ, r));
            shapes.push(makeBallTip(vol.p1.x, vol.p1.y, minZ, r));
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
          return [makeCylinder(vol.p1.x, vol.p1.y, minZ, r, h + extraZ)];
        }

        // 3. Horizontal linear slot (exact 2.5D stadium prism)
        if (Math.abs(dz) < 1e-4) {
          const cylBase = isBall ? minZ + r : minZ;
          const stadium = makeHorizontalStadium(vol.p0, vol.p1, cylBase, r, h);
          const shapes: OcctShape[] = stadium ? [stadium] : [];
          if (isBall) {
            shapes.push(makeBallTip(vol.p0.x, vol.p0.y, minZ, r));
            shapes.push(makeBallTip(vol.p1.x, vol.p1.y, minZ, r));
          }
          return shapes;
        }

        // 4. 3D ramped / sloped move: subdivide into compact horizontal stadium steps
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
          const s = makeHorizontalStadium(a, b, isBall ? zLo + r : zLo, r, h);
          if (s) shapes.push(s);
          if (isBall) {
            shapes.push(makeBallTip(b.x, b.y, zLo, r));
          }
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
        } catch {
          return 0;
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

      const tryCutSingle = (base: OcctShape, tool: OcctShape): OcctShape | null => {
        const progress = new oc.Message_ProgressRange_1();
        let cutOp: OcctShape | null = null;
        try {
          orientSolidOutward(tool);
          const toolVol = computeSolidVolume(tool);
          if (toolVol <= 1e-4) return null;
          cutOp = new oc.BRepAlgoAPI_Cut_3(base, tool, progress);
          if (cutOp.IsDone()) {
            const res = cutOp.Shape();
            if (res && hasAtLeastOneFace(res)) {
              const resVol = computeSolidVolume(res);
              if (resVol > 1e-3) return res;
            }
            res?.delete?.();
          }
          return null;
        } catch {
          return null;
        } finally {
          cutOp?.delete?.();
          progress.delete();
        }
      };

      // Subtract each tool volume sequentially: OpenCASCADE's BRepAlgoAPI_Cut requires its
      // Tool argument to be non-self-intersecting, so packing overlapping tool volumes into a
      // TopoDS_Compound corrupts the boolean (leaving tool artifacts above stock top).
      const total = toolVolumes.length;

      for (let i = 0; i < total; i++) {
        if (subOpts?.signal?.aborted) {
          if (ownsCurrent) currentShape.delete();
          throw new Error('STEP export cancelled');
        }

        let builtShapes: OcctShape[] = [];
        try {
          builtShapes = buildVolumeShapes(toolVolumes[i]!);
        } catch {
          builtShapes = [];
        }

        for (const sh of builtShapes) {
          if (subOpts?.signal?.aborted) {
            for (const rem of builtShapes) rem.delete();
            if (ownsCurrent) currentShape.delete();
            throw new Error('STEP export cancelled');
          }
          const nextShape = tryCutSingle(currentShape, sh);
          if (nextShape) {
            if (ownsCurrent) currentShape.delete();
            currentShape = nextShape;
            ownsCurrent = true;
          }
        }
        for (const sh of builtShapes) sh.delete();

        subOpts?.onProgress?.((i + 1) / total);
        if ((i + 1) % 2 === 0 && i + 1 < total) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }

      // Optionally merge coplanar faces and collinear edges into clean minimal B-Rep faces
      // (skip on large multi-Z exports where UnifySameDomain is O(F^2) in OCCT WASM)
      if (ownsCurrent && subOpts?.unifySameDomain !== false && total <= 25) {
        try {
          const unifier = new oc.ShapeUpgrade_UnifySameDomain_2(currentShape, true, true, false);
          unifier.Build();
          const unified = unifier.Shape();
          unifier.delete();
          if (unified && !unified.IsNull()) {
            currentShape.delete();
            currentShape = unified;
          } else {
            unified?.delete?.();
          }
        } catch {
          // Keep non-unified exact B-Rep if unification throws on a complex face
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
