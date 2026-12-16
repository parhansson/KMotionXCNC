import type { KmxExternalPluginSdk } from '@kmxcnc/plugin-sdk';

let activeSdk: KmxExternalPluginSdk | null = null;

export function setExternalSdk(sdk: KmxExternalPluginSdk): void {
  activeSdk = sdk;
}

function getSdk(): KmxExternalPluginSdk {
  if (!activeSdk) {
    throw new Error('Text Path external plugin SDK has not been initialized yet.');
  }
  return activeSdk;
}

export const computeBounds: KmxExternalPluginSdk['igm']['computeBounds'] = (...args) =>
  getSdk().igm.computeBounds(...args);

export const buildCenteredStrokeTextSegments: KmxExternalPluginSdk['igm']['buildCenteredStrokeTextSegments'] =
  (...args) => getSdk().igm.buildCenteredStrokeTextSegments(...args);

export const STROKE_GLYPHS = new Proxy({} as KmxExternalPluginSdk['igm']['STROKE_GLYPHS'], {
  get(_target, prop) {
    return getSdk().igm.STROKE_GLYPHS[prop as string];
  },
  ownKeys() {
    return Object.keys(getSdk().igm.STROKE_GLYPHS);
  },
  getOwnPropertyDescriptor(_target, prop) {
    const val = getSdk().igm.STROKE_GLYPHS[prop as string];
    return val !== undefined ? { configurable: true, enumerable: true, value: val } : undefined;
  },
});
