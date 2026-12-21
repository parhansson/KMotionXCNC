import type { KmxExternalPluginSdk, KmxPlugin } from '@kmxcnc/plugin-sdk';
import { createOcctWorkerKernelService } from './occt-worker-client.js';

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  const baseUrl =
    sdk.pluginBaseUrl ??
    (typeof document !== 'undefined' && document.baseURI
      ? new URL('plugins/kernels/occt-brep/', document.baseURI).href
      : undefined);

  const wasmUrl = baseUrl ? new URL('replicad_single.wasm', baseUrl).href : undefined;
  const workerUrl = baseUrl
    ? new URL('occt-brep.worker.mjs', baseUrl).href
    : 'occt-brep.worker.mjs';

  const kernel = createOcctWorkerKernelService({
    workerUrl,
    wasmUrl,
  });

  return {
    id: 'occt-brep',
    name: 'OpenCASCADE B-Rep Kernel',
    version: '1.0.0',
    description:
      'Standalone OpenCASCADE Technology (OCCT) WASM B-Rep CAD kernel running in a dedicated Web Worker.',
    services: {
      'cad-kernel': kernel,
    },
  };
}
