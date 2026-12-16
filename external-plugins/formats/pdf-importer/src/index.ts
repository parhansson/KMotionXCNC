import type {
  FormFieldSchema,
  KmxExternalPluginSdk,
  KmxPlugin,
} from '@kmxcnc/plugin-sdk';
import { setExternalSdk } from './sdk-bridge.js';
import { parsePdfToIgm } from './pdf-to-igm.js';

const PDF_IMPORT_OPTIONS_SCHEMA: readonly FormFieldSchema[] = [
  {
    name: 'pageNumber',
    label: 'Page',
    type: 'number',
    defaultValue: 1,
    min: 1,
    step: 1,
    order: 1,
  },
  {
    name: 'rotation',
    label: 'Rotation',
    type: 'select',
    defaultValue: '0',
    options: [
      { label: '0°', value: '0' },
      { label: '90°', value: '90' },
      { label: '180°', value: '180' },
      { label: '270°', value: '270' },
    ],
    order: 2,
  },
  {
    name: 'includeText',
    label: 'Extract PDF Text layer',
    type: 'boolean',
    defaultValue: true,
    order: 3,
  },
];

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  setExternalSdk(sdk);

  const baseUrl =
    sdk.pluginBaseUrl ??
    (typeof document !== 'undefined' ? new URL('plugins/pdf-importer/', document.baseURI).href : undefined);

  return {
    id: 'pdf-importer',
    name: 'PDF / Adobe Illustrator',
    version: '1.0.0',
    description: 'Standalone external ESM vector PDF/AI (.pdf, .ai) importer powered by PDF.js.',
    importers: [
      {
        id: 'pdf',
        name: 'PDF / AI',
        description: 'Direct vector PDF/AI (.pdf, .ai) importer powered by PDF.js.',
        extensions: ['.pdf', '.ai'],
        inputKind: 'binary',
        optionsSchema: PDF_IMPORT_OPTIONS_SCHEMA,
        supportsCustomFont: true,
        async import(input, options, ctx) {
          const bytes =
            input instanceof ArrayBuffer ? input : new TextEncoder().encode(input).buffer;
          let cachedMachineFont: Promise<ArrayBuffer | null> | null = null;
          const fallbackFontBuffer = ctx?.fallbackFontBuffer ?? null;
          const pageNumber =
            typeof options?.pageNumber === 'number' && options.pageNumber >= 1
              ? Math.floor(options.pageNumber)
              : 1;
          const rawRot = Number(options?.rotation ?? 0);
          const rotation = (rawRot === 90 || rawRot === 180 || rawRot === 270 ? rawRot : 0) as
            | 0
            | 90
            | 180
            | 270;
          const includeText = options?.includeText !== false;
          const standardFontDataUrl = baseUrl
            ? new URL('standard_fonts/', baseUrl).href
            : undefined;
          const workerUrl = baseUrl ? new URL('pdf.worker.js', baseUrl).href : undefined;

          const res = await parsePdfToIgm(bytes, {
            ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
            ...(workerUrl ? { workerUrl } : {}),
            pageNumber,
            rotation,
            includeText,
            textLayerVisible: true,
            fallbackFontBuffer,
            loadFont:
              fallbackFontBuffer || !ctx?.loadFont
                ? undefined
                : () => {
                    if (!cachedMachineFont) cachedMachineFont = ctx.loadFont!();
                    return cachedMachineFont;
                  },
          });
          return {
            document: res.doc,
            warnings: res.warnings,
            metadata: { pageCount: res.pageCount },
          };
        },
      },
    ],
  };
}
