import { sampleBezier, sampleSpline, type IgmDocument } from '@kmxcnc/igm';
import { HEIGHTMAP_25D_ENGINE } from './builtin/heightmap-25d/stock-sim-heightmap';
import * as machiningGeometry from '@kmxcnc/machining-geometry';
import { rotaryCutAxes, rotaryModelError } from './rotary-cuts';
import {
  getStockSimEngine,
  listStockSimEngines,
  registerStockSimEngine,
  simulateStockWithEngineAsync,
} from './stock-sim-registry';
import type {
  MeshGeometryData,
  StockSimEngine,
  StockSimEngineId,
  StockSimOptions,
} from './types';

export type StockSimWorkerRequest =
  | {
      type?: 'simulate';
      id: number;
      doc: IgmDocument;
      options?: Omit<StockSimOptions, 'signal' | 'onProgress' | 'evaluatePose'>;
      engineId?: StockSimEngineId;
      /** Optional absolute ESM URL for lazy-loading an external simulator plugin inside the worker. */
      engineEntryUrl?: string;
    }
  | { type: 'cancel'; id: number }
  | { type: 'dispose' };

export type StockSimWorkerResponse =
  | { id: number; result: MeshGeometryData }
  | { id: number; progress: number }
  | { id: number; error: string };

export interface StockSimWorkerClient {
  simulate(
    doc: IgmDocument,
    options?: StockSimOptions,
    engineId?: StockSimEngineId,
    engineEntryUrl?: string,
  ): Promise<MeshGeometryData>;
  dispose(): void;
}

const loadedPluginUrls = new Map<string, Promise<void>>();

const workerSdk = {
  sdkVersion: 1 as const,
  machiningGeometry,
  igm: { sampleBezier, sampleSpline },
  viewer3d: {
    buildParametricAxialProfile: machiningGeometry.buildParametricAxialProfile,
    evaluateAxialProfileRadius: machiningGeometry.evaluateAxialProfileRadius,
    heightmap25dEngine: HEIGHTMAP_25D_ENGINE,
  },
};

async function prepareJob(doc: IgmDocument, engineId?: StockSimEngineId, url?: string, options?: StockSimOptions) {
  await ensureExternalEngineLoaded(engineId, url);
  const ref = options?.poseModel;
  if (!ref) return options;
  if (options.signal?.aborted) throw new Error('Simulation aborted');
  if (!engineId || !getStockSimEngine(engineId)?.capabilities.includes('tool-pose')) {
    throw new Error('Engine does not support simulation models');
  }
  if (options.rotaryAxisA?.enabled) throw new Error('Conflicting simulation frames');
  const { default: factory } = await import(/* @vite-ignore */ ref.entryUrl);
  const provider = typeof factory === 'function' ? await factory(workerSdk) : factory;
  if (options.signal?.aborted) throw new Error('Simulation aborted');
  const model = provider?.id === ref.pluginId &&
    provider.kinematicsModels?.find((m: { id: string }) => m.id === ref.id);
  if (!model?.capabilities?.toolPose || model.capabilities.input !== 'workpiece-tip' ||
      typeof model.getToolPose !== 'function') {
    throw new Error(`Unavailable simulation model: ${ref.pluginId}/${ref.id}`);
  }
  const error = rotaryModelError(rotaryCutAxes(doc), model.capabilities.axes);
  if (error) throw new Error(error);
  const params = Object.fromEntries(model.parameterDefs.map((p: { key: string; defaultValue: number }) =>
    [p.key, p.defaultValue]));
  const evaluatePose: NonNullable<StockSimOptions['evaluatePose']> = position => {
    const { axis, tip } = model.getToolPose(position, params);
    if (!(Math.abs(Math.hypot(axis.x, axis.y, axis.z) - 1) < 1e-5) ||
        ![tip.x, tip.y, tip.z].every(Number.isFinite)) throw new Error('Invalid simulation pose');
    return { axis, tip };
  };
  return { ...options, evaluatePose };
}

