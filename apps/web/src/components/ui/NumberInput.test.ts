import { describe, expect, it } from 'vitest';
import { clampNumberValue, formatNumberDraft, parseNumberDraft } from './NumberInput';

describe('NumberInput parsing & clamping helpers', () => {
  it('treats empty and partial negative/decimal drafts as non-committing intermediate states', () => {
    expect(parseNumberDraft('')).toEqual({ valid: false, empty: true });
    expect(parseNumberDraft('   ')).toEqual({ valid: false, empty: true });
    expect(parseNumberDraft('-')).toEqual({ valid: false, empty: false });
    expect(parseNumberDraft('.')).toEqual({ valid: false, empty: false });
    expect(parseNumberDraft('-.')).toEqual({ valid: false, empty: false });
  });

  it('parses valid integers, negatives, decimals, and Swedish comma decimals', () => {
    expect(parseNumberDraft('-12.5')).toEqual({ valid: true, value: -12.5, intermediate: false });
    expect(parseNumberDraft('-12,5')).toEqual({ valid: true, value: -12.5, intermediate: false });
    expect(parseNumberDraft('0')).toEqual({ valid: true, value: 0, intermediate: false });
    expect(parseNumberDraft('12.')).toEqual({ valid: true, value: 12, intermediate: true });
    expect(parseNumberDraft('12.0')).toEqual({ valid: true, value: 12, intermediate: true });
  });

  it('clamps min/max, rounds integers, and normalizes -0', () => {
    expect(clampNumberValue(-5, 0.1, 100)).toBe(0.1);
    expect(clampNumberValue(150, 0.1, 100)).toBe(100);
    expect(clampNumberValue(3.7, 1, 10, true)).toBe(4);
    expect(Object.is(clampNumberValue(-0), 0)).toBe(true);
    expect(formatNumberDraft(-0)).toBe('0');
    expect(formatNumberDraft(undefined)).toBe('');
  });
});
