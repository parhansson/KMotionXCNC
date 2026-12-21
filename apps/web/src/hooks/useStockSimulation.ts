import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { optimizeBRepCuts25D } from '@kmxcnc/cam-engine';
import type { IgmDocument, IgmStock, IgmTool } from '@kmxcnc/igm';
import type { CadKernelService, PluginRegistry } from '@kmxcnc/plugin-sdk';
import {
  extractBRepToolVolumesFromIgm,
  meshToBinaryStl,
  type MeshGeometryData,
  type RadialToolProfile,
  type SdfVolumeDescriptor,
  type StockSimCapability,
  type StockSimCollision,
  type StockSimEngineId,
  type StockSimKinematicsOptions,
  type StockSimQualityPresets,
  type StockSimWorkerClient,
  type ToolpathRenderer,
} from '@kmxcnc/viewer-3d';

export type SimQuality = 'fast' | 'high' | 'ultra';

export interface ResolvedSimEngineInfo {
  id: StockSimEngineId;
  entryUrl?: string;
  pluginId?: string;
  capabilities: readonly StockSimCapability[];
  qualityResolutions: StockSimQualityPresets;
}

export interface UseStockSimulationOptions {
  cutSimEnabled: boolean;
  igm: IgmDocument | null;
  hasCutSegments: boolean;
  rendererRef: React.RefObject<ToolpathRenderer | null>;
  simClientRef: React.RefObject<StockSimWorkerClient | null>;
  pluginRegistry: PluginRegistry;
  resolvedSimEngine: ResolvedSimEngineInfo;
  simEngineId: StockSimEngineId;
  simQuality: SimQuality;
  isScrubbing: boolean;
  effectiveProgress: number;
  effectiveStock: IgmStock | null;
  activeTool: IgmTool | null;
  activeToolProfile: RadialToolProfile | null;
  allToolProfiles: Record<number, RadialToolProfile> | undefined;
  rotary4thAxis: boolean;
  rotaryRadiusMm: number;
  kinematics: StockSimKinematicsOptions | null;
  rendererEpoch: number;
}

/**
 * Headless React hook orchestrating 3D stock material-removal simulation:
 * - Zero-readback WebGPU Raymarching with 2-step progressive refinement (128³ -> 384³/512³)
 * - Web Worker mesh simulation for CPU engines (2.5D heightmap, 4-axis cylindrical, 3D voxel)
 * - Chronological collision readback & simulator-agnostic binary STL export.
 */