async function ensureExternalEngineLoaded(
  engineId: StockSimEngineId | undefined,
  engineEntryUrl: string | undefined,
): Promise<void> {
  if (!engineEntryUrl || !engineId || engineId === 'auto') return;
  if (getStockSimEngine(engineId)) return;

  let inflight = loadedPluginUrls.get(engineEntryUrl);
  if (!inflight) {
    inflight = (async () => {
      const mod = (await import(/* @vite-ignore */ engineEntryUrl)) as {
        default?:
          | { stockSimEngines?: readonly StockSimEngine[] }
          | ((sdk?: unknown) =>
              | { stockSimEngines?: readonly StockSimEngine[] }
              | Promise<{ stockSimEngines?: readonly StockSimEngine[] }>);
      };
      const exported = mod?.default;
      const plugin =
        typeof exported === 'function' ? await exported(workerSdk) : exported;
      for (const engine of plugin?.stockSimEngines ?? []) {
        registerStockSimEngine(engine);
      }
    })();
    loadedPluginUrls.set(engineEntryUrl, inflight);
  }
  try {
    await inflight;
  } catch (err) {
    loadedPluginUrls.delete(engineEntryUrl);
    throw err;
  }
}

function resolveAbsoluteEntryUrl(entryUrl?: string): string | undefined {
  if (!entryUrl) return undefined;
  const trimmed = entryUrl.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return trimmed;
  }
  if (typeof document !== 'undefined' && document.baseURI) {
    return new URL(trimmed, document.baseURI).href;
  }
  return trimmed;
}

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<StockSimWorkerRequest>) => void) | null;
  postMessage(message: StockSimWorkerResponse, transfer?: Transferable[]): void;
}

function isDedicatedWorkerContext(): boolean {
  return (
    typeof self !== 'undefined' &&
    typeof document === 'undefined' &&
    typeof (self as unknown as Partial<WorkerScopeLike>).postMessage === 'function'
  );
}

// Dedicated Web Worker entry point
if (isDedicatedWorkerContext()) {
  const workerSelf = self as unknown as WorkerScopeLike;
  const activeControllers = new Map<number, AbortController>();

  workerSelf.onmessage = (event: MessageEvent<StockSimWorkerRequest>) => {
    const msg = event.data;
    if (msg.type === 'cancel') {
      activeControllers.get(msg.id)?.abort();
      activeControllers.delete(msg.id);
      return;
    }
    if (msg.type === 'dispose') {
      for (const ctrl of activeControllers.values()) ctrl.abort();
      activeControllers.clear();
      for (const engine of listStockSimEngines()) {
        engine.dispose?.();
      }
      return;
    }

    const { id, doc, options, engineId, engineEntryUrl } = msg;
    const controller = new AbortController();
    activeControllers.set(id, controller);

    void (async () => {
      try {
        const job = await prepareJob(doc, engineId, engineEntryUrl, { ...options, signal: controller.signal });
        if (controller.signal.aborted) {
          throw new Error('Simulation aborted');
        }
        const runtimeOptions: StockSimOptions = {
          ...job,
          signal: controller.signal,
          onProgress: (fraction: number) => {
            if (!controller.signal.aborted) {
              workerSelf.postMessage({ id, progress: Math.max(0, Math.min(1, fraction)) });
            }
          },
        };
        const result = await simulateStockWithEngineAsync(engineId, doc, runtimeOptions);
        if (controller.signal.aborted) {
          throw new Error('Simulation aborted');
        }
        const transfer: ArrayBuffer[] = [result.positions.buffer as ArrayBuffer];
        if (result.normals.buffer !== result.positions.buffer) {
          transfer.push(result.normals.buffer as ArrayBuffer);
        }
        if (
          result.indices &&
          result.indices.buffer !== result.positions.buffer &&
          result.indices.buffer !== result.normals.buffer
        ) {
          transfer.push(result.indices.buffer as ArrayBuffer);
        }
        workerSelf.postMessage({ id, result }, transfer);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        workerSelf.postMessage({ id, error: message });
      } finally {
        activeControllers.delete(id);
      }
    })();
  };
}

