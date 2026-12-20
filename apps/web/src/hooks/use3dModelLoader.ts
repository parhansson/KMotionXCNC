import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import type { IgmSegment, IgmStock, Vec3 } from '@kmxcnc/igm';
import type { BRepFaceInfo, CadKernelService, PluginRegistry } from '@kmxcnc/plugin-sdk';
import { computeMeshBounds, load3dMeshFile, type MeshGeometryData } from '@kmxcnc/viewer-3d';
import {
  IDENTITY_MODEL_TRANSFORM,
  applyDatumPreset,
  applyRotationAroundBounds,
  computeTransformedMeshBounds,
  isIdentityTransform,
  rotationAlignVectorToPlusZ,
  rotationMatrixAxisDeg,
  transformBRepFaces,
  transformIgmSegments,
  transformMeshGeometry,
  type ModelDatumPreset,
  type ModelRigidTransform,
} from '../lib/model-setup-transform';
import { findMatchingCylinderHoles } from '../lib/step-to-cam';

export interface Loaded3dModel {
  filename: string;
  geometry: MeshGeometryData;
  bounds: { min: Vec3; max: Vec3 } | null;
  /** Optional B-Rep face metadata populated when importing `.step` / `.stp`. */
  faces?: BRepFaceInfo[];
  /** Optional live `cad-kernel` solid handle (disposed on replace/clear/unmount). */
  solidId?: string;
}

export interface Use3dModelLoaderOptions {
  enabled: boolean;
  pluginRegistry: PluginRegistry;
}

const SUPPORTED_3D_FILE_RE = /\.(step|stp|stl|3mf|wrl|vrml|obj)$/i;

/** Formats a concise workshop-friendly label for a clicked STEP B-Rep face. */
export function formatBRepFaceSummary(face: BRepFaceInfo): string {
  const depth = Math.max(0, face.maxZ - face.minZ);
  switch (face.surfaceType) {
    case 'plane': {
      const isHorizontal = Math.abs(face.normal?.z ?? 0) > 0.98;
      if (isHorizontal) {
        return `Plan yta • Z = ${face.maxZ.toFixed(2)} mm`;
      }
      const isVertical = Math.abs(face.normal?.z ?? 0) < 0.05;
      return isVertical
        ? `Vertikal vägg • Z ${face.minZ.toFixed(2)}…${face.maxZ.toFixed(2)} mm`
        : `Lutande plan • Z ${face.minZ.toFixed(2)}…${face.maxZ.toFixed(2)} mm`;
    }
    case 'cylinder': {
      const dia = face.radius !== undefined ? `Ø ${(face.radius * 2).toFixed(2)} mm` : 'Cylinder';
      const isVerticalAxis = Math.abs(face.axis?.z ?? 0) > 0.98;
      const depthStr = depth > 0.01 ? ` • Djup ${depth.toFixed(2)} mm` : '';
      const centerStr =
        isVerticalAxis && face.center
          ? ` • (${face.center.x.toFixed(1)}, ${face.center.y.toFixed(1)})`
          : '';
      return `Cylinder ${dia}${depthStr}${centerStr}`;
    }
    case 'cone':
      return face.radius !== undefined
        ? `Kon • Ø ${(face.radius * 2).toFixed(2)} mm • H ${depth.toFixed(2)} mm`
        : `Kon • H ${depth.toFixed(2)} mm`;
    case 'sphere':
      return face.radius !== undefined
        ? `Sfär • Ø ${(face.radius * 2).toFixed(2)} mm`
        : 'Sfärisk yta';
    case 'torus':
      return face.radius !== undefined
        ? `Torus / Radie • R ${face.radius.toFixed(2)} mm`
        : 'Torus-yta';
    default:
      return `3D-friformsyta • Z ${face.minZ.toFixed(2)}…${face.maxZ.toFixed(2)} mm`;
  }
}

/**
 * Headless React hook managing 3D reference model loading (`.step`/`.stp` via `cad-kernel`
 * and `.stl`/`.3mf`/`.wrl`/`.obj` via `@kmxcnc/viewer-3d`), B-Rep face selection, Auto-Stock
 * generation, and viewport drag-and-drop.
 */
