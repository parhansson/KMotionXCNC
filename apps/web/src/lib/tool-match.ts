import type { IgmTool } from '@kmxcnc/igm';

/**
 * When a user edits an operation's diameter (or cutter shape), keeps the current `toolNumber`
 * only if it still matches the tool table entry. Otherwise auto-matches an existing tool in
 * `toolTable` with the same diameter (±0.05 mm) and compatible type, or detaches to `undefined`
 * (`Auto`) so `cam-compiler` allocates a conflict-free `T#` on the fly.
 */
export function resolveToolNumberForSpec(
  currentToolNum: number | undefined,
  diameter: number,
  preferredType: IgmTool['type'] | undefined,
  toolTable: readonly IgmTool[],
): number | undefined {
  const matchesTool = (t: IgmTool): boolean => {
    if (Math.abs(t.diameter - diameter) > 0.05) return false;
    if (preferredType && t.type !== preferredType) return false;
    return true;
  };

  if (currentToolNum !== undefined) {
    const current = toolTable.find((t) => t.number === currentToolNum);
    if (current && matchesTool(current)) {
      return currentToolNum;
    }
  }

  const exact = toolTable.find(matchesTool);
  if (exact) return exact.number;

  // Fallback: match by diameter alone if no exact type match exists
  if (preferredType) {
    const diaOnly = toolTable.find((t) => Math.abs(t.diameter - diameter) <= 0.05);
    if (diaOnly && (diaOnly.type === 'flat' || preferredType === 'flat')) {
      return diaOnly.number;
    }
  }

  return undefined;
}
