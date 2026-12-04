import type { IgmDocument, RadiusCompMode } from '@kmxcnc/igm';
import {
  MM_PER_INCH,
  type PostParamField,
  type PostProcessorParams,
  type PostProcessorResult,
  PostWriter,
  createFormat,
  linearizeArc,
  walkIgmDocument,
} from '@kmxcnc/cam-engine';

export const PROTOTRAK_POSTPROCESSOR_FIELDS: readonly PostParamField[] = [
  {
    name: 'feedRate',
    label: 'Feed Rate',
    type: 'number',
    defaultValue: 600,
    unit: 'mm/min',
    min: 1,
    step: 50,
    order: 1,
  },
  {
    name: 'safeZ',
    label: 'Safe Z (ZR)',
    type: 'number',
    defaultValue: 5,
    unit: 'mm',
    step: 0.5,
    order: 2,
  },
  {
    name: 'cutZ',
    label: 'Cut Z (ZE)',
    type: 'number',
    defaultValue: -1,
    unit: 'mm',
    step: 0.5,
    order: 3,
  },
  {
    name: 'passCount',
    label: 'Passes',
    type: 'number',
    defaultValue: 1,
    min: 1,
    max: 100,
    step: 1,
    order: 4,
  },
  {
    name: 'toolNumber',
    label: 'Tool Number',
    type: 'number',
    defaultValue: 1,
    min: 1,
    step: 1,
    description: 'Default tool number (T<n>) emitted on ProtoTRAK MX3 events.',
    order: 5,
  },
  {
    name: 'unit',
    label: 'Output Units',
    type: 'select',
    defaultValue: 'mm',
    options: [
      { value: 'mm', label: 'Millimeters (G21)' },
      { value: 'in', label: 'Inches (G20)' },
    ],
    order: 6,
  },
] as const;

function sanitizeProgramName(raw: string | undefined): string {
  if (!raw) return '100';
  const base = raw.split(/[\\/]/).pop() ?? raw;
  const noExt = base.replace(/\.[^.]+$/, '');
  const cleaned = noExt
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '')
    .slice(0, 16);
  return cleaned || '100';
}

function resolveProgramName(doc: IgmDocument, params: PostProcessorParams): string {
  const fromCustom = params.custom?.programName;
  if (typeof fromCustom === 'string' && fromCustom.trim().length > 0) {
    return sanitizeProgramName(fromCustom);
  }
  const fromMetaName = doc.metadata?.programName;
  if (typeof fromMetaName === 'string' && fromMetaName.trim().length > 0) {
    return sanitizeProgramName(fromMetaName);
  }
  const fromSourceFile = doc.metadata?.sourceFile;
  if (typeof fromSourceFile === 'string' && fromSourceFile.trim().length > 0) {
    return sanitizeProgramName(fromSourceFile);
  }
  return '100';
}

function resolveToolNumber(params: PostProcessorParams): number {
  const fromCustom = params.custom?.toolNumber;
  if (typeof fromCustom === 'number' && Number.isFinite(fromCustom) && fromCustom > 0) {
    return Math.floor(fromCustom);
  }
  const fromTop = (params as Record<string, unknown>).toolNumber;
  if (typeof fromTop === 'number' && Number.isFinite(fromTop) && fromTop > 0) {
    return Math.floor(fromTop);
  }
  return 1;
}

function compToTc(comp: RadiusCompMode | undefined): string {
  if (comp === 'left') return 'TC1';
  if (comp === 'right') return 'TC2';
  return 'TC0';
}

export class PrototrakPostProcessor {
  readonly id = 'prototrak';
  readonly name = 'ProtoTRAK MX3 (.mx3)';
  readonly description =
    'Southwestern Industries ProtoTRAK MX3 (.mx3) postprocessor supporting G101 mill, G102/G103 arcs, tool numbers, and multipass Z';
  readonly dialect = 'prototrak' as const;
  readonly fileExtension = '.mx3';
  readonly paramsSchema: readonly PostParamField[] = PROTOTRAK_POSTPROCESSOR_FIELDS;

