import type { BRepEdgeData } from '@kmxcnc/plugin-sdk';
import type {
  Handle_Poly_Triangulation, TopLoc_Location, TopoDS_Edge, TopoDS_Face,
} from 'replicad-opencascadejs/src/replicad_single.js';
import type { OcctInstance } from './occt-kernel.js';

interface Entry {
  edge: TopoDS_Edge;
  firstFace: TopoDS_Face;
  ids: number[];
  segments: number[];
  kind: number;
}

export class DisplayEdges {
  private readonly buckets = new Map<number, Entry[]>();

  constructor(private readonly oc: OcctInstance) {}

  addFace(face: TopoDS_Face, id: number, tri: Handle_Poly_Triangulation,
          location: TopLoc_Location, vertices: Float32Array): void {
    const { TopAbs_ShapeEnum: types, BRep_Tool: tool, TopoDS } = this.oc;
    const exp = new this.oc.TopExp_Explorer_2(face, types.TopAbs_EDGE, types.TopAbs_SHAPE);
    try {
      for (; exp.More(); exp.Next()) {
        const shape = exp.Current();
        const edge: TopoDS_Edge = TopoDS.Edge_1(shape);
        let retained = false;
        try {
          if (tool.Degenerated(edge) || tool.IsClosed_2(edge, face)) continue;
          // IsSame includes placement but ignores the opposite wire orientations.
          const hash = edge.HashCode(0x7fffffff);
          const bucket = this.buckets.get(hash) ?? [];
          let entry = bucket.find(e => e.edge.IsSame(edge));
          if (!entry) {
            entry = { edge, firstFace: TopoDS.Face_1(face), ids: [id], segments: [], kind: 1 };
            bucket.push(entry);
            this.buckets.set(hash, bucket);
            retained = true;
          } else if (!entry.ids.includes(id)) {
            entry.ids.push(id);
            entry.kind = entry.ids.length > 2 ? 0 :
              tool.Continuity_1(edge, entry.firstFace, face) === this.oc.GeomAbs_Shape.GeomAbs_C0 ? 2 : 3;
          }
          if (entry.segments.length) continue;
          // Use the same located nodes as the face mesh; retry on the other
          // face if this representation has no polygon.
          const handle = tool.PolygonOnTriangulation_1(edge, tri, location);
          try {
            if (handle.IsNull()) continue;
            const polygon = handle.get();
            const count = polygon.NbNodes();
            for (let i = 2; i <= count; i++) {
              const a = (polygon.Node(i - 1) - 1) * 3;
              const b = (polygon.Node(i) - 1) * 3;
              const x = vertices[a]!, y = vertices[a + 1]!, z = vertices[a + 2]!;
              const u = vertices[b]!, v = vertices[b + 1]!, w = vertices[b + 2]!;
              if (!Number.isFinite(x + y + z + u + v + w) || (x === u && y === v && z === w)) continue;
              entry.segments.push(x, y, z, u, v, w);
            }
          } finally {
            handle.delete();
          }
        } finally {
          if (!retained) edge.delete();
          shape.delete();
        }
      }
    } finally {
      exp.delete();
    }
  }

  pack(): BRepEdgeData {
    const entries = Array.from(this.buckets.values()).flat().filter(e => e.segments.length);
    const positions = new Float32Array(entries.reduce((n, e) => n + e.segments.length, 0));
    const faceIds = new Uint32Array(entries.reduce((n, e) => n + e.ids.length, 0));
    const segmentOffsets = new Uint32Array(entries.length + 1);
    const faceOffsets = new Uint32Array(entries.length + 1);
    const kinds = new Uint8Array(entries.length);
    entries.forEach(({ segments, ids, kind }, i) => {
      positions.set(segments, segmentOffsets[i]! * 6);
      faceIds.set(ids, faceOffsets[i]!);
      segmentOffsets[i + 1] = segmentOffsets[i]! + segments.length / 6;
      faceOffsets[i + 1] = faceOffsets[i]! + ids.length;
      kinds[i] = kind;
    });
    return { positions, segmentOffsets, faceOffsets, faceIds, kinds };
  }

  dispose(): void {
    for (const bucket of this.buckets.values()) {
      for (const { edge, firstFace } of bucket) {
        edge.delete();
        firstFace.delete();
      }
    }
    this.buckets.clear();
  }
}
