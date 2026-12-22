import type { BRepEdgeData } from '@kmxcnc/plugin-sdk';
import type { ViewerReferenceModelOptions } from '@kmxcnc/viewer-3d';

/** Shared selection policy: a selected face owns its whole perimeter, including
 * tangent boundaries that are otherwise hidden. Never draw a shared line twice. */
export function cadEdgeLines(edges: BRepEdgeData, face: number | null, showEdges: boolean, includeTangent = false):
  ViewerReferenceModelOptions['edgeLines'] {
  if (!showEdges && face === null) return;
  const { kinds, segmentOffsets, faceOffsets, faceIds, positions } = edges;
  const groups = new Uint8Array(kinds.length);
  let normalSize = 0, selectedSize = 0;
  for (let i = 0; i < kinds.length; i++) {
    const size = 6 * (segmentOffsets[i + 1]! - segmentOffsets[i]!);
    if (face !== null) {
      for (let k = faceOffsets[i]!; k < faceOffsets[i + 1]!; k++) {
        if (faceIds[k] === face) {
          groups[i] = 2;
          selectedSize += size;
          break;
        }
      }
    }
    if (!groups[i] && showEdges && (includeTangent || kinds[i] !== 3)) {
      groups[i] = 1;
      normalSize += size;
    }
  }
  if (!normalSize && !selectedSize) return;
  const selected = new Float32Array(selectedSize);
  if (normalSize === positions.length) return { normal: positions, selected };
  const normal = new Float32Array(normalSize);
  let n = 0, s = 0;
  for (let i = 0; i < kinds.length; i++) {
    if (!groups[i]) continue;
    const lines = positions.subarray(6 * segmentOffsets[i]!, 6 * segmentOffsets[i + 1]!);
    if (groups[i] === 2) {
      selected.set(lines, s);
      s += lines.length;
    } else {
      normal.set(lines, n);
      n += lines.length;
    }
  }
  return { normal, selected };
}
