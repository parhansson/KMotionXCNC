import { expect, it } from 'vitest';
import { parseIgmProject, serializeIgmProject } from '@kmxcnc/igm';
import sample from '../../../../doc/samples/undercut-demo.igm.json?raw';

it('round-trips editable side-entry lanes with only the oversized neck disabled', () => {
  const demo = parseIgmProject(sample);
  const { document, cam } = parseIgmProject(serializeIgmProject(demo));
  expect(document.executable).toBe(false);
  expect(document.tools).toEqual(demo.document.tools);
  expect(cam?.operations).toEqual(demo.cam?.operations);
  const stock = document.stock;
  if (stock?.type !== 'box') throw new Error('Missing stock');
  expect(document.layers).toHaveLength(3);
  for (const layer of document.layers) {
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
  expect(cam!.operations!.filter(op => !op.enabled).map(op => op.contour!.toolNumber)).toEqual([4]);
});
