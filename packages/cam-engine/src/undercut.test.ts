import { expect, it } from 'vitest';
import { createEmptyDocument, type CamOperation } from '@kmxcnc/igm';
import { emitRs274FromProgram, parseGcodeToIgm } from '@kmxcnc/dialect-rs274';
import { compiledDocumentToProgram } from './cam-to-program';
import { evaluateCamPreview } from './cam-pipeline';
import { compileCamOperations } from './cam-compiler';
import { extractDocumentTools, mergeToolTables } from './tool-merge';

it.each(['tslot', 'dovetail'] as const)('warns but preserves %s contour and pocket moves through RS274 preview', type => {
  const doc = createEmptyDocument(true);
  const cutter = { number: 7, type, diameter: 8, headHeight: 2, neckDiameter: 4, length: 25,
    neckLength: 4, shankDiameter: 8, centerCutting: false };
  doc.tools = [{ type: 'flat', number: 7, diameter: 8, length: 25, definedInProgram: true }];
  expect(extractDocumentTools(doc, [cutter])[0]).toMatchObject(cutter);
  doc.tools = mergeToolTables({ parsedTools: doc.tools, compiledTools: [cutter] });
  expect(doc.tools[0]).toMatchObject(cutter);
  const points = [{ x: 0, y: 0, z: 0 }, { x: 40, y: 0, z: 0 },
    { x: 40, y: 30, z: 0 }, { x: 0, y: 30, z: 0 }];
  doc.layers = [{ id: 'p', name: 'p', visible: true, segments: points.map((start, i) => ({
    type: 'line', kind: 'geometry', layer: 'p', start, end: points[(i + 1) % points.length]!,
  })) }];
  for (const kind of ['contour', 'pocket'] as const) {
    const op: CamOperation = {
      id: 'op', name: kind, enabled: true, kind, target: { type: 'layer', layerId: 'p' },
      ...(kind === 'pocket'
        ? { pocket: { toolNumber: 7, toolDiameter: 6, depth: 4, stepDown: 2 } }
        : { contour: { toolNumber: 7, toolDiameter: 6, toolType: 'flat', cutZ: -4 } }),
    };
    const job = compileCamOperations(doc, [op]);
    expect(job.warningsByOpId.op?.join(' ')).toMatch(/neck clearance/);
    if (kind === 'pocket') expect(job.warningsByOpId.op?.join(' ')).toMatch(/not center-cutting/);
    expect(job.resolvedToolsByOpId.op).toMatchObject(cutter);
    const program = compiledDocumentToProgram(job.document);
    expect(program.tools?.[0]).toMatchObject(cutter);
    const preview = evaluateCamPreview({
      generatedCode: emitRs274FromProgram(program).code, optimizedIgm: job.document,
      positionedIgm: doc, operations: [op], cutZ: -4, parseOutputToIgm: parseGcodeToIgm,
      toolTable: [{ type: 'flat', number: 1, diameter: 4, length: 20 }],
    });
    expect(preview.previewRawIgm).not.toBeNull();
    expect(preview.previewActiveTool).toMatchObject(cutter);
    const moves = preview.previewIgm.layers.flatMap(layer => layer.segments);
    expect(moves.some(s => s.kind === 'cut' && s.toolNumber === 7 && s.end.z === -4 && s.sourceRef)).toBe(true);
    expect(moves.some(s => s.start.z === -4 && s.end.z > s.start.z)).toBe(true);
  }
});

it('rejects missing and malformed tools rather than substituting a flat mill', () => {
  const doc = createEmptyDocument(true);
  const op: CamOperation = { id: 'op', name: 'slot', kind: 'contour', enabled: true,
    target: { type: 'layer', layerId: 'p' }, contour: { toolNumber: 7, toolType: 'tslot' } };
  for (const neckDiameter of [undefined, 0, 8]) {
    doc.tools = neckDiameter === undefined ? [] :
      [{ number: 7, type: 'tslot', diameter: 8, headHeight: 2, neckDiameter, length: 25 }];
    const job = compileCamOperations(doc, [op]);
    expect(job.document.executable).toBe(false);
    expect(job.warnings.join(' ')).toContain('CAM stopped');
  }
});
