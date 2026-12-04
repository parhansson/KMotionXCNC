import { describe, expect, it } from 'vitest';
import type { IgmDocument } from '@kmxcnc/igm';
import { MillPostProcessor, parseGcodeToIgm } from '@kmxcnc/plugin-rs274';
import {
  IgmPostWalker,
  MM_PER_INCH,
  PostProcessorRegistry,
  PostWriter,
  createFormat,
  createModalGroup,
  createModalVariable,
  getSourceLine,
  runPostProcessor,
  walkIgmDocument,
} from './index';

describe('post-sdk createFormat', () => {
  it('formats numbers with decimals, scale, prefix, suffix, and trims trailing zeros', () => {
    const inchX = createFormat({
      decimals: 4,
      scale: 1 / MM_PER_INCH,
      prefix: 'X',
      suffix: '',
    });
    expect(inchX.format(25.4)).toBe('X1');
    expect(inchX.format(12.7)).toBe('X0.5');
    expect(inchX.format(0)).toBe('X0');
    expect(inchX.formatNumber(25.4)).toBe('1');
    expect(inchX.round(12.7)).toBe(0.5);
  });

  it('never emits negative zero (-0)', () => {
    const fmt = createFormat({ decimals: 3 });
    expect(fmt.format(-0)).toBe('0');
    expect(fmt.format(-0.0001)).toBe('0');
    expect(Object.is(fmt.round(-0.0001), -0)).toBe(false);
    expect(fmt.round(-0.0001)).toBe(0);

    const fixedFmt = createFormat({ decimals: 3, trimZeros: false });
    expect(fixedFmt.format(-0.0001)).toBe('0.000');
  });

  it('supports forceSign for Heidenhain-style signed coordinates', () => {
    const hhFmt = createFormat({ decimals: 3, prefix: 'X', forceSign: true });
    expect(hhFmt.format(10)).toBe('X+10');
    expect(hhFmt.format(0)).toBe('X+0');
    expect(hhFmt.format(-0.00001)).toBe('X+0');
    expect(hhFmt.format(-5.25)).toBe('X-5.25');
  });

  it('preserves trailing zeros when trimZeros is false', () => {
    const fmt = createFormat({ decimals: 2, trimZeros: false, suffix: 'mm' });
    expect(fmt.format(5)).toBe('5.00mm');
    expect(fmt.format(5.5)).toBe('5.50mm');
  });
});

describe('post-sdk createModalVariable', () => {
  it('suppresses unchanged formatted values and supports reset/force/forceNext', () => {
    const xyzFmt = createFormat({ decimals: 3 });
    const xOut = createModalVariable({ prefix: 'X' }, xyzFmt);

    expect(xOut.getCurrent()).toBeUndefined();
    expect(xOut.format(10)).toBe('X10');
    expect(xOut.getCurrent()).toBe(10);
    // Identical or sub-rounding-tolerance value is suppressed
    expect(xOut.format(10)).toBe('');
    expect(xOut.format(10.0001)).toBe('');
    // Forced per-call emission
    expect(xOut.format(10, true)).toBe('X10');
    // forceNext emits once then resumes modal suppression
    xOut.forceNext();
    expect(xOut.format(10)).toBe('X10');
    expect(xOut.format(10)).toBe('');
    // Value change emits
    expect(xOut.format(20.5)).toBe('X20.5');
    // reset clears modal state
    xOut.reset();
    expect(xOut.getCurrent()).toBeUndefined();
    expect(xOut.format(20.5)).toBe('X20.5');
  });

  it('respects force: true and initial options', () => {
    const fmt = createFormat({ decimals: 2 });
    const forced = createModalVariable({ prefix: 'F', force: true }, fmt);
    expect(forced.format(500)).toBe('F500');
    expect(forced.format(500)).toBe('F500');

    const withInit = createModalVariable({ prefix: 'Z', initial: 5 }, fmt);
    expect(withInit.getCurrent()).toBe(5);
    expect(withInit.format(5)).toBe('');
    expect(withInit.format(-1)).toBe('Z-1');
  });
});

