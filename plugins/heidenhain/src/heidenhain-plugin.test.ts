import { describe, expect, it } from 'vitest';
import { PluginRegistry } from '@kmxcnc/plugin-sdk';
import {
  applyRadiusCompensation,
  hasRadiusCompensation,
  parseSvgToIgm,
} from '@kmxcnc/cam-engine';
import {
  heidenhainDialect,
  heidenhainPlugin,
  heidenhainPostProcessor,
  parseHeidenhainToIgm,
} from './index.js';

describe('@kmxcnc/plugin-heidenhain', () => {
  it('registers dialect and postprocessor via PluginRegistry', () => {
    const registry = new PluginRegistry();
    registry.register(heidenhainPlugin);

    expect(registry.getDialects()).toHaveLength(1);
    expect(registry.getDialect('heidenhain')?.badge).toBe('KLARTEXT .H');
    expect(registry.detectDialect('gcode/bracket.h')?.id).toBe('heidenhain');
    expect(registry.detectDialect('gcode/BRACKET.H')?.id).toBe('heidenhain');
    expect(registry.detectDialect('gcode/bracket.ngc')).toBeUndefined();

    const posts = registry.getPostProcessors();
    expect(posts).toHaveLength(1);
    expect(posts[0]?.id).toBe('heidenhain');
    expect(posts[0]?.fileExtension).toBe('.h');
    expect(typeof posts[0]?.process).toBe('function');
  });

  it('parses Klartext to IGM and compiles to RS274 via the generic PluginDialect contract', () => {
    const src = [
      '0 BEGIN PGM DEMO MM',
      '1 BLK FORM 0.1 Z X+0 Y+0 Z-10',
      '2 BLK FORM 0.2 X+50 Y+50 Z+0',
      '3 TOOL CALL 1 Z S3000',
      '4 L X+0 Y+0 Z+5 R0 FMAX',
      '5 L Z-2 R0 F200',
      '6 L X+40 Y+0 R0 F500',
      '7 END PGM DEMO MM',
    ].join('\n');

    const parsed = heidenhainDialect.parseToIgm(src);
    expect(parsed.document.layers.length).toBeGreaterThan(0);
    expect(parsed.stockBounds?.max.x).toBe(50);

    const compiled = heidenhainDialect.compileToRs274(src, 'structured');
    expect(compiled.usedMode).toBe('structured');
    expect(compiled.gcode).toContain('T1 M6');
    expect(compiled.gcode).toContain('G1 X40 Y0');
    expect(Object.keys(compiled.lineMap).length).toBeGreaterThan(0);
  });

  it('post-processes an SVG IGM document into Klartext .h via PluginPostProcessor', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="40mm" height="40mm">
      <circle cx="20" cy="20" r="10" />
    </svg>`;
    const igm = parseSvgToIgm(svg);
    const klartext = heidenhainPostProcessor.process(igm, { feedRate: 500, safeZ: 5, cutZ: -1 });
    expect(klartext).toContain('0 BEGIN PGM');
    expect(klartext).toContain('CC X');
    expect(klartext).toContain('END PGM');
  });

  it('applies 2D cutter radius compensation to Heidenhain RL/RR arcs and warns on inner-arc gouge', () => {
    const klartext = [
      '0 BEGIN PGM CIRCLE MM',
      '1 TOOL CALL 1 Z S6000',
      '2 CC X0 Y0',
      '3 L X20 Y0 RL F400',
      '4 C X20 Y0 DR+ RL',
      '5 L X0 Y0 R0',
      '6 END PGM CIRCLE MM',
    ].join('\n');

    const raw = parseHeidenhainToIgm(klartext, { toolDiameter: 10 }).document;
    expect(hasRadiusCompensation(raw)).toBe(true);

    const res = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 10, length: 40 }],
    });
    expect(res.compensated).toBe(true);
    expect(res.warnings).toHaveLength(0);

    const compArc = res.document.layers[0]!.segments.find((s) => s.type === 'arc');
    expect(compArc).toBeDefined();
    if (compArc && compArc.type === 'arc') {
      const rOff = Math.hypot(compArc.start.x - compArc.center.x, compArc.start.y - compArc.center.y);
      expect(rOff).toBeCloseTo(15, 2);
    }

    const gougeRes = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 50, length: 40 }],
    });
    expect(gougeRes.warnings.length).toBeGreaterThan(0);
    expect(gougeRes.warnings[0]).toMatch(/exceeds inner arc radius/i);
  });

  it('inserts BLK FORM stock headers via applyStockToSource and provides editorLanguage', () => {
    const src = '0 BEGIN PGM TEST MM\n1 L X+10 Y+10 R0 FMAX\n2 END PGM TEST MM';
    const updated = heidenhainDialect.applyStockToSource?.(src, {
      type: 'box',
      min: { x: 0, y: 0, z: -15 },
      max: { x: 100, y: 60, z: 0 },
    });
    expect(updated).toContain('1 BLK FORM 0.1 Z X+0 Y+0 Z-15');
    expect(updated).toContain('2 BLK FORM 0.2 X+100 Y+60 Z+0');
    expect(heidenhainDialect.editorLanguage?.('dark')).toBeDefined();
  });
});
