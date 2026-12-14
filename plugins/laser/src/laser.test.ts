import { describe, expect, it } from 'vitest';
import type { IgmDocument } from '@kmxcnc/igm';
import {
  calculateLaserPpi,
  DEFAULT_LASER_MATERIALS,
  formatM100PpiCommand,
  laserIgmToGcode,
  laserMaterialListSchema,
  laserPlugin,
  laserPostProcessor,
  parseFeedRateString,
} from './index.js';

describe('Laser PPI calculator', () => {
  it('computes accurate PPI timing, duty cycle, pulse energy, and delivered power', () => {
    const res = calculateLaserPpi({
      pulseWidthMs: 2,
      ppi: 1200,
      feedRateMmPerMin: 250,
      powerPercent: 100,
      laserWattage: 40,
      beamDiameterMm: 0.2,
    });

    expect(res.pulsesPerMm).toBeCloseTo(1200 / 25.4, 5);
    expect(res.pulsesPerSec).toBeCloseTo((1200 / 25.4) * (250 / 60), 5);
    expect(res.pulsePeriodMs).toBeCloseTo(1000 / res.pulsesPerSec, 5);
    expect(res.dutyCyclePercent).toBeCloseTo((2 / res.pulsePeriodMs) * 100, 5);
    expect(res.energyPerPulseMj).toBeCloseTo(80, 5); // 40W * 2ms = 80mJ
    expect(res.energyPerPulseJ).toBeCloseTo(0.08, 5);
    expect(res.energyDensityJPerMm).toBeCloseTo(res.pulsesPerMm * 0.08, 5);
    expect(res.energyDensityJPerCm2).toBeCloseTo((res.energyDensityJPerMm / 0.2) * 100, 5);
    expect(res.deliveredPowerW).toBeCloseTo(res.pulsesPerSec * 0.08, 5);
    expect(res.overDutyCycle).toBe(false);
  });

  it('flags over-duty-cycle when pulse width exceeds pulse period', () => {
    const res = calculateLaserPpi({
      pulseWidthMs: 10,
      ppi: 1200,
      feedRateMmPerMin: 600,
      powerPercent: 100,
      laserWattage: 40,
    });
    expect(res.dutyCyclePercent).toBeGreaterThan(100);
    expect(res.overDutyCycle).toBe(true);
  });

  it('formats M100 PPI commands cleanly', () => {
    expect(formatM100PpiCommand(1000, 85)).toBe('M100 P1000 Q85');
  });
});

