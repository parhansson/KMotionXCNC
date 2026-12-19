import type { KmxExternalPluginSdk, KmxPlugin, PluginGenerator } from '@kmxcnc/plugin-sdk';
import {
  TEXT_PATH_PARAMS,
  createTextPathGenerator,
  generateTextPath,
  textPathGenerator,
  type TextPathParams,
} from './text-path.js';

export {
  TEXT_PATH_PARAMS,
  createTextPathGenerator,
  generateTextPath,
  textPathGenerator,
  type TextPathParams,
};

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  return {
    id: 'text-path',
    name: 'Text Path',
    version: '1.0.0',
    description:
      'Vector text generator with built-in single-line stroke font and OpenType (.ttf/.otf) path extraction.',
    generators: [createTextPathGenerator(sdk.igm) as unknown as PluginGenerator],
  };
}
