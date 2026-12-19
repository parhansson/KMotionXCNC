import type { PostCapabilities } from '@kmxcnc/plugin-sdk';
import type { HeidenhainFlavourSpec } from './tnc640.js';
import { HEIDENHAIN_TNC155_CAPABILITIES } from './tnc155.js';

export const HEIDENHAIN_TNC145_CAPABILITIES: PostCapabilities = {
  ...HEIDENHAIN_TNC155_CAPABILITIES,
  cycles: ['drill', 'peck_drill', 'rect_pocket'],
  maxAxes: 3,
};

export const HEIDENHAIN_TNC145_FLAVOUR: HeidenhainFlavourSpec = {
  id: 'tnc145',
  label: 'TNC 145 (CYCL DEF 1, 4)',
  description:
    'Legacy 3-axis Heidenhain TNC 145 with CYCL DEF 1 & 4 and automatic lowering of unsupported cycles.',
  legacyCycleSyntax: true,
  supportsCylinderBlkForm: false,
  capabilities: HEIDENHAIN_TNC145_CAPABILITIES,
};
