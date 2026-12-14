import {
  mergeFlavourCapabilities,
  type FlavourManifest,
  type KmxPlugin,
  type PluginDialect,
} from '@kmxcnc/plugin-sdk';
import { millPostProcessor } from './postprocessor';
import {
  RS274_EMC_COMP_STRATEGY,
  RS274_FANUC_COMP_STRATEGY,
  createRs274Dialect,
  createRs274Flavour,
  createRs274PostProcessor,
  type CreateRs274DialectConfig,
  type Rs274FlavourSpec,
} from './flavour';
import { KMOTION_CAPABILITIES, KMOTION_FLAVOUR } from './flavours/kmotion';
import { GRBL_FLAVOUR } from './flavours/grbl';

export {
  RS274_EMC_COMP_STRATEGY,
  RS274_FANUC_COMP_STRATEGY,
  createRs274Dialect,
  createRs274Flavour,
  createRs274PostProcessor,
  type CreateRs274DialectConfig,
  type Rs274FlavourSpec,
};

/**
 * Instantiates a declarative `*.flavour.json` manifest whose `base` is `'rs274'`
 * into a full `KmxPlugin` providing both `PluginDialect` and `PluginPostProcessor`.
 */
export function createRs274PluginFromManifest(manifest: FlavourManifest): KmxPlugin {
  const spec: Rs274FlavourSpec = {
    id: manifest.id,
    name: manifest.name,
    ...(manifest.badge ? { badge: manifest.badge } : {}),
    ...(manifest.description ? { description: manifest.description } : {}),
    ...(manifest.extensions ? { extensions: manifest.extensions } : {}),
    ...(manifest.fileExtension ? { fileExtension: manifest.fileExtension } : {}),
    capabilities: mergeFlavourCapabilities(KMOTION_CAPABILITIES, manifest.capabilities),
    ...(manifest.radiusCompStrategy ? { radiusCompStrategy: manifest.radiusCompStrategy } : {}),
    ...(manifest.stockSupport ? { stockSupport: manifest.stockSupport } : {}),
    ...(manifest.commentDirectives ? { commentDirectives: manifest.commentDirectives } : {}),
    ...(manifest.header ? { header: manifest.header } : {}),
    ...(manifest.footer ? { footer: manifest.footer } : {}),
  };
  return {
    id: `flavour:${manifest.id}`,
    name: manifest.name,
    version: '1.0.0',
    description: manifest.description ?? `Declarative RS274 flavour (${manifest.name})`,
    dialects: [createRs274Flavour(spec)],
    postProcessors: [createRs274PostProcessor(spec)],
  };
}

export const kmotionDialect: PluginDialect = createRs274Flavour(KMOTION_FLAVOUR);
export const grblDialect: PluginDialect = createRs274Flavour(GRBL_FLAVOUR);
export const grblPostProcessor = createRs274PostProcessor(GRBL_FLAVOUR);

/** Default built-in RS274 execution dialect (KMotion flavour). */
export const rs274Dialect: PluginDialect = kmotionDialect;

export const rs274Plugin: KmxPlugin = {
  id: 'rs274',
  name: 'RS274 G-Code (Built-in)',
  version: '0.1.0',
  description:
    'Built-in RS274NGC G-code family with KMotion flavour (parser, structured IgmProgram emitter, Standard Mill postprocessor, and syntax highlighting).',
  dialects: [rs274Dialect],
  postProcessors: [millPostProcessor],
  flavourBases: {
    rs274: createRs274PluginFromManifest,
  },
};
