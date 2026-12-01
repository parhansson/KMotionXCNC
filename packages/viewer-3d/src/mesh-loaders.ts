import { BackSide, BufferGeometry, Mesh, type Material, type Object3D } from 'three';
import type { MeshGeometryData } from './types';

function isVrmlBackgroundMesh(obj: Mesh): boolean {
  if (obj.geometry.type !== 'SphereGeometry') return false;
  const mat = Array.isArray(obj.material) ? obj.material[0] : (obj.material as Material | undefined);
  if (!mat) return false;
  return mat.side === BackSide && mat.depthWrite === false;
}

function normalizeToNonIndexed(geometry: BufferGeometry, applyMatrix?: Mesh['matrixWorld']): BufferGeometry {
  const cloned = geometry.index ? geometry.toNonIndexed() : geometry.clone();
  if (applyMatrix) {
    cloned.applyMatrix4(applyMatrix);
  }
  if (!cloned.getAttribute('normal')) {
    cloned.computeVertexNormals();
  }
  return cloned;
}

function mergeBufferGeometries(geometries: BufferGeometry[]): MeshGeometryData {
  let totalFloats = 0;
  for (const g of geometries) {
    const pos = g.getAttribute('position');
    if (pos) {
      totalFloats += pos.count * 3;
    }
  }

  const positions = new Float32Array(totalFloats);
  const normals = new Float32Array(totalFloats);

  let offset = 0;
  for (const g of geometries) {
    const pos = g.getAttribute('position');
    if (!pos) continue;
    let norm = g.getAttribute('normal');
    if (!norm) {
      g.computeVertexNormals();
      norm = g.getAttribute('normal');
    }

    const count = pos.count;
    for (let i = 0; i < count; i++) {
      positions[offset] = pos.getX(i);
      positions[offset + 1] = pos.getY(i);
      positions[offset + 2] = pos.getZ(i);

      if (norm) {
        normals[offset] = norm.getX(i);
        normals[offset + 1] = norm.getY(i);
        normals[offset + 2] = norm.getZ(i);
      } else {
        normals[offset] = 0;
        normals[offset + 1] = 0;
        normals[offset + 2] = 1;
      }
      offset += 3;
    }
  }

  return { positions, normals };
}

function extractMeshesFromObject(root: Object3D, skipVrmlBackground = false): MeshGeometryData {
  root.updateMatrixWorld(true);
  const geometries: BufferGeometry[] = [];
  root.traverse((obj) => {
    if (obj instanceof Mesh && obj.geometry instanceof BufferGeometry) {
      if (skipVrmlBackground && isVrmlBackgroundMesh(obj)) {
        return;
      }
      geometries.push(normalizeToNonIndexed(obj.geometry, obj.matrixWorld));
    }
  });

  try {
    return mergeBufferGeometries(geometries);
  } finally {
    for (const g of geometries) {
      g.dispose();
    }
  }
}

function getFileExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

/**
 * Lazy-loads Three.js mesh loaders by file extension (`.stl`, `.3mf`, `.wrl`/`.vrml`, `.obj`)
 * and merges all child Mesh geometries into a single non-indexed `MeshGeometryData`
 * with computed vertex normals.
 */
export async function load3dMeshFile(
  buffer: ArrayBuffer,
  filename: string,
): Promise<MeshGeometryData> {
  const ext = getFileExtension(filename);

  switch (ext) {
    case 'stl': {
      const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js');
      const loader = new STLLoader();
      const raw = loader.parse(buffer);
      const normalized = normalizeToNonIndexed(raw);
      raw.dispose();
      try {
        return mergeBufferGeometries([normalized]);
      } finally {
        normalized.dispose();
      }
    }

    case '3mf': {
      const { ThreeMFLoader } = await import('three/examples/jsm/loaders/3MFLoader.js');
      const loader = new ThreeMFLoader();
      const group = loader.parse(buffer);
      return extractMeshesFromObject(group);
    }

    case 'wrl':
    case 'vrml': {
      const { VRMLLoader } = await import('three/examples/jsm/loaders/VRMLLoader.js');
      const loader = new VRMLLoader();
      const text = new TextDecoder('utf-8').decode(buffer);
      const scene = loader.parse(text, '');
      return extractMeshesFromObject(scene, true);
    }

    case 'obj': {
      const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js');
      const loader = new OBJLoader();
      const text = new TextDecoder('utf-8').decode(buffer);
      const group = loader.parse(text);
      return extractMeshesFromObject(group);
    }

    default:
      throw new Error(
        `Unsupported 3D mesh format ".${ext || 'unknown'}". Supported formats: .stl, .3mf, .wrl, .obj`,
      );
  }
}
