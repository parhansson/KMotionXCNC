import type { PostCapabilities } from '@kmxcnc/plugin-sdk';

export interface HeidenhainFlavourSpec {
  id: 'tnc640' | 'tnc155' | 'tnc145';
  label: string;
  description: string;
  legacyCycleSyntax: boolean;
  supportsCylinderBlkForm: boolean;
  capabilities: PostCapabilities;
}

export const HEIDENHAIN_TNC640_CAPABILITIES: PostCapabilities = {
  subroutines: true,
  namedSubroutines: true,
  params: true,
  conditionals: true,
  mixedAbsIncPerBlock: true,
  polar: true,
  transforms: true,
  incrementalArcs: true,
  cycles: [
    'drill',
    'peck_drill',
    'tap',
    'bore',
    'slot',
    'hole_grid',
    'bolt_circle',
    'rect_pocket',
    'circ_pocket',
  ],
  arcs: {
    planes: ['XY'],
    fullCircle: true,
    radiusFormat: true,
    helical: true,
    multiTurnHelix: true,
    // Conservative post limit, not a claim about the controller maximum.
    maxHelixSweepDeg: 1080,
    endpointToleranceMm: 0.01,
  },
  nativeCorners: { fillet: true, chamfer: true },
  radiusComp: { modes: ['left', 'right'], requireToolSmallerThanInnerArc: true },
  maxAxes: 5,
  coolant: ['flood', 'mist'],
};

/** Alias for `HEIDENHAIN_TNC640_CAPABILITIES`. */
export const HEIDENHAIN_KLARTEXT_CAPABILITIES: PostCapabilities = HEIDENHAIN_TNC640_CAPABILITIES;

export const HEIDENHAIN_TNC640_FLAVOUR: HeidenhainFlavourSpec = {
  id: 'tnc640',
  label: 'TNC 640 / iTNC 530 (CYCL DEF 200+)',
  description:
    'Modern Heidenhain Klartext with CYCL DEF 200/251/252/253, BLK FORM CYLINDER, CR arcs, and RND/CHF.',
  legacyCycleSyntax: false,
  supportsCylinderBlkForm: true,
  capabilities: HEIDENHAIN_TNC640_CAPABILITIES,
};
