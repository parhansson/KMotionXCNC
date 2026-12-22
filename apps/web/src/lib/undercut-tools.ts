import { undercutHead, type CamOperation, type IgmTool, type IgmToolType } from '@kmxcnc/igm';

/** Only promote an Auto slot on an explicit inline edit, never because a
 * newly imported project tool happens to share a temporary tool number. */
export function syncHeadAssignments(
  operations: CamOperation[], tools: readonly IgmTool[],
  resolved: Record<string, IgmTool>, editedNumber?: number,
) {
  return operations.map(op => {
    const params = op.kind === 'contour' ? op.contour : op.kind === 'pocket' ? op.pocket : undefined;
    if (!params) return op;
    const number = params.toolNumber ?? (resolved[op.id]?.number === editedNumber ? editedNumber : undefined);
    const tool = tools.find(t => t.number === number);
    if (!tool || !(isUndercut(tool.type) || isUndercut(params.toolType ?? 'flat'))) return op;
    const spec = { toolType: tool.type, toolDiameter: tool.diameter, toolNumber: tool.number };
    if (op.kind === 'pocket' && op.pocket) return { ...op, pocket: { ...op.pocket, ...spec } };
    return { ...op, contour: { ...op.contour, ...spec } };
  });
}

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
  if (next.type !== tool.type) delete next.centerCutting;
  if (isUndercut(next.type) && !isUndercut(tool.type)) {
    delete next.shapeFile;
    delete next.shapeTransform;
    next.neckDiameter = next.diameter / 2;
    next.headHeight = Math.min(next.diameter, next.length, next.holder?.stickoutMm ?? next.length) / 2;
  } else if (!isUndercut(next.type) && isUndercut(tool.type)) {
    delete next.neckDiameter;
    delete next.neckLength;
    delete next.shankDiameter;
    delete next.headHeight;
  }
  undercutHead(next);
  return next;
}
