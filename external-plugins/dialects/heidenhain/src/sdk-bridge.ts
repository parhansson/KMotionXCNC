import type { KmxExternalPluginSdk } from '@kmxcnc/plugin-sdk';

let activeSdk: KmxExternalPluginSdk | null = null;

export function setExternalSdk(sdk: KmxExternalPluginSdk): void {
  activeSdk = sdk;
}

function getSdk(): KmxExternalPluginSdk {
  if (!activeSdk) {
    throw new Error('Heidenhain external plugin SDK has not been initialized yet.');
  }
  return activeSdk;
}

// @kmxcnc/igm runtime forwards
export const numExpr: KmxExternalPluginSdk['igm']['numExpr'] = (...args) =>
  getSdk().igm.numExpr(...args);

export const IgmModalTracker = new Proxy(
  class {} as unknown as KmxExternalPluginSdk['igm']['IgmModalTracker'],
  {
    construct(_target, args) {
      return Reflect.construct(getSdk().igm.IgmModalTracker, args);
    },
  },
);

export const getMCodeTiming: KmxExternalPluginSdk['igm']['getMCodeTiming'] = (...args) =>
  getSdk().igm.getMCodeTiming(...args);

export const partitionMCodesByTiming: KmxExternalPluginSdk['igm']['partitionMCodesByTiming'] = (
  ...args
) => getSdk().igm.partitionMCodesByTiming(...args);

export const solveCornerFillet: KmxExternalPluginSdk['igm']['solveCornerFillet'] = (...args) =>
  getSdk().igm.solveCornerFillet(...args);

// @kmxcnc/cam-engine runtime forwards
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

export const evalIgmExpr: KmxExternalPluginSdk['cam']['evalIgmExpr'] = (...args) =>
  getSdk().cam.evalIgmExpr(...args);

export const evaluateIgmProgram: KmxExternalPluginSdk['cam']['evaluateIgmProgram'] = (...args) =>
  getSdk().cam.evaluateIgmProgram(...args);

export const getSourceLine: KmxExternalPluginSdk['cam']['getSourceLine'] = (...args) =>
  getSdk().cam.getSourceLine(...args);

export const lowerIgmProgram: KmxExternalPluginSdk['cam']['lowerIgmProgram'] = (...args) =>
  getSdk().cam.lowerIgmProgram(...args);

export const compiledDocumentToProgram: KmxExternalPluginSdk['cam']['compiledDocumentToProgram'] = (
  ...args
) => getSdk().cam.compiledDocumentToProgram(...args);

export const resolvePostJobDefaults: KmxExternalPluginSdk['cam']['resolvePostJobDefaults'] = (
  ...args
) => getSdk().cam.resolvePostJobDefaults(...args);

export const resolvePostProgramName: KmxExternalPluginSdk['cam']['resolvePostProgramName'] = (
  ...args
) => getSdk().cam.resolvePostProgramName(...args);

export const resolvePostToolNumber: KmxExternalPluginSdk['cam']['resolvePostToolNumber'] = (
  ...args
) => getSdk().cam.resolvePostToolNumber(...args);
