import { describe, expect, it } from 'vitest';
import { igmToSvg } from '@kmxcnc/igm';
import { createExternalPluginSdk, getDefaultParams } from '@kmxcnc/plugin-sdk';
import createMitreBoxPlugin, { generateMitreBox } from './mitre-box/src/index.js';
import createTextPathPlugin, { generateTextPath } from './text-path/src/index.js';
import createJigsawPlugin, { generateJigsaw } from './jigsaw/src/index.js';
import createPatternPlugin, { generatePattern } from './pattern/src/index.js';
import createCycloidalDrivePlugin, { generateCycloidalDrive } from './cycloidal-drive/src/index.js';

const sdk = createExternalPluginSdk();
const GENERATOR_PLUGINS = [
  createMitreBoxPlugin(sdk),
  createTextPathPlugin(sdk),
  createJigsawPlugin(sdk),
  createPatternPlugin(sdk),
  createCycloidalDrivePlugin(sdk),
];
const ALL_GENERATORS = GENERATOR_PLUGINS.flatMap((p) => p.generators ?? []);
const mitreBoxGenerator = ALL_GENERATORS.find((g) => g.id === 'mitre-box')!;
const textPathGenerator = ALL_GENERATORS.find((g) => g.id === 'text-path')!;
const jigsawGenerator = ALL_GENERATORS.find((g) => g.id === 'jigsaw')!;
const patternGenerator = ALL_GENERATORS.find((g) => g.id === 'pattern')!;
const cycloidalDriveGenerator = ALL_GENERATORS.find((g) => g.id === 'cycloidal-drive')!;

