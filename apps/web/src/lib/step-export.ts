import { loadSolidBlob } from './solid-blob-storage';

export type StockStepTarget = 'final' | 'current';

export function stockStepSnapshot(target: StockStepTarget, currentProgress: number) {
  return {
    progress: target === 'final' ? 1 : currentProgress,
    filename: `cut-sim-${target}-stock.step`,
  };
}

export async function originalCadStep(blobId: string) {
  const source = await loadSolidBlob(blobId);
  if (!source || !/\.ste?p$/i.test(source.filename)) {
    throw new Error('Original STEP unavailable. Reload the STEP model.');
  }
  return {
    filename: source.filename.replace(/\.ste?p$/i, '-original.step'),
    buffer: source.buffer,
  };
}

export function downloadStep(filename: string, buffer: ArrayBuffer) {
  const url = URL.createObjectURL(new Blob([buffer], { type: 'application/step' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}
