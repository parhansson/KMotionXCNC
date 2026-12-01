import type { FileStorage } from '@kmxcnc/kmx-protocol';
import { load3dMeshFile, type MeshGeometryData } from '@kmxcnc/viewer-3d';

export const TOOL_IMAGES_DIR = 'data/ToolImages';
const SUPPORTED_3D_TOOL_RE = /\.(?:wrl|vrml|stl|3mf|obj)$/i;
const MM_PER_INCH = 25.4;

const meshCache = new Map<string, MeshGeometryData>();

export function isSupportedToolMeshFile(filename: string | undefined): boolean {
  return Boolean(filename && SUPPORTED_3D_TOOL_RE.test(filename.trim()));
}

export function resolveToolImagePath(shapeFile: string): string {
  const clean = shapeFile.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return '';
  if (clean.includes('/')) {
    return clean;
  }
  return `${TOOL_IMAGES_DIR}/${clean}`;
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

/**
 * Loads a tool's 3D mesh (`.wrl`, `.stl`, `.3mf`, `.obj`) from `data/ToolImages/<shapeFile>`
 * via `FileStorage`, caching the parsed `MeshGeometryData`.
 *
 * KMotionX `ToolImages` VRML/OBJ models are authored in inches, so `.wrl`/`.vrml`
 * files loaded from `ToolImages` are scaled to canonical mm (`* 25.4`).
 */
export async function loadToolShapeFromStorage(
  storage: FileStorage,
  shapeFile: string | undefined,
): Promise<MeshGeometryData | null> {
  if (!shapeFile || !isSupportedToolMeshFile(shapeFile)) {
    return null;
  }

  const primaryPath = resolveToolImagePath(shapeFile);
  const cached = meshCache.get(primaryPath);
  if (cached) {
    return cached;
  }

  const candidates = primaryPath.startsWith(`${TOOL_IMAGES_DIR}/`)
    ? [primaryPath, `data/${shapeFile.trim()}`]
    : [primaryPath];

  let lastErr: unknown = null;
  for (const candidate of candidates) {
    try {
      const buffer = await storage.readBinary(candidate);
      if (buffer.byteLength === 0) continue;
      let geom = await load3dMeshFile(buffer, shapeFile);
      if (geom.positions.length < 9) continue;

      // KMotionX ToolImages .wrl models are authored in inches; convert to canonical mm
      if (/\.wrl$|\.vrml$/i.test(shapeFile.trim())) {
        geom = scaleMeshGeometry(geom, MM_PER_INCH);
      }

      meshCache.set(primaryPath, geom);
      return geom;
    } catch (err) {
      lastErr = err;
    }
  }

  if (lastErr) {
    throw lastErr;
  }
  return null;
}

/**
 * Lists supported 3D tool mesh files in `data/ToolImages`.
 */
export async function listToolImageFiles(storage: FileStorage): Promise<string[]> {
  try {
    const listing = await storage.listDir(TOOL_IMAGES_DIR);
    return listing.files
      .filter((f) => !f.isDirectory && isSupportedToolMeshFile(f.name))
      .map((f) => f.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * Parses a locally selected 3D tool mesh file, uploads it to `data/ToolImages/<name>`
 * so it persists across reloads, and caches the parsed geometry.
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

  const targetPath = resolveToolImagePath(file.name);
  await storage.uploadFile(targetPath, buffer);
  meshCache.set(targetPath, geometry);
  return { filename: file.name, geometry };
}
