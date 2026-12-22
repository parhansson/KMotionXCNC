import type { PostCapabilities } from '@kmxcnc/igm';
import type { Rs274FlavourSpec } from '../flavour';

/**
 * KMotion RS274NGC capabilities (matching `GCodeInterpreter/rs274ngc.cpp`):
 * 8 axes (X..V), M98/M99/O subroutines, #-parameters (Q0 -> #4900), canned cycles
 * (G81-G89 incl. G84 rigid/peck tap via M119), G43.4 RTCP, G52, G32/G33, G96/G97,
 * and M100-M119 with P/Q/R parameters.
 */
export const KMOTION_CAPABILITIES: PostCapabilities = {
  subroutines: true,
  namedSubroutines: false,
  params: true,
  zeroParamMapsTo: 4900,
  conditionals: false,
  mixedAbsIncPerBlock: false,
  polar: true,
  transforms: false,
  incrementalArcs: false,
  cycles: ['drill', 'peck_drill', 'tap', 'bore'],
  arcs: {
    planes: ['XY', 'ZX', 'YZ'],
    fullCircle: true,
    radiusFormat: true,
    helical: true,
    multiTurnHelix: false,
    endpointToleranceMm: 0.01,
  },
  nativeCorners: { fillet: false, chamfer: false },
  radiusComp: { modes: ['left', 'right'], requireToolSmallerThanInnerArc: false },
  maxAxes: 8,
  coolant: ['flood', 'mist'],
};

/**
 * Parenthetical comment directives recognized by KMotion `GCodeInterpreter`:
 * - `(MSG, text)` — operator message
 * - `(USR, text)` — user callback (flushes motion queue & re-syncs positions)
 * - `(CMD, cmd)`  — immediate pass-through KFLOP command
 * - `(BUF, cmd)`  — motion-queue buffered KFLOP command
 */
export const KMOTION_COMMENT_DIRECTIVES = ['MSG', 'USR', 'CMD', 'BUF'] as const;

export const KMOTION_FLAVOUR: Rs274FlavourSpec = {
  id: 'gcode',
  name: 'RS274 G-Code (KMotion)',
  badge: 'RS274',
  description:
    'KMotion RS274NGC native execution dialect (8 axes, M98/M99, #-params, (USR)/(CMD)/(BUF)).',
  nativeTarget: true,
  extensions: ['.ngc', '.nc', '.gcode', '.gco', '.tap', '.cnc'],
  fileExtension: '.ngc',
  capabilities: KMOTION_CAPABILITIES,
  radiusCompStrategy: 'emc',
  commentDirectives: KMOTION_COMMENT_DIRECTIVES,
};
