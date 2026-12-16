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

/**
 * Registers built-in CAD importers (SVG, DXF) and exporters (SVG, DXF)
 * as lazy plugins with lightweight synchronous manifests.
 * (All generators, ProtoTRAK, and PDF/AI are shipped as standalone external plugins under `external-plugins/`.)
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
}
