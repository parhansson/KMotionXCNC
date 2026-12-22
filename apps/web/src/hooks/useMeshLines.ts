import { useEffect, useState } from 'react';
import type { MeshGeometryData } from '@kmxcnc/viewer-3d';

export function useMeshLines(mesh?: MeshGeometryData) {
  const [result, setResult] = useState<{ mesh: MeshGeometryData; lines?: Float32Array }>();
  useEffect(() => {
    setResult(undefined);
    if (!mesh) return;
    const worker = new Worker(new URL('./meshLines.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      setResult({ mesh, lines: data });
      worker.terminate();
    };
    worker.onerror = () => {
      setResult({ mesh });
      worker.terminate();
    };
    // Clone inputs: the default display mesh is also used by CAM.
    worker.postMessage({ positions: mesh.positions, indices: mesh.indices });
    return () => worker.terminate();
  }, [mesh]);
  return result?.mesh === mesh ? result : undefined;
}
