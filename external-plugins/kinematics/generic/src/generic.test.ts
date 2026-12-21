import { expect, it } from 'vitest';
import createPlugin from './index';

const models = createPlugin().kinematicsModels!;
const position = { x: 10, y: 20, z: -5, a: 30, b: 60, c: 90 };

it.each([
  ['table-ac', [0.5, 0, Math.sqrt(3) / 2]],
  ['table-ab', [-0.75, 0.5, Math.sqrt(3) / 4]],
  ['table-bc', [0, Math.sqrt(3) / 2, 0.5]],
  ['head-ab', [Math.sqrt(3) / 2, -0.25, Math.sqrt(3) / 4]],
  ['head-cb', [0, Math.sqrt(3) / 2, 0.5]],
] as const)('uses the declared joint order for %s', (id, expected) => {
  const { axis } = models.find(m => m.id === id)!.getToolPose(position, {});
  [axis.x, axis.y, axis.z].forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, 10));
});

it('declares programmed axes rather than counting physical joints', () => {
  expect(models).toHaveLength(16);
  for (const model of models) {
    const { capabilities: caps } = model;
    expect(caps.axes.length).toBe(caps.simultaneousAxes);
    expect(!!model.getLinkSegments).toBe(caps.links);
    const { tip, axis } = model.getToolPose(position, {});
    expect(tip).toEqual({ x: 10, y: 20, z: -5 });
    expect(Math.hypot(axis.x, axis.y, axis.z)).toBeCloseTo(1, 12);
  }
});

it('separates table motion from tool orientation for C-only rotation', () => {
  const c = models.find(m => m.id === 'table-c')!;
  expect(c.getToolPose(position, {})).toMatchObject({
    axis: { z: 1 }, tableRotationDeg: { x: 0, y: 0, z: 90 },
  });
});

it('distinguishes head and table rotation in a hybrid', () => {
  const hybrid = models.find(m => m.id === 'table-a-head-b')!;
  expect(hybrid.capabilities.axes.slice(3).map(a => a.target)).toEqual(['table', 'head']);
  const pose = hybrid.getToolPose(position, {});
  expect(pose.axis.y).toBeCloseTo(0.25);
  expect(pose.tableRotationDeg).toEqual({ x: 30, y: 0, z: 0 });
});
