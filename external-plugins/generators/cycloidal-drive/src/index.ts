import type { KmxExternalPluginSdk, KmxPlugin, PluginGenerator } from '@kmxcnc/plugin-sdk';
import { setExternalSdk } from './sdk-bridge.js';
import {
  CYCLOIDAL_DRIVE_PARAMS,
  cycloidalDriveGenerator,
  generateCycloidalDrive,
  type CycloidalDriveParams,
  type CycloidalLayoutMode,
} from './cycloidal-drive.js';

export {
  CYCLOIDAL_DRIVE_PARAMS,
  cycloidalDriveGenerator,
  generateCycloidalDrive,
  type CycloidalDriveParams,
  type CycloidalLayoutMode,
};

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  setExternalSdk(sdk);
  return {
    id: 'cycloidal-drive',
    name: 'Cycloidal Drive',
    version: '1.0.0',
    description:
      'Parametric cycloidal speed reducer with epitrochoid rotor, ring pin housing, output carrier, and eccentric cam.',
    generators: [cycloidalDriveGenerator as unknown as PluginGenerator],
  };
}
