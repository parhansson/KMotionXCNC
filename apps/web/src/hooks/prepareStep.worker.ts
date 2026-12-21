import { optimizeBRepCuts25D, type BRepExportFidelity } from '@kmxcnc/cam-engine';
import { extractBRepToolVolumesFromIgm } from '@kmxcnc/viewer-3d';

export interface StepRequest {
  args: Parameters<typeof extractBRepToolVolumesFromIgm>;
  fidelity: BRepExportFidelity;
}

function prepare({ args: [doc, options], fidelity }: StepRequest) {
  const warnings = new Set<string>();
  const { stock, cuts, rawCutCount } = extractBRepToolVolumesFromIgm(doc, {
    ...options,
    strict: fidelity === 'exact',
    onWarning: message => warnings.add(message),
  });
  const stockMaxZ = stock.type === 'box'
    ? (stock.max?.z ?? 0)
    : (stock.center?.z ?? 0) + (stock.height ?? 10) / 2;
  const optimized = optimizeBRepCuts25D(cuts, { stockMaxZ, fidelity });
  return { stock, rawCutCount, cuts: optimized.cuts, warnings: [...warnings] };
}

export type StepResult = ReturnType<typeof prepare> | { error: string };

self.onmessage = ({ data }: MessageEvent<StepRequest>) => {
  try {
    self.postMessage(prepare(data));
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
