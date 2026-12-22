import type { KmxExternalPluginSdk, KmxPlugin, PluginStockSimEngine } from '@kmxcnc/plugin-sdk';
import type { StockSimOptions } from '@kmxcnc/viewer-3d';
import {
  simulateCylindricalStockRemoval,
  type CylindricalSimDeps,
} from './stock-sim-cylindrical.js';

export { simulateCylindricalStockRemoval };

export function createCylindrical4AxisEngine(deps?: CylindricalSimDeps): PluginStockSimEngine {
  return {
    id: 'cylindrical-4axis',
    label: '4-Axis Cylindrical (A)',
    shortLabel: '4-Axis Cyl',
    description: 'Cylindrical radial heightmap wrapped around the X/A rotary axis.',
    capabilities: ['4axis'],
    qualityResolutions: { scrub: 128, fast: 160, high: 256, ultra: 384 },
    simulate: (doc, options) =>
      simulateCylindricalStockRemoval(doc, options as StockSimOptions | undefined, deps),
  };
}

export const CYLINDRICAL_4AXIS_ENGINE: PluginStockSimEngine = createCylindrical4AxisEngine();

export default function createCylindricalStockSimPlugin(sdk?: KmxExternalPluginSdk): KmxPlugin {
  return {
    id: 'sim-cylindrical-4axis',
    name: '4-Axis Cylindrical Stock Simulator',
    version: '1.0.0',
    description: 'Cylindrical radial heightmap stock removal simulator wrapped around the X/A rotary axis.',
    stockSimEngines: [createCylindrical4AxisEngine({ machiningGeometry: sdk?.machiningGeometry })],
  };
}