function assertValidSvg(svg: string): void {
  expect(svg).toMatch(/^<svg\s[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  expect(svg).toContain('viewBox="');
  expect(svg.trim().endsWith('</svg>')).toBe(true);
  expect(svg).not.toContain('NaN');
  expect(svg).not.toContain('Infinity');
}

describe('Parametric IGM Generator external plugins', () => {
  it('registers all 5 standalone generator plugins without capability restrictions', () => {
    for (const plugin of GENERATOR_PLUGINS) {
      expect(plugin.capabilities).toBeUndefined();
    }
    expect(ALL_GENERATORS.map((g) => g.id)).toEqual([
      'mitre-box',
      'text-path',
      'jigsaw',
      'pattern',
      'cycloidal-drive',
    ]);
  });

  it('generates valid direct IGM (renderable to valid SVG by host) for every generator', async () => {
    for (const generator of ALL_GENERATORS) {
      const defaults = getDefaultParams(generator.params);
      const result = await generator.generate(defaults);
      expect(result.igm, `${generator.id} should emit direct IGM`).toBeDefined();
      expect(result.igm.layers.length).toBeGreaterThan(0);
      assertValidSvg(igmToSvg(result.igm));
    }
  });

  it('Mitre Box supports lid toggle and kerf compensation', () => {
    const withLid = igmToSvg(
      generateMitreBox({
        width: 80,
        depth: 60,
        height: 50,
        materialThickness: 3,
        tabWidth: 10,
        kerf: 0.15,
        lid: true,
      }).igm,
    );
    const withoutLid = igmToSvg(
      generateMitreBox({
        width: 80,
        depth: 60,
        height: 50,
        materialThickness: 3,
        tabWidth: 10,
        kerf: 0.15,
        lid: false,
      }).igm,
    );

    assertValidSvg(withLid);
    assertValidSvg(withoutLid);
    expect(withLid).toContain('id="panel-lid"');
    expect(withoutLid).not.toContain('id="panel-lid"');
    expect(mitreBoxGenerator.params.length).toBeGreaterThanOrEqual(6);
  });

  it('Text Path generates built-in vector stroke IGM without a font buffer', () => {
    const svg = igmToSvg(
      generateTextPath(
        {
          text: 'KMXCNC\n123 ÅÄÖ',
          fontSize: 24,
          letterSpacing: 2,
          lineHeight: 1.3,
        },
        undefined,
        sdk.igm,
      ).igm,
    );
    assertValidSvg(svg);
    expect(svg).toContain('<path');
    expect(svg).toContain('M');
    expect(textPathGenerator.id).toBe('text-path');
  });

  it('Jigsaw generator is deterministic for the same seed and differs across seeds', () => {
    const a1 = igmToSvg(
      generateJigsaw({ width: 180, height: 120, rows: 3, cols: 4, tabSize: 20, seed: 123 }).igm,
    );
    const a2 = igmToSvg(
      generateJigsaw({ width: 180, height: 120, rows: 3, cols: 4, tabSize: 20, seed: 123 }).igm,
    );
    const b = igmToSvg(
      generateJigsaw({ width: 180, height: 120, rows: 3, cols: 4, tabSize: 20, seed: 999 }).igm,
    );

    assertValidSvg(a1);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).toContain('id="outer-frame"');
    expect(jigsawGenerator.id).toBe('jigsaw');

    const res = jigsawGenerator.generate({
      width: 180,
      height: 120,
      rows: 3,
      cols: 4,
      tabSize: 20,
      seed: 123,
    });
    expect('igm' in res && res.igm).toBeTruthy();
    const allSegs = 'igm' in res && res.igm ? res.igm.layers.flatMap((l) => l.segments) : [];
    expect(allSegs.some((s) => s.type === 'bezier')).toBe(true);
    expect(allSegs.some((s) => s.type === 'line')).toBe(true);
  });

  it('Pattern generator supports grid, hex, concentric, and spirograph modes', () => {
    for (const patternType of ['grid', 'hex', 'concentric', 'spirograph'] as const) {
      const resolved = generatePattern({
        patternType,
        width: 100,
        height: 100,
        cellSize: 12,
        rings: 5,
      });
      const svg = igmToSvg(resolved.igm);
      assertValidSvg(svg);
      expect(svg).toContain(`id="pattern-${patternType}"`);
      if (patternType === 'concentric') {
        const segs = resolved.igm.layers.flatMap((l) => l.segments);
        expect(segs.length).toBe(5);
        expect(segs.every((s) => s.type === 'arc')).toBe(true);
      }
    }
    assertValidSvg(igmToSvg(generatePattern({ patternType: 'hex' }).igm));
    expect(patternGenerator.id).toBe('pattern');
  });

  it('Cycloidal Drive generates valid assembly and cut-sheet IGM with optional parts', () => {
    const defaults = getDefaultParams(cycloidalDriveGenerator.params);
    const assembly = generateCycloidalDrive(defaults);
    const assemblySvg = igmToSvg(assembly.igm);
    assertValidSvg(assemblySvg);
    expect(assembly.warnings).toBeUndefined();
    expect(assemblySvg).toContain('id="cycloid-rotor-1"');
    expect(assemblySvg).toContain('id="cycloid-ring-housing"');
    expect(assemblySvg).toContain('id="cycloid-output-disk"');
    expect(assemblySvg).toContain('id="cycloid-eccentric-cam"');
    // 10 lobes -> 11 ring pins (ring-pin-0 .. ring-pin-10)
    expect(assemblySvg).toContain('id="ring-pin-10"');
    expect(assemblySvg).not.toContain('id="ring-pin-11"');
    expect(assemblySvg).not.toContain('id="cycloid-rotor-2"');
    expect(assembly.suggestedFilename).toBe('cycloidal-drive-10to1-assembly.svg');

    const cutSheet = generateCycloidalDrive({
      ...defaults,
      layoutMode: 'cut-sheet',
      dualDisk: true,
      includeOutputDisk: false,
      includeEccentric: false,
    });
    const cutSheetSvg = igmToSvg(cutSheet.igm);
    assertValidSvg(cutSheetSvg);
    expect(cutSheetSvg).toContain('id="cycloid-rotor-1"');
    expect(cutSheetSvg).toContain('id="cycloid-rotor-2"');
    expect(cutSheetSvg).toContain('id="cycloid-ring-housing"');
    expect(cutSheetSvg).not.toContain('id="cycloid-output-disk"');
    expect(cutSheetSvg).not.toContain('id="cycloid-eccentric-cam"');
    expect(cutSheet.suggestedFilename).toBe('cycloidal-drive-10to1-cut-sheet.svg');

    const ratio12Svg = igmToSvg(generateCycloidalDrive({ reductionRatio: 12 }).igm);
    assertValidSvg(ratio12Svg);
    expect(ratio12Svg).toContain('id="ring-pin-12"');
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

    assertValidSvg(igmToSvg(result.igm));
    expect(result.warnings).toBeDefined();
    expect(result.warnings!.length).toBeGreaterThanOrEqual(4);
    expect(result.warnings!.some((w) => w.includes('cusp limit'))).toBe(true);
    expect(result.warnings!.some((w) => w.includes('Ring pins overlap'))).toBe(true);
    expect(result.warnings!.some((w) => w.includes('center bearing bore'))).toBe(true);
    expect(result.warnings!.some((w) => w.includes('eccentric cam'))).toBe(true);
  });
});
