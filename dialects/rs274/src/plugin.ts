import type { KmxPlugin, PluginDialect } from '@kmxcnc/plugin-sdk';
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
import { KMOTION_FLAVOUR } from './flavours/kmotion';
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
};
