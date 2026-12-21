import type { BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';
import type { OcctInstance, OcctShape } from './occt-kernel.js';

export class SweepClearanceError extends Error {}

export function createClearanceCheck(oc: OcctInstance, toolVolumes: readonly BRepToolVolumeSpec[]) {
  // OCCT can split faces without removing material and still report success.
  // The centre line must have at least one ball radius of clearance, even
  // on a repeated pass (where unchanged stock volume is legitimate).
  return (shape: OcctShape, first: number, last: number, cone?: BRepToolVolumeSpec) => {
    // A sphere inscribed near the apex must also clear the whole V ramp.
    const height = cone ? Math.min(cone.radiusMm / 4, cone.lengthMm / 3) : toolVolumes[first]!.radiusMm;
    const r = cone ? height * Math.sin((cone.tipAngleDeg ?? 90) * Math.PI / 360) : height;
    const kind = cone ? 'V-bit' : 'ball';
    const wire = new oc.BRepBuilderAPI_MakeWire_1();
    const distance = new oc.BRepExtrema_DistShapeShape_1();
    const progress = new oc.Message_ProgressRange_1();
    try {
      for (let j = first; j <= last; j++) {
        const { p0, p1 } = cone ?? toolVolumes[j]!;
        const a = new oc.gp_Pnt_3(p0.x, p0.y, p0.z + height);
        const b = new oc.gp_Pnt_3(p1.x, p1.y, p1.z + height);
        const builder = new oc.BRepBuilderAPI_MakeEdge_3(a, b);
        try {
          const edge = builder.Edge();
          try { wire.Add_1(edge); } finally { edge.delete(); }
        } finally {
          builder.delete();
          b.delete();
          a.delete();
        }
      }
      const path = wire.Wire();
      try {
        distance.LoadS1(shape);
        distance.LoadS2(path);
        distance.Perform(progress);
        if (!distance.IsDone()) throw new Error(`Cannot verify ${kind} sweep clearance`);
        // Distance to OCCT's trimmed intersection curves is numerical.
        // Use the raster verification budget (10 µm) only for this check.
        const clearanceSlack = Math.min(0.01, r * 0.01);
        if (distance.InnerSolution() || !Number.isFinite(distance.Value()) || distance.Value() < r - clearanceSlack) {
          throw new SweepClearanceError(`Material remains inside ${kind} sweep (clearance ${distance.Value()} mm, R${r})`);
        }
      } finally {
        path.delete();
      }
    } finally {
      distance.delete();
      progress.delete();
      wire.delete();
    }
  };
}
