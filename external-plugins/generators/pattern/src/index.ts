import type { KmxExternalPluginSdk, KmxPlugin, PluginGenerator } from '@kmxcnc/plugin-sdk';
import { setExternalSdk } from './sdk-bridge.js';
import {
  PATTERN_PARAMS,
  generatePattern,
  patternGenerator,
  type PatternParams,
  type PatternType,
} from './pattern.js';

export {
  PATTERN_PARAMS,
  generatePattern,
  patternGenerator,
  type PatternParams,
  type PatternType,
};

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  setExternalSdk(sdk);
  return {
    id: 'pattern',
    name: 'Geometric Pattern',
    version: '1.0.0',
    description:
      'Parametric geometric & lattice pattern generator (grid, hex, concentric, spirograph).',
    generators: [patternGenerator as unknown as PluginGenerator],
  };
}