describe('post-sdk createModalGroup', () => {
  it('tracks G0/G1/G2/G3 motion modal group and supports reset', () => {
    const gMotion = createModalGroup({ prefix: 'G' }, createFormat({ decimals: 0 }));

    expect(gMotion.format(0)).toBe('G0');
    expect(gMotion.format(0)).toBe('');
    expect(gMotion.format(1)).toBe('G1');
    expect(gMotion.format(1)).toBe('');
    expect(gMotion.format(2)).toBe('G2');
    expect(gMotion.getCurrent()).toBe(2);

    gMotion.reset();
    expect(gMotion.getCurrent()).toBeUndefined();
    expect(gMotion.format(2)).toBe('G2');
  });

  it('tracks string modal codes with initial state', () => {
    const plane = createModalGroup({ initial: 'G17' });
    expect(plane.format('G17')).toBe('');
    expect(plane.format('G18')).toBe('G18');
    expect(plane.format('G18')).toBe('');
    expect(plane.format('G17')).toBe('G17');
  });
});

describe('post-sdk PostWriter', () => {
  it('writes lines and blocks, skips empty parts, tracks lineMap and warnings', () => {
    const writer = new PostWriter();
    expect(writer.writeLine('G21')).toBe(1);
    expect(writer.writeBlock(['', undefined, null, false, '   '])).toBe(0);
    expect(writer.writeBlock(['G0', 'X10', '', 'Y20'], 12)).toBe(2);
    expect(writer.writeBlock(['G1', 'Z-1', 'F300'], 13)).toBe(3);
    writer.warn('Feed rate clamped');

    expect(writer.getLineCount()).toBe(3);
    const result = writer.build();
    expect(result.code).toBe('G21\nG0 X10 Y20\nG1 Z-1 F300\n');
    expect(result.lineMap).toEqual({ 2: 12, 3: 13 });
    expect(result.warnings).toEqual(['Feed rate clamped']);
  });

  it('supports custom formatLine for sequential block numbers', () => {
    const writer = new PostWriter({
      formatLine: (line, lineNumber) => `${lineNumber - 1} ${line}`,
    });
    writer.writeLine('BEGIN PGM TEST MM');
    writer.writeBlock(['L', 'X+10', 'Y+20', 'R0', 'FMAX'], 5);
    writer.writeLine('END PGM TEST MM');

    const res = writer.build();
    expect(res.code).toBe(
      '0 BEGIN PGM TEST MM\n1 L X+10 Y+20 R0 FMAX\n2 END PGM TEST MM\n',
    );
    expect(res.lineMap).toEqual({ 2: 5 });
  });
});

