import { describe, expect, it } from 'vitest';
import type { IgmDocument } from '@kmxcnc/igm';
import { createExternalPluginSdk } from '@kmxcnc/plugin-sdk';
import createLaserPlugin, { calculateLaserPpi, generateLaserPpiResult } from './index.js';

const sdk = createExternalPluginSdk();
const laserPlugin = createLaserPlugin(sdk);

describe('external-plugins/dialects/laser-ppi (tool-driven)', () => {
  it('emits per-tool M100 P<ppi> Q<power%> when switching between Cut and Etch laser tools', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      tools: [
        { number: 10, type: 'laser', diameter: 0.15, length: 50, name: 'Laser Cut 3mm', laserPpi: 1000, laserPowerPct: 100 },
        { number: 11, type: 'laser', diameter: 0.2, length: 50, name: 'Laser Etch Fill', laserPpi: 300, laserPowerPct: 45 },
      ],
      layers: [
        {
          id: 'etch',
          name: 'Etch Pocket',
          visible: true,
          segments: [
            {
              id: 's1',
              type: 'line',
              kind: 'rapid',
              start: { x: 0, y: 0, z: 5 },
              end: { x: 10, y: 10, z: 0 },
              layer: 'etch',
              toolNumber: 11,
            },
            {
              id: 's2',
              type: 'line',
              kind: 'cut',
              start: { x: 10, y: 10, z: 0 },
              end: { x: 40, y: 10, z: 0 },
              layer: 'etch',
              toolNumber: 11,
              feedRate: 1500,
            },
          ],
        },
        {
          id: 'cut',
          name: 'Outer Contour',
          visible: true,
          segments: [
            {
              id: 's3',
              type: 'line',
              kind: 'rapid',
              start: { x: 40, y: 10, z: 0 },
              end: { x: 0, y: 0, z: 0 },
              layer: 'cut',
              toolNumber: 10,
            },
            {
              id: 's4',
              type: 'line',
              kind: 'cut',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 50, y: 0, z: 0 },
              layer: 'cut',
              toolNumber: 10,
              feedRate: 400,
            },
            {
              id: 's5',
              type: 'arc',
              kind: 'cut',
              start: { x: 50, y: 0, z: 0 },
              end: { x: 50, y: 20, z: 0 },
              center: { x: 50, y: 10, z: 0 },
              clockwise: false,
              plane: 'XY',
              layer: 'cut',
              toolNumber: 10,
              feedRate: 400,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 0, y: 0, z: 0 }, max: { x: 60, y: 20, z: 5 } },
    };

    const res = generateLaserPpiResult(doc, {}, undefined, sdk);
    expect(res.code).toContain('M100 P300 Q45');
    expect(res.code).toContain('M100 P1000 Q100');
    expect(res.code).toContain('G1 X40 Y10 F1500');
    expect(res.code).toContain('G1 X50 Y0 F400');
    expect(res.code).toContain('G3 X50 Y20 I0 J10');
    expect(res.code).toContain('M3');
    expect(res.code).toContain('M5');
    expect(res.code).toContain('M30');
    expect(res.code.indexOf('M100 P300 Q45')).toBeLessThan(res.code.indexOf('M100 P1000 Q100'));
  });

  it('falls back to postprocessor defaultPpi and defaultPowerPercent when tool has no laser params', () => {
    const post = laserPlugin.postProcessors![0]!;
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      layers: [
        {
          id: 'l1',
          name: 'Lines',
          visible: true,
          segments: [
            {
              id: 's1',
              type: 'line',
              kind: 'geometry',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 25, y: 0, z: 0 },
              layer: 'l1',
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 0, y: 0, z: 0 }, max: { x: 25, y: 0, z: 0 } },
    };

    const code = post.process(doc, { defaultPpi: 750, defaultPowerPercent: 85, feedRate: 600 });
    expect(code).toContain('M100 P750 Q85');
    expect(code).toContain('G1 X25 Y0 F600');
  });

  it('calculates deliveredPowerW (W to material), duty cycle, pulse energy, and fluence', () => {
    const res = calculateLaserPpi({
      ppi: 1200,
      pulseWidthMs: 2,
      feedRateMmPerMin: 250,
      powerPercent: 100,
      laserWattage: 40,
      beamDiameterMm: 0.2,
    });
    expect(res.pulsesPerMm).toBeCloseTo(1200 / 25.4, 4);
    expect(res.pulsesPerSec).toBeCloseTo((1200 / 25.4) * (250 / 60), 3);
    expect(res.energyPerPulseMj).toBeCloseTo(80, 3);
    expect(res.deliveredPowerW).toBeCloseTo(res.pulsesPerSec * 0.08, 3);
    expect(res.dutyCyclePercent).toBeCloseTo((2 / res.pulsePeriodMs) * 100, 3);
    expect(res.overDutyCycle).toBe(false);

    const over = calculateLaserPpi({
      ppi: 2000,
      pulseWidthMs: 5,
      feedRateMmPerMin: 1000,
      powerPercent: 100,
      laserWattage: 40,
    });
    expect(over.overDutyCycle).toBe(true);
    expect(over.dutyCyclePercent).toBeGreaterThanOrEqual(100);
  });

  it('emits M7/M8/M9 modal coolant/air-assist transitions and shuts off before M30', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      layers: [
        {
          id: 'cut',
          name: 'Cut',
          visible: true,
          segments: [
            {
              id: 's1',
              type: 'line',
              kind: 'cut',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 20, y: 0, z: 0 },
              layer: 'cut',
              feedRate: 250,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 0, y: 0, z: 0 }, max: { x: 20, y: 0, z: 0 } },
    };

    const res = generateLaserPpiResult(doc, {}, new Map([['cut', 'mist']]), sdk);
    expect(res.code).toContain('M7');
    expect(res.code).toContain('M9');
    expect(res.code.indexOf('M7')).toBeLessThan(res.code.indexOf('M9'));
    expect(res.code.indexOf('M9')).toBeLessThan(res.code.indexOf('M30'));
  });
});
