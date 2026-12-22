import { expect, it } from 'vitest';
import { createEmptyDocument, parseIgmProject, serializeIgmProject, type CamOperationContourParams } from '@kmxcnc/igm';
import { emitRs274FromProgram, parseGcodeToIgm } from '@kmxcnc/dialect-rs274';
import { compileCamOperations } from './cam-compiler';
import { compiledDocumentToProgram } from './cam-to-program';

const approachPoint = { x: -8, y: 0 };
const exitPoint = { x: 20, y: 12 };

function run(params: CamOperationContourParams, closed = false) {
  const document = createEmptyDocument(false);
  const a = { x: 0, y: 0, z: 0 }, b = { x: 10, y: 0, z: 0 }, c = { x: 15, y: 5, z: 0 };
  const line = { type: 'line', kind: 'geometry', layer: 'slot', start: a, end: b } as const;
  document.layers = [{ id: 'slot', name: 'Slot', visible: true, segments: [
    line, { ...line, type: 'arc', start: b, end: c, center: { x: 10, y: 5, z: 0 }, clockwise: false, plane: 'XY' },
  ] }];
  if (closed) document.layers[0]!.segments.push({ ...line, start: c, end: a });
  const contour = { cutZ: -6, feed: 350, passCount: 2, retractZ: 2, clearanceZ: 5, ...params };
  const project = parseIgmProject(serializeIgmProject({ document, name: 'Returns', cam: { operations: [{
    id: 'op', kind: 'contour', enabled: true, name: 'Cut', target: { type: 'layer', layerId: 'slot' }, contour,
  }] } }));
  const job = compileCamOperations(project.document, project.cam!.operations!);
  const code = emitRs274FromProgram(compiledDocumentToProgram(job.document)).code;
  const moves = parseGcodeToIgm(code).layers.flatMap(l => l.segments);
  const lifts = moves.filter(m => m.start.z < 0 && m.end.z > m.start.z);
  return { moves, lifts, preview: job.previewsByOpId.op![0]! };
}

it('retraces the arc, line and side entry at each depth before lifting, including in posted NC', () => {
  const { moves, lifts, preview } = run({ leadIn: { mode: 'tangent-line' }, entryPlane: 'cut-plane',
    approachPoint, leadOut: { mode: 'reverse-path' } });
  expect(preview.exitPoint).toEqual(approachPoint);
  expect(preview.leadOutSegments.map(s => s.type)).toEqual(['arc', 'line', 'line']);
  expect(lifts.map(s => s.start)).toMatchObject([-3, -6].map(z => ({ ...approachPoint, z })));
  expect(moves.filter(s => s.type === 'arc')).toMatchObject([
    { clockwise: false }, { clockwise: true }, { clockwise: false }, { clockwise: true },
  ]);
});

it.each(['cut-plane', 'above-part'] as const)('feeds straight to approach before retracting (%s)', entryPlane => {
  const { preview, lifts } = run({ entryPlane, approachPoint, leadIn: { mode: 'normal-line' },
    leadOut: { mode: 'return-to-approach' } });
  expect(preview.leadOutSegments).toMatchObject([{ type: 'line', kind: 'cut', feedRate: 350,
    start: { x: 15, y: 5, z: -3 }, end: { ...approachPoint, z: -3 } }]);
  expect(lifts.map(s => s.start)).toMatchObject([-3, -6].map(z => ({ ...approachPoint, z })));
});

it.each([false, true])('uses a picked exit without a lead-in (closed: %s)', closed => {
  const { preview, lifts } = run({ exitPoint, leadOut: { mode: 'manual-exit' } }, closed);
  expect(preview.exitPlane).toBe('cut-plane');
  expect(preview.exitPoint).toEqual(exitPoint);
  expect(lifts.map(s => s.start)).toMatchObject((closed ? [-6] : [-3, -6]).map(z => ({ ...exitPoint, z })));
});
