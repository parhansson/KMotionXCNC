import { expect, it } from 'vitest';
import { assignDefinition, definitionOf, mismatches } from './library-target';

it('copies geometry without machine identity, offsets, wear or shared nested data', () => {
  const tool = { number: 3, type: 'flat' as const, length: 40, diameter: 6, id: 8,
    xOffset: 12, feedTime: 9, definedInProgram: true, shapeTransform: { axis: 'Z' as const } };
  const def = definitionOf(tool);
  expect(def).toEqual({ type: 'flat', length: 40, diameter: 6, shapeTransform: { axis: 'Z' } });
  const assigned = assignDefinition(7, def);
  expect(assigned.number).toBe(7);
  expect(assigned.shapeTransform).not.toBe(def.shapeTransform);
  expect(mismatches({ number: 7 }, def)).toEqual([]);
  expect(mismatches({ number: 7, diameter: 8 }, def)).toEqual(['diameter']);
  expect(() => assignDefinition(0, def)).toThrow();
});
