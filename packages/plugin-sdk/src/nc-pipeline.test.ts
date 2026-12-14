import { describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import {
  PluginRegistry,
  buildMachineBoundsFromConfig,
  compileBetweenDialects,
  convertProgramBetweenDialects,
  defineDialectPlugin,
  evaluateNcProgram,
  listConvertTargets,
} from './index.js';
import { FLAT_ONLY_CAPABILITIES, createEmptyProgram, numExpr } from '@kmxcnc/igm';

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
          emitFromProgram: () => ({ code: 'G21\nM2', lineMap: {}, warnings: [] }),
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
          emitFromProgram: () => ({ code: '0 BEGIN PGM TEST MM\n1 END PGM TEST MM', lineMap: {}, warnings: [] }),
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

  it('compiles between any two dialects via compileBetweenDialects and auto-derives parseToIgm in defineDialectPlugin', () => {
    const customDialect = defineDialectPlugin({
      id: 'mini',
      name: 'Mini CNC',
      extensions: ['.mini'],
      capabilities: FLAT_ONLY_CAPABILITIES,
      parseToProgram: () => {
        const p = createEmptyProgram('mm');
        p.main.push({
          type: 'linear',
          axes: { x: { value: numExpr(25) }, y: { value: numExpr(10) }, z: { value: numExpr(-2) } },
          feed: numExpr(400),
        });
        return p;
      },
      emitFromProgram: (prog) => ({
        code: `MINI_OPS:${prog.main.length}`,
        lineMap: { 1: 1 },
        warnings: [],
      }),
    });

    // Auto-derived parseToIgm evaluates the program without boilerplate
    const parsed = customDialect.parseToIgm('dummy');
    expect(parsed.document.layers[0]?.segments).toHaveLength(1);
    expect(parsed.diagnostics).toEqual([]);

    const registry = makeRegistry();
    registry.register({ id: 'mini-plugin', name: 'Mini', version: '0.1.0', dialects: [customDialect] });

    const res = compileBetweenDialects({
      source: 'dummy',
      fromDialect: 'mini',
      toDialect: 'heidenhain',
      pluginRegistry: registry,
    });
    expect(res.code).toContain('BEGIN PGM TEST MM');
    expect(res.fellBack).toBe(false);

    // evaluateNcProgram automatically compiles `mini` (which has NO compileToRs274!) via compileBetweenDialects
    const ncRes = evaluateNcProgram({
      source: 'dummy',
      dialect: 'mini',
      targetDialect: 'gcode',
      pluginRegistry: registry,
    });
    expect(ncRes.compiled?.compiledGcode).toContain('G21');
    expect(ncRes.diagnostics).toEqual([]);
  });
});
