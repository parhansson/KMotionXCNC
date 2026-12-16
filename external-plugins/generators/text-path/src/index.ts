import type { KmxExternalPluginSdk, KmxPlugin, PluginGenerator } from '@kmxcnc/plugin-sdk';
import { setExternalSdk } from './sdk-bridge.js';
import {
  TEXT_PATH_PARAMS,
  generateTextPath,
  textPathGenerator,
  type TextPathParams,
} from './text-path.js';

export {
  TEXT_PATH_PARAMS,
  generateTextPath,
  textPathGenerator,
  type TextPathParams,
};

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  setExternalSdk(sdk);
  return {
    id: 'text-path',
    name: 'Text Path',
    version: '1.0.0',
    description:
      'Vector text generator with built-in single-line stroke font and OpenType (.ttf/.otf) path extraction.',
    generators: [textPathGenerator as unknown as PluginGenerator],
  };
}
