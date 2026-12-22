import { describe, expect, it } from 'vitest';
import type { IgmDocument, IgmTool } from '@kmxcnc/igm';
import { compareToolTables } from './tool-merge';
import { ncTools } from './nc-tools';

describe('ncTools & compareToolTables', () => {
  it('keeps bare segment toolNumbers unresolved instead of inventing geometry', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      tools: [
        { number: 1, type: 'flat', diameter: 8, length: 50, name: 'Program Defined T1', definedInProgram: true },
        { number: 2, type: 'flat', diameter: 6, length: 40, name: 'Bare T2' },
      ],
      layers: [
        {
          id: 'l1',
          name: 'Cuts',
          visible: true,
          segments: [
            {
              id: 's1',
              type: 'line',
              kind: 'cut',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 10, y: 0, z: 0 },
              layer: 'l1',
              toolNumber: 3,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 0, z: 0 } },
    };

    expect(ncTools(doc)).toEqual({ tools: doc.tools, pendingTools: [{ number: 3 }] });
  });

  it('detects missing tools and diameter mismatches against machine Default.tbl', () => {
    const programTools: IgmTool[] = [
      { number: 1, type: 'flat', diameter: 6, length: 40, name: '6mm Mill' },
      { number: 10, type: 'laser', diameter: 0.15, length: 50, name: 'Laser Cut', laserPpi: 1000, laserPowerPct: 100 },
    ];
    const machineTools: IgmTool[] = [
      { number: 1, type: 'flat', diameter: 8, length: 50, name: '8mm Mill' },
    ];

    const report = compareToolTables(programTools, machineTools);
    expect(report.missingInMachine.map((t) => t.number)).toEqual([10]);
    expect(report.mismatches).toHaveLength(1);
    expect(report.mismatches[0]?.toolNumber).toBe(1);
    expect(report.mismatches[0]?.diameterDiffMm).toBeCloseTo(2, 3);
  });
});