describe('post-sdk walkIgmDocument & IgmPostWalker', () => {
  it('walks executable documents preserving rapids, arcs, tool changes, and sourceRef lines', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      tools: [{ number: 1, type: 'flat', diameter: 6, length: 50, name: '6mm Flat' }],
      layers: [
        {
          id: 'default',
          name: 'Default',
          visible: true,
          segments: [
            {
              type: 'line',
              kind: 'rapid',
              start: { x: 0, y: 0, z: 10 },
              end: { x: 10, y: 0, z: 5 },
              toolNumber: 1,
              layer: 'default',
              sourceRef: { kind: 'heidenhain', line: 4 },
            },
            {
              type: 'line',
              kind: 'cut',
              start: { x: 10, y: 0, z: 5 },
              end: { x: 10, y: 0, z: -2 },
              feedRate: 300,
              toolNumber: 1,
              layer: 'default',
              sourceRef: { kind: 'heidenhain', line: 5 },
            },
            {
              type: 'arc',
              kind: 'cut',
              start: { x: 10, y: 0, z: -2 },
              end: { x: -10, y: 0, z: -2 },
              center: { x: 0, y: 0, z: -2 },
              clockwise: false,
              plane: 'G17',
              feedRate: 600,
              toolNumber: 2,
              layer: 'default',
              sourceRef: { kind: 'gcode', line: 9 },
            },
          ],
        },
        {
          id: 'hidden',
          name: 'Hidden',
          visible: false,
          segments: [
            {
              type: 'line',
              kind: 'cut',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 99, y: 99, z: 0 },
              layer: 'hidden',
            },
          ],
        },
      ],
      bounds: { min: { x: -10, y: 0, z: -2 }, max: { x: 10, y: 10, z: 10 }, empty: false },
    };

    const events: string[] = [];
    const walker = new IgmPostWalker({
      onOpen: (ctx) => events.push(`open:${ctx.mode}:${ctx.totalSegments}`),
      onPassStart: (e) => events.push(`passStart:${e.passIndex}`),
      onLayerStart: (e) => events.push(`layerStart:${e.layer.id}`),
      onToolChange: (e) =>
        events.push(`tool:${e.toolNumber}:${e.tool?.name ?? 'unknown'}:${e.sourceLine}`),
      onRapid: (e) => events.push(`rapid:${e.to.x},${e.to.y},${e.to.z}:L${e.sourceLine}`),
      onLinear: (e) => events.push(`linear:${e.to.x},${e.to.y},${e.to.z}:L${e.sourceLine}`),
      onCircular: (e) =>
        events.push(`arc:${e.clockwise ? 'CW' : 'CCW'}:${e.to.x},${e.to.y}:L${e.sourceLine}`),
      onLayerEnd: (e) => events.push(`layerEnd:${e.layer.id}`),
      onPassEnd: (e) => events.push(`passEnd:${e.passIndex}`),
      onClose: () => events.push('close'),
    });

    walker.walk(doc);

    expect(events).toEqual([
      'open:executable:3',
      'passStart:0',
      'layerStart:default',
      'tool:1:6mm Flat:4',
      'rapid:10,0,5:L4',
      'linear:10,0,-2:L5',
      'tool:2:unknown:9',
      'arc:CCW:-10,0:L9',
      'layerEnd:default',
      'passEnd:0',
      'close',
    ]);
  });

  it('walks geometry documents with multipass depths, retract/approach/plunge, and arc linearization', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      layers: [
        {
          id: 'cut',
          name: 'Cut',
          visible: true,
          segments: [
            // Connected contour 1: line + arc
            {
              type: 'line',
              kind: 'geometry',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 10, y: 0, z: 0 },
              layer: 'cut',
            },
            {
              type: 'arc',
              kind: 'geometry',
              start: { x: 10, y: 0, z: 0 },
              end: { x: 10, y: 10, z: 0 },
              center: { x: 10, y: 5 },
              clockwise: false,
              plane: 'G17',
              layer: 'cut',
            },
            // Disconnected contour 2
            {
              type: 'line',
              kind: 'geometry',
              start: { x: 50, y: 50, z: 0 },
              end: { x: 60, y: 50, z: 0 },
              layer: 'cut',
            },
          ],
        },
      ],
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 60, y: 50, z: 0 }, empty: false },
    };

    const kinds: string[] = [];
    let linearCount = 0;
    let circularCount = 0;

    walkIgmDocument(
      doc,
      { safeZ: 5, materialThickness: 4, passCount: 2, supportArcs: false },
      {
        onPassStart: (e) => kinds.push(`pass:${e.passZ}`),
        onRapid: (e) => kinds.push(`rapid:${e.syntheticKind ?? 'raw'}`),
        onLinear: (e) => {
          if (e.synthetic) {
            kinds.push(`linear:${e.syntheticKind}`);
          } else {
            linearCount++;
          }
        },
        onCircular: () => {
          circularCount++;
        },
      },
    );

    expect(circularCount).toBe(0);
    // 2 passes * (1 line + >=4 linearized arc steps + 1 line)
    expect(linearCount).toBeGreaterThanOrEqual(12);
    expect(kinds).toEqual([
      'rapid:retract',
      'pass:-2',
      'rapid:approach',
      'linear:plunge',
      'rapid:retract',
      'rapid:approach',
      'linear:plunge',
      'rapid:final-retract',
      'pass:-4',
      'rapid:approach',
      'linear:plunge',
      'rapid:retract',
      'rapid:approach',
      'linear:plunge',
      'rapid:final-retract',
    ]);
  });

  it('supports emitZPlunge: false for 2D laser/plasma walkers', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      layers: [
        {
          id: 'cut',
          name: 'Cut',
          visible: true,
          segments: [
            {
              type: 'line',
              kind: 'geometry',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 10, y: 0, z: 0 },
              layer: 'cut',
            },
            {
              type: 'line',
              kind: 'geometry',
              start: { x: 20, y: 0, z: 0 },
              end: { x: 30, y: 0, z: 0 },
              layer: 'cut',
            },
          ],
        },
      ],
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 30, y: 0, z: 0 }, empty: false },
    };

    const kinds: string[] = [];
    walkIgmDocument(
      doc,
      { feedRate: 300 },
      {
        onRapid: (e) => kinds.push(`rapid:${e.syntheticKind}`),
        onLinear: (e) => kinds.push(`linear:${e.synthetic ? e.syntheticKind : 'cut'}`),
      },
      { emitZPlunge: false },
    );

    expect(kinds).toEqual([
      'rapid:approach',
      'linear:cut',
      'rapid:approach',
      'linear:cut',
    ]);
  });

  it('extracts sourceRef line numbers for gcode and heidenhain only', () => {
    expect(getSourceLine({ kind: 'gcode', line: 7 })).toBe(7);
    expect(getSourceLine({ kind: 'heidenhain', line: 15 })).toBe(15);
    expect(getSourceLine({ kind: 'svg', elementId: 'rect1' })).toBeUndefined();
    expect(getSourceLine({ kind: 'dxf', handle: 'A1' })).toBeUndefined();
    expect(getSourceLine(undefined)).toBeUndefined();
  });
});

