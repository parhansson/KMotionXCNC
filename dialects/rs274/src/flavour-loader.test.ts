import { describe, expect, it } from 'vitest';
import {
  PluginRegistry,
  compileBetweenDialects,
  parseFlavourManifest,
  verifyDialectContract,
} from '@kmxcnc/plugin-sdk';
import { rs274Plugin } from './index';

describe('Declarative *.flavour.json loader', () => {
  it('loads a valid RS274 *.flavour.json via PluginRegistry, emits header/footer, and round-trips via compileBetweenDialects', () => {
    const registry = new PluginRegistry();
    registry.register(rs274Plugin);
    expect(registry.listFlavourBases()).toContain('rs274');

    const haasJson = JSON.stringify({
      version: 1,
      base: 'rs274',
      id: 'haas-ngc',
      name: 'Haas NGC',
      badge: 'HAAS',
      extensions: ['.hnc'],
      fileExtension: '.hnc',
      capabilities: {
        maxAxes: 5,
        subroutines: false,
        cycles: ['drill', 'peck_drill'],
        arcs: { radiusFormat: true },
      },
      radiusCompStrategy: 'fanuc',
      header: ['%', '(HAAS NGC)'],
      footer: ['%'],
      commentDirectives: ['MSG'],
    });

    const plugin = registry.loadJsonFlavour(haasJson);
    expect(plugin.id).toBe('flavour:haas-ngc');

    const haasDialect = registry.getDialect('haas-ngc');
    expect(haasDialect).toBeDefined();
    expect(haasDialect?.capabilities?.maxAxes).toBe(5);
    expect(haasDialect?.capabilities?.subroutines).toBe(false);
    expect(haasDialect?.capabilities?.arcs?.fullCircle).toBe(true); // inherited from base
    expect(haasDialect?.radiusCompStrategy?.entryStyle).toBe('diagonal');
    expect(registry.detectDialect('part.hnc')?.id).toBe('haas-ngc');

    const haasPost = registry.getPostProcessors().find((p) => p.id === 'haas-ngc');
    expect(haasPost).toBeDefined();
    expect(haasPost?.fileExtension).toBe('.hnc');

    const sampleGcode = 'G21 G90 G17\nG0 X0 Y0 Z5\nG1 Z-2 F150\nG1 X30 Y0 F500\nG2 X30 Y20 I0 J10\nM30';
    const contract = verifyDialectContract(haasDialect!, sampleGcode);
    expect(contract.passed, contract.failures.join('\n')).toBe(true);

    const converted = compileBetweenDialects({
      source: sampleGcode,
      fromDialect: 'gcode',
      toDialect: 'haas-ngc',
      pluginRegistry: registry,
    });
    const lines = converted.code.split('\n');
    expect(lines[0]).toBe('%');
    expect(lines[1]).toBe('(HAAS NGC)');
    expect(lines[lines.length - 1]).toBe('%');
  });

  it('rejects malformed JSON, unsupported schema versions, invalid IDs, and unknown flavour bases', () => {
    const registry = new PluginRegistry();
    registry.register(rs274Plugin);

    expect(() => parseFlavourManifest('{not valid json')).toThrow(/Invalid flavour JSON/);
    expect(() =>
      parseFlavourManifest({ version: 2, base: 'rs274', id: 'bad', name: 'Bad' }),
    ).toThrow(/Invalid flavour manifest/);
    expect(() =>
      parseFlavourManifest({ version: 1, base: 'rs274', id: 'bad id!', name: 'Bad' }),
    ).toThrow(/Invalid flavour manifest/);
    expect(() =>
      registry.loadJsonFlavour({
        version: 1,
        base: 'unknown-family',
        id: 'my-flavour',
        name: 'My Flavour',
      }),
    ).toThrow(/Unknown flavour base "unknown-family"/);
  });
});
