import type { KmxExternalPluginSdk, KmxPlugin } from '@kmxcnc/plugin-sdk';
import { createOcctCadKernelService } from './occt-kernel.js';

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  const wasmUrl = sdk.pluginBaseUrl
    ? new URL('replicad_single.wasm', sdk.pluginBaseUrl).href
    : typeof document !== 'undefined' && document.baseURI
      ? new URL('plugins/kernels/occt-brep/replicad_single.wasm', document.baseURI).href
      : undefined;

  const kernel = createOcctCadKernelService({
    wasmUrl,
    createSegmentId: sdk.igm.createSegmentId,
    flattenSegment: (seg, tol) =>
      sdk.igm
        .flattenSegment(seg, tol !== undefined ? { toleranceMm: tol } : undefined)
        .map((s) => ({ x: s.end.x, y: s.end.y, z: s.end.z })),
  });

  return {
    id: 'occt-brep',
    name: 'OpenCASCADE B-Rep Kernel',
    version: '1.0.0',
    description:
      'Standalone OpenCASCADE Technology (OCCT) WASM B-Rep CAD kernel providing the shared cad-kernel service.',
    services: {
      'cad-kernel': kernel,
    },
  };
}
