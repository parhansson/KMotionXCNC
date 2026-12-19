import { useCallback, useState } from 'react';
import type React from 'react';
import type { CadKernelService, PluginRegistry } from '@kmxcnc/plugin-sdk';
import { load3dMeshFile, type MeshGeometryData } from '@kmxcnc/viewer-3d';

export interface Loaded3dModel {
  filename: string;
  geometry: MeshGeometryData;
}

export interface Use3dModelLoaderOptions {
  enabled: boolean;
  pluginRegistry: PluginRegistry;
}

const SUPPORTED_3D_FILE_RE = /\.(step|stp|stl|3mf|wrl|vrml|obj)$/i;

/**
 * Headless React hook managing 3D reference model loading (`.step`/`.stp` via `cad-kernel`
 * and `.stl`/`.3mf`/`.wrl`/`.obj` via `@kmxcnc/viewer-3d`) plus viewport drag-and-drop.
 */
export function use3dModelLoader({ enabled, pluginRegistry }: Use3dModelLoaderOptions) {
  const [loadedModel, setLoadedModel] = useState<Loaded3dModel | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [isDragOverModel, setIsDragOverModel] = useState(false);

  const loadModelFromFile = useCallback(
    async (file: File) => {
      try {
        setModelError(null);
        const buffer = await file.arrayBuffer();
        if (/\.(step|stp)$/i.test(file.name)) {
          const kernel = await pluginRegistry.loadService<CadKernelService>('cad-kernel');
          if (!kernel) {
            throw new Error(
              'STEP support requires the OpenCASCADE B-Rep Kernel plugin ("cad-kernel" service).',
            );
          }
          const imported = await kernel.importStep(buffer, {
            linearDeflectionMm: 0.1,
          });
          kernel.disposeSolid(imported.solidId);
          setLoadedModel({ filename: file.name, geometry: imported.mesh });
        } else {
          const geometry = await load3dMeshFile(buffer, file.name);
          setLoadedModel({ filename: file.name, geometry });
        }
      } catch (err) {
        setModelError(err instanceof Error ? err.message : 'Failed to load 3D model');
      }
    },
    [pluginRegistry],
  );

  const handleFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      await loadModelFromFile(file);
    },
    [loadModelFromFile],
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!enabled) return;
      if (e.dataTransfer.types.includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setIsDragOverModel((prev) => (prev ? prev : true));
      }
    },
    [enabled],
  );

  const handleDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDragOverModel(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      setIsDragOverModel(false);
      if (!enabled) return;
      const files = Array.from(e.dataTransfer.files ?? []);
      const meshFile = files.find((f) => SUPPORTED_3D_FILE_RE.test(f.name));
      if (!meshFile) return;
      e.preventDefault();
      void loadModelFromFile(meshFile);
    },
    [enabled, loadModelFromFile],
  );

  const clearLoadedModel = useCallback(() => {
    setLoadedModel(null);
    setModelError(null);
  }, []);

  const clearModelError = useCallback(() => {
    setModelError(null);
  }, []);

  return {
    loadedModel,
    modelError,
    isDragOverModel,
    loadModelFromFile,
    handleFileInputChange,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    clearLoadedModel,
    clearModelError,
  };
}
