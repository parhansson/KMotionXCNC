import { describe, expect, it } from 'vitest';
import { verifyDialectContract } from '@kmxcnc/plugin-sdk';
import {
  GRBL_CAPABILITIES,
  GRBL_FLAVOUR,
  KMOTION_CAPABILITIES,
  KMOTION_COMMENT_DIRECTIVES,
  KMOTION_FLAVOUR,
  createRs274Flavour,
  createRs274PostProcessor,
  grblDialect,
  grblPostProcessor,
  kmotionDialect,
  parseRs274CommentDirective,
} from './index';

describe('RS274 Flavour architecture (KMotion, GRBL, and custom flavours)', () => {
  it('parses KMotion comment directives (USR, CMD, BUF, MSG) case- and whitespace-insensitively', () => {
    expect(parseRs274CommentDirective('(USR, Probe Z surface)', KMOTION_COMMENT_DIRECTIVES)).toEqual({
      tag: 'USR',
      payload: 'Probe Z surface',
    });
    expect(parseRs274CommentDirective('( c m d , SetBit144 )', KMOTION_COMMENT_DIRECTIVES)).toEqual({
      tag: 'CMD',
      payload: 'SetBit144',
    });
    expect(parseRs274CommentDirective('(buf, ClearBit144)', KMOTION_COMMENT_DIRECTIVES)).toEqual({
      tag: 'BUF',
      payload: 'ClearBit144',
    });
    expect(parseRs274CommentDirective('(MSG, Change to T2)', KMOTION_COMMENT_DIRECTIVES)).toEqual({
      tag: 'MSG',
      payload: 'Change to T2',
    });
    expect(parseRs274CommentDirective('(ordinary comment)', KMOTION_COMMENT_DIRECTIVES)).toBeNull();
    // GRBL declares no KMotion directives
    expect(
      parseRs274CommentDirective('(USR, Probe Z)', GRBL_FLAVOUR.commentDirectives ?? []),
    ).toBeNull();
  });

  it('provides KMotion and GRBL flavours that both pass the PluginDialect contract suite', () => {
    expect(KMOTION_FLAVOUR.capabilities).toBe(KMOTION_CAPABILITIES);
    expect(GRBL_FLAVOUR.capabilities).toBe(GRBL_CAPABILITIES);
    expect(kmotionDialect.radiusCompStrategy?.entryStyle).toBe('emc-tangent');
    expect(grblDialect.radiusCompStrategy?.entryStyle).toBe('diagonal');
    expect(kmotionDialect.editorLanguage?.('dark')).toBeDefined();
    expect(grblDialect.editorLanguage?.('light')).toBeDefined();

    const sampleGcode = 'G21 G90 G17\nG0 X0 Y0 Z5\nG1 Z-2 F150\nG1 X40 Y0 F500\nG2 X40 Y20 I0 J10\nM30';
    const kmotionReport = verifyDialectContract(kmotionDialect, sampleGcode);
    expect(kmotionReport.passed, kmotionReport.failures.join('\n')).toBe(true);

    const grblReport = verifyDialectContract(grblDialect, sampleGcode);
    expect(grblReport.passed, grblReport.failures.join('\n')).toBe(true);
  });

  it('derives a minimal custom RS274 flavour + postprocessor with declarative header/footer', () => {
    const customSpec = {
      id: 'haas-mini',
      name: 'Haas Mini',
      extensions: ['.nc'],
      capabilities: { ...KMOTION_CAPABILITIES, maxAxes: 4 },
      radiusCompStrategy: 'fanuc' as const,
      header: ['%', 'O0001'],
      footer: ['%'],
    };
    const dialect = createRs274Flavour(customSpec);
    const post = createRs274PostProcessor(customSpec);

    const program = dialect.parseToProgram!('G21 G90\nG0 X0 Y0 Z5\nG1 X20 Y10 Z-2 F400\nM30');
    const emitted = post.generateFromProgram!(program);
    const lines = emitted.code.split('\n');
    expect(lines[0]).toBe('%');
    expect(lines[1]).toBe('O0001');
    expect(lines[lines.length - 1]).toBe('%');
    expect(grblPostProcessor.id).toBe('grbl');
  });
});
