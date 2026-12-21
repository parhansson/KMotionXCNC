import type { BRepToolVolumeSpec, Vec3 } from '@kmxcnc/plugin-sdk';
import { isBallLine } from './ball-raster.js';

interface RecoveryContext<S extends { delete(): void }> {
  stock: S;
  original: S;
  moves: readonly BRepToolVolumeSpec[];
  index: number;
  localGroup?: (index: number) => number[];
  build: (move: BRepToolVolumeSpec) => S[];
  tip: (p: Vec3, radius: number) => S;
  cut: (stock: S, tools: readonly S[], verify?: (result: S) => void) => S;
  verify: (shape: S) => void;
  verifyBall: (shape: S, first: number, last: number) => void;
}

/** Repartition an unchanged envelope, always starting from the last verified stock.
 * The caller owns stock, original and the returned shape. Never return a partial cut. */
export function recoverSweep<S extends { delete(): void }>(ctx: RecoveryContext<S>): S | undefined {
  const { stock, moves, index, cut, build } = ctx;
  const move = moves[index]!;
  const owned: S[] = [];
  try {
    if (move.toolType === 'vbit') {
      // The starting cone is contained in the full ramp.
      owned.push(...build({ ...move, p1: move.p0 }));
      const base = cut(stock, owned);
      owned.push(base);
      return cut(base, [ctx.original], ctx.verify);
    }
    if (!isBallLine(move) || move.lengthMm < move.radiusMm || !ctx.localGroup) return;
    const indices = ctx.localGroup(index);
    for (const j of indices) owned.push(...build(moves[j]!));
    // Endpoint spheres change face partitioning, not the swept envelope.
    for (const j of indices) {
      const { p0, p1, radiusMm } = moves[j]!;
      for (const p of [p0, p1]) owned.push(ctx.tip(p, radiusMm));
    }
    return cut(stock, owned, shape => {
      for (const j of indices) ctx.verifyBall(shape, j, j);
    });
  } catch {
    // Caller reports the original failed cut and its clearance.
    return;
  } finally {
    for (const shape of owned) shape.delete();
  }
}
