import { expect, it } from 'vitest';
import { createEmptyDocument, type CamOperation } from '@kmxcnc/igm';
import { compileCamOperations } from './cam-compiler';
import { compiledDocumentToProgram } from './cam-to-program';

it.each([true, false])('uses the same Helix tool in preview and NC (explicit: %s)', explicit => {
  const tool = { number: 7, type: 'ball' as const, diameter: 4, length: 30, name: 'Ball' };
  const op: CamOperation = {
    id: 'h', name: 'Helix', enabled: true, kind: 'helix',
    target: { type: 'segments', segmentIds: [] },
    helix: { centerX: 0, centerY: 0, radius: 5, clockwise: false, startAngleDeg: 0,
      sweepDeg: 810, startZ: 0, endZ: -2, clearanceZ: 5, feed: 200,
      ...(explicit ? { toolNumber: 7 } : { toolDiameter: 4, toolType: 'ball' as const }) },
  };
  const result = compileCamOperations(createEmptyDocument(false), [op], {}, [tool]);
  expect(result.resolvedToolsByOpId.h).toMatchObject(tool);
  const segments = result.document.layers[0]!.segments;
  expect(segments.every(s => s.toolNumber === 7)).toBe(true);
  expect(segments.find(s => s.type === 'arc')?.start.x).toBe(5);
  expect(compiledDocumentToProgram(result.document).main).toContainEqual(
    expect.objectContaining({ type: 'tool_change', tool: 7 }));
});
