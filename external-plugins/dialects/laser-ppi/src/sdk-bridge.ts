import type { KmxExternalPluginSdk } from '@kmxcnc/plugin-sdk';

let activeSdk: KmxExternalPluginSdk | null = null;

export function setExternalSdk(sdk: KmxExternalPluginSdk): void {
  activeSdk = sdk;
}

function getSdk(): KmxExternalPluginSdk {
  if (!activeSdk) {
    throw new Error('Laser PPI external plugin SDK has not been initialized yet.');
  }
  return activeSdk;
}

export const flattenCurves: KmxExternalPluginSdk['igm']['flattenCurves'] = (...args) =>
  getSdk().igm.flattenCurves(...args);

export const PostWriter = new Proxy(
  class {} as unknown as KmxExternalPluginSdk['cam']['PostWriter'],
  {
    construct(_target, args) {
      return Reflect.construct(getSdk().cam.PostWriter, args);
    },
  },
);

export const createFormat: KmxExternalPluginSdk['cam']['createFormat'] = (...args) =>
  getSdk().cam.createFormat(...args);

export const getSourceLine: KmxExternalPluginSdk['cam']['getSourceLine'] = (...args) =>
  getSdk().cam.getSourceLine(...args);

export const evaluateIgmProgram: KmxExternalPluginSdk['cam']['evaluateIgmProgram'] = (...args) =>
  getSdk().cam.evaluateIgmProgram(...args);
