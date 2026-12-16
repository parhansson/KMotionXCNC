import type { KmxExternalPluginSdk } from '@kmxcnc/plugin-sdk';

let activeSdk: KmxExternalPluginSdk | null = null;

export function setExternalSdk(sdk: KmxExternalPluginSdk): void {
  activeSdk = sdk;
}

function getSdk(): KmxExternalPluginSdk {
  if (!activeSdk) {
    throw new Error('Cycloidal Drive external plugin SDK has not been initialized yet.');
  }
  return activeSdk;
}

export const computeBounds: KmxExternalPluginSdk['igm']['computeBounds'] = (...args) =>
  getSdk().igm.computeBounds(...args);
