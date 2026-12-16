import { describe, expect, it } from 'vitest';
import type { IgmTool } from '@kmxcnc/igm';
import type { CuttingPreset } from '@kmxcnc/cam-engine';
import {
  parseCuttingPresetsFile,
  parseToolLibraryFile,
  serializeCuttingPresetsJson,
  serializeToolLibraryJson,
} from './global-tool-library-storage';

describe('global-tool-library-storage serialization', () => {
  it('round-trips .tools.json preserving shapeFile refs and laser parameters', () => {
    const tools: IgmTool[] = [
      {
        number: 1,
        name: '6mm Flat Endmill',
        type: 'flat',
        diameter: 6,
        length: 50,
        shapeFile: 'endmill6.wrl',
      },
      {
        number: 10,
        name: 'Laser Cut',
        type: 'laser',
        diameter: 0.2,
        length: 0,
        laserPpi: 300,
        laserPowerPct: 100,
      },
    ];

    const json = serializeToolLibraryJson(tools);
    const parsed = parseToolLibraryFile(json, 'my-library.tools.json');
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      number: 1,
      name: '6mm Flat Endmill',
      type: 'flat',
      diameter: 6,
      length: 50,
      shapeFile: 'endmill6.wrl',
    });
    expect(parsed[1]).toMatchObject({
      number: 10,
      name: 'Laser Cut',
      type: 'laser',
      diameter: 0.2,
      laserPpi: 300,
      laserPowerPct: 100,
    });
  });

  it('parses KMotion .tbl files (inches -> mm) including laser [P<ppi> Q<power%>] and tool image filename', () => {
    const tbl = [
      'SLOT ID LENGTH DIAMETER COMMENT IMAGE',
      '1 1 1.0 0.25 "1/4in Mill" "endmill.wrl"',
      '10 10 0.0 0.008 "Laser Cut [P300 Q80]" ""',
    ].join('\n');

    const parsed = parseToolLibraryFile(tbl, 'Default.tbl');
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      number: 1,
      diameter: 6.35,
      length: 25.4,
      shapeFile: 'endmill.wrl',
    });
    expect(parsed[1]).toMatchObject({
      number: 10,
      type: 'laser',
      laserPpi: 300,
      laserPowerPct: 80,
    });
  });

  it('round-trips .presets.json for both mill and laser cutting presets', () => {
    const presets: CuttingPreset[] = [
      {
        id: 'mill-alu-6',
        name: 'Aluminum 6061 — Ø6 mm',
        material: 'Aluminum 6061',
        processType: 'mill',
        toolDiameter: 6,
        feedRate: 600,
        spindleSpeed: 12000,
        plungeFeed: 120,
        stepDown: 1,
        stepOverPct: 40,
      },
      {
        id: 'laser-ply-4',
        name: 'Cut 4mm plywood',
        material: 'Plywood',
        processType: 'laser',
        toolDiameter: 0.15,
        feedRate: 250,
        spindleSpeed: 0,
        plungeFeed: 120,
        stepDown: 4,
        stepOverPct: 50,
        laserPpi: 300,
        laserPowerPct: 100,
        passes: 1,
        thickness: 4,
      },
    ];
    const json = serializeCuttingPresetsJson(presets);
    const parsed = parseCuttingPresetsFile(json);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ id: 'mill-alu-6', processType: 'mill', spindleSpeed: 12000 });
    expect(parsed[1]).toMatchObject({
      id: 'laser-ply-4',
      processType: 'laser',
      laserPpi: 300,
      laserPowerPct: 100,
      passes: 1,
      thickness: 4,
    });
  });
});