describe('MillPostProcessor & runPostProcessor', () => {
  it('exposes dialect, fileExtension, and paramsSchema metadata', () => {
    const mill = new MillPostProcessor();
    expect(mill.dialect).toBe('rs274');
    expect(mill.fileExtension).toBe('.ngc');
    const names = mill.paramsSchema.map((f) => f.name);
    expect(names).toEqual([
      'feedRate',
      'safeZ',
      'cutZ',
      'passCount',
      'spindleSpeed',
      'supportArcs',
      'unit',
    ]);
  });

  it('emits lineMap and T<n> M6 tool changes in executable mode', () => {
    const gcode = [
      'G21 G90 G17',
      'T1 M6',
      'G0 X0 Y0 Z5',
      'G1 Z-1 F300',
      'T2 M6',
      'G1 X20 Y0 F600',
    ].join('\n');

    const doc = parseGcodeToIgm(gcode);
    const registry = new PostProcessorRegistry([new MillPostProcessor()]);
    const result = runPostProcessor(doc, { spindleSpeed: 12000 }, 'mill', registry);

    expect(result.warnings).toEqual([]);
    expect(result.code).toContain('S12000 M3');
    expect(result.code).toContain('T1 M6');
    expect(result.code).toContain('T2 M6');
    expect(result.code).toContain('M5');

    const lines = result.code.trim().split('\n');
    const rapidIdx = lines.findIndex((l) => l.startsWith('G0 X0 Y0 Z5'));
    const cutIdx = lines.findIndex((l) => l.startsWith('G1 X20 Y0 Z-1'));
    expect(rapidIdx).toBeGreaterThan(-1);
    expect(cutIdx).toBeGreaterThan(-1);
    // 1-based lineMap points back to original G-code line numbers (3 and 6)
    expect(result.lineMap[rapidIdx + 1]).toBe(3);
    expect(result.lineMap[cutIdx + 1]).toBe(6);
  });

  it('falls back cleanly in runPostProcessor for legacy generate-only postprocessors', () => {
    const registry = new PostProcessorRegistry();
    registry.register({
      id: 'legacy',
      name: 'Legacy',
      generate: () => 'G21\nM2\n',
    });

    const res = runPostProcessor(parseGcodeToIgm(''), {}, 'legacy', registry);
    expect(res).toEqual({ code: 'G21\nM2\n', lineMap: {}, warnings: [] });
    expect(() => runPostProcessor(parseGcodeToIgm(''), {}, 'missing', registry)).toThrow(
      /Unknown postprocessor/,
    );
  });
});
