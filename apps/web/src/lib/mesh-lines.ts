import type { MeshGeometryData } from '@kmxcnc/viewer-3d';

/** Diagnostic view only. Unlike CAD edges, include every triangle side. */
export function meshLines({ positions, indices }: Pick<MeshGeometryData, 'positions' | 'indices'>) {
  const count = indices?.length ?? positions.length / 3;
  const lines = new Float32Array(count * 6);
  for (let i = 0; i < count; i++) {
    const next = i % 3 === 2 ? i - 2 : i + 1;
    const a = (indices?.[i] ?? i) * 3;
    const b = (indices?.[next] ?? next) * 3;
    for (let j = 0; j < 3; j++) {
      lines[i * 6 + j] = positions[a + j]!;
      lines[i * 6 + 3 + j] = positions[b + j]!;
    }
  }
  return lines;
}
