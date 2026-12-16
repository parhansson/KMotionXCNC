import type { KmxExternalPluginSdk, KmxPlugin, PluginGenerator } from '@kmxcnc/plugin-sdk';
import { setExternalSdk } from './sdk-bridge.js';
import {
  MITRE_BOX_PARAMS,
  generateMitreBox,
  mitreBoxGenerator,
  type MitreBoxParams,
} from './mitre-box.js';

export {
  MITRE_BOX_PARAMS,
  generateMitreBox,
  mitreBoxGenerator,
  type MitreBoxParams,
};

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  setExternalSdk(sdk);
  return {
    id: 'mitre-box',
    name: 'Mitre / Finger-Joint Box',
    version: '1.0.0',
    description: 'Parametric finger-joint box panels with kerf compensation and optional lid.',
    generators: [mitreBoxGenerator as unknown as PluginGenerator],
  };
}
