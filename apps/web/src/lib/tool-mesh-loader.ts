import type { FileStorage } from '@kmxcnc/kmx-protocol';
import { load3dMeshFile, type MeshGeometryData } from '@kmxcnc/viewer-3d';
import { getLibraryToolMesh, putLibraryToolMesh } from './global-tool-library-storage';

const SUPPORTED_3D_TOOL_RE = /\.(?:wrl|vrml|stl|3mf|obj)$/i;
const MM_PER_INCH = 25.4;

const meshCache = new Map<string, MeshGeometryData>();

export function isSupportedToolMeshFile(filename: string | undefined): boolean {
  return Boolean(filename && SUPPORTED_3D_TOOL_RE.test(filename.trim()));
}

function scaleMeshGeometry(geom: MeshGeometryData, scale: number): MeshGeometryData {
  if (scale === 1) return geom;
  const positions = new Float32Array(geom.positions.length);
  for (let i = 0; i < geom.positions.length; i++) {
    positions[i] = geom.positions[i]! * scale;
  }
  return {
    positions,
    normals: new Float32Array(geom.normals),
  };
}

export async function parseToolMeshBuffer(
  buffer: ArrayBuffer,
  filename: string,
): Promise<MeshGeometryData | null> {
  if (buffer.byteLength === 0) return null;
  let geom = await load3dMeshFile(buffer, filename);
  if (geom.positions.length < 9) return null;
  // KMotionX ToolImages .wrl models are authored in inches; convert to canonical mm
  if (/\.wrl$|\.vrml$/i.test(filename)) {
    geom = scaleMeshGeometry(geom, MM_PER_INCH);
  }
  return geom;
}

/**
 * Loads a tool's 3D mesh (`.wrl`, `.stl`, `.3mf`, `.obj`) from the browser IndexedDB
 * tool library first, falling back to the machine's `FileStorage.getToolImage()`.
 */
export async function loadToolShapeFromStorage(
  storage: FileStorage,
  shapeFile: string | undefined,
): Promise<MeshGeometryData | null> {
  if (!shapeFile || !isSupportedToolMeshFile(shapeFile)) {
    return null;
  }

  const baseName = shapeFile.trim().replace(/^.*[\\/]/, '');
  const cacheKey = baseName.toLowerCase();
  const cached = meshCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  let buffer: ArrayBuffer | null = await getLibraryToolMesh(baseName);
  if (!buffer || buffer.byteLength === 0) {
    buffer = await storage.getToolImage(baseName);
  }
  if (!buffer || buffer.byteLength === 0) return null;

  const geom = await parseToolMeshBuffer(buffer, baseName);
  if (!geom) return null;

  meshCache.set(cacheKey, geom);
  return geom;
}

/**
 * Parses and stores a 3D tool mesh file directly in the browser IndexedDB tool library.
 */
export async function saveToolMeshToLibrary(
  file: File,
): Promise<{ filename: string; geometry: MeshGeometryData }> {
  const buffer = await file.arrayBuffer();
  const geometry = await parseToolMeshBuffer(buffer, file.name);
  if (!geometry) {
    throw new Error(`"${file.name}" does not contain any renderable 3D triangles.`);
  }
  await putLibraryToolMesh(file.name, buffer);
  meshCache.set(file.name.trim().toLowerCase(), geometry);
  return { filename: file.name, geometry };
}

/**
 * Lists supported 3D tool mesh files via the semantic tool-images API.
 */
export async function listToolImageFiles(storage: FileStorage): Promise<string[]> {
  try {
    const names = await storage.listToolImages();
    return names
      .filter((name) => isSupportedToolMeshFile(name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * Parses a locally selected 3D tool mesh file, uploads it via the semantic tool-images
 * API so it persists across reloads, and caches the parsed geometry.
 */
export async function uploadToolImageFile(
  storage: FileStorage,
  file: File,
): Promise<{ filename: string; geometry: MeshGeometryData }> {
  const buffer = await file.arrayBuffer();
  let geometry = await load3dMeshFile(buffer, file.name);
  if (geometry.positions.length < 9) {
    throw new Error(`"${file.name}" does not contain any renderable 3D triangles.`);
  }
  if (/\.wrl$|\.vrml$/i.test(file.name.trim())) {
    geometry = scaleMeshGeometry(geometry, MM_PER_INCH);
  }

  await storage.putToolImage(file.name, buffer);
  meshCache.set(file.name.trim().toLowerCase(), geometry);
  return { filename: file.name, geometry };
}
