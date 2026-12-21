import { expect, it } from 'vitest';
import { createExternalPluginSdk } from './external-loader';

it('preserves the source and pitch of two polar turns plus a quarter turn through the SDK', () => {
  const sdk = createExternalPluginSdk();
  const { numExpr } = sdk.igm;
  const { prepareMotion, evaluateMotion, sliceMotion } = sdk.machiningGeometry!;
  const sourceRef = { source: 'heidenhain', key: 'CP', line: 42 };
  const { document } = sdk.cam.evaluateIgmProgram({
    version: 1, units: 'mm', subroutines: [],
    main: [
      { type: 'rapid', axes: { x: { value: numExpr(5) } } },
      { type: 'pole', x: { value: numExpr(0) }, y: { value: numExpr(0) } },
      { type: 'polar_arc', angle: { value: numExpr(810), incremental: true },
        clockwise: false, z: { value: numExpr(-9), incremental: true }, sourceRef },
    ],
  });
  const arcs = document.layers.flatMap(layer => layer.segments).filter(s => s.type === 'arc');
  expect(arcs).toHaveLength(3);
  const halves = arcs.map(s => sliceMotion(prepareMotion(s), 0, 0.5));
  expect(halves.map(m => m.segment.sourceRef)).toEqual([sourceRef, sourceRef, sourceRef]);
  expect(halves.map(m => evaluateMotion(m, 1).z)).toEqual([-2, -6, -8.5]);
  expect(evaluateMotion(halves[1]!, 1).x).toBeCloseTo(-5);
  expect(evaluateMotion(halves[2]!, 1).y).toBeCloseTo(5 * Math.SQRT1_2);
});
