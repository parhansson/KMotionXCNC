import { describe, expect, it } from 'vitest';
import { getDefaultParams } from '@kmxcnc/plugin-sdk';
import {
  ALL_GENERATORS,
  cipherWheelGenerator,
  cycloidalDriveGenerator,
  generateCipherWheelSvg,
  generateCycloidalDrive,
  generateCycloidalDriveSvg,
  generateJigsawSvg,
  generateMitreBoxSvg,
  generatePattern,
  generatePatternSvg,
  generateTextPathSvg,
  generatorsPlugin,
  jigsawGenerator,
  mitreBoxGenerator,
  patternGenerator,
  textPathGenerator,
} from './index.js';

function assertValidSvg(svg: string): void {
  expect(svg).toMatch(/^<svg\s[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  expect(svg).toContain('viewBox="');
  expect(svg.trim().endsWith('</svg>')).toBe(true);
  expect(svg).not.toContain('NaN');
  expect(svg).not.toContain('Infinity');
}

describe('Parametric SVG Generators plugin', () => {
  it('registers all 6 generators without capability restrictions', () => {
    expect(generatorsPlugin.capabilities).toBeUndefined();
    expect(ALL_GENERATORS.map((g) => g.id)).toEqual([
      'mitre-box',
      'text-path',
      'jigsaw',
      'pattern',
      'cipher-wheel',
      'cycloidal-drive',
    ]);
  });

  it('generates valid SVG and direct IGM for every generator using its default ParamField values', async () => {
    for (const generator of ALL_GENERATORS) {
      const defaults = getDefaultParams(generator.params);
      const result = await generator.generate(defaults);
      assertValidSvg(result.svg);
      expect(result.igm, `${generator.id} should emit direct IGM`).toBeDefined();
      expect(result.igm!.layers.length).toBeGreaterThan(0);
    }
  });

  it('Mitre Box supports lid toggle and kerf compensation', () => {
    const withLid = generateMitreBoxSvg({
      width: 80,
      depth: 60,
      height: 50,
      materialThickness: 3,
      tabWidth: 10,
      kerf: 0.15,
      lid: true,
    });
    const withoutLid = generateMitreBoxSvg({
      width: 80,
      depth: 60,
      height: 50,
      materialThickness: 3,
      tabWidth: 10,
      kerf: 0.15,
      lid: false,
    });

    assertValidSvg(withLid);
    assertValidSvg(withoutLid);
    expect(withLid).toContain('id="panel-lid"');
    expect(withoutLid).not.toContain('id="panel-lid"');
    expect(mitreBoxGenerator.params.length).toBeGreaterThanOrEqual(6);
  });

  it('Text Path generates built-in vector stroke SVG without a font buffer', () => {
    const svg = generateTextPathSvg({
      text: 'KMXCNC\n123 ÅÄÖ',
      fontSize: 24,
      letterSpacing: 2,
      lineHeight: 1.3,
    });
    assertValidSvg(svg);
    expect(svg).toContain('<path');
    expect(svg).toContain('M');
    expect(textPathGenerator.id).toBe('text-path');
  });

  it('Jigsaw generator is deterministic for the same seed and differs across seeds', () => {
    const a1 = generateJigsawSvg({ width: 180, height: 120, rows: 3, cols: 4, tabSize: 20, seed: 123 });
    const a2 = generateJigsawSvg({ width: 180, height: 120, rows: 3, cols: 4, tabSize: 20, seed: 123 });
    const b = generateJigsawSvg({ width: 180, height: 120, rows: 3, cols: 4, tabSize: 20, seed: 999 });

    assertValidSvg(a1);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).toContain('id="outer-frame"');
    expect(jigsawGenerator.id).toBe('jigsaw');

    const res = jigsawGenerator.generate({ width: 180, height: 120, rows: 3, cols: 4, tabSize: 20, seed: 123 });
    expect('igm' in res && res.igm).toBeTruthy();
    const allSegs = ('igm' in res && res.igm ? res.igm.layers.flatMap((l) => l.segments) : []);
    expect(allSegs.some((s) => s.type === 'bezier')).toBe(true);
    expect(allSegs.some((s) => s.type === 'line')).toBe(true);
  });

  it('Pattern generator supports grid, hex, concentric, and spirograph modes', () => {
    for (const patternType of ['grid', 'hex', 'concentric', 'spirograph'] as const) {
      const resolved = generatePattern({ patternType, width: 100, height: 100, cellSize: 12, rings: 5 });
      assertValidSvg(resolved.svg);
      expect(resolved.svg).toContain(`id="pattern-${patternType}"`);
      expect(resolved.igm).toBeDefined();
      if (patternType === 'concentric') {
        const segs = resolved.igm!.layers.flatMap((l) => l.segments);
        expect(segs.length).toBe(5);
        expect(segs.every((s) => s.type === 'arc')).toBe(true);
      }
    }
    assertValidSvg(generatePatternSvg({ patternType: 'hex' }));
    expect(patternGenerator.id).toBe('pattern');
  });

  it('Cipher Wheel supports dial rings and key cutout mode', () => {
    const dial = generateCipherWheelSvg({
      outerRadius: 75,
      innerRadius: 40,
      alphabet: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      rings: 2,
      includeKeyCutout: false,
    });
    const key = generateCipherWheelSvg({
      outerRadius: 75,
      innerRadius: 40,
      alphabet: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      rings: 2,
      includeKeyCutout: true,
    });

    assertValidSvg(dial);
    assertValidSvg(key);
    expect(dial).toContain('id="cipher-spokes"');
    expect(dial).toContain('id="cipher-labels"');
    expect(dial).not.toContain('<text');
    expect(key).toContain('id="cipher-key-cutout"');
    expect(cipherWheelGenerator.id).toBe('cipher-wheel');
  });

  it('Cycloidal Drive generates valid assembly and cut-sheet SVGs with optional parts', () => {
    const defaults = getDefaultParams(cycloidalDriveGenerator.params);
    const assembly = generateCycloidalDrive(defaults);
    assertValidSvg(assembly.svg);
    expect(assembly.warnings).toBeUndefined();
    expect(assembly.svg).toContain('id="cycloid-rotor-1"');
    expect(assembly.svg).toContain('id="cycloid-ring-housing"');
    expect(assembly.svg).toContain('id="cycloid-output-disk"');
    expect(assembly.svg).toContain('id="cycloid-eccentric-cam"');
    // 10 lobes -> 11 ring pins (ring-pin-0 .. ring-pin-10)
    expect(assembly.svg).toContain('id="ring-pin-10"');
    expect(assembly.svg).not.toContain('id="ring-pin-11"');
    expect(assembly.svg).not.toContain('id="cycloid-rotor-2"');
    expect(assembly.suggestedFilename).toBe('cycloidal-drive-10to1-assembly.svg');

    const cutSheet = generateCycloidalDrive({
      ...defaults,
      layoutMode: 'cut-sheet',
      dualDisk: true,
      includeOutputDisk: false,
      includeEccentric: false,
    });
    assertValidSvg(cutSheet.svg);
    expect(cutSheet.svg).toContain('id="cycloid-rotor-1"');
    expect(cutSheet.svg).toContain('id="cycloid-rotor-2"');
    expect(cutSheet.svg).toContain('id="cycloid-ring-housing"');
    expect(cutSheet.svg).not.toContain('id="cycloid-output-disk"');
    expect(cutSheet.svg).not.toContain('id="cycloid-eccentric-cam"');
    expect(cutSheet.suggestedFilename).toBe('cycloidal-drive-10to1-cut-sheet.svg');

    const svgOnly = generateCycloidalDriveSvg({ reductionRatio: 12 });
    assertValidSvg(svgOnly);
    expect(svgOnly).toContain('id="ring-pin-12"');
    expect(cycloidalDriveGenerator.id).toBe('cycloidal-drive');
  });

  it('Cycloidal Drive emits mechanical warnings for invalid geometry', () => {
    const result = generateCycloidalDrive({
      reductionRatio: 10,
      ringPitchRadius: 30,
      pinDiameter: 20, // overlaps adjacent pins
      eccentricity: 5, // exceeds cusp limit 30/11 ≈ 2.727
      centerBoreDiameter: 24,
      shaftDiameter: 20, // breaks out of eccentric cam
      outputPinCount: 6,
      outputPitchRadius: 14, // intersects center bore
      outputPinDiameter: 6,
    });

    assertValidSvg(result.svg);
    expect(result.warnings).toBeDefined();
    expect(result.warnings!.length).toBeGreaterThanOrEqual(4);
    expect(result.warnings!.some((w) => w.includes('cusp limit'))).toBe(true);
    expect(result.warnings!.some((w) => w.includes('Ring pins overlap'))).toBe(true);
    expect(result.warnings!.some((w) => w.includes('center bearing bore'))).toBe(true);
    expect(result.warnings!.some((w) => w.includes('eccentric cam'))).toBe(true);
  });
});
