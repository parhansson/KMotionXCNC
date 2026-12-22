import type { IgmDocument } from '@kmxcnc/igm';
import type { StockSimCollision } from '@kmxcnc/machining-geometry';

/** Stock is constant throughout G0. Seek to the preceding cut boundary for
 * rapids, and the end of the checked portion for cuts, never past the preview. */
export function collisionReview(doc: IgmDocument | null | undefined, hits: StockSimCollision[], limit: number,
  operationAtLine?: (line: number) => string | undefined) {
  const wanted = new Set(hits.map(hit => hit.moveIndex));
  const moves = new Map<number, { layer: string; cuts: number; rapid: boolean }>();
  let cuts = 0, index = 0;
  if (hits.length && doc) for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const segment of layer.segments) {
      if (segment.kind !== 'cut' && segment.kind !== 'rapid') continue;
      if (segment.kind === 'cut') cuts++;
      if (wanted.has(index)) moves.set(index, {
        layer: layer.name || layer.id, cuts, rapid: segment.kind === 'rapid',
      });
      index++;
    }
  }
  return hits.map(hit => {
    const move = moves.get(hit.moveIndex ?? -1);
    const progress = move && cuts ? Math.min(limit, move.cuts / cuts) : undefined;
    const tool = hit.toolNumber == null ? '' : `T${hit.toolNumber}`;
    const detail = hit.detail || hit.kind;
    const label = [
      move && `#${hit.moveIndex! + 1}`,
      (hit.source?.line && operationAtLine?.(hit.source.line)) || move?.layer,
      move?.rapid && !detail.startsWith('G0') && 'G0',
      tool && !detail.split(' ').includes(tool) && tool,
      detail,
      hit.source?.line != null ? `L${hit.source.line}` : hit.source?.label,
      progress != null && `${(progress * 100).toFixed(1)}%`,
    ].filter(Boolean).join(' · ');
    return { hit, progress, label };
  }).sort((a, b) => (a.hit.moveIndex ?? Infinity) - (b.hit.moveIndex ?? Infinity));
}