describe('Laser materials & postprocessor', () => {
  it('validates all default laser material presets with Zod', () => {
    const parsed = laserMaterialListSchema.parse(DEFAULT_LASER_MATERIALS);
    expect(parsed.length).toBeGreaterThanOrEqual(7);
    expect(parseFeedRateString('F250')).toBe(250);
    expect(parseFeedRateString(180)).toBe(180);
  });

  it('generates laser G-code with M100, M3/M5 per contiguous segment group, and multipass', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 20, y: 20, z: 0 }, empty: false },
      layers: [
        {
          id: 'cut',
          name: 'Cut Layer',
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
              start: { x: 10, y: 0, z: 0 },
              end: { x: 10, y: 10, z: 0 },
              layer: 'cut',
            },
            // Disconnected segment -> should turn M5, rapid G0, then M3
            {
              type: 'line',
              kind: 'geometry',
              start: { x: 20, y: 20, z: 0 },
              end: { x: 20, y: 0, z: 0 },
              layer: 'cut',
            },
          ],
        },
      ],
    };

    const gcode = laserIgmToGcode(doc, {
      ppiMcode: 'M100 P1000 Q100',
      feedRate: 200,
      multipass: true,
      passes: 2,
      zStepPerPassMm: 1,
    });

    expect(gcode).toContain('G90');
    expect(gcode).toContain('G21');
    expect(gcode).toContain('M100 P1000 Q100');
    expect(gcode).toContain('F200');
    expect(gcode).toContain('(Pass 1 of 2)');
    expect(gcode).toContain('(Pass 2 of 2)');
    expect(gcode).toContain('G0 Z-1');
    expect(gcode).toContain('M3\nG1 X10 Y0\nG1 X10 Y10\nM5\nG0 X20 Y20\nM3\nG1 X20 Y0');
    expect(gcode.trim().endsWith('M2')).toBe(true);

    // Plugin postprocessor interface works identically
    expect(laserPostProcessor.process(doc, { feedRate: 200 })).toContain('M100 P1000 Q100');
    expect(laserPlugin.capabilities).toEqual(['laser']);
  });

  it('exposes dialect, fileExtension, and generateResult with accurate lineMap', () => {
    expect(laserPostProcessor.dialect).toBe('rs274');
    expect(laserPostProcessor.fileExtension).toBe('.ngc');

    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 20, y: 10, z: 0 }, empty: false },
      layers: [
        {
          id: 'cut',
          name: 'Cut Layer',
          visible: true,
          segments: [
            {
              type: 'line',
              kind: 'rapid',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 5, y: 0, z: 0 },
              layer: 'cut',
              sourceRef: { source: 'gcode', key: '10', line: 10 },
            },
            {
              type: 'line',
              kind: 'geometry',
              start: { x: 5, y: 0, z: 0 },
              end: { x: 15, y: 0, z: 0 },
              layer: 'cut',
              sourceRef: { source: 'gcode', key: '12', line: 12 },
            },
            {
              type: 'arc',
              kind: 'geometry',
              start: { x: 15, y: 0, z: 0 },
              end: { x: 20, y: 5, z: 0 },
              center: { x: 15, y: 5, z: 0 },
              clockwise: false,
              plane: 'XY',
              layer: 'cut',
              sourceRef: { source: 'gcode', key: '15', line: 15 },
            },
          ],
        },
      ],
    };

    const result = laserPostProcessor.generateResult(doc, { feedRate: 300 });
    expect(result.warnings).toEqual([]);
    expect(result.code).toBe(laserPostProcessor.generate(doc, { feedRate: 300 }));
    expect(result.code).toBe(laserPostProcessor.process(doc, { feedRate: 300 }));
    expect(result.code).toBe(laserIgmToGcode(doc, { feedRate: 300 }));

    const lines = result.code.trimEnd().split('\n');
    const rapidLineNum = lines.indexOf('G0 X5 Y0') + 1;
    const cutLineNum = lines.indexOf('G1 X15 Y0') + 1;
    const arcLineNum = lines.indexOf('G3 X20 Y5 I0 J5') + 1;

    expect(rapidLineNum).toBeGreaterThan(0);
    expect(cutLineNum).toBeGreaterThan(0);
    expect(arcLineNum).toBeGreaterThan(0);
    expect(result.lineMap[rapidLineNum]).toBe(10);
    expect(result.lineMap[cutLineNum]).toBe(12);
    expect(result.lineMap[arcLineNum]).toBe(15);
  });

  it('supports per-layer material overrides (different PPI, feed rate, and pass count per IGM layer)', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 50, y: 50, z: 0 }, empty: false },
      layers: [
        {
          id: 'engrave',
          name: 'Engrave Text',
          visible: true,
          segments: [
            {
              type: 'line',
              kind: 'geometry',
              start: { x: 5, y: 5, z: 0 },
              end: { x: 25, y: 5, z: 0 },
              layer: 'engrave',
            },
          ],
        },
        {
          id: 'cut',
          name: 'Outer Cut',
          visible: true,
          segments: [
            {
              type: 'line',
              kind: 'geometry',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 50, y: 0, z: 0 },
              layer: 'cut',
            },
          ],
        },
      ],
    };

    const gcode = laserIgmToGcode(doc, {
      ppiMcode: 'M100 P1000 Q100',
      feedRate: 200,
      passes: 1,
      layerOverrides: {
        engrave: {
          presetName: 'Engrave wood',
          ppiMcode: 'M100 P400 Q40',
          feedRate: 800,
          passes: 1,
        },
        cut: {
          presetName: 'Cut 3mm plywood',
          ppiMcode: 'M100 P700 Q100',
          feedRate: 150,
          passes: 2,
        },
      },
    });

    expect(gcode).toContain('(Layer: Engrave Text [Engrave wood])');
    expect(gcode).toContain('M100 P400 Q40');
    expect(gcode).toContain('F800');
    expect(gcode).toContain('(Layer: Outer Cut [Cut 3mm plywood])');
    expect(gcode).toContain('M100 P700 Q100');
    expect(gcode).toContain('F150');
    expect(gcode).toContain('(Pass 1 of 2)');
    expect(gcode).toContain('(Pass 2 of 2)');
    // Engrave layer appears before Cut layer
    expect(gcode.indexOf('M100 P400 Q40')).toBeLessThan(gcode.indexOf('M100 P700 Q100'));
  });

  it('declares processType="laser" and flattens bezier curves to G1 moves', () => {
    expect(laserPostProcessor.processType).toBe('laser');

    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 40, y: 20, z: 0 }, empty: false },
      layers: [
        {
          id: 'curve',
          name: 'Curve',
          visible: true,
          segments: [
            {
              type: 'bezier',
              kind: 'geometry',
              start: { x: 0, y: 0, z: 0 },
              cp1: { x: 10, y: 20, z: 0 },
              cp2: { x: 30, y: 20, z: 0 },
              end: { x: 40, y: 0, z: 0 },
              layer: 'curve',
            },
          ],
        },
      ],
    };

    const gcode = laserIgmToGcode(doc, { feedRate: 300, passes: 1 });
    const g1Moves = gcode.split('\n').filter((line) => line.startsWith('G1 '));
    expect(g1Moves.length).toBeGreaterThan(4);
    expect(gcode).toContain('M3');
    expect(gcode).toContain('X40');
  });

  it('supports generateFromProgram on an IgmProgram with operation_marker', () => {
    const res = laserPostProcessor.generateFromProgram(
      {
        version: 1,
        units: 'mm',
        main: [
          { type: 'units', unit: 'mm' },
          { type: 'operation_marker', operationId: 'engrave', name: 'Engrave Op' },
          { type: 'rapid', axes: { x: { value: { type: 'number', value: 0 } }, y: { value: { type: 'number', value: 0 } } } },
          { type: 'linear', axes: { x: { value: { type: 'number', value: 25 } }, y: { value: { type: 'number', value: 0 } } }, feed: { type: 'number', value: 600 } },
        ],
        subroutines: [],
      },
      { ppiMcode: 'M100 P400 Q40', feedRate: 600, passes: 1 },
    );

    expect(res.code).toContain('M100 P400 Q40');
    expect(res.code).toContain('(Layer: Engrave Op)');
    expect(res.code).toContain('G1 X25 Y0');
    expect(res.code).toContain('M3');
    expect(res.code).toContain('M5');
  });
});
