import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { serializeToolTable } from '@kmxcnc/cnc-core';
import type { IgmTool } from '@kmxcnc/igm';
import type { CuttingPreset } from '@kmxcnc/cam-engine';
import {
  loadGlobalToolLibrary,
  parseToolTemplates,
  serializeToolTemplates,
  saveGlobalToolLibrary,
  parseCuttingPresetsFile,
  parseToolLibraryFile,
  serializeCuttingPresetsJson,
  serializeToolLibraryJson,
} from './global-tool-library-storage';

describe('global-tool-library-storage serialization', () => {
  const legacy: IgmTool = { number: 1, type: 'flat', diameter: 6, length: 50 };
  const cutter: IgmTool = { ...legacy, number: 2, cutterMaterial: 'carbide', coating: 'TiAlN', flutes: 4 };

  it('round-trips cutter metadata without inventing legacy values or changing NC tables', () => {
    const tools = [legacy, cutter];
    expect(parseToolLibraryFile(serializeToolLibraryJson(tools), 'tools.json')).toStrictEqual(tools);
    expect(serializeToolTable([cutter])).toBe(serializeToolTable([{ ...legacy, number: 2 }]));
  });

  it.each([0, -1, 1.5, '4', null])('drops invalid optional metadata (flutes: %j)', flutes => {
    const raw = [{ ...legacy, cutterMaterial: 'unknown', coating: '  ', flutes }];
    expect(parseToolLibraryFile(JSON.stringify(raw), 'tools.json')).toStrictEqual([legacy]);
  });

  it('migrates identical tools once across concurrent reads and retains edits and deletions', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    try {
      const row = { ...cutter, shapeTransform: { flip: true }, feedTime: 123 };
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('kmxcnc-tool-library', 3);
        request.onupgradeneeded = () => request.result.createObjectStore('tools').put([row, row], 'global');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => { request.result.close(); resolve(); };
      });
      const [tools, concurrent] = await Promise.all([loadGlobalToolLibrary(), loadGlobalToolLibrary()]);
      expect(concurrent).toStrictEqual(tools);
      expect(new Set(tools.map(t => t.id)).size).toBe(2);
      const { number: _slot, ...data } = row;
      expect(tools.map(t => t.data)).toStrictEqual([data, data]);
      const edited = { ...tools[1]!, revision: '2', name: 'Edited' };
      await saveGlobalToolLibrary([edited]);
      await expect(saveGlobalToolLibrary([edited, edited])).rejects.toThrow(/unique/);
      expect(await loadGlobalToolLibrary()).toStrictEqual([edited]);
      await saveGlobalToolLibrary([]);
      expect(await loadGlobalToolLibrary()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('imports numbered files and round-trips slot-free UUID templates', () => {
    const tools = parseToolTemplates(serializeToolLibraryJson([cutter]), 'old.tools.json');
    expect(tools[0]?.data).toMatchObject({ flutes: 4, diameter: 6 });
    const json = serializeToolTemplates(tools);
    expect(json).not.toContain('"number"');
    expect(parseToolTemplates(json, 'library.tool-templates.json')).toStrictEqual(tools);
    expect(() => parseToolTemplates(json.replace(tools[0]!.id, '2'), 'bad.json')).toThrow(/UUID/);
  });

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

    const templates = parseToolTemplates(tbl, 'Default.tbl');
    expect(templates[1]?.data).not.toHaveProperty('number');
    expect(templates[1]?.data).toMatchObject({ length: 0, laserPpi: 300 });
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
        materialGroup: true,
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
    expect(parsed[0]).toMatchObject({ id: 'mill-alu-6', materialGroup: true, processType: 'mill', spindleSpeed: 12000 });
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
