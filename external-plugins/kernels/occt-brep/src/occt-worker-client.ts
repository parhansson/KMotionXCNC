import type {
  BRepBooleanSubtractOptions,
  BRepImportResult,
  BRepStockSpec,
  BRepToolVolumeSpec,
  CadKernelService,
  IgmDocument,
  IgmSegment,
} from '@kmxcnc/plugin-sdk';

interface WorkerResponse {
  type: 'result' | 'error' | 'progress';
  id: number;
  result?: unknown;
  message?: string;
  fraction?: number;
  warning?: string;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: BRepBooleanSubtractOptions['onProgress'];
}

export interface OcctWorkerClientOptions {
  workerUrl: string;
  wasmUrl?: string;
}

/**
 * Main-thread RPC proxy that runs the OpenCASCADE B-Rep kernel (`occt-brep.worker.mjs`)
 * completely off the UI thread with live progress streaming and cancellation.
 */
export function createOcctWorkerKernelService(
  options: OcctWorkerClientOptions,
): CadKernelService {
  let worker: Worker | null = null;
  let nextCallId = 1;
  const pending = new Map<number, PendingCall>();

  const spawnWorker = (): Worker => {
    if (worker) return worker;

    let w: Worker;
    try {
      w = new Worker(options.workerUrl, { type: 'module' });
    } catch {
      // Cross-origin fallback via module Blob bootstrap
      const blob = new Blob([`import ${JSON.stringify(options.workerUrl)};`], {
        type: 'application/javascript',
      });
      const blobUrl = URL.createObjectURL(blob);
      w = new Worker(blobUrl, { type: 'module' });
    }

    w.addEventListener('message', (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      if (!msg) return;
      const entry = pending.get(msg.id);
      if (!entry) return;

      if (msg.type === 'progress') {
        if (typeof msg.fraction === 'number') {
          entry.onProgress?.(msg.fraction, msg.warning);
        }
        return;
      }

      pending.delete(msg.id);
      if (msg.type === 'error') {
        entry.reject(new Error(msg.message || 'OpenCASCADE worker error'));
      } else {
        entry.resolve(msg.result);
      }
    });

    w.addEventListener('error', (ev) => {
      const err = new Error(ev.message || 'OpenCASCADE Web Worker failed');
      for (const [, entry] of pending) {
        entry.reject(err);
      }
      pending.clear();
      worker?.terminate();
      worker = null;
    });

    w.postMessage({ type: 'init', wasmUrl: options.wasmUrl });
    worker = w;
    return w;
  };

  const call = <T>(
    method: string,
    args: unknown[],
    opts?: {
      transfer?: Transferable[];
      onProgress?: BRepBooleanSubtractOptions['onProgress'];
      signal?: AbortSignal;
    },
  ): Promise<T> => {
    if (opts?.signal?.aborted) {
      return Promise.reject(new Error('STEP export cancelled'));
    }

    const w = spawnWorker();
    const id = nextCallId++;

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        w.postMessage({ type: 'cancel', id });
        // If OCCT WASM is mid-boolean, terminate immediately so cancel is instant & frees RAM
        const entry = pending.get(id);
        if (entry) {
          pending.delete(id);
          opts?.signal?.removeEventListener('abort', onAbort);
          if (worker === w && pending.size === 0) {
            w.terminate();
            worker = null;
          }
          entry.reject(new Error('STEP export cancelled'));
        }
      };
      if (opts?.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      pending.set(id, {
        resolve: (val) => {
          opts?.signal?.removeEventListener('abort', onAbort);
          resolve(val as T);
        },
        reject: (err) => {
          opts?.signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        onProgress: opts?.onProgress,
      });

      w.postMessage({ type: 'call', id, method, args }, opts?.transfer ?? []);
    });
  };

  return {
    id: 'occt-brep',
    supportsStrictSweeps: true,
    name: 'OpenCASCADE B-Rep Kernel',

    importStep(
      bytes: ArrayBuffer,
      opts?: { linearDeflectionMm?: number },
    ): Promise<BRepImportResult> {
      const copy = bytes.slice(0);
      return call<BRepImportResult>('importStep', [copy, opts], { transfer: [copy] });
    },

    tessellateDisplay(solidId, linearDeflectionMm) {
      return call<Pick<BRepImportResult, 'mesh' | 'edges'>>('tessellateDisplay', [solidId, linearDeflectionMm]);
    },

    exportStep(solidId: string): Promise<Uint8Array> {
      return call<Uint8Array>('exportStep', [solidId]);
    },

    extrudeIgmToSolid(
      doc: IgmDocument,
      opts: { thicknessMm: number; baseZ?: number },
    ): Promise<string> {
      return call<string>('extrudeIgmToSolid', [doc, opts]);
    },

    extractFaceContours(solidId: string, faceId: number): Promise<IgmSegment[]> {
      return call<IgmSegment[]>('extractFaceContours', [solidId, faceId]);
    },

    createStockSolid(stock: BRepStockSpec): Promise<string> {
      return call<string>('createStockSolid', [stock]);
    },

    booleanSubtract(
      stockSolidId: string,
      toolVolumes: readonly BRepToolVolumeSpec[],
      opts?: BRepBooleanSubtractOptions,
    ): Promise<string> {
      return call<string>(
        'booleanSubtract',
        [stockSolidId, toolVolumes, { unifySameDomain: opts?.unifySameDomain, strict: opts?.strict }],
        {
          onProgress: opts?.onProgress,
          signal: opts?.signal,
        },
      );
    },

    disposeSolid(solidId: string): Promise<void> {
      return call<void>('disposeSolid', [solidId]);
    },
  };
}
