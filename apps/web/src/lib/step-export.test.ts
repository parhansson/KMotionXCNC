import { describe, expect, it } from 'vitest';
import { deleteSolidBlob, saveSolidBlob } from './solid-blob-storage';
import { originalCadStep, stockStepSnapshot } from './step-export';

describe('STEP export targets', () => {
  it.each([0, 0.375, 1])('separates final and current stock at progress %s', progress => {
    expect(stockStepSnapshot('final', progress)).toEqual({
      progress: 1, filename: 'cut-sim-final-stock.step',
    });
    expect(stockStepSnapshot('current', progress)).toEqual({
      progress, filename: 'cut-sim-current-stock.step',
    });
  });

  it('preserves the original STEP bytes and rejects missing or mesh-only sources', async () => {
    const bytes = new TextEncoder().encode('ISO-10303-21;').buffer;
    try {
      await saveSolidBlob('cad', 'part.STP', bytes);
      const file = await originalCadStep('cad');
      expect(file.filename).toBe('part-original.step');
      expect(new Uint8Array(file.buffer)).toEqual(new Uint8Array(bytes));
      await saveSolidBlob('cad', 'part.stl', bytes);
      await expect(originalCadStep('cad')).rejects.toThrow('Original STEP unavailable');
    } finally {
      await deleteSolidBlob('cad');
    }
    await expect(originalCadStep('cad')).rejects.toThrow('Original STEP unavailable');
  });
});
