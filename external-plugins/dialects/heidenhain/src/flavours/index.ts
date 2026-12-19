import type { PostCapabilities } from '@kmxcnc/plugin-sdk';
import {
  HEIDENHAIN_KLARTEXT_CAPABILITIES,
  HEIDENHAIN_TNC640_CAPABILITIES,
  HEIDENHAIN_TNC640_FLAVOUR,
  type HeidenhainFlavourSpec,
} from './tnc640.js';
import {
  HEIDENHAIN_TNC155_CAPABILITIES,
  HEIDENHAIN_TNC155_FLAVOUR,
} from './tnc155.js';
import {
  HEIDENHAIN_TNC145_CAPABILITIES,
  HEIDENHAIN_TNC145_FLAVOUR,
} from './tnc145.js';

export type HeidenhainControllerFlavour = HeidenhainFlavourSpec['id'];

export {
  HEIDENHAIN_KLARTEXT_CAPABILITIES,
  HEIDENHAIN_TNC640_CAPABILITIES,
  HEIDENHAIN_TNC640_FLAVOUR,
  HEIDENHAIN_TNC155_CAPABILITIES,
  HEIDENHAIN_TNC155_FLAVOUR,
  HEIDENHAIN_TNC145_CAPABILITIES,
  HEIDENHAIN_TNC145_FLAVOUR,
  type HeidenhainFlavourSpec,
};

export const HEIDENHAIN_FLAVOURS: Record<HeidenhainControllerFlavour, HeidenhainFlavourSpec> = {
  tnc640: HEIDENHAIN_TNC640_FLAVOUR,
  tnc155: HEIDENHAIN_TNC155_FLAVOUR,
  tnc145: HEIDENHAIN_TNC145_FLAVOUR,
};

export function getHeidenhainFlavour(
  flavour: HeidenhainControllerFlavour = 'tnc640',
): HeidenhainFlavourSpec {
  return HEIDENHAIN_FLAVOURS[flavour] ?? HEIDENHAIN_TNC640_FLAVOUR;
}

export function getHeidenhainCapabilities(
  flavour: HeidenhainControllerFlavour = 'tnc640',
): PostCapabilities {
  return getHeidenhainFlavour(flavour).capabilities;
}
