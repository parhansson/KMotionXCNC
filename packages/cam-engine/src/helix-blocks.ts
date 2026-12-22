import { numExpr, type IgmOp, type IgmProgram, type PostCapabilities } from '@kmxcnc/igm';

/** Only trust a literal Z established in the current straight-line context. */
export function nextLiteralZ(op: IgmOp, incremental: boolean, previous?: number): number | undefined {
  switch (op.type) {
    case 'sub_call': case 'if_goto': case 'label': case 'transform': case 'cycle': case 'units':
      return undefined;
    case 'polar_arc': case 'polar_linear': case 'rapid': case 'linear': case 'arc': {
      const z = op.type === 'polar_arc' || op.type === 'polar_linear' ? op.z : op.axes.z;
      if (!z) return previous;
      if (z.value.type !== 'number') return undefined;
      if (!(z.incremental ?? incremental)) return z.value.value;
      return previous === undefined ? undefined : previous + z.value.value;
    }
    default: return previous;
  }
}

/** Split only explicit incremental angular travel. Never infer turns from
 * Cartesian endpoints or replace an arc with simulation/STEP chords. */
export function lowerHelixBlocks(program: IgmProgram, caps: PostCapabilities): IgmProgram {
  const hasHelix = (op: IgmOp) => op.type === 'polar_arc' && op.angle?.incremental && op.z;
  if (!program.main.some(hasHelix) && !program.subroutines.some(s => s.body.some(hasHelix))) return program;
  const arcs = caps.arcs;
  const native = caps.polar && arcs?.multiTurnHelix && arcs.fullCircle;
  const limit = Math.min(arcs?.maxHelixSweepDeg ?? Infinity,
    native ? Infinity : arcs?.fullCircle ? 360 : 180);
  if (!(limit > 0)) throw new Error('Invalid helix sweep limit');
  let changed = false;
  function lower(ops: IgmOp[]): IgmOp[] {
    const output: IgmOp[] = [];
    let incremental = false;
    let z: number | undefined;
    for (const op of ops) {
      if (op.type === 'distance_mode') incremental = op.mode === 'incremental';
      const startZ = z;
      z = nextLiteralZ(op, incremental, z);
      if (op.type !== 'polar_arc' || !op.angle?.incremental || !op.z) {
        output.push(op);
        continue;
      }
      if (!arcs?.helical || !arcs.planes.includes('XY')) {
        throw new Error('Target does not declare XY helix support');
      }
      if (op.angle.value.type !== 'number') {
        if (!native || Number.isFinite(limit)) throw new Error('Cannot verify dynamic helix sweep against target limit');
        output.push(op);
        continue;
      }
      const angle = op.angle.value.value;
      const sweep = Math.abs(angle);
      if (!Number.isFinite(sweep) || !sweep || (angle < 0) !== op.clockwise) {
        throw new Error('Invalid helix angle or direction');
      }
      if (sweep <= limit) {
        output.push(op);
        continue;
      }
      const count = Math.ceil(sweep / limit);
      const relative = op.z.incremental ?? incremental;
      if (count > 20000 || op.z.value.type !== 'number' || (!relative && startZ === undefined) ||
          op.mCodes?.length) throw new Error('Cannot safely split this helix block');
      const rise = relative ? op.z.value.value : op.z.value.value - startZ!;
      for (let i = 0; i < count; i++) {
        const end = Math.min((i + 1) * limit, sweep);
        const travel = end - i * limit;
        const height = relative ? rise * travel / sweep :
          i === count - 1 ? op.z.value.value : startZ! + rise * end / sweep;
        output.push({ ...op,
          angle: { incremental: true, value: numExpr(Math.sign(angle) * travel) },
          z: { incremental: relative, value: numExpr(height) },
        });
      }
      changed = true;
    }
    return output;
  }
  const main = lower(program.main);
  const subroutines = program.subroutines.map(sub => ({ ...sub, body: lower(sub.body) }));
  return changed ? { ...program, main, subroutines } : program;
}
