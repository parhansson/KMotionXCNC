import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import type { CadDisplayQuality } from '../lib/ui-preferences';
import type { IgmSegment, IgmSolidRef, IgmStock, Vec3 } from '@kmxcnc/igm';
import type { BRepEdgeData, BRepFaceInfo, CadKernelService, PluginRegistry } from '@kmxcnc/plugin-sdk';
import {
  IDENTITY_MODEL_TRANSFORM,
  applyDatumPreset,
  applyRotationAroundBounds,
  computeMeshBounds,
  computeTransformedMeshBounds,
  isIdentityTransform,
  load3dMeshFile,
  rotationAlignVectorToPlusZ,
  rotationMatrixAxisDeg,
  transformBRepFaces,
  transformIgmSegments,
  transformMeshGeometry,
  transformModelPositions,
  type MeshGeometryData,
  type ModelDatumPreset,
  type ModelRigidTransform,
} from '@kmxcnc/viewer-3d';
import { findMatchingCylinderHoles } from '@kmxcnc/cam-engine';
import { deleteSolidBlob, loadSolidBlob, saveSolidBlob } from '../lib/solid-blob-storage';
import { downloadStep, originalCadStep } from '../lib/step-export';

export interface Loaded3dModel {
  filename: string;
  geometry: MeshGeometryData;
  edges?: BRepEdgeData;
  displayKernel?: CadKernelService;
  bounds: { min: Vec3; max: Vec3 } | null;
  /** Optional B-Rep face metadata populated when importing `.step` / `.stp`. */
  faces?: BRepFaceInfo[];
  /** Optional live `cad-kernel` solid handle (disposed on replace/clear/unmount). */
  solidId?: string;
  /** Optional IndexedDB blob key backing this solid reference. */
  blobId?: string;
}

export interface Use3dModelLoaderOptions {
  cadQuality?: CadDisplayQuality;
  enabled: boolean;
  pluginRegistry: PluginRegistry;
  /** Persisted `IgmDocument.solids` references to auto-restore from IndexedDB across reloads. */
  persistedSolids?: readonly IgmSolidRef[];
  /** Called whenever the loaded 3D solid or its Setup transform changes so `doc.solids` persists. */
  onSolidsChange?: (solids: IgmSolidRef[]) => void;
}

