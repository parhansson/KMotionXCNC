import type { PostCapabilities } from '@kmxcnc/igm';
import type { Rs274FlavourSpec } from '../flavour';
import { KMOTION_CAPABILITIES } from './kmotion';

/**
 * GRBL RS274 capabilities: 3-axis flat G-code without subroutines, #-parameters,
 * canned cycles, or controller cutter radius compensation (auto-lowered on emit).
 */
export const GRBL_CAPABILITIES: PostCapabilities = {
  ...KMOTION_CAPABILITIES,
  subroutines: false,
  namedSubroutines: false,
  params: false,
  conditionals: false,
  polar: false,
  transforms: false,
  cycles: [],
  radiusComp: { modes: [], requireToolSmallerThanInnerArc: false },
  maxAxes: 3,
};

export const GRBL_FLAVOUR: Rs274FlavourSpec = {
  id: 'grbl',
  name: 'GRBL G-Code',
  badge: 'GRBL',
  description: 'GRBL 3-axis G-code flavour (auto-lowers subroutines, params, cycles, and G41/G42).',
  extensions: ['.nc', '.gcode'],
  fileExtension: '.nc',
  capabilities: GRBL_CAPABILITIES,
  radiusCompStrategy: 'fanuc',
  commentDirectives: [],
};
