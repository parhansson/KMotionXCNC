import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { loadViewer3dPrefs, saveViewer3dPrefs, subscribeViewer3dPrefs } from '../lib/ui-preferences';
import type { StepRequest, StepResult } from './prepareStep.worker';
import { downloadStep, stockStepSnapshot, type StockStepTarget } from '../lib/step-export';
import type { BRepExportFidelity } from '@kmxcnc/cam-engine';
import type { IgmDocument, IgmStock, IgmTool } from '@kmxcnc/igm';
import type { CadKernelService, PluginRegistry } from '@kmxcnc/plugin-sdk';
import {
  meshToBinaryStl,
  type MeshGeometryData,
  type RadialToolProfile,
  type SdfVolumeDescriptor,
  type StockSimCapability,
  type StockSimCollision,
  type StockSimEngineId,
  type StockSimOptions,
  type StockSimQualityPresets,
  type StockSimWorkerClient,
  type ToolpathRenderer,
} from '@kmxcnc/viewer-3d';

async function prepareStep(request: StepRequest, signal: AbortSignal) {
  const worker = new Worker(new URL('./prepareStep.worker.ts', import.meta.url), { type: 'module' });
  let abort: () => void = () => {};
  try {
    const result = await new Promise<StepResult>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort);
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = (event) => reject(new Error(event.message || 'STEP preparation failed'));
      worker.postMessage(request);
    });
    if ('error' in result) throw new Error(result.error);
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
    worker.terminate();
  }
}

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
  poseModel?: StockSimOptions['poseModel'];
  evaluatePose?: StockSimOptions['evaluatePose'];
  simQuality: SimQuality;
  isScrubbing: boolean;
  effectiveProgress: number;
  effectiveStock: IgmStock | null;
  activeTool: IgmTool | null;
  activeToolProfile: RadialToolProfile | null;
  allToolProfiles: Record<number, RadialToolProfile> | undefined;
  rotary4thAxis: boolean;
  rotaryRadiusMm: number;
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
  poseModel,
  evaluatePose,
  simQuality,
  isScrubbing,
  effectiveProgress,
  effectiveStock,
  activeTool,
  activeToolProfile,
  allToolProfiles,
  rotary4thAxis,
  rotaryRadiusMm,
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
  const [simError, setSimError] = useState<string>();
  useEffect(() => {
    setSimMesh(null);
    rendererRef.current?.setSdfVolume?.(null);
    lastGpuSimRef.current = null;
  }, [poseModel, rendererRef]);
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
  const [stepFidelity, setStepFidelityState] = useState<BRepExportFidelity>(
    () => loadViewer3dPrefs().stepFidelity ?? 'standard',
  );
  useEffect(() => subscribeViewer3dPrefs(({ stepFidelity }) => {
    if (stepFidelity) setStepFidelityState(stepFidelity);
  }), []);
  const setStepFidelity = useCallback((next: BRepExportFidelity) => {
    setStepFidelityState(next);
    saveViewer3dPrefs({ stepFidelity: next });
  }, []);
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
    const seq = ++simSeqRef.current;
    setSimError(undefined);
    // Neither a scrub preview nor the previous job's results attest to this prefix.
    setSimCollisions([]);
    setSimCollisionIdx(0);
    if (!cutSimEnabled || !igm || !hasCutSegments) {
      setSimProgressPct(null);
      setSimMesh(null);
      setSimToolLegend([]);
      rendererRef.current?.setSdfVolume?.(null);
      lastGpuSimRef.current = null;
      setSimulating(false);
      return;
    }

    const client = simClientRef.current;
    if (!client) return;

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
      detectCollisions: !isScrubbing,
      poseModel,
      stock: effectiveStock ?? undefined,
      tools: igm.tools,
      defaultTool: activeTool ?? undefined,
      defaultToolProfile: activeToolProfile ?? undefined,
      toolProfiles: allToolProfiles,
      progress: effectiveProgress,
      rotaryAxisA: rotary4thAxis
        ? { enabled: true, radiusMm: Math.max(1, rotaryRadiusMm) }
        : { enabled: false, radiusMm: rotaryRadiusMm },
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
            if (!gpuDevice || !loaded?.simulateGpuVolume) throw new Error('Direct WebGPU simulation unavailable');
            if (targetPluginId) pluginRegistry.markPluginLoaded(targetPluginId);

            if (useGpuProgressive) {
              const previewVol = (await loaded.simulateGpuVolume(gpuDevice, igm, {
                ...runOpts,
                evaluatePose,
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
              evaluatePose,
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
              if (!abortController.signal.aborted) {
                rendererRef.current?.setSdfVolume?.(null);
                setSimError(String(err));
              }
              setSimulating(false);
              setSimProgressPct(null);
            }
          });
        return;
      }

      rendererRef.current?.setSdfVolume?.(null);
      setSimToolLegend([]);
      if (useProgressiveRefine) {
        const previewRes = Math.min(80, presets.scrub + 16);
        void client
          .simulate(igm, { ...runOpts, resolution: previewRes, detectCollisions: false }, targetEngineId, targetEntryUrl)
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
              setSimCollisions(fullMesh.collisions ?? []);
              setSimulating(false);
              setSimProgressPct(null);
            }
          })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              console.error('[stock-sim] Progressive stock simulation failed:', err);
              setSimError(String(err));
              setSimMesh(null);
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
              if (!isScrubbing) setSimCollisions(mesh.collisions ?? []);
              setSimulating(false);
              setSimProgressPct(null);
            }
          })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              console.error('[stock-sim] Stock simulation failed:', err);
              setSimError(String(err));
              setSimMesh(null);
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
    poseModel,
    evaluatePose,
    resolvedSimEngine.id,
    resolvedSimEngine.entryUrl,
    resolvedSimEngine.pluginId,
    resolvedSimEngine.capabilities,
    resolvedSimEngine.qualityResolutions,
    simQuality,
    isScrubbing,
    rotary4thAxis,
    rotaryRadiusMm,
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
            poseModel,
            evaluatePose,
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
    poseModel,
    evaluatePose,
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
  ]);

  useEffect(() => () => {
    stepAbortRef.current?.abort();
    stepAbortRef.current = null;
    if (stepStatusTimerRef.current !== null) window.clearTimeout(stepStatusTimerRef.current);
  }, []);

  const cancelExportCutSimStep = useCallback(() => {
    stepAbortRef.current?.abort();
    flashStepStatus('info', 'Cancelling STEP export…');
  }, [flashStepStatus]);

  const handleExportCutSimStep = useCallback(async (target: StockStepTarget) => {
    if (!igm || stepAbortRef.current) return;
    const { progress, filename } = stockStepSnapshot(target, effectiveProgress);
    const activeFidelity = stepFidelity;
    const abortController = new AbortController();
    const { signal } = abortController;
    stepAbortRef.current = abortController;
    setExportingStep(true);
    flashStepStatus('info', 'Preparing STEP cuts…');
    let kernel: CadKernelService | null = null;
    let stockSolidId: string | null = null;
    let cutSolidId: string | null = null;
    try {
      if (rotary4thAxis) throw new Error('STEP stock export cannot represent cylindrical wrapping.');
      const job = await prepareStep({
        args: [igm, { stock: effectiveStock, defaultTool: activeTool, progress }],
        fidelity: activeFidelity,
      }, signal);
      signal.throwIfAborted();
      const cutsToRun = job.cuts;
      const summaryLabel = `${cutsToRun.length.toLocaleString()} tool volumes from ${job.rawCutCount.toLocaleString()} moves`;
      if (cutsToRun.length > 500 && !window.confirm(
        `STEP export (${target} stock, ${activeFidelity}) will process ${summaryLabel}. This may take a long time. Continue?`,
      )) {
        abortController.abort();
        signal.throwIfAborted();
      }
      flashStepStatus('info', `Loading CAD kernel (${summaryLabel})…`);
      kernel = (await pluginRegistry.loadService<CadKernelService>('cad-kernel')) ?? null;
      signal.throwIfAborted();
      if (!kernel?.createStockSolid || !kernel?.booleanSubtract) {
        throw new Error(
          'STEP export requires a B-Rep kernel plugin ("cad-kernel" service).',
        );
      }

      if (activeFidelity === 'exact' && !kernel.supportsStrictSweeps) {
        throw new Error('This CAD kernel does not support Exact 3D. Update it or choose Standard.');
      }
      flashStepStatus('info', `Building B-Rep stock (${summaryLabel})…`);
      stockSolidId = await kernel.createStockSolid(job.stock);
      signal.throwIfAborted();
      const warnings = new Set(job.warnings);
      cutSolidId = await kernel.booleanSubtract(stockSolidId, cutsToRun, {
        signal,
        strict: activeFidelity === 'exact',
        onProgress: (fraction, warning?: string) => {
          if (signal.aborted) return;
          if (warning) warnings.add(warning);
          const pct = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
          setExportStepPct(pct);
          flashStepStatus(warning ? 'warn' : 'info', warning ?? `Subtracting ${summaryLabel} (${pct}%)…`);
        },
        unifySameDomain: true,
      });

      signal.throwIfAborted();
      setExportStepPct(null);
      flashStepStatus('info', 'Writing ISO-10303 STEP…');
      const stepBytes = await kernel.exportStep(cutSolidId);
      signal.throwIfAborted();
      const copy = new Uint8Array(stepBytes.byteLength);
      copy.set(stepBytes);
      downloadStep(filename, copy.buffer);
      const kb = Math.max(1, Math.round(stepBytes.byteLength / 1024));
      const saved = `Downloading ${filename} (${kb} KB)`;
      if (warnings.size) flashStepStatus('warn', `${saved}. ${[...warnings].join(' ')}`, 12000);
      else flashStepStatus('success', saved, 4500);
    } catch (err) {
      if (stepAbortRef.current !== abortController) return;
      if (signal.aborted) {
        flashStepStatus('warn', 'STEP export cancelled', 3000);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[stock-sim] B-Rep STEP export failed:', err);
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
    stepFidelity,
    rotary4thAxis,
    effectiveStock,
    activeTool,
    effectiveProgress,
    pluginRegistry,
    flashStepStatus,
  ]);

  return {
    simulating,
    simError,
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
    stepFidelity,
    setStepFidelity,
    handleExportCutSimStep,
    cancelExportCutSimStep,
  };
}
