import type { KmxExternalPluginSdk, KmxPlugin, PluginGenerator } from '@kmxcnc/plugin-sdk';
import {
  PATTERN_PARAMS,
  createPatternGenerator,
  generatePattern,
  patternGenerator,
  type PatternParams,
  type PatternType,
} from './pattern.js';

export {
  PATTERN_PARAMS,
  createPatternGenerator,
  generatePattern,
  patternGenerator,
  type PatternParams,
  type PatternType,
};

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  return {
    id: 'pattern',
    name: 'Geometric Pattern',
    version: '1.0.0',
    description:
      'Parametric geometric & lattice pattern generator (grid, hex, concentric, spirograph).',
    generators: [createPatternGenerator(sdk.igm.computeBounds) as unknown as PluginGenerator],
  };
}
