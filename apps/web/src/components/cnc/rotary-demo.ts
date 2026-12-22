import type { IgmDocument } from '@kmxcnc/igm';

/** Deliberately synthetic cutter sweep, not an NC program or a feasible machine setup. */
export const rotaryDemo: IgmDocument = {
  version: 1, units: 'mm', executable: false,
  stock: { type: 'box', min: { x: -18, y: -14, z: -16 }, max: { x: 18, y: 14, z: 0 } },
  bounds: { empty: false, min: { x: -18, y: -14, z: -16 }, max: { x: 18, y: 14, z: 0 } },
  tools: [{ number: 1, type: 'flat', diameter: 6, length: 32 }],
  layers: [{
    id: 'sweep', name: 'B 0° → 90°', visible: true,
    segments: [{
      type: 'line', kind: 'cut', layer: 'sweep', toolNumber: 1,
      start: { x: 0, y: -6, z: -8, b: 0 }, end: { x: 0, y: 6, z: -8, b: 90 },
    }],
  }],
};
