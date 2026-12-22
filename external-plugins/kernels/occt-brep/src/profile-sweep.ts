import type { BRepToolVolumeSpec, Vec3 } from '@kmxcnc/plugin-sdk';

// The WASM bindings expose different constructor overloads under numbered names.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctObject = any;

/**
 * Sweep a vertical bullnose, undercut head, pointed cutter or flat ramp. At constant Z the
 * envelope consists of the two longitudinal sides and the exposed half of
 * the tool at each endpoint. Sweep open wires so there are no internal faces.
 */
export function makeProfileSweep(oc: OcctObject, move: BRepToolVolumeSpec, continuousRim = false) {
  const { arc, radiusMm: radius, toolType } = move;
  const conical = toolType === 'drill' || toolType === 'vbit';
  const undercut = toolType === 'tslot' || toolType === 'dovetail';
  const flatRamp = toolType === 'flat' && !arc && move.p0.z !== move.p1.z;
  const corner = flatRamp || undercut ? 0 : move.cornerRadiusMm ?? 0;
  if (!undercut && !flatRamp && !conical && !(corner > 0 && corner < radius)) throw new Error('Invalid bullnose corner radius');
  // Traverse circular moves counterclockwise, so right always means outside.
  const reverse = arc?.clockwise || ((conical || flatRamp) && move.p1.z < move.p0.z);
  const a = reverse ? move.p1 : move.p0;
  const b = reverse ? move.p0 : move.p1;
  const dx = b.x - a.x, dy = b.y - a.y;
  const distance = Math.hypot(dx, dy);
  const z = Math.min(a.z, b.z);
  const high = Math.max(a.z, b.z);
  const height = undercut ? move.headHeightMm ?? NaN : move.lengthMm;
  const topRadius = move.topRadiusMm ?? NaN;
  const top = high + height;
  if (undercut) {
    if (move.region2d || ((arc || distance > 0) && a.z !== b.z)) throw new Error(`Unsupported ${toolType} sweep`);
    if (arc) {
      const r0 = Math.hypot(a.x - arc.center.x, a.y - arc.center.y);
      const r1 = Math.hypot(b.x - arc.center.x, b.y - arc.center.y);
      if (!(r0 > radius && Math.abs(r0 - r1) < 1e-8)) throw new Error(`Unsupported ${toolType} arc radius`);
    }
    if (![radius, height, topRadius, distance, z, top].every(Number.isFinite) ||
        !(height > 0 && topRadius > 0 && (toolType === 'tslot' ? topRadius === radius : topRadius < radius))) {
      throw new Error(`Invalid ${toolType} head dimensions`);
    }
  }
  if (conical && (arc || (toolType === 'drill' && distance > 0 && a.z !== b.z))) {
    throw new Error(`Unsupported ${toolType} sweep`);
  }
  let tipHeight = corner;
  if (conical) {
    // Direct SDK callers may supply only the included angle.
    const angle = move.tipAngleDeg ?? (toolType === 'drill' ? 118 : 90);
    if (!(angle > 0 && angle < 180)) throw new Error('Invalid tip angle');
    tipHeight = move.tipHeightMm ?? (angle === 90 ? radius : radius / Math.tan(angle * Math.PI / 360));
    if (!(tipHeight > 0 && tipHeight <= move.lengthMm)) throw new Error('Invalid cone height for cutter length');
  } else if (top <= z + corner) throw new Error('Bullnose profile exceeds cutter length');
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
      if (undercut) {
        // Vertical travel sweeps the widest disk up to the highest tip;
        // only the final head above that level retains its taper.
        add(new oc.BRepBuilderAPI_MakeEdge_3(point(0, z), point(radius, z)));
        const shoulder = toolType === 'tslot' ? z : high;
        if (shoulder > z) add(new oc.BRepBuilderAPI_MakeEdge_3(point(radius, z), point(radius, shoulder)));
        add(new oc.BRepBuilderAPI_MakeEdge_3(point(radius, shoulder), point(topRadius, top)));
        add(new oc.BRepBuilderAPI_MakeEdge_3(point(topRadius, top), point(0, top)));
        return keep(wire.Wire());
      }
      if (conical) {
        add(new oc.BRepBuilderAPI_MakeEdge_3(point(0, z), point(radius, z + tipHeight)));
        if (top > z + tipHeight) add(new oc.BRepBuilderAPI_MakeEdge_3(point(radius, z + tipHeight), point(radius, top)));
        add(new oc.BRepBuilderAPI_MakeEdge_3(point(radius, top), point(0, top)));
        return keep(wire.Wire());
      }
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

    if ((toolType === 'vbit' || flatRamp) && distance > 0 && b.z > a.z) {
      // Traverse uphill. Tangency to the cone requires cos(theta) = path
      // slope / cone rise. On steeper paths only the lower cone and the
      // translating shoulder contribute to the bottom envelope.
      const dz = b.z - a.z;
      // Flat tool: the low disk and its uphill-facing semicircle swept along
      // the ramp form the entire bottom. No internal caps or cone tangents.
      const theta = flatRamp ? 0 : Math.acos(Math.min(1, dz * radius / (distance * tipHeight)));
      const heading = Math.atan2(dy, dx);
      const half = Math.PI / 2;
      const point = (p: Vec3, angle: number, height: number, r = radius) =>
        keep(new oc.gp_Pnt_3(p.x + r * Math.cos(heading + angle), p.y + r * Math.sin(heading + angle), height));
      const edge = (u: OcctObject, v: OcctObject) => keep(keep(new oc.BRepBuilderAPI_MakeEdge_3(u, v)).Edge());
      const generator = (p: Vec3, angle: number) =>
        edge(point(p, angle, p.z, 0), point(p, angle, p.z + tipHeight));
      const travel = keep(new oc.gp_Vec_4(dx, dy, dz));
      const prism = (e: OcctObject) => addSweep(new oc.BRepPrimAPI_MakePrism_1(e, travel, true, true));
      revolve(generator(a, theta), a, 2 * Math.PI - 2 * theta);
      if (theta > 0) {
        revolve(generator(b, -theta), b, 2 * theta);
        for (const sign of [-1, 1]) prism(generator(a, sign * theta));
      }
      const forward = keep(new oc.gp_Dir_4(dx, dy, 0));
      const frame = keep(new oc.gp_Ax2_2(point(a, 0, z + tipHeight, 0), up, forward));
      const rim = keep(new oc.gp_Circ_2(frame, radius));
      const panel = (points: OcctObject[]) => {
        const wire = keep(new oc.BRepBuilderAPI_MakeWire_1());
        points.forEach((p, i) => wire.Add_1(edge(p, points[(i + 1) % points.length])));
        sew.Add(keep(keep(new oc.BRepBuilderAPI_MakeFace_15(keep(wire.Wire()), true)).Face()));
      };
      // Avoid a seam through the middle of a core that will be offset.
      if (continuousRim && flatRamp) prism(keep(keep(new oc.BRepBuilderAPI_MakeEdge_9(rim, -half, half)).Edge()));
      for (const sign of [-1, 1]) {
        const angle = sign * half;
        const p = sign > 0 ? a : b;
        if (!continuousRim || !flatRamp) prism(keep(keep(new oc.BRepBuilderAPI_MakeEdge_9(rim,
          sign > 0 ? theta : -half, sign > 0 ? half : -theta)).Edge()));
        const high = point(p, angle, top);
        if (p.z + tipHeight < top) revolve(edge(point(p, angle, p.z + tipHeight), high), p, Math.PI);
        revolve(edge(high, point(p, angle, top, 0)), p, Math.PI);
        panel([point(a, angle, z + tipHeight), point(b, angle, b.z + tipHeight),
          ...(b.z + tipHeight < top ? [point(b, angle, top)] : []), point(a, angle, top)]);
      }
      panel([point(a, half, top), point(b, half, top), point(b, -half, top), point(a, -half, top)]);
    } else if (!arc && distance === 0) {
      revolve(section(a, 1, 0), a, 2 * Math.PI);
    } else {
      const start = arc ? Math.atan2(a.y - arc.center.y, a.x - arc.center.x) : Math.atan2(-dx, dy);
      const end = arc ? Math.atan2(b.y - arc.center.y, b.x - arc.center.x) : start;
      const full = !!arc && distance < 1e-8;
      if (arc) {
        const pathRadius = Math.hypot(a.x - arc.center.x, a.y - arc.center.y);
        const angle = full ? 2 * Math.PI : end - start + (end <= start ? 2 * Math.PI : 0);
        if (pathRadius <= radius || (!full && angle > Math.PI && distance <= 2 * radius)) {
          throw new Error(`Unsupported ${toolType} sweep: overlapping arc caps require a split sweep`);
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
    if (sew.NbFreeEdges() || sew.NbMultipleEdges()) throw new Error(`Unclosed ${toolType} sweep`);
    const shell = keep(oc.TopoDS.Shell_1(keep(sew.SewedShape())));
    const solid = keep(new oc.BRepBuilderAPI_MakeSolid_3(shell)).Solid();
    try {
      if (!oc.BRepLib.OrientClosedSolid(solid) ||
          !keep(new oc.BRepCheck_Analyzer(solid, true, false)).IsValid_2()) {
        throw new Error(`Invalid ${toolType} sweep`);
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
