import type {
  BRepBooleanSubtractOptions,
  BRepStockSpec,
  BRepToolVolumeSpec,
  CadKernelService,
  IgmDocument,
} from '@kmxcnc/plugin-sdk';
import { createOcctCadKernelService } from './occt-kernel.js';

type WorkerRequest =
  | {
      type: 'init';
      wasmUrl?: string;
    }
  | {
      type: 'call';
      id: number;
      method:
        | 'importStep'
        | 'tessellateDisplay'
        | 'exportStep'
        | 'extrudeIgmToSolid'
        | 'extractFaceContours'
        | 'createStockSolid'
        | 'booleanSubtract'
        | 'disposeSolid';
      args: unknown[];
    }
  | {
      type: 'cancel';
      id: number;
    };

let kernel: CadKernelService | null = null;
const abortControllers = new Map<number, AbortController>();

function ensureKernel(wasmUrl?: string): CadKernelService {
  if (!kernel) {
    kernel = createOcctCadKernelService({ wasmUrl });
  }
  return kernel;
}

const ctx = self as unknown as {
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
  addEventListener: (type: 'message', listener: (ev: MessageEvent<WorkerRequest>) => void) => void;
};

ctx.addEventListener('message', (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'init') {
    ensureKernel(msg.wasmUrl);
    return;
  }

  if (msg.type === 'cancel') {
    abortControllers.get(msg.id)?.abort();
    return;
  }

  if (msg.type !== 'call') return;

  const { id, method, args } = msg;
  const k = ensureKernel();
  const ac = new AbortController();
  abortControllers.set(id, ac);

  void (async () => {
    try {
      let result: unknown;
      const transfer: Transferable[] = [];

      switch (method) {
        case 'importStep':
        case 'tessellateDisplay': {
          const res = method === 'importStep'
            ? await k.importStep(...args as [ArrayBuffer, { linearDeflectionMm?: number }?])
            : await k.tessellateDisplay!(...args as [string, number]);
          result = res;
          if (res.edges) {
            const { positions, segmentOffsets, faceOffsets, faceIds, kinds } = res.edges;
            for (const view of [positions, segmentOffsets, faceOffsets, faceIds, kinds]) {
              if (view.buffer instanceof ArrayBuffer) transfer.push(view.buffer);
            }
          }
          if (res.mesh.positions.buffer instanceof ArrayBuffer) transfer.push(res.mesh.positions.buffer);
          if (res.mesh.normals.buffer instanceof ArrayBuffer) transfer.push(res.mesh.normals.buffer);
          if (res.mesh.indices && res.mesh.indices.buffer instanceof ArrayBuffer) {
            transfer.push(res.mesh.indices.buffer);
          }
          if (res.mesh.faceIds && res.mesh.faceIds.buffer instanceof ArrayBuffer) {
            transfer.push(res.mesh.faceIds.buffer);
          }
          break;
        }
        case 'exportStep': {
          const [solidId] = args as [string];
          const bytes = await k.exportStep(solidId);
          result = bytes;
          if (bytes.buffer instanceof ArrayBuffer) transfer.push(bytes.buffer);
          break;
        }
        case 'extrudeIgmToSolid': {
          const [doc, opts] = args as [IgmDocument, { thicknessMm: number; baseZ?: number }];
          result = await k.extrudeIgmToSolid(doc, opts);
          break;
        }
        case 'extractFaceContours': {
          const [solidId, faceId] = args as [string, number];
          result = await k.extractFaceContours(solidId, faceId);
          break;
        }
        case 'createStockSolid': {
          const [stock] = args as [BRepStockSpec];
          result = await k.createStockSolid!(stock);
          break;
        }
        case 'booleanSubtract': {
          const [stockSolidId, toolVolumes, rawOpts] = args as [
            string,
            readonly BRepToolVolumeSpec[],
            Pick<BRepBooleanSubtractOptions, 'unifySameDomain' | 'strict'> | undefined,
          ];
          result = await k.booleanSubtract!(stockSolidId, toolVolumes, {
            unifySameDomain: rawOpts?.unifySameDomain,
            strict: rawOpts?.strict,
            signal: ac.signal,
            onProgress: (fraction, warning) => {
              ctx.postMessage({ type: 'progress', id, fraction, warning });
            },
          });
          break;
        }
        case 'disposeSolid': {
          const [solidId] = args as [string];
          await k.disposeSolid(solidId);
          result = undefined;
          break;
        }
        default:
          throw new Error(`Unknown occt-brep worker method: ${String(method)}`);
      }

      ctx.postMessage({ type: 'result', id, result }, transfer);
    } catch (err) {
      const detail =
        err instanceof Error
          ? err.message
          : typeof err === 'number'
            ? `OCCT WASM exception #${err}`
            : String(err);
      ctx.postMessage({ type: 'error', id, message: `[${method}] ${detail}` });
    } finally {
      abortControllers.delete(id);
    }
  })();
});