function detectSolidFormat(filename: string): IgmSolidRef['format'] {
  if (/\.(step|stp)$/i.test(filename)) return 'step';
  if (/\.stl$/i.test(filename)) return 'stl';
  if (/\.3mf$/i.test(filename)) return '3mf';
  if (/\.obj$/i.test(filename)) return 'obj';
  if (/\.(wrl|vrml)$/i.test(filename)) return 'wrl';
  return 'stl';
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
export function use3dModelLoader({
  cadQuality = 'medium',
  enabled,
  pluginRegistry,
  persistedSolids,
  onSolidsChange,
}: Use3dModelLoaderOptions) {
  const [rawModel, setRawModel] = useState<Loaded3dModel | null>(null);
  const [setupTransform, setSetupTransform] = useState<ModelRigidTransform>(
    IDENTITY_MODEL_TRANSFORM,
  );
  const [selectedFaceId, setSelectedFaceId] = useState<number | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const exportOriginalStep = useCallback(async () => {
    if (!rawModel?.solidId || !rawModel.blobId) return;
    setModelError(null);
    try {
      const { filename, buffer } = await originalCadStep(rawModel.blobId);
      downloadStep(filename, buffer);
    } catch (error) {
      setModelError(error instanceof Error ? error.message : 'CAD export failed');
    }
  }, [rawModel]);
  const [isDragOverModel, setIsDragOverModel] = useState(false);

  const activeSolidRef = useRef<string | null>(null);
  const activeBlobIdRef = useRef<string | null>(null);
  const restoringBlobIdRef = useRef<string | null>(null);
  const onSolidsChangeRef = useRef(onSolidsChange);
  onSolidsChangeRef.current = onSolidsChange;

  const loadedModel = useMemo<Loaded3dModel | null>(() => {
    if (!rawModel) return null;
    if (isIdentityTransform(setupTransform)) return rawModel;
    const geometry = transformMeshGeometry(rawModel.geometry, setupTransform);
    const bounds = computeTransformedMeshBounds(rawModel.geometry, setupTransform);
    const faces = transformBRepFaces(rawModel.faces, geometry, setupTransform);
    return {
      ...rawModel,
      edges: rawModel.edges && { ...rawModel.edges, positions: transformModelPositions(rawModel.edges.positions, setupTransform) },
      geometry,
      bounds,
      faces,
    };
  }, [rawModel, setupTransform]);

  // Never replace loadedModel: setup, stock and CAM consume that stable mesh.
  const [detail, setDetail] = useState<{
    source: Loaded3dModel; quality: CadDisplayQuality;
    mesh?: MeshGeometryData; edges?: BRepEdgeData;
  }>();
  const custom = cadQuality !== 'medium' && !!rawModel?.displayKernel?.tessellateDisplay;
  useEffect(() => {
    setDetail(undefined);
    if (!custom || !rawModel?.solidId || !rawModel.displayKernel?.tessellateDisplay) return;
    let active = true;
    const request = { source: rawModel, quality: cadQuality };
    void rawModel.displayKernel.tessellateDisplay(rawModel.solidId, cadQuality === 'high' ? 0.02 : 0.4)
      .then(result => { if (active) setDetail({ ...request, ...result }); })
      .catch(() => { if (active) setDetail(request); });
    return () => { active = false; };
  }, [rawModel, cadQuality, custom]);
  const current = custom && detail?.source === rawModel && detail?.quality === cadQuality ? detail : undefined;
  const display = useMemo(() => {
    if (!current?.mesh) return loadedModel;
    const { mesh, edges } = current;
    return {
      geometry: transformMeshGeometry(mesh, setupTransform),
      edges: edges && { ...edges, positions: transformModelPositions(edges.positions, setupTransform) },
    };
  }, [current, loadedModel, setupTransform]);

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

  const importBufferAsModel = useCallback(
    async (
      buffer: ArrayBuffer,
      filename: string,
      blobId: string,
      initialTransform: ModelRigidTransform = IDENTITY_MODEL_TRANSFORM,
    ): Promise<Loaded3dModel> => {
      if (/\.(step|stp)$/i.test(filename)) {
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
        activeBlobIdRef.current = blobId;
        const model: Loaded3dModel = {
          filename,
          geometry: imported.mesh,
          displayKernel: kernel,
          edges: imported.edges,
          bounds: imported.bounds,
          faces: imported.faces,
          solidId: imported.solidId,
          blobId,
        };
        setSetupTransform(initialTransform);
        setRawModel(model);
        return model;
      }

      disposeActiveSolid();
      const geometry = await load3dMeshFile(buffer, filename);
      activeBlobIdRef.current = blobId;
      const model: Loaded3dModel = {
        filename,
        geometry,
        bounds: computeMeshBounds(geometry),
        blobId,
      };
      setSetupTransform(initialTransform);
      setRawModel(model);
      return model;
    },
    [pluginRegistry, disposeActiveSolid],
  );

  // Auto-restore persisted 3D solid from IndexedDB when opening/reloading a workspace
  const firstPersistedSolid = persistedSolids?.[0];
  useEffect(() => {
    if (!enabled || !firstPersistedSolid?.blobId) return;
    const targetBlobId = firstPersistedSolid.blobId;
    if (
      activeBlobIdRef.current === targetBlobId ||
      restoringBlobIdRef.current === targetBlobId
    ) {
      return;
    }
    let cancelled = false;
    restoringBlobIdRef.current = targetBlobId;
    void loadSolidBlob(targetBlobId)
      .then(async (stored) => {
        if (cancelled || !stored) return;
        const tr: ModelRigidTransform = firstPersistedSolid.transform
          ? {
              rot: firstPersistedSolid.transform.rot,
              trans: { ...firstPersistedSolid.transform.trans },
            }
          : IDENTITY_MODEL_TRANSFORM;
        await importBufferAsModel(stored.buffer, stored.filename || firstPersistedSolid.name, targetBlobId, tr);
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn('[use3dModelLoader] Failed to restore persisted 3D solid:', err);
        }
      })
      .finally(() => {
        if (restoringBlobIdRef.current === targetBlobId) {
          restoringBlobIdRef.current = null;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, firstPersistedSolid, importBufferAsModel]);

  const emitSolidRef = useCallback((filename: string, blobId: string, tr: ModelRigidTransform) => {
    const ref: IgmSolidRef = {
      id: blobId,
      name: filename,
      format: detectSolidFormat(filename),
      blobId,
      ...(!isIdentityTransform(tr) ? { transform: { rot: tr.rot, trans: { ...tr.trans } } } : {}),
    };
    onSolidsChangeRef.current?.([ref]);
  }, []);

  const loadModelFromFile = useCallback(
    async (file: File) => {
      try {
        setModelError(null);
        setSelectedFaceId(null);
        const buffer = await file.arrayBuffer();
        const prevBlobId = activeBlobIdRef.current;
        const blobId = `solid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        await saveSolidBlob(blobId, file.name, buffer);
        await importBufferAsModel(buffer, file.name, blobId, IDENTITY_MODEL_TRANSFORM);
        emitSolidRef(file.name, blobId, IDENTITY_MODEL_TRANSFORM);
        if (prevBlobId && prevBlobId !== blobId) {
          void deleteSolidBlob(prevBlobId);
        }
      } catch (err) {
        setModelError(err instanceof Error ? err.message : 'Failed to load 3D model');
      }
    },
    [importBufferAsModel, emitSolidRef],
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
    const prevBlobId = activeBlobIdRef.current;
    activeBlobIdRef.current = null;
    if (prevBlobId) {
      void deleteSolidBlob(prevBlobId);
    }
    onSolidsChangeRef.current?.([]);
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

  const updateSetupTransform = useCallback(
    (updater: (prev: ModelRigidTransform) => ModelRigidTransform) => {
      setSetupTransform((prev) => {
        const next = updater(prev);
        if (rawModel?.blobId) {
          emitSolidRef(rawModel.filename, rawModel.blobId, next);
        }
        return next;
      });
    },
    [rawModel, emitSolidRef],
  );

  const alignSelectedFaceAsTop = useCallback(() => {
    if (!rawModel || !selectedFaceInfo || selectedFaceInfo.surfaceType !== 'plane' || !selectedFaceInfo.normal) {
      return;
    }
    const rotDelta = rotationAlignVectorToPlusZ(selectedFaceInfo.normal);
    updateSetupTransform((prev) => applyRotationAroundBounds(prev, rawModel.geometry, rotDelta));
  }, [rawModel, selectedFaceInfo, updateSetupTransform]);

  const rotateModelAxis = useCallback(
    (axis: 'X' | 'Y' | 'Z', angleDeg: number) => {
      if (!rawModel) return;
      const rotDelta = rotationMatrixAxisDeg(axis, angleDeg);
      updateSetupTransform((prev) => applyRotationAroundBounds(prev, rawModel.geometry, rotDelta));
    },
    [rawModel, updateSetupTransform],
  );

  const applyModelDatum = useCallback(
    (preset: ModelDatumPreset) => {
      if (!rawModel) return;
      updateSetupTransform((prev) => applyDatumPreset(prev, rawModel.geometry, preset));
    },
    [rawModel, updateSetupTransform],
  );

  const resetModelSetup = useCallback(() => {
    updateSetupTransform(() => IDENTITY_MODEL_TRANSFORM);
  }, [updateSetupTransform]);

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
    display,
    displayStatus: !custom || current?.mesh ? '' : current ? 'Display failed — using Medium' : 'Preparing display…',
    exportOriginalStep,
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
