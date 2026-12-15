import type { FormFieldSchema, PluginRegistry } from '@kmxcnc/plugin-sdk';

const DXF_IMPORT_OPTIONS_SCHEMA: readonly FormFieldSchema[] = [
  {
    name: 'useInsUnits',
    label: 'Use $INSUNITS header',
    type: 'boolean',
    defaultValue: true,
    order: 1,
  },
  {
    name: 'scale',
    label: 'Drawing Scale',
    type: 'select',
    defaultValue: '1',
    visibleWhen: { field: 'useInsUnits', values: [true] },
    options: [
      { label: '1:1 (100%)', value: '1' },
      { label: '1:2 (50%)', value: '0.5' },
      { label: '1:5 (20%)', value: '0.2' },
      { label: '1:10 (10%)', value: '0.1' },
      { label: '1:20 (5%)', value: '0.05' },
      { label: '1:50 (2%)', value: '0.02' },
      { label: '1:100 (1%)', value: '0.01' },
      { label: '2:1 (200%)', value: '2' },
      { label: '5:1 (500%)', value: '5' },
      { label: '10:1 (1000%)', value: '10' },
    ],
    order: 2,
  },
  {
    name: 'units',
    label: 'Unit Override',
    type: 'select',
    defaultValue: 'mm',
    visibleWhen: { field: 'useInsUnits', values: [false] },
    options: [
      { label: 'Millimeters (mm) — ×1', value: 'mm' },
      { label: 'Inches (in) — ×25.4', value: 'in' },
      { label: 'Centimeters (cm) — ×10', value: 'cm' },
      { label: 'Meters (m) — ×1000', value: 'm' },
      { label: 'Feet (ft) — ×304.8', value: 'ft' },
      { label: 'Points (72 DPI / pt) — ×0.3528', value: 'pt' },
      { label: 'Pixels (96 DPI / px) — ×0.2646', value: 'px96' },
    ],
    order: 3,
  },
];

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

/**
 * Registers built-in CAD importers (SVG, DXF, PDF/AI) and exporters (SVG, DXF)
 * as lazy plugins with lightweight synchronous manifests.
 * Heavy modules (such as PDF.js) are dynamically imported only when first invoked.
 */
