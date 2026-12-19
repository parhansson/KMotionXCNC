import type {
  CadKernelService,
  FormFieldSchema,
  KmxExternalPluginSdk,
  KmxPlugin,
} from '@kmxcnc/plugin-sdk';

const STEP_IMPORT_OPTIONS: readonly FormFieldSchema[] = [
  {
    name: 'linearDeflectionMm',
    label: 'Mesh Tessellation Tolerance (mm)',
    type: 'number',
    defaultValue: 0.1,
    min: 0.01,
    max: 2,
    step: 0.05,
    order: 1,
  },
  {
    name: 'extractPlanarContours',
    label: 'Extract Top/Planar Contours to 2D CAD',
    type: 'boolean',
    defaultValue: true,
    order: 2,
  },
];

const STEP_EXPORT_OPTIONS: readonly FormFieldSchema[] = [
  {
    name: 'thicknessMm',
    label: 'Extrusion Thickness (mm)',
    type: 'number',
    defaultValue: 10,
    min: 0.1,
    max: 500,
    step: 1,
    order: 1,
  },
];

async function requireCadKernel(sdk: KmxExternalPluginSdk): Promise<CadKernelService> {
  const kernel =
    (await sdk.loadService?.<CadKernelService>('cad-kernel')) ??
    sdk.getService?.<CadKernelService>('cad-kernel');
  if (!kernel) {
    throw new Error(
      'No CAD B-Rep kernel service ("cad-kernel") is installed or enabled. Enable the OpenCASCADE B-Rep Kernel plugin.',
    );
  }
  return kernel;
}

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  return {
    id: 'format-step',
    name: 'STEP (ISO 10303)',
    version: '1.0.0',
    description:
      'Lightweight STEP (.step, .stp) importer and exporter plugin backed by the registered cad-kernel service.',
    importers: [
      {
        id: 'step',
        name: 'STEP (.step / .stp)',
        description: 'Import ISO 10303 STEP 3D solids and extract planar contours for 2.5D/3D CAM.',
        extensions: ['.step', '.stp'],
        inputKind: 'binary',
        optionsSchema: STEP_IMPORT_OPTIONS,
        async import(input, options) {
          const kernel = await requireCadKernel(sdk);
          const bytes =
            input instanceof ArrayBuffer
              ? input
              : new TextEncoder().encode(input).buffer;
          const linearDeflectionMm =
            typeof options?.linearDeflectionMm === 'number' && options.linearDeflectionMm > 0
              ? options.linearDeflectionMm
              : 0.1;
          const extractPlanar = options?.extractPlanarContours !== false;

          const result = await kernel.importStep(bytes, { linearDeflectionMm });
          const doc = sdk.igm.createEmptyDocument(false);
          const warnings: string[] = [];

          // Set stock automatically to the imported STEP bounding box
          doc.stock = {
            type: 'box',
            min: { ...result.bounds.min },
            max: { ...result.bounds.max },
          };
          doc.solids = [
            {
              id: result.solidId,
              name: 'Imported STEP Solid',
              format: 'step',
              blobId: result.solidId,
            },
          ];

          if (extractPlanar) {
            const horizontalPlanes = result.faces.filter(
              (f) => f.surfaceType === 'plane' && Math.abs(f.normal?.z ?? 0) > 0.95,
            );
            // Pick distinct Z-levels (prefer top-facing planes) to avoid duplicate bottom walls
            const topFacing = horizontalPlanes.filter((f) => (f.normal?.z ?? 0) > 0.95);
            const selectedFaces = topFacing.length > 0 ? topFacing : horizontalPlanes;
            const segments = [];
            for (const face of selectedFaces) {
              const faceSegs = await kernel.extractFaceContours(result.solidId, face.faceId);
              segments.push(...faceSegs);
            }
            if (segments.length > 0) {
              doc.layers.push({
                id: 'step-contours',
                name: 'STEP Planar Contours',
                visible: true,
                segments,
              });
            } else {
              warnings.push('No horizontal planar faces found to extract 2D contours from.');
            }
          }

          doc.bounds = sdk.igm.computeBounds(doc.layers);

          return {
            document: doc,
            warnings,
            metadata: {
              solidId: result.solidId,
              faceCount: result.faces.length,
              faces: result.faces,
              mesh: result.mesh,
              bounds: result.bounds,
            },
          };
        },
      },
    ],
    exporters: [
      {
        id: 'step',
        name: 'STEP (.step)',
        description:
          'Extrude 2D/2.5D CAD contours to an exact B-Rep solid and export as ISO 10303 STEP.',
        extension: '.step',
        mimeType: 'model/step',
        optionsSchema: STEP_EXPORT_OPTIONS,
        async export(doc, options) {
          const kernel = await requireCadKernel(sdk);
          const stockThickness =
            doc.stock?.type === 'box'
              ? Math.max(0.1, doc.stock.max.z - doc.stock.min.z)
              : 10;
          const thicknessMm =
            typeof options?.thicknessMm === 'number' && options.thicknessMm > 0
              ? options.thicknessMm
              : stockThickness;

          const solidId = await kernel.extrudeIgmToSolid(doc, { thicknessMm });
          try {
            const bytes = await kernel.exportStep(solidId);
            return new TextDecoder().decode(bytes);
          } finally {
            kernel.disposeSolid(solidId);
          }
        },
      },
    ],
  };
}