export function useStockSimulation({
  cutSimEnabled,
  igm,
  hasCutSegments,
  rendererRef,
  simClientRef,
  pluginRegistry,
  resolvedSimEngine,
  simEngineId,
  simQuality,
  isScrubbing,
  effectiveProgress,
  effectiveStock,
  activeTool,
  activeToolProfile,
  allToolProfiles,
  rotary4thAxis,
  rotaryRadiusMm,
  kinematics,
  rendererEpoch,
}: UseStockSimulationOptions) {
  const simSeqRef = useRef(0);
  const lastGpuSimRef = useRef<{
    igm: IgmDocument;
    stock: IgmStock | null;
    engineId: string;
    resolution: number;
    progress: number;
  } | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [simProgressPct, setSimProgressPct] = useState<number | null>(null);
  const [simMesh, setSimMesh] = useState<MeshGeometryData | null>(null);
  const [simCollisions, setSimCollisions] = useState<StockSimCollision[]>([]);
  const [simCollisionIdx, setSimCollisionIdx] = useState(0);
  const [simToolLegend, setSimToolLegend] = useState<
    Array<{ slot: number; toolNumber: number; name?: string }>
  >([]);
  const [exportingStl, setExportingStl] = useState(false);
  const [exportingStep, setExportingStep] = useState(false);
  const [exportStepPct, setExportStepPct] = useState<number | null>(null);
  const [exportStepStatus, setExportStepStatus] = useState<{
    tone: 'info' | 'success' | 'warn' | 'error';
    text: string;
  } | null>(null);
  const stepAbortRef = useRef<AbortController | null>(null);
  const stepStatusTimerRef = useRef<number | null>(null);

  const flashStepStatus = useCallback(
    (tone: 'info' | 'success' | 'warn' | 'error', text: string, clearAfterMs?: number) => {
      if (stepStatusTimerRef.current !== null) {
        window.clearTimeout(stepStatusTimerRef.current);
        stepStatusTimerRef.current = null;
      }
      setExportStepStatus({ tone, text });
      if (clearAfterMs) {
        stepStatusTimerRef.current = window.setTimeout(() => {
          setExportStepStatus(null);
          stepStatusTimerRef.current = null;
        }, clearAfterMs);
      }
    },
    [],
  );

  useEffect(() => {
    if (!cutSimEnabled || !igm || !hasCutSegments) {
      setSimMesh(null);
      setSimCollisions([]);
      setSimToolLegend([]);
      rendererRef.current?.setSdfVolume?.(null);
      lastGpuSimRef.current = null;
      setSimulating(false);
      return;
    }

    const client = simClientRef.current;
    if (!client) return;

    const seq = ++simSeqRef.current;
    const targetEngineId = resolvedSimEngine.id;
    const targetEntryUrl = resolvedSimEngine.entryUrl;
    const targetPluginId = resolvedSimEngine.pluginId;
    const hasGpuDirectRenderer =
      resolvedSimEngine.capabilities.includes('gpu-volume') &&
      typeof rendererRef.current?.getGpuDevice === 'function' &&
      typeof rendererRef.current?.setSdfVolume === 'function';

    setSimulating(true);

    const presets = resolvedSimEngine.qualityResolutions;
    const fullRes = presets[simQuality];
    const prevGpu = lastGpuSimRef.current;
    const canStayFullResForward =
      hasGpuDirectRenderer &&
      prevGpu !== null &&
      prevGpu.igm === igm &&
      prevGpu.stock === effectiveStock &&
      prevGpu.engineId === targetEngineId &&
      prevGpu.resolution === fullRes &&
      effectiveProgress >= prevGpu.progress;
    const targetResolution = isScrubbing && !canStayFullResForward ? presets.scrub : fullRes;
    const debounceMs = hasGpuDirectRenderer ? (isScrubbing ? 0 : 16) : isScrubbing ? 25 : 60;

    const baseOpts = {
      stock: effectiveStock ?? undefined,
      tools: igm.tools,
      defaultTool: activeTool ?? undefined,
      defaultToolProfile: activeToolProfile ?? undefined,
      toolProfiles: allToolProfiles,
      progress: effectiveProgress,
      rotaryAxisA: rotary4thAxis
        ? { enabled: true, radiusMm: Math.max(1, rotaryRadiusMm) }
        : { enabled: false, radiusMm: rotaryRadiusMm },
      kinematics: kinematics ?? undefined,
    };

    const useProgressiveRefine =
      !hasGpuDirectRenderer &&
      !isScrubbing &&
      resolvedSimEngine.capabilities.includes('undercuts') &&
      targetResolution > 112;

    const abortController = new AbortController();
    const onProgress = (fraction: number) => {
      if (simSeqRef.current === seq) {
        setSimProgressPct(Math.round(fraction * 100));
      }
    };
    const runOpts = { ...baseOpts, signal: abortController.signal, onProgress };

    const timer = window.setTimeout(() => {
      setSimProgressPct(null);
      if (hasGpuDirectRenderer) {
        // Skip the 128³ progressive preview pass when advancing forward in the same simulation,
        // otherwise the 128³ pass would overwrite the 384³/512³ GPU incremental cache!
        const useGpuProgressive = !isScrubbing && targetResolution >= 300 && !canStayFullResForward;
        void Promise.all([
          Promise.resolve(rendererRef.current?.getGpuDevice?.() ?? null),
          pluginRegistry.loadStockSimEngine(targetEngineId),
        ])
          .then(async ([gpuDevice, loaded]): Promise<SdfVolumeDescriptor | null> => {
            if (!gpuDevice || !loaded?.simulateGpuVolume) return null;
            if (targetPluginId) pluginRegistry.markPluginLoaded(targetPluginId);

            if (useGpuProgressive) {
              const previewVol = (await loaded.simulateGpuVolume(gpuDevice, igm, {
                ...runOpts,
                resolution: presets.scrub,
                detectCollisions: false,
              })) as SdfVolumeDescriptor | null;
              if (simSeqRef.current !== seq || abortController.signal.aborted) return null;
              if (previewVol) {
                setSimMesh(null);
                rendererRef.current?.setSdfVolume?.(previewVol);
                setSimToolLegend(previewVol.toolLegend ?? []);
              }
            }

            const result = await loaded.simulateGpuVolume(gpuDevice, igm, {
              ...runOpts,
              resolution: targetResolution,
              detectCollisions: !isScrubbing,
            });
            return (result as SdfVolumeDescriptor | null) ?? null;
          })
          .then((vol) => {
            if (simSeqRef.current !== seq) return;
            if (vol) {
              lastGpuSimRef.current = {
                igm,
                stock: effectiveStock,
                engineId: targetEngineId,
                resolution: targetResolution,
                progress: effectiveProgress,
              };
            }
            setSimMesh(null);
            rendererRef.current?.setSdfVolume?.(vol);
            setSimToolLegend(vol?.toolLegend ?? []);
            if (!isScrubbing) {
              setSimCollisions(vol?.collisions ?? []);
              setSimCollisionIdx(0);
            }
            setSimulating(false);
            setSimProgressPct(null);
          })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              console.error('[webgpu-raymarch] Direct GPU volume simulation failed:', err);
            }
            if (simSeqRef.current === seq) {
              setSimulating(false);
              setSimProgressPct(null);
            }
          });
        return;
      }

      rendererRef.current?.setSdfVolume?.(null);
      setSimCollisions([]);
      setSimToolLegend([]);
      if (useProgressiveRefine) {
        const previewRes = Math.min(80, presets.scrub + 16);
        void client
          .simulate(igm, { ...runOpts, resolution: previewRes }, targetEngineId, targetEntryUrl)
          .then((previewMesh) => {
            if (targetPluginId) pluginRegistry.markPluginLoaded(targetPluginId);
            if (simSeqRef.current !== seq) return;
            setSimMesh(previewMesh);
            return client.simulate(
              igm,
              { ...runOpts, resolution: targetResolution },
              targetEngineId,
              targetEntryUrl,
            );
          })
          .then((fullMesh) => {
            if (fullMesh && simSeqRef.current === seq) {
              setSimMesh(fullMesh);
              setSimulating(false);
              setSimProgressPct(null);
            }
          })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              console.error('[stock-sim] Progressive stock simulation failed:', err);
            }
            if (simSeqRef.current === seq) {
              setSimulating(false);
              setSimProgressPct(null);
            }
          });
      } else {
        void client
          .simulate(igm, { ...runOpts, resolution: targetResolution }, targetEngineId, targetEntryUrl)
          .then((mesh) => {
            if (targetPluginId) pluginRegistry.markPluginLoaded(targetPluginId);
            if (simSeqRef.current === seq) {
              setSimMesh(mesh);
              setSimulating(false);
              setSimProgressPct(null);
            }
          })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              console.error('[stock-sim] Stock simulation failed:', err);
            }
            if (simSeqRef.current === seq) {
              setSimulating(false);
              setSimProgressPct(null);
            }
          });
      }
    }, debounceMs);

    return () => {
      window.clearTimeout(timer);
      abortController.abort();
    };
  }, [
    cutSimEnabled,
    igm,
    hasCutSegments,
    activeTool,
    activeToolProfile,
    allToolProfiles,
    effectiveProgress,
    effectiveStock,
    simEngineId,
    resolvedSimEngine.id,
    resolvedSimEngine.entryUrl,
    resolvedSimEngine.pluginId,
    resolvedSimEngine.capabilities,
    resolvedSimEngine.qualityResolutions,
    simQuality,
    isScrubbing,
    rotary4thAxis,
    rotaryRadiusMm,
    kinematics,
    rendererEpoch,
    pluginRegistry,
    rendererRef,
    simClientRef,
  ]);

  const handleExportCutSimStl = useCallback(async () => {
    if (!igm || exportingStl) return;
    setExportingStl(true);
    try {
      let mesh: MeshGeometryData | null = simMesh;
      if (!mesh && resolvedSimEngine.capabilities.includes('gpu-volume')) {
        const [gpuDevice, loaded] = await Promise.all([
          Promise.resolve(rendererRef.current?.getGpuDevice?.() ?? null),
          pluginRegistry.loadStockSimEngine(resolvedSimEngine.id),
        ]);
        if (gpuDevice && loaded?.extractMesh) {
          const extracted = await loaded.extractMesh(gpuDevice, igm, {
            stock: effectiveStock ?? undefined,
            tools: igm.tools,
            defaultTool: activeTool ?? undefined,
            defaultToolProfile: activeToolProfile ?? undefined,
            toolProfiles: allToolProfiles,
            progress: effectiveProgress,
            resolution: Math.min(resolvedSimEngine.qualityResolutions[simQuality], 256),
            rotaryAxisA: rotary4thAxis
              ? { enabled: true, radiusMm: Math.max(1, rotaryRadiusMm) }
              : { enabled: false, radiusMm: rotaryRadiusMm },
            kinematics: kinematics ?? undefined,
          });
          mesh = extracted;
        }
      }
      if (!mesh || mesh.positions.length === 0) return;

      const stlBytes = meshToBinaryStl(mesh, 'KMotionXCNC Cut Sim Stock');
      const copy = new Uint8Array(stlBytes.byteLength);
      copy.set(stlBytes);
      const blob = new Blob([copy.buffer], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'cut-sim-stock.stl';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('[stock-sim] STL export failed:', err);
    } finally {
      setExportingStl(false);
    }
  }, [
    igm,
    exportingStl,
    simMesh,
    resolvedSimEngine,
    rendererRef,
    pluginRegistry,
    effectiveStock,
    activeTool,
    activeToolProfile,
    allToolProfiles,
    effectiveProgress,
    simQuality,
    rotary4thAxis,
    rotaryRadiusMm,
    kinematics,
  ]);

  const cancelExportCutSimStep = useCallback(() => {
    stepAbortRef.current?.abort();
  }, []);

  const handleExportCutSimStep = useCallback(async () => {
    if (!igm) return;
    if (exportingStep) {
      stepAbortRef.current?.abort();
      return;
    }

    const job = extractBRepToolVolumesFromIgm(igm, {
      stock: effectiveStock,
      tools: igm.tools,
      defaultTool: activeTool,
      progress: effectiveProgress,
    });

    const stockMaxZ =
      job.stock.type === 'box'
        ? (job.stock.max?.z ?? 0)
        : (job.stock.center?.z ?? 0) + (job.stock.height ?? 10) / 2;

    const optimized = optimizeBRepCuts25D(job.cuts, { stockMaxZ });
    const cutsToRun = optimized.cuts;
    console.info('[step-export] cut breakdown:', {
      rawCuts: job.rawCutCount,
      afterExtract: job.cuts.length,
      afterOptimize: cutsToRun.length,
      subsumedZLevels: optimized.subsumedZLevels,
      ...optimized.stats,
    });

    if (
      cutsToRun.length > 500 &&
      typeof window !== 'undefined' &&
      !window.confirm(
        `Exact B-Rep STEP export has ${cutsToRun.length.toLocaleString()} 3D tool volumes remaining after 2.5D optimization (from ${job.rawCutCount.toLocaleString()} moves), which may take a while on dense 3D sculpting paths.\n\nContinue anyway? (Tip: STL export is instant for dense 3D sculpting.)`,
      )
    ) {
      return;
    }

    const abortController = new AbortController();
    stepAbortRef.current = abortController;
    setExportingStep(true);
    setExportStepPct(0);
    const summaryLabel =
      job.rawCutCount > cutsToRun.length
        ? `${cutsToRun.length} regions from ${job.rawCutCount} cuts`
        : `${cutsToRun.length} cuts`;
    flashStepStatus('info', `Loading OpenCASCADE (${summaryLabel})…`);

    let kernel: CadKernelService | null = null;
    let stockSolidId: string | null = null;
    let cutSolidId: string | null = null;
    try {
      kernel = (await pluginRegistry.loadService<CadKernelService>('cad-kernel')) ?? null;
      if (!kernel?.createStockSolid || !kernel?.booleanSubtract) {
        throw new Error(
          'Exact STEP export requires the OpenCASCADE B-Rep Kernel plugin ("cad-kernel" service).',
        );
      }

      flashStepStatus('info', `Building B-Rep stock (${summaryLabel})…`);
      stockSolidId = await kernel.createStockSolid(job.stock);
      cutSolidId = await kernel.booleanSubtract(stockSolidId, cutsToRun, {
        signal: abortController.signal,
        onProgress: (fraction) => {
          const pct = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
          setExportStepPct(pct);
          flashStepStatus(
            'info',
            pct >= 100
              ? 'Unifying B-Rep faces…'
              : `Subtracting ${summaryLabel} (${pct}%)…`,
          );
        },
        unifySameDomain: true,
      });

      flashStepStatus('info', 'Writing ISO-10303 STEP…');
      const stepBytes = await kernel.exportStep(cutSolidId);
      const copy = new Uint8Array(stepBytes.byteLength);
      copy.set(stepBytes);
      const blob = new Blob([copy.buffer], { type: 'application/step' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'cut-sim-stock.step';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      const kb = Math.max(1, Math.round(stepBytes.byteLength / 1024));
      flashStepStatus('success', `Saved cut-sim-stock.step (${kb} KB)`, 4500);
    } catch (err) {
      if (abortController.signal.aborted) {
        flashStepStatus('warn', 'STEP export cancelled', 3000);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[stock-sim] Exact B-Rep STEP export failed:', err);
        flashStepStatus('error', `STEP export failed: ${msg}`, 6000);
      }
    } finally {
      if (kernel) {
        if (cutSolidId && cutSolidId !== stockSolidId) {
          void kernel.disposeSolid(cutSolidId);
        }
        if (stockSolidId) {
          void kernel.disposeSolid(stockSolidId);
        }
      }
      if (stepAbortRef.current === abortController) {
        stepAbortRef.current = null;
      }
      setExportingStep(false);
      setExportStepPct(null);
    }
  }, [
    igm,
    exportingStep,
    effectiveStock,
    activeTool,
    effectiveProgress,
    pluginRegistry,
    flashStepStatus,
  ]);

  return {
    simulating,
    simProgressPct,
    simMesh,
    simCollisions,
    simCollisionIdx,
    setSimCollisionIdx,
    simToolLegend,
    exportingStl,
    handleExportCutSimStl,
    exportingStep,
    exportStepPct,
    exportStepStatus,
    handleExportCutSimStep,
    cancelExportCutSimStep,
  };
}
