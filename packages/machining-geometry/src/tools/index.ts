export * from './sampling';
export * from './parametric';
export * from './mesh';
export * from './mesh-profile';
export * from './normalize';
export { coneRise, toolCornerRadius } from '@kmxcnc/igm';

import type { IgmTool } from '@kmxcnc/igm';

/** Explicit overrides win by tool number. Never mutate the document/tool library. */
export function simulationTools(documentTools?: readonly IgmTool[], overrides?: readonly IgmTool[], active?: IgmTool | null) {
  const toolMap = new Map<number, IgmTool>();
  for (const tool of documentTools ?? []) toolMap.set(tool.number, tool);
  for (const tool of overrides ?? []) toolMap.set(tool.number, tool);
  if (active?.holder) {
    const existing = toolMap.get(active.number);
    if (existing && !existing.holder) toolMap.set(active.number, { ...existing, holder: active.holder });
  }
  const fallbackTool: IgmTool = active ?? overrides?.[0] ?? documentTools?.[0] ??
    { number: 1, type: 'flat', diameter: 6, length: 40 };
  return { toolMap, fallbackTool };
}

/** Preview envelope in mm above the tip. STEP's stock-spanning construction
 * height is not a physical tool dimension and deliberately stays separate. */
export function toolDimensions(tool: IgmTool, profileHeight?: number) {
  const radius = Math.max(0.05, tool.diameter > 0 ? tool.diameter / 2 : 3);
  const length = Math.max(2 * radius, tool.length > 0 ? tool.length : 40);
  const cutting = profileHeight ?? tool.shapeTransform?.fluteLengthMm ?? length;
  const holder = tool.holder?.segments.length ? tool.holder : undefined;
  const stickout = Math.max(1, holder?.stickoutMm ?? Math.max(length, cutting));
  return { radius, length, stickout, fluteLength: Math.min(cutting, stickout) };
}

/** Conservative cylinder for a tapered holder section; mesh retains its taper. */
export function holderEnvelope(segment: NonNullable<IgmTool['holder']>['segments'][number]) {
  return { height: Math.max(0.5, segment.height),
    radius: Math.max(0.5, Math.max(segment.bottomDiameter, segment.topDiameter) / 2) };
}
