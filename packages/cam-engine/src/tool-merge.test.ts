import { describe, expect, it } from 'vitest';
import type { IgmDocument, IgmTool } from '@kmxcnc/igm';
import { compareToolTables, extractDocumentTools } from './tool-merge';

describe('extractDocumentTools & compareToolTables', () => {
  it('synthesizes tools from bare segment toolNumbers and enriches from machine table when not definedInProgram', () => {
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

    const machineTools: IgmTool[] = [
      { number: 1, type: 'flat', diameter: 12, length: 60, name: 'Machine T1' },
      { number: 2, type: 'ball', diameter: 4, length: 45, name: '4mm Ball' },
    ];

    const extracted = extractDocumentTools(doc, machineTools);
    expect(extracted.map((t) => t.number)).toEqual([1, 2, 3]);
    // T1 was definedInProgram -> preserves program Ø8
    expect(extracted[0]?.diameter).toBe(8);
    // T2 was bare -> enriched from machine table Ø4 ball
    expect(extracted[1]?.diameter).toBe(4);
    expect(extracted[1]?.type).toBe('ball');
    // T3 only appeared on segment -> synthesized placeholder
    expect(extracted[2]?.number).toBe(3);
    expect(extracted[2]?.name).toBe('Tool T3');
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
