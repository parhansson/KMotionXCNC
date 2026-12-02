import type { IgmDocument } from '@kmxcnc/igm';
import type { StockSimOptions } from './stock-sim';
import {
  simulateStockWithEngine,
  type StockSimEngineId,
} from './stock-sim-registry';
import type { MeshGeometryData } from './types';

export interface StockSimWorkerRequest {
  id: number;
  doc: IgmDocument;
  options?: StockSimOptions;
  engineId?: StockSimEngineId;
}

export type StockSimWorkerResponse =
  | { id: number; result: MeshGeometryData }
  | { id: number; error: string };

export interface StockSimWorkerClient {
  simulate(
    doc: IgmDocument,
    options?: StockSimOptions,
    engineId?: StockSimEngineId,
  ): Promise<MeshGeometryData>;
  dispose(): void;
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
  workerSelf.onmessage = (event: MessageEvent<StockSimWorkerRequest>) => {
    const { id, doc, options, engineId } = event.data;
    try {
      const result = simulateStockWithEngine(engineId, doc, options);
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
    }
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
    { resolve: (data: MeshGeometryData) => void; reject: (err: Error) => void }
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
        pending.delete(data.id);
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
    ): Promise<MeshGeometryData> {
      if (disposed) {
        return Promise.reject(new Error('StockSimWorkerClient has been disposed'));
      }

      const activeWorker = tryInitWorker();
      if (!activeWorker) {
        try {
          return Promise.resolve(simulateStockWithEngine(engineId, doc, options));
        } catch (err) {
          return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }

      const id = nextId++;
      return new Promise<MeshGeometryData>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        const request: StockSimWorkerRequest = { id, doc, options, engineId };
        activeWorker.postMessage(request);
      });
    },

    dispose(): void {
      disposed = true;
      for (const entry of pending.values()) {
        entry.reject(new Error('StockSimWorkerClient disposed'));
      }
      pending.clear();
      if (worker) {
        worker.terminate();
        worker = null;
      }
    },
  };
}
