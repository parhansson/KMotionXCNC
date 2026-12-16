import type { KmxExternalPluginSdk, KmxPlugin } from '@kmxcnc/plugin-sdk';
import { setExternalSdk } from './sdk-bridge.js';
import {
  LASER_POSTPROCESSOR_FIELDS,
  generateLaserPpiResult,
  laserPostProcessor,
} from './postprocessor.js';
import { calculateLaserPpi, mountLaserPpiAssistant } from './assistant.js';

export {
  LASER_POSTPROCESSOR_FIELDS,
  calculateLaserPpi,
  generateLaserPpiResult,
  laserPostProcessor,
  mountLaserPpiAssistant,
};

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  setExternalSdk(sdk);
  return {
    id: 'laser-ppi',
    name: 'KMotion Laser PPI',
    version: '1.0.0',
    description:
      'Tool-driven KMotionX RS274 Laser PPI postprocessor (M100 P<ppi> Q<us>, M3/M5) for Contour and Pocket operations.',
    postProcessors: [laserPostProcessor],
  };
}
