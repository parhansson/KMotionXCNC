import type { KmxExternalPluginSdk, KmxPlugin, PluginGenerator } from '@kmxcnc/plugin-sdk';
import { setExternalSdk } from './sdk-bridge.js';
import {
  JIGSAW_PARAMS,
  generateJigsaw,
  jigsawGenerator,
  type JigsawParams,
} from './jigsaw.js';

export {
  JIGSAW_PARAMS,
  generateJigsaw,
  jigsawGenerator,
  type JigsawParams,
};

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  setExternalSdk(sdk);
  return {
    id: 'jigsaw',
    name: 'Jigsaw Puzzle',
    version: '1.0.0',
    description:
      'Parametric interlocking jigsaw puzzle generator with cubic Bezier tabs and deterministic seed.',
    generators: [jigsawGenerator as unknown as PluginGenerator],
  };
}