  generateResult(
    doc: IgmDocument,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    const unit = params.unit ?? 'mm';
    const unitCode = unit === 'in' ? 'G20' : 'G21';
    const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
    const decimals = params.fractionalDigits ?? (unit === 'in' ? 4 : 3);

    const coordFmt = createFormat({ decimals, scale, trimZeros: false });
    const feedFmt = createFormat({ decimals: 1, scale, trimZeros: true });

    const programName = resolveProgramName(doc, params);
    let activeTool = resolveToolNumber(params);
    let eventNum = 1;
    let curX = 0;
    let curY = 0;
    let curZ = params.safeZ ?? 5;
    let rapidZ = params.safeZ ?? 5;
    let activeComp: RadiusCompMode = 'none';

    const writer = new PostWriter();

    walkIgmDocument(doc, params, {
      onOpen() {
        writer.writeLine(`PN${programName} ${unitCode};`);
        if (params.initCode) {
          for (const line of params.initCode) {
            if (line.trim()) writer.writeLine(line.trim());
          }
        }
      },

      onToolChange(event) {
        if (event.toolNumber > 0) {
          activeTool = event.toolNumber;
        }
      },

      onRapid(event) {
        if (event.to.z > curZ) {
          rapidZ = event.to.z;
        }
        curX = event.to.x;
        curY = event.to.y;
        curZ = event.to.z;
      },

      onLinear(event) {
        const xyChanged =
          Math.abs(event.to.x - curX) > 1e-4 || Math.abs(event.to.y - curY) > 1e-4;
        if (event.segment?.comp !== undefined) activeComp = event.segment.comp;

        if (!xyChanged) {
          curZ = event.to.z;
          return;
        }

        const feed = event.feedRate ?? params.feedRate ?? 600;
        writer.writeLine(
          `N${eventNum++} G101 XB${coordFmt.format(curX)} YB${coordFmt.format(curY)} ZB${coordFmt.format(curZ)} XE${coordFmt.format(event.to.x)} YE${coordFmt.format(event.to.y)} ZE${coordFmt.format(event.to.z)} ZR${coordFmt.format(rapidZ)} ${compToTc(activeComp)} F${feedFmt.format(feed)} T${activeTool};`,
          event.sourceLine,
        );
        curX = event.to.x;
        curY = event.to.y;
        curZ = event.to.z;
      },

      onCircular(event) {
        if (event.segment.comp !== undefined) activeComp = event.segment.comp;
        const feed = event.feedRate ?? params.feedRate ?? 600;
        if (event.plane !== 'G17' || params.supportArcs === false) {
          const pts = linearizeArc(event.segment);
          for (const pt of pts) {
            writer.writeLine(
              `N${eventNum++} G101 XB${coordFmt.format(curX)} YB${coordFmt.format(curY)} ZB${coordFmt.format(curZ)} XE${coordFmt.format(pt.x)} YE${coordFmt.format(pt.y)} ZE${coordFmt.format(pt.z)} ZR${coordFmt.format(rapidZ)} ${compToTc(activeComp)} F${feedFmt.format(feed)} T${activeTool};`,
              event.sourceLine,
            );
            curX = pt.x;
            curY = pt.y;
            curZ = pt.z;
          }
          return;
        }

        const gCode = event.clockwise ? 'G102' : 'G103';
        writer.writeLine(
          `N${eventNum++} ${gCode} XB${coordFmt.format(curX)} YB${coordFmt.format(curY)} XE${coordFmt.format(event.to.x)} YE${coordFmt.format(event.to.y)} XC${coordFmt.format(event.center.x)} YC${coordFmt.format(event.center.y)} ZE${coordFmt.format(event.to.z)} ZR${coordFmt.format(rapidZ)} ${compToTc(activeComp)} F${feedFmt.format(feed)} T${activeTool};`,
          event.sourceLine,
        );
        curX = event.to.x;
        curY = event.to.y;
        curZ = event.to.z;
      },

      onClose() {
        if (params.endCode) {
          for (const line of params.endCode) {
            if (line.trim()) writer.writeLine(line.trim());
          }
        }
        writer.writeLine(`N${eventNum} M02;`);
        writer.writeLine('%');
      },
    });

    return writer.build();
  }

  generate(doc: IgmDocument, params?: PostProcessorParams): string {
    return this.generateResult(doc, params).code;
  }
}
