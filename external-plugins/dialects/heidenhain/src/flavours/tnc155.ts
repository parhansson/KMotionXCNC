import type { PostCapabilities } from '@kmxcnc/plugin-sdk';
import {
  HEIDENHAIN_TNC640_CAPABILITIES,
  type HeidenhainFlavourSpec,
} from './tnc640.js';

export const HEIDENHAIN_TNC155_CAPABILITIES: PostCapabilities = {
  ...HEIDENHAIN_TNC640_CAPABILITIES,
  namedSubroutines: false,
  cycles: ['drill', 'peck_drill', 'rect_pocket', 'circ_pocket', 'slot'],
  arcs: {
    planes: ['XY'],
    fullCircle: true,
    radiusFormat: false,
    helical: true,
    endpointToleranceMm: 0.01,
  },
  maxAxes: 4,
};

export const HEIDENHAIN_TNC155_FLAVOUR: HeidenhainFlavourSpec = {
  id: 'tnc155',
  label: 'TNC 155 (CYCL DEF 1–5)',
  description:
    'Classic Heidenhain TNC 155 with CYCL DEF 1–5, hybrid rounded-pocket finishing, and box BLK FORM.',
  legacyCycleSyntax: true,
  supportsCylinderBlkForm: false,
  capabilities: HEIDENHAIN_TNC155_CAPABILITIES,
};
