import { describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import {
  PluginRegistry,
  buildMachineBoundsFromConfig,
  convertProgramBetweenDialects,
  evaluateNcProgram,
  listConvertTargets,
} from './index.js';

describe('headless NC pipeline & dialect converter in plugin-sdk', () => {
  const makeRegistry = () => {
    const registry = new PluginRegistry();
    registry.register({
      id: 'test-rs274',
      name: 'RS274',
      version: '0.1.0',
      dialects: [
        {
          id: 'gcode',
          name: 'RS274 G-Code',
          badge: 'RS274',
          nativeTarget: true,
          extensions: ['.ngc'],
          parseToIgm: (source) => {
            const doc = createEmptyDocument(true);
            doc.layers.push({
              id: 'gcode',
              name: 'GCode',
              visible: true,
              segments: source.includes('X10')
                ? [
                    {
                      type: 'line',
                      kind: 'cut',
                      start: { x: 0, y: 0, z: -1 },
                      end: { x: 10, y: 0, z: -1 },
                      layer: 'gcode',
                    },
                  ]
                : [],
            });
            return { document: doc, warnings: [] };
          },
          compileToRs274: (source) => ({
            gcode: source,
            lineMap: { 1: 1 },
            requestedMode: 'native',
            usedMode: 'native',
            fellBack: false,
            warnings: [],
          }),
          parseToProgram: () => ({
            version: 1,
            units: 'mm',
            sourceDialect: 'rs274',
            name: 'TEST',
            main: [],
            subroutines: [],
          }),
          emitFromProgram: () => ({ code: 'G21\nM2', warnings: [] }),
        },
      ],
    });
    registry.register({
      id: 'test-heidenhain',
      name: 'Heidenhain',
      version: '0.1.0',
      dialects: [
        {
          id: 'heidenhain',
          name: 'Heidenhain Klartext',
          badge: 'TNC',
          nativeTarget: false,
          extensions: ['.h'],
          parseToIgm: () => ({ document: createEmptyDocument(true), warnings: [] }),
          compileToRs274: () => ({
            gcode: 'G21\nG1 X10 Y0 Z-1 F400',
            lineMap: { 1: 1 },
            requestedMode: 'native',
            usedMode: 'native',
            fellBack: false,
            warnings: [],
          }),
          parseToProgram: () => ({
            version: 1,
            units: 'mm',
            sourceDialect: 'heidenhain',
            name: 'TEST',
            main: [],
            subroutines: [],
          }),
          emitFromProgram: () => ({ code: '0 BEGIN PGM TEST MM\n1 END PGM TEST MM', warnings: [] }),
        },
      ],
    });
    return registry;
  };

  it('converts inch MachineConfig limits to metric MachineLimits', () => {
    const bounds = buildMachineBoundsFromConfig({
      dimX: 10,
      dimY: 8,
      dimZ: 4,
      axes: [
        { name: 'X', softLimitNeg: -1, softLimitPos: 10 },
        { name: 'A', degrees: true, softLimitNeg: -360, softLimitPos: 360 },
      ],
    } as never);

    expect(bounds.dimX).toBeCloseTo(254, 4);
    expect(bounds.softLimitPos?.x).toBeCloseTo(254, 4);
    expect(bounds.softLimitPos?.a).toBe(360);
  });

  it('evaluates RS274 and non-native dialects headlessly via evaluateNcProgram', () => {
    const registry = makeRegistry();
    const rsRes = evaluateNcProgram({
      source: 'G1 X10 Y0 Z-1 F400',
      dialect: 'gcode',
      pluginRegistry: registry,
    });
    expect(rsRes.igm?.layers[0]?.segments).toHaveLength(1);
    expect(rsRes.compiled).toBeNull();
    expect(rsRes.preflight?.ok).toBe(true);

    const hhRes = evaluateNcProgram({
      source: '0 BEGIN PGM A MM\n1 END PGM A MM',
      dialect: 'heidenhain',
      pluginRegistry: registry,
    });
    expect(hhRes.compiled?.compiledGcode).toContain('G1 X10');
  });

  it('lists targets and converts programs between registered dialects without rs274 coupling', () => {
    const registry = makeRegistry();
    expect(listConvertTargets('gcode', registry).map((t) => t.id)).toEqual(['heidenhain']);

    const out = convertProgramBetweenDialects({
      source: 'G1 X10 Y0',
      filename: 'bracket.ngc',
      fromDialect: 'gcode',
      toDialect: 'heidenhain',
      pluginRegistry: registry,
    });
    expect(out.newFilename).toBe('bracket.h');
    expect(out.code).toContain('BEGIN PGM TEST MM');
  });
});