export function use3dModelLoader({ enabled, pluginRegistry }: Use3dModelLoaderOptions) {
  const [rawModel, setRawModel] = useState<Loaded3dModel | null>(null);
  const [setupTransform, setSetupTransform] = useState<ModelRigidTransform>(
    IDENTITY_MODEL_TRANSFORM,
  );
  const [selectedFaceId, setSelectedFaceId] = useState<number | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [isDragOverModel, setIsDragOverModel] = useState(false);

  const loadedModel = useMemo<Loaded3dModel | null>(() => {
    if (!rawModel) return null;
    if (isIdentityTransform(setupTransform)) return rawModel;
    const geometry = transformMeshGeometry(rawModel.geometry, setupTransform);
    const bounds = computeTransformedMeshBounds(rawModel.geometry, setupTransform);
    const faces = transformBRepFaces(rawModel.faces, geometry, setupTransform);
    return {
      ...rawModel,
      geometry,
      bounds,
      faces,
    };
  }, [rawModel, setupTransform]);

  const activeSolidRef = useRef<string | null>(null);

  const disposeActiveSolid = useCallback(() => {
    const id = activeSolidRef.current;
    if (!id) return;
    activeSolidRef.current = null;
    const kernel = pluginRegistry.getService<CadKernelService>('cad-kernel');
    kernel?.disposeSolid(id);
  }, [pluginRegistry]);

  useEffect(() => {
    return () => {
      disposeActiveSolid();
    };
  }, [disposeActiveSolid]);

  const loadModelFromFile = useCallback(
    async (file: File) => {
      try {
        setModelError(null);
        setSelectedFaceId(null);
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
          disposeActiveSolid();
          activeSolidRef.current = imported.solidId;
          setSetupTransform(IDENTITY_MODEL_TRANSFORM);
          setRawModel({
            filename: file.name,
            geometry: imported.mesh,
            bounds: imported.bounds,
            faces: imported.faces,
            solidId: imported.solidId,
          });
        } else {
          disposeActiveSolid();
          const geometry = await load3dMeshFile(buffer, file.name);
          setSetupTransform(IDENTITY_MODEL_TRANSFORM);
          setRawModel({
            filename: file.name,
            geometry,
            bounds: computeMeshBounds(geometry),
          });
        }
      } catch (err) {
        setModelError(err instanceof Error ? err.message : 'Failed to load 3D model');
      }
    },
    [pluginRegistry, disposeActiveSolid],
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
    disposeActiveSolid();
    setRawModel(null);
    setSetupTransform(IDENTITY_MODEL_TRANSFORM);
    setSelectedFaceId(null);
    setModelError(null);
  }, [disposeActiveSolid]);

  const clearModelError = useCallback(() => {
    setModelError(null);
  }, []);

  const selectedFaceInfo = useMemo<BRepFaceInfo | null>(() => {
    if (selectedFaceId === null || !loadedModel?.faces) return null;
    return loadedModel.faces.find((f) => f.faceId === selectedFaceId) ?? null;
  }, [selectedFaceId, loadedModel?.faces]);

  const matchingHoleGroup = useMemo(() => {
    if (!selectedFaceInfo || !loadedModel?.faces) {
      return { faces: [] as BRepFaceInfo[], count: 0 };
    }
    const { faces, holes } = findMatchingCylinderHoles(loadedModel.faces, selectedFaceInfo);
    return { faces, count: holes.length };
  }, [selectedFaceInfo, loadedModel?.faces]);

  const extractSelectedFaceContours = useCallback(async (): Promise<IgmSegment[]> => {
    if (!loadedModel?.solidId || selectedFaceId === null) return [];
    const kernel = await pluginRegistry.loadService<CadKernelService>('cad-kernel');
    if (!kernel) return [];
    const rawSegs = await kernel.extractFaceContours(loadedModel.solidId, selectedFaceId);
    return transformIgmSegments(rawSegs, setupTransform);
  }, [loadedModel?.solidId, selectedFaceId, pluginRegistry, setupTransform]);

  const alignSelectedFaceAsTop = useCallback(() => {
    if (!rawModel || !selectedFaceInfo || selectedFaceInfo.surfaceType !== 'plane' || !selectedFaceInfo.normal) {
      return;
    }
    const rotDelta = rotationAlignVectorToPlusZ(selectedFaceInfo.normal);
    setSetupTransform((prev) => applyRotationAroundBounds(prev, rawModel.geometry, rotDelta));
  }, [rawModel, selectedFaceInfo]);

  const rotateModelAxis = useCallback(
    (axis: 'X' | 'Y' | 'Z', angleDeg: number) => {
      if (!rawModel) return;
      const rotDelta = rotationMatrixAxisDeg(axis, angleDeg);
      setSetupTransform((prev) => applyRotationAroundBounds(prev, rawModel.geometry, rotDelta));
    },
    [rawModel],
  );

  const applyModelDatum = useCallback(
    (preset: ModelDatumPreset) => {
      if (!rawModel) return;
      setSetupTransform((prev) => applyDatumPreset(prev, rawModel.geometry, preset));
    },
    [rawModel],
  );

  const resetModelSetup = useCallback(() => {
    setSetupTransform(IDENTITY_MODEL_TRANSFORM);
  }, []);

  const hasSetupTransform = useMemo(() => !isIdentityTransform(setupTransform), [setupTransform]);

  const buildAutoStockFromModel = useCallback(
    (
      marginXYMm = 2,
      marginZTopMm = 0,
      marginZBottomMm = 1,
    ): Extract<IgmStock, { type: 'box' }> | null => {
      const b = loadedModel?.bounds;
      if (!b) return null;
      return {
        type: 'box',
        min: {
          x: Number((b.min.x - marginXYMm).toFixed(2)),
          y: Number((b.min.y - marginXYMm).toFixed(2)),
          z: Number((b.min.z - marginZBottomMm).toFixed(2)),
        },
        max: {
          x: Number((b.max.x + marginXYMm).toFixed(2)),
          y: Number((b.max.y + marginXYMm).toFixed(2)),
          z: Number((b.max.z + marginZTopMm).toFixed(2)),
        },
      };
    },
    [loadedModel?.bounds],
  );

  return {
    loadedModel,
    selectedFaceId,
    setSelectedFaceId,
    selectedFaceInfo,
    matchingHoleGroup,
    extractSelectedFaceContours,
    modelError,
    isDragOverModel,
    loadModelFromFile,
    handleFileInputChange,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    clearLoadedModel,
    clearModelError,
    buildAutoStockFromModel,
    hasSetupTransform,
    alignSelectedFaceAsTop,
    rotateModelAxis,
    applyModelDatum,
    resetModelSetup,
  };
}
