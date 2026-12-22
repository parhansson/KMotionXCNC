import { expect } from 'vitest';
import type { Vec3 } from '@kmxcnc/plugin-sdk';
import type { OcctInstance, OcctShape } from './occt-kernel.js';

/** Before tessellation, bracket a boundary along a coordinate axis. The
 * segment starts in known air, which can be underneath an intact roof. */
export function checkBoundary(oc: OcctInstance, shape: OcctShape, at: Vec3,
  axis: keyof Vec3, air: number, tolerance = 0.009) {
  for (const inside of [false, true]) {
    const offset = Math.sign(at[axis] - air) * tolerance * (inside ? 1 : -1);
    const from = { ...at, [axis]: air };
    const to = { ...at, [axis]: at[axis] + offset };
    const a = new oc.gp_Pnt_3(from.x, from.y, from.z);
    const b = new oc.gp_Pnt_3(to.x, to.y, to.z);
    const builder = new oc.BRepBuilderAPI_MakeEdge_3(a, b);
    const edge = builder.Edge();
    const distance = new oc.BRepExtrema_DistShapeShape_1();
    const progress = new oc.Message_ProgressRange_1();
    try {
      distance.LoadS1(shape);
      distance.LoadS2(edge);
      distance.Perform(progress);
      if (!distance.IsDone() || !Number.isFinite(distance.Value())) throw new Error('B-Rep distance failed');
      const hit = distance.InnerSolution() || distance.Value() < 1e-6;
      expect(hit, `B-Rep ${JSON.stringify(at)} ${axis} offset ${offset} distance ${distance.Value()}`).toBe(inside);
    } finally {
      progress.delete(); distance.delete(); edge.delete(); builder.delete(); b.delete(); a.delete();
    }
  }
}
