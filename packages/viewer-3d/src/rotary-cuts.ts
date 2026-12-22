import type { IgmDocument } from '@kmxcnc/igm';

/** Check both endpoints: a held tilt or a whole turn still needs a rotary model. */
export function rotaryCutAxes(doc: IgmDocument): string[] {
  const used = new Set<string>();
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (seg.kind !== 'cut') continue;
      for (const axis of ['a', 'b', 'c'] as const) {
        if ((seg.start[axis] ?? 0) !== 0 || (seg.end[axis] ?? 0) !== 0) used.add(axis);
      }
      if (used.size === 3) return [...used];
    }
  }
  return [...used];
}

export function rotaryModelError(used: readonly string[], axes: readonly { name: string; kind: string }[] = []) {
  const missing = used.filter(name => !axes.some(a => a.name === name && a.kind === 'rotary'));
  if (missing.length) return `Select a model supporting rotary ${missing.join(', ').toUpperCase()}.`;
}
