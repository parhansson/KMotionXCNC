import { undercutHead, type IgmTool, type IgmToolType } from '@kmxcnc/igm';

export function isUndercut(type: IgmToolType) {
  return type === 'tslot' || type === 'dovetail';
}

export const undercutOptions = [
  { value: 'tslot', label: 'T-slot' },
  { value: 'dovetail', label: 'Dovetail' },
] as const;

/** Initialise only on explicit type changes. Never guess dimensions on import. */
export function editLibraryTool(tool: IgmTool, patch: Partial<IgmTool>): IgmTool {
  const next = { ...tool, ...patch };
  if (isUndercut(next.type) && !isUndercut(tool.type)) {
    delete next.shapeFile;
    delete next.shapeTransform;
    next.neckDiameter = next.diameter / 2;
    next.headHeight = Math.min(next.diameter, next.length, next.holder?.stickoutMm ?? next.length) / 2;
  } else if (!isUndercut(next.type) && isUndercut(tool.type)) {
    delete next.neckDiameter;
    delete next.headHeight;
  }
  undercutHead(next);
  return next;
}