/**
 * Creates a client for offloading 2.5D stock material-removal simulation to a
 * dedicated Web Worker with zero-copy Transferable ArrayBuffers. Automatically
 * falls back to main-thread `simulateStockRemoval` when `Worker` is unavailable.
 */
export function createStockSimWorkerClient(
  workerFactory?: () => Worker,
): StockSimWorkerClient {
  let worker: Worker | null = null;
  let nextId = 1;
  let disposed = false;

  const pending = new Map<
    number,
    {
      resolve: (data: MeshGeometryData) => void;
      reject: (err: Error) => void;
      onProgress?: (fraction: number) => void;
      cleanupSignal?: () => void;
    }
  >();

  const tryInitWorker = (): Worker | null => {
    if (disposed) return null;
    if (worker) return worker;
    if (!workerFactory && typeof Worker === 'undefined') {
      return null;
    }

    try {
      const instance = workerFactory
        ? workerFactory()
        : new Worker(new URL('./stock-sim.worker.ts', import.meta.url), {
            type: 'module',
          });

      instance.onmessage = (event: MessageEvent<StockSimWorkerResponse>) => {
        const data = event.data;
        const entry = pending.get(data.id);
        if (!entry) return;
        if ('progress' in data) {
          entry.onProgress?.(data.progress);
          return;
        }
        pending.delete(data.id);
        entry.cleanupSignal?.();
        if ('error' in data) {
          entry.reject(new Error(data.error));
        } else {
          entry.resolve(data.result);
        }
      };

      instance.onerror = (event: ErrorEvent) => {
        const err = new Error(event.message || 'Stock simulation worker error');
        for (const entry of pending.values()) {
          entry.reject(err);
        }
        pending.clear();
        instance.terminate();
        worker = null;
      };

      worker = instance;
      return worker;
    } catch {
      return null;
    }
  };

  return {
    simulate(
      doc: IgmDocument,
      options?: StockSimOptions,
      engineId?: StockSimEngineId,
      engineEntryUrl?: string,
    ): Promise<MeshGeometryData> {
      if (disposed) {
        return Promise.reject(new Error('StockSimWorkerClient has been disposed'));
      }
      const { signal, onProgress, evaluatePose, ...serializableOptions } = options ?? {};
      if (evaluatePose) return Promise.reject(new Error('Pass poseModel, not a callback'));
      if (signal?.aborted) {
        return Promise.reject(new Error('Simulation aborted'));
      }

      const resolvedUrl = resolveAbsoluteEntryUrl(engineEntryUrl);
      const activeWorker = tryInitWorker();
      if (!activeWorker) {
        return prepareJob(doc, engineId, resolvedUrl, options).then(job =>
          simulateStockWithEngineAsync(engineId, doc, job),
        );
      }

      const id = nextId++;
      return new Promise<MeshGeometryData>((resolve, reject) => {
        let cleanupSignal: (() => void) | undefined;
        if (signal) {
          const onAbort = () => {
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            activeWorker.postMessage({ type: 'cancel', id } satisfies StockSimWorkerRequest);
            reject(new Error('Simulation aborted'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          cleanupSignal = () => signal.removeEventListener('abort', onAbort);
        }

        pending.set(id, { resolve, reject, onProgress, cleanupSignal });
        const request: StockSimWorkerRequest = {
          type: 'simulate',
          id,
          doc,
          options: serializableOptions,
          engineId,
          ...(resolvedUrl ? { engineEntryUrl: resolvedUrl } : {}),
        };
        activeWorker.postMessage(request);
      });
    },

    dispose(): void {
      disposed = true;
      for (const entry of pending.values()) {
        entry.cleanupSignal?.();
        entry.reject(new Error('StockSimWorkerClient disposed'));
      }
      pending.clear();
      if (worker) {
        try {
          worker.postMessage({ type: 'dispose' } satisfies StockSimWorkerRequest);
        } catch {
          // Ignore postMessage failure during teardown
        }
        worker.terminate();
        worker = null;
      }
    },
  };
}
