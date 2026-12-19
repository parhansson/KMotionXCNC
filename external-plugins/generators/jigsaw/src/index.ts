import type { KmxExternalPluginSdk, KmxPlugin, PluginGenerator } from '@kmxcnc/plugin-sdk';
import {
  JIGSAW_PARAMS,
  createJigsawGenerator,
  generateJigsaw,
  jigsawGenerator,
  type JigsawParams,
} from './jigsaw.js';

export {
  JIGSAW_PARAMS,
  createJigsawGenerator,
  generateJigsaw,
  jigsawGenerator,
  type JigsawParams,
};

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  return {
    id: 'jigsaw',
    name: 'Jigsaw Puzzle',
    version: '1.0.0',
    description:
      'Parametric interlocking jigsaw puzzle generator with cubic Bezier tabs and deterministic seed.',
    generators: [createJigsawGenerator(sdk.igm.computeBounds) as unknown as PluginGenerator],
  };
}
