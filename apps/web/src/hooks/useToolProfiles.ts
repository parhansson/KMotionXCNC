import { useEffect, useMemo, useRef, useState } from 'react';
import type { IgmDocument, IgmTool } from '@kmxcnc/igm';
import {
  buildRevolvedProfileMesh,
  extractRadialToolProfile,
  normalizeToolMesh,
  type MeshGeometryData,
  type RadialToolProfile,
} from '@kmxcnc/viewer-3d';
import { loadToolShapeFromStorage } from '../lib/tool-mesh-loader';

export interface LoadedToolShapeEntry {
  mesh: MeshGeometryData;
  profile: RadialToolProfile;
  revolved: MeshGeometryData;
}

export interface UseToolProfilesOptions {
  storage: Parameters<typeof loadToolShapeFromStorage>[0];
  igm: IgmDocument | null;
  activeTool: IgmTool | null;
  activeToolMesh: MeshGeometryData | null;
  displayedTool: IgmTool | null;
  cutSimEnabled: boolean;
}

/**
 * Headless React hook that loads, caches, normalizes, and revolves custom 3D tool shapes
 * for both the 3D viewer and Cut Sim engines.
 */
export function useToolProfiles({
  storage,
  igm,
  activeTool,
  activeToolMesh,
  displayedTool,
  cutSimEnabled,
}: UseToolProfilesOptions) {
  const rawToolMeshCacheRef = useRef<Map<string, MeshGeometryData | null>>(new Map());
  const [rawToolMeshesByFile, setRawToolMeshesByFile] = useState<
    Record<string, MeshGeometryData>
  >({});

  const toolShapeFilesKey = useMemo(() => {
    const files = new Set<string>();
    for (const t of igm?.tools ?? []) {
      if (t.type !== 'custom') continue;
      const sf = t.shapeFile?.trim();
      if (sf) files.add(sf);
    }
    if (activeTool?.type === 'custom' && activeTool.shapeFile?.trim()) {
      files.add(activeTool.shapeFile.trim());
    }
    return Array.from(files).sort().join('|');
  }, [igm?.tools, activeTool?.type, activeTool?.shapeFile]);

  useEffect(() => {
    if (!toolShapeFilesKey) {
      setRawToolMeshesByFile({});
      return;
    }
    let cancelled = false;
    const files = toolShapeFilesKey.split('|');
    void Promise.all(
      files.map(async (shapeFile) => {
        const cache = rawToolMeshCacheRef.current;
        if (!cache.has(shapeFile)) {
          try {
            const mesh = await loadToolShapeFromStorage(storage, shapeFile);
            cache.set(shapeFile, mesh);
          } catch {
            cache.set(shapeFile, null);
          }
        }
        return { shapeFile, mesh: cache.get(shapeFile) ?? null };
      }),
    ).then((results) => {
      if (cancelled) return;
      const next: Record<string, MeshGeometryData> = {};
      for (const { shapeFile, mesh } of results) {
        if (mesh) next[shapeFile] = mesh;
      }
      setRawToolMeshesByFile(next);
    });
    return () => {
      cancelled = true;
    };
  }, [storage, toolShapeFilesKey]);

  const loadedToolShapes = useMemo(() => {
    const next: Record<number, LoadedToolShapeEntry> = {};
    const allTools: IgmTool[] = [...(igm?.tools ?? [])];
    if (activeTool && !allTools.some((t) => t.number === activeTool.number)) {
      allTools.push(activeTool);
    }
    for (const tool of allTools) {
      if (tool.type !== 'custom') continue;
      const sf = tool.shapeFile?.trim();
      const raw = sf ? rawToolMeshesByFile[sf] : undefined;
      if (!raw) continue;
      const norm = normalizeToolMesh(raw, tool);
      const profile = extractRadialToolProfile(norm.mesh, 96, {
        assumeCentered: true,
        maxHeightMm: tool.shapeTransform?.fluteLengthMm,
      });
      if (!profile) continue;
      const revolved = buildRevolvedProfileMesh(profile) ?? norm.mesh;
      next[tool.number] = { mesh: norm.mesh, profile, revolved };
    }
    return next;
  }, [igm?.tools, activeTool, rawToolMeshesByFile]);

  const normalizedPassedActiveMesh = useMemo(
    () =>
      activeTool?.type === 'custom' && activeToolMesh
        ? normalizeToolMesh(activeToolMesh, activeTool).mesh
        : null,
    [activeToolMesh, activeTool],
  );

  const activeToolProfile = useMemo(() => {
    if (activeTool && loadedToolShapes[activeTool.number]) {
      return loadedToolShapes[activeTool.number]!.profile;
    }
    return normalizedPassedActiveMesh
      ? extractRadialToolProfile(normalizedPassedActiveMesh, 96, {
          assumeCentered: true,
          maxHeightMm: activeTool?.shapeTransform?.fluteLengthMm,
        })
      : null;
  }, [activeTool, normalizedPassedActiveMesh, loadedToolShapes]);

  const displayedToolMesh = useMemo(() => {
    const loaded = displayedTool ? loadedToolShapes[displayedTool.number] : undefined;
    const isSameAsActiveProp =
      displayedTool !== null && activeTool !== null && displayedTool.number === activeTool.number;
    if (cutSimEnabled) {
      if (loaded) return loaded.revolved;
      if (isSameAsActiveProp && activeToolProfile) {
        return buildRevolvedProfileMesh(activeToolProfile) ?? normalizedPassedActiveMesh;
      }
      return null;
    }
    return loaded?.mesh ?? (isSameAsActiveProp ? normalizedPassedActiveMesh : null);
  }, [
    displayedTool,
    activeTool,
    normalizedPassedActiveMesh,
    activeToolProfile,
    cutSimEnabled,
    loadedToolShapes,
  ]);

  const allToolProfiles = useMemo(() => {
    const map: Record<number, RadialToolProfile> = {};
    for (const [k, v] of Object.entries(loadedToolShapes)) {
      map[Number(k)] = v.profile;
    }
    if (activeTool && activeToolProfile && !map[activeTool.number]) {
      map[activeTool.number] = activeToolProfile;
    }
    return Object.keys(map).length > 0 ? map : undefined;
  }, [loadedToolShapes, activeTool, activeToolProfile]);

  return {
    activeToolProfile,
    displayedToolMesh,
    allToolProfiles,
  };
}
