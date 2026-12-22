import { expect, it } from 'vitest';
import { parseIgmProject, serializeIgmProject } from '@kmxcnc/igm';
import { compileCamOperations, compiledDocumentToProgram, evaluateCamPreview } from '@kmxcnc/cam-engine';
import { emitRs274FromProgram, parseGcodeToIgm } from '@kmxcnc/dialect-rs274';
import sample from '../../../../doc/samples/undercut-demo.igm.json?raw';

it('round-trips the editable demo with all three fault cases disabled', () => {
  const demo = parseIgmProject(sample);
  const { document, cam } = parseIgmProject(serializeIgmProject(demo));
  expect(document.executable).toBe(false);
  expect(document.tools).toEqual(demo.document.tools);
  expect(cam?.operations).toEqual(demo.cam?.operations);
  const stock = document.stock;
  if (stock?.type !== 'box') throw new Error('Missing stock');
  expect(document.layers).toHaveLength(10);
  for (const layer of document.layers.filter(l => ['t-slot', 'dovetail', 'collision'].includes(l.id))) {
    const [slot, cut] = cam!.operations!.filter(op =>
      op.target.type === 'layer' && op.target.layerId === layer.id);
    if (!slot || !cut) throw new Error(`Missing operation on ${layer.id}`);
    const mill = document.tools!.find(t => t.number === slot.contour!.toolNumber)!;
    const head = document.tools!.find(t => t.number === cut.contour!.toolNumber)!;
    expect(slot.enabled && mill.type === 'flat').toBe(true);
    expect(slot.contour!.cutZ).toBe(cut.contour!.cutZ);
    expect(cut.enabled).toBe(head.neckDiameter! < mill.diameter);
    expect(head.diameter).toBeGreaterThan(mill.diameter);
    const line = layer.segments[0]!;
    expect(line.start.x + head.diameter / 2).toBeLessThan(stock.min.x);
    expect(line.end.x - head.diameter / 2).toBeGreaterThan(stock.max.x);
  }
  expect(cam!.operations!.filter(op => !op.enabled).map(op => op.id)).toEqual(['plunge-2', 'retract-2', 'collision-4']);
});

it('preserves the comparison profiles and blind-slot return through mill NC preview', () => {
  const { document, cam } = parseIgmProject(sample);
  const operations = cam!.operations!;
  const job = compileCamOperations(document, operations);
  const { previewIgm } = evaluateCamPreview({
    generatedCode: emitRs274FromProgram(compiledDocumentToProgram(job.document)).code,
    optimizedIgm: job.document, positionedIgm: document, operations, cutZ: -8,
    toolTable: document.tools, parseOutputToIgm: parseGcodeToIgm,
  });
  const moves = previewIgm.layers.flatMap(layer => layer.segments);
  const arcs = moves.filter(m => m.type === 'arc' && m.center.y === 160);
  expect(arcs.filter(m => m.toolNumber === 2 || m.toolNumber === 3)).toMatchObject([
    { toolNumber: 2, clockwise: false, center: { x: 0 } },
    { toolNumber: 3, clockwise: true, center: { x: 60 } },
  ]);
  const helix = arcs.filter(m => m.start.z !== m.end.z);
  expect(helix.map(m => m.end.z)).toEqual([-0.75, -2, -2.75, -4, -4.75, -6]);
  expect(helix.map(m => m.end.x)).toEqual([27.5, 32.5, 27.5, 32.5, 27.5, 32.5]);
  for (const [number, type, y] of [[5, 'ball', 90], [6, 'bullnose', 110]] as const) {
    expect(previewIgm.tools?.find(t => t.number === number)).toMatchObject({
      type, diameter: 10, ...(number === 6 ? { cornerRadius: 2 } : {}),
    });
    expect(moves).toContainEqual(expect.objectContaining({ toolNumber: number, kind: 'cut',
      end: expect.objectContaining({ x: 70, y, z: -6 }) }));
  }
  const lifts = moves.filter(m => m.toolNumber === 2 && m.start.y === 70 && m.start.z === -8 && m.end.z > -8);
  expect(lifts).toMatchObject([{ start: { x: -10 } }]);
  const faults = compileCamOperations(document, operations.map(op => ({ ...op, enabled: true })));
  expect(faults.warningsByOpId['plunge-2']?.join(' ')).toContain('not center-cutting');
  expect(faults.document.layers.find(l => l.id === 'retract-2')?.segments).toContainEqual(
    expect.objectContaining({ kind: 'rapid', start: expect.objectContaining({ x: 42, y: 70, z: -8 }) }));
});