export function registerBuiltinLazyPlugins(registry: PluginRegistry): void {
  // 1. SVG Importer & Exporter
  registry.registerLazyPlugin(
    {
      id: 'builtin-svg',
      name: 'SVG Vector Format',
      version: '0.1.0',
      description: 'SVG (.svg) 2D vector importer and exporter.',
      importers: [
        {
          id: 'svg',
          name: 'SVG',
          extensions: ['.svg'],
          inputKind: 'text',
        },
      ],
      exporters: [
        {
          id: 'svg',
          name: 'SVG (.svg)',
          extension: '.svg',
          mimeType: 'image/svg+xml',
        },
      ],
    },
    async () => {
      const [{ parseSvgToIgm }, { igmToSvg }] = await Promise.all([
        import('@kmxcnc/cad-importers'),
        import('@kmxcnc/igm'),
      ]);
      return {
        id: 'builtin-svg',
        name: 'SVG Vector Format',
        version: '0.1.0',
        importers: [
          {
            id: 'svg',
            name: 'SVG',
            extensions: ['.svg'],
            inputKind: 'text',
            import(input) {
              return { document: parseSvgToIgm(String(input)) };
            },
          },
        ],
        exporters: [
          {
            id: 'svg',
            name: 'SVG (.svg)',
            extension: '.svg',
            mimeType: 'image/svg+xml',
            export(doc) {
              return igmToSvg(doc);
            },
          },
        ],
      };
    },
  );

  // 2. DXF Importer & Exporter
  registry.registerLazyPlugin(
    {
      id: 'builtin-dxf',
      name: 'DXF CAD Format',
      version: '0.1.0',
      description: 'AutoCAD DXF (.dxf) 2D vector importer and exporter.',
      importers: [
        {
          id: 'dxf',
          name: 'DXF',
          extensions: ['.dxf'],
          inputKind: 'text',
        },
      ],
      exporters: [
        {
          id: 'dxf',
          name: 'DXF (.dxf)',
          extension: '.dxf',
          mimeType: 'application/dxf',
        },
      ],
    },
    async () => {
      const { parseDxfToIgm, exportIgmToDxf } = await import('@kmxcnc/cad-importers');
      return {
        id: 'builtin-dxf',
        name: 'DXF CAD Format',
        version: '0.1.0',
        importers: [
          {
            id: 'dxf',
            name: 'DXF',
            extensions: ['.dxf'],
            inputKind: 'text',
            optionsSchema: DXF_IMPORT_OPTIONS_SCHEMA,
            import(input, options) {
              const useInsUnits = options?.useInsUnits !== false;
              const scale = Number(options?.scale ?? 1) || 1;
              const units = typeof options?.units === 'string' ? options.units : 'mm';
              return {
                document: parseDxfToIgm(String(input), {
                  useInsUnits,
                  ...(useInsUnits
                    ? { scale }
                    : { units: units as Parameters<typeof parseDxfToIgm>[1] extends { units?: infer U } ? U : never }),
                }),
              };
            },
          },
        ],
        exporters: [
          {
            id: 'dxf',
            name: 'DXF (.dxf)',
            extension: '.dxf',
            mimeType: 'application/dxf',
            export(doc, options) {
              return exportIgmToDxf(doc, options as Parameters<typeof exportIgmToDxf>[1]);
            },
          },
        ],
      };
    },
  );

  // 3. PDF / Illustrator (.pdf, .ai) Importer
  registry.registerLazyPlugin(
    {
      id: 'builtin-pdf',
      name: 'PDF / Adobe Illustrator',
      version: '0.1.0',
      description: 'Direct vector PDF/AI (.pdf, .ai) importer powered by PDF.js.',
      importers: [
        {
          id: 'pdf',
          name: 'PDF / AI',
          extensions: ['.pdf', '.ai'],
          inputKind: 'binary',
        },
      ],
    },
    async () => {
      const { parsePdfToIgm } = await import('@kmxcnc/cad-importers');
      return {
        id: 'builtin-pdf',
        name: 'PDF / Adobe Illustrator',
        version: '0.1.0',
        importers: [
          {
            id: 'pdf',
            name: 'PDF / AI',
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
              const standardFontDataUrl =
                typeof document !== 'undefined'
                  ? new URL('standard_fonts/', document.baseURI).href
                  : undefined;

              const res = await parsePdfToIgm(bytes, {
                ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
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
    },
  );

  // 4. Built-in Parametric CAD/CAM Generators (lazy-loaded on first selection)
  registry.registerLazyPlugin(
    {
      id: 'generators',
      name: 'Parametric CAD/CAM Generators',
      version: '0.1.0',
      description:
        'Parametric generators for Mitre Box, Text Path, Jigsaw Puzzle, Geometric Patterns, Cipher Wheel, and Cycloidal Drive.',
      generators: [
        {
          id: 'mitre-box',
          name: 'Mitre / Finger-Joint Box',
          description: 'Parametric finger-joint box panels with kerf compensation and optional lid.',
          category: 'Enclosures',
        },
        {
          id: 'text-path',
          name: 'Text Path',
          description:
            'Vector text generator with built-in single-line stroke font and OpenType (.ttf/.otf) path extraction.',
        },
        {
          id: 'jigsaw',
          name: 'Jigsaw Puzzle',
          description:
            'Parametric interlocking jigsaw puzzle generator with cubic Bezier tabs and deterministic seed.',
        },
        {
          id: 'pattern',
          name: 'Geometric Pattern',
          description: 'Parametric geometric & lattice pattern generator (grid, hex, concentric, spirograph).',
          category: 'Patterns',
        },
        {
          id: 'cipher-wheel',
          name: 'Cipher Wheel',
          description:
            'Parametric circular cipher wheel with customizable alphabet, rings, and vector-engraved labels.',
        },
        {
          id: 'cycloidal-drive',
          name: 'Cycloidal Drive',
          description:
            'Parametric cycloidal speed reducer with epitrochoid rotor, ring pin housing, output carrier, and eccentric cam.',
        },
      ],
    },
    async () => {
      const { generatorsPlugin } = await import('@kmxcnc/plugin-generators');
      return generatorsPlugin;
    },
  );
}
