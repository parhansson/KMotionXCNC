import type { IgmDocument } from '@kmxcnc/igm';
import type {
  GeneratorResult,
  KmxPlugin,
  KmxPluginManifest,
  PluginImportResult,
} from './types.js';

/** Minimal Worker-compatible message endpoint (works with browser `Worker` and in-memory test mocks). */
export interface PluginWorkerEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  terminate(): void;
}

export type PluginWorkerRequest = {
  id: number;
  kind: 'generate' | 'import' | 'export';
  targetId: string;
  payload: unknown;
  options?: Record<string, unknown>;
};

export type PluginWorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

export interface IsolatedPluginWorkerOptions {
  /** Maximum execution time per invocation before rejecting (default: 15_000 ms). */
  timeoutMs?: number;
}

/**
 * Wraps an isolated Web Worker running an external `.mjs` plugin (no DOM, no `window`,
 * no controller/transport access) into a standard `KmxPlugin` whose `generators`, `importers`,
 * and `exporters` execute over structured-clone RPC with per-call timeout protection.
 */
export function createIsolatedWorkerPlugin(
  manifest: KmxPluginManifest,
  worker: PluginWorkerEndpoint,
  options: IsolatedPluginWorkerOptions = {},
): { plugin: KmxPlugin; dispose: () => void } {
  const timeoutMs = options.timeoutMs ?? 15_000;
  let seq = 1;
  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (reason: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const onMessage = (ev: { data: unknown }) => {
    const msg = ev.data as PluginWorkerResponse | null;
    if (!msg || typeof msg !== 'object' || typeof msg.id !== 'number') return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      entry.reject(new Error(msg.error || 'External plugin worker error'));
    }
  };

  worker.addEventListener('message', onMessage);

  const call = <T>(
    kind: PluginWorkerRequest['kind'],
    targetId: string,
    payload: unknown,
    callOptions?: Record<string, unknown>,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = seq++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`External plugin "${manifest.id}" timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      const req: PluginWorkerRequest = {
        id,
        kind,
        targetId,
        payload,
        ...(callOptions ? { options: callOptions } : {}),
      };
      worker.postMessage(req);
    });

  const plugin: KmxPlugin = {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    ...(manifest.description ? { description: manifest.description } : {}),
    ...(manifest.capabilities ? { capabilities: manifest.capabilities } : {}),
    ...(manifest.generators && manifest.generators.length > 0
      ? {
          generators: manifest.generators.map((g) => ({
            id: g.id,
            name: g.name,
            ...(g.description ? { description: g.description } : {}),
            ...(g.category ? { category: g.category } : {}),
            params: [],
            generate: (params) => call<GeneratorResult>('generate', g.id, params),
          })),
        }
      : {}),
    ...(manifest.importers && manifest.importers.length > 0
      ? {
          importers: manifest.importers.map((imp) => ({
            id: imp.id,
            name: imp.name,
            ...(imp.description ? { description: imp.description } : {}),
            extensions: imp.extensions,
            inputKind: imp.inputKind,
            import: (input, opts) => call<PluginImportResult>('import', imp.id, input, opts),
          })),
        }
      : {}),
    ...(manifest.exporters && manifest.exporters.length > 0
      ? {
          exporters: manifest.exporters.map((exp) => ({
            id: exp.id,
            name: exp.name,
            ...(exp.description ? { description: exp.description } : {}),
            extension: exp.extension,
            mimeType: exp.mimeType,
            export: (doc: IgmDocument, opts) =>
              call<string | Uint8Array>('export', exp.id, doc, opts),
          })),
        }
      : {}),
  };

  const dispose = () => {
    worker.removeEventListener('message', onMessage);
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`External plugin "${manifest.id}" worker disposed`));
    }
    pending.clear();
    worker.terminate();
  };

  return { plugin, dispose };
}
