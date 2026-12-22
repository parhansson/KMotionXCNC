import { expect, it } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import { compileCamOperations } from './cam-compiler';
import { extractDocumentTools, mergeToolTables } from './tool-merge';

it.each(['tslot', 'dovetail'] as const)('retains %s through NC tool resolution but blocks automatic pocket plunges', type => {
  const doc = createEmptyDocument(true);
  const cutter = { number: 7, type, diameter: 8, headHeight: 2, neckDiameter: 4, length: 25 };
  doc.tools = [{ type: 'flat', number: 7, diameter: 8, length: 25, definedInProgram: true }];
  expect(extractDocumentTools(doc, [cutter])[0]).toMatchObject(cutter);
  doc.tools = mergeToolTables({ parsedTools: doc.tools, compiledTools: [cutter] });
  expect(doc.tools[0]).toMatchObject(cutter);
  const job = compileCamOperations(doc, [{
    id: 'op', name: 'Pocket', enabled: true, kind: 'pocket', target: { type: 'layer', layerId: 'p' },
    pocket: { toolNumber: 7, toolDiameter: 8, depth: 4, stepDown: 2 },
  }]);
  expect(job.document.executable).toBe(false);
  expect(job.document.layers).toHaveLength(0);
  expect(job.warnings.join(' ')).toMatch(/verified entry/);
});
