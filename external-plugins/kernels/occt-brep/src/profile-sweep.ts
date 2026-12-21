import type { BRepToolVolumeSpec, Vec3 } from '@kmxcnc/plugin-sdk';

// The WASM bindings expose different constructor overloads under numbered names.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctObject = any;

/**
 * Sweep the radial half-section of a vertical bullnose. At constant Z the
 * envelope consists of the two longitudinal sides and the exposed half of
 * the tool at each endpoint. Sweep open wires so there are no internal faces.
 */
export function makeBullnoseSweep(oc: OcctObject, move: BRepToolVolumeSpec) {
  const { arc, radiusMm: radius, cornerRadiusMm: corner } = move;
  if (!corner || corner <= 0 || corner >= radius) throw new Error('Invalid bullnose corner radius');
  // Traverse circular moves counterclockwise, so right always means outside.
  const a = arc?.clockwise ? move.p1 : move.p0;
  const b = arc?.clockwise ? move.p0 : move.p1;
  const dx = b.x - a.x, dy = b.y - a.y;
  const distance = Math.hypot(dx, dy);
  const z = Math.min(a.z, b.z);
  const top = Math.max(a.z, b.z) + move.lengthMm;
  if (top <= z + corner) throw new Error('Bullnose profile exceeds cutter length');
  const owned: OcctObject[] = [];
  const keep = (item: OcctObject) => {
    owned.push(item);
    return item;
  };
  try {
    const up = keep(new oc.gp_Dir_4(0, 0, 1));
    const axis = (p: Vec3) => keep(new oc.gp_Ax1_2(keep(new oc.gp_Pnt_3(p.x, p.y, z)), up));
    const section = (p: Vec3, ux: number, uy: number, inner = false) => {
      const point = (r: number, height: number) =>
        keep(new oc.gp_Pnt_3(p.x + r * ux, p.y + r * uy, height));
      const flat = radius - corner;
      const wire = keep(new oc.BRepBuilderAPI_MakeWire_1());
      const add = (edge: OcctObject) => wire.Add_1(keep(keep(edge).Edge()));
      add(new oc.BRepBuilderAPI_MakeEdge_3(point(0, z), point(flat, z)));
      // Both sides use a frame pointing away from the axis of revolution.
      // Otherwise OCCT classifies the inner torus as a generic revolved face.
      const sign = inner ? -1 : 1;
      const normal = keep(new oc.gp_Dir_4(sign * uy, -sign * ux, 0));
      const radial = keep(new oc.gp_Dir_4(sign * ux, sign * uy, 0));
      const frame = keep(new oc.gp_Ax2_2(point(flat, z + corner), normal, radial));
      const circle = keep(new oc.gp_Circ_2(frame, corner));
      const angle = inner ? Math.PI : 1.5 * Math.PI;
      add(new oc.BRepBuilderAPI_MakeEdge_9(circle, angle, angle + Math.PI / 2));
      add(new oc.BRepBuilderAPI_MakeEdge_3(point(radius, z + corner), point(radius, top)));
      add(new oc.BRepBuilderAPI_MakeEdge_3(point(radius, top), point(0, top)));
      return keep(wire.Wire());
    };
    const sew = keep(new oc.BRepBuilderAPI_Sewing(1e-7, true, true, true, false));
    const addSweep = (builder: OcctObject) => sew.Add(keep(keep(builder).Shape()));
    const revolve = (wire: OcctObject, center: Vec3, angle: number) =>
      addSweep(new oc.BRepPrimAPI_MakeRevol_1(wire, axis(center), angle, true));

    if (!arc && distance === 0) {
      revolve(section(a, 1, 0), a, 2 * Math.PI);
    } else {
      const start = arc ? Math.atan2(a.y - arc.center.y, a.x - arc.center.x) : Math.atan2(-dx, dy);
      const end = arc ? Math.atan2(b.y - arc.center.y, b.x - arc.center.x) : start;
      const full = !!arc && distance < 1e-8;
      if (arc) {
        const pathRadius = Math.hypot(a.x - arc.center.x, a.y - arc.center.y);
        const angle = full ? 2 * Math.PI : end - start + (end <= start ? 2 * Math.PI : 0);
        if (pathRadius <= radius || (!full && angle > Math.PI && distance <= 2 * radius)) {
          throw new Error('Overlapping bullnose arc caps require a split sweep');
        }
        for (const sign of [-1, 1]) {
          revolve(section(a, sign * Math.cos(start), sign * Math.sin(start), sign < 0), arc.center, angle);
        }
      } else {
        const travel = keep(new oc.gp_Vec_4(dx, dy, 0));
        for (const sign of [-1, 1]) {
          const wire = section(a, sign * Math.cos(start), sign * Math.sin(start));
          addSweep(new oc.BRepPrimAPI_MakePrism_1(wire, travel, true, true));
        }
      }
      if (!full) {
        revolve(section(a, -Math.cos(start), -Math.sin(start)), a, Math.PI);
        revolve(section(b, Math.cos(end), Math.sin(end)), b, Math.PI);
      }
    }

    sew.Perform(keep(new oc.Message_ProgressRange_1()));
    if (sew.NbFreeEdges() || sew.NbMultipleEdges()) throw new Error('Unclosed bullnose sweep');
    const shell = keep(oc.TopoDS.Shell_1(keep(sew.SewedShape())));
    const solid = keep(new oc.BRepBuilderAPI_MakeSolid_3(shell)).Solid();
    try {
      if (!oc.BRepLib.OrientClosedSolid(solid) ||
          !keep(new oc.BRepCheck_Analyzer(solid, true, false)).IsValid_2()) {
        throw new Error('Invalid bullnose sweep');
      }
      return solid;
    } catch (error) {
      solid.delete();
      throw error;
    }
  } finally {
    for (const item of owned.reverse()) item.delete();
  }
}
