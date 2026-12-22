import type { IgmDocument, IgmProgram, IgmTool, PendingTool } from '@kmxcnc/igm';

/** Collect declarations and references, including unused subroutines and preselected tools. */
export function ncTools(doc: IgmDocument, program?: IgmProgram) {
  const pending = new Map<number, PendingTool>();
  const complete = new Map<number, IgmTool>();
  function add(t: PendingTool) {
    if (!Number.isSafeInteger(t.number) || t.number <= 0) return;
    pending.set(t.number, {
      number: t.number,
      ...pending.get(t.number),
      ...(t.name ? { name: t.name } : {}),
      ...(t.type ? { type: t.type } : {}),
      ...(t.diameter && Number.isFinite(t.diameter) && t.diameter > 0 ? { diameter: t.diameter } : {}),
      ...(t.length && Number.isFinite(t.length) && t.length > 0 ? { length: t.length } : {}),
    });
  }
  for (const t of [...(program?.pendingTools ?? []), ...(doc.pendingTools ?? [])]) add(t);
  for (const t of [...(program?.tools ?? []), ...(doc.tools ?? [])]) {
    add(t);
    if (pending.has(t.number) && t.diameter > 0 && t.length > 0 &&
        Number.isFinite(t.diameter) && Number.isFinite(t.length) && t.type) {
      complete.set(t.number, t);
    }
  }
  if (program) {
    for (const ops of [program.main, ...program.subroutines.map(s => s.body)]) {
      for (const op of ops) {
        if ((op.type === 'tool_change' || op.type === 'tool_select') && typeof op.tool === 'number') {
          add({ number: op.tool });
        }
      }
    }
  }
  for (const layer of doc.layers) {
    for (const seg of layer.segments) {
      if (seg.toolNumber && !pending.has(seg.toolNumber)) add({ number: seg.toolNumber });
    }
  }
  for (const number of complete.keys()) pending.delete(number);
  return {
    tools: [...complete.values()].sort((a, b) => a.number - b.number),
    pendingTools: [...pending.values()].sort((a, b) => a.number - b.number),
  };
}
